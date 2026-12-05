#include "../backends/cpu/kernels.h"
#include "../core/gguf.h"
#include "../core/plan.h"
#include "../core/tokenizer.h"
#include "../core/unicode_tables.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace {

int g_failures = 0;

#define EXPECT_TRUE(cond)                                                                         \
    do {                                                                                          \
        if (!(cond)) {                                                                            \
            std::cerr << "FAIL " << __FILE__ << ":" << __LINE__ << ": " << #cond << "\n";         \
            ++g_failures;                                                                         \
        }                                                                                         \
    } while (0)

#define EXPECT_EQ(a, b)                                                                           \
    do {                                                                                          \
        auto _a = (a);                                                                            \
        auto _b = (b);                                                                            \
        if (!(_a == _b)) {                                                                        \
            std::cerr << "FAIL " << __FILE__ << ":" << __LINE__ << ": " << #a << " (" << _a       \
                      << ") != " << #b << " (" << _b << ")\n";                                    \
            ++g_failures;                                                                         \
        }                                                                                         \
    } while (0)

#define EXPECT_NEAR(a, b, tol)                                                                    \
    do {                                                                                          \
        double _a = static_cast<double>(a);                                                       \
        double _b = static_cast<double>(b);                                                       \
        if (std::fabs(_a - _b) > (tol)) {                                                         \
            std::cerr << "FAIL " << __FILE__ << ":" << __LINE__ << ": |" << _a << " - " << _b     \
                      << "| > " << (tol) << "\n";                                                 \
            ++g_failures;                                                                         \
        }                                                                                         \
    } while (0)

void test_unicode_tables() {
    using namespace lore_embed;
    EXPECT_TRUE((unicode_category_flags('A') & UCAT_LETTER) != 0);
    EXPECT_TRUE((unicode_category_flags('9') & UCAT_NUMBER) != 0);
    EXPECT_TRUE((unicode_category_flags(' ') & UCAT_WHITESPACE) != 0);
    // CJK Unified Ideographs Extension I (Unicode 15.1, U+2EBF0..U+2EE5D)
    EXPECT_TRUE((unicode_category_flags(0x2EBF0u) & UCAT_LETTER) != 0);
    EXPECT_TRUE((unicode_category_flags(0x2EE5Du) & UCAT_LETTER) != 0);
    // Combining acute accent (Mark)
    EXPECT_TRUE((unicode_category_flags(0x0301u) & UCAT_MARK) != 0);
    // Ideographic space U+3000 (Whitespace)
    EXPECT_TRUE((unicode_category_flags(0x3000u) & UCAT_WHITESPACE) != 0);
}

void test_varlen_swa_cls_pruning() {
    using namespace lore_embed;
    // Construct 4 docs of lengths 5, 65, 200, 512 with swa_half = 64, tile_q = 32.
    std::vector<std::vector<int32_t>> docs(4);
    const size_t lens[4] = {5, 65, 200, 512};
    for (int d = 0; d < 4; ++d) {
        docs[d].resize(lens[d]);
        for (size_t i = 0; i < lens[d]; ++i) docs[d][i] = static_cast<int32_t>(d * 1000 + i);
    }

    auto plans = build_varlen_plans(docs, 4096, 64, 32);
    EXPECT_EQ(plans.size(), 1u);
    const auto & p = plans[0];
    EXPECT_EQ(p.doc_indices.size(), 4u);
    EXPECT_EQ(p.flat_tokens.size(), 5u + 65u + 200u + 512u);

    // Stage 0 (full): total_kv == total_q == sum(lens)
    EXPECT_EQ(p.full.total_kv, 782);
    EXPECT_EQ(p.full.total_q, 782);

    // Stage 1 (layer 9): n_kv == L, n_q == min(L, 129) -> 5 + 65 + 129 + 129 = 328
    EXPECT_EQ(p.l9.total_kv, 782);
    EXPECT_EQ(p.l9.total_q, 5 + 65 + 129 + 129);
    EXPECT_EQ(p.l9.keep_indices.size(), static_cast<size_t>(p.l9.total_q));

    // Stage 2 (layer 10): n_kv == min(L, 129) = 328, n_q == min(L, 65) -> 5 + 65 + 65 + 65 = 200
    EXPECT_EQ(p.l10.total_kv, 328);
    EXPECT_EQ(p.l10.total_q, 5 + 65 + 65 + 65);
    EXPECT_EQ(p.l10.keep_indices.size(), static_cast<size_t>(p.l10.total_q));

    // Stage 3 (layer 11): n_kv == min(L, 65) = 200, n_q == 1 per doc = 4
    EXPECT_EQ(p.l11.total_kv, 200);
    EXPECT_EQ(p.l11.total_q, 4);
    EXPECT_EQ(p.l11.keep_indices.size(), 4u);

    // Multi-batch splitting when token budget is smaller than total tokens:
    // lengths {5, 65, 200, 512} sorted desc with budget 300 -> [512] and [200, 65, 5] (270 <= 300).
    auto split_plans = build_varlen_plans(docs, 300, 64, 32);
    EXPECT_EQ(split_plans.size(), 2u);
    size_t covered = 0;
    for (const auto & sp : split_plans) covered += sp.doc_indices.size();
    EXPECT_EQ(covered, 4u);
}

void test_cpu_math_kernels() {
    using namespace lore_embed::cpu;
    constexpr int D = 384;
    std::vector<float> x(D), w(D), y_oop(D), y_ip(D);
    for (int i = 0; i < D; ++i) {
        x[i] = std::sin(static_cast<float>(i) * 0.13f) * 3.5f + 0.7f;
        w[i] = 0.8f + 0.2f * std::cos(static_cast<float>(i) * 0.07f);
    }
    y_ip = x;

    // Reference LayerNorm in double precision
    double mean = 0.0;
    for (float v : x) mean += v;
    mean /= D;
    double var = 0.0;
    for (float v : x) { double d = v - mean; var += d * d; }
    double inv = 1.0 / std::sqrt(var / D + 1e-5);

    layernorm_rows(x.data(), w.data(), y_oop.data(), 1, D, 1e-5f);
    layernorm_rows(y_ip.data(), w.data(), y_ip.data(), 1, D, 1e-5f);
    for (int i = 0; i < D; ++i) {
        double ref = (x[i] - mean) * inv * w[i];
        EXPECT_NEAR(y_oop[i], ref, 1e-5);
        EXPECT_NEAR(y_ip[i], ref, 1e-5);
    }

    // SwiGLU
    constexpr int F = 64;
    std::vector<float> up(2 * F), act(F);
    for (int i = 0; i < F; ++i) {
        up[i]     = (static_cast<float>(i) - 32.0f) * 0.25f;
        up[F + i] = std::cos(static_cast<float>(i));
    }
    swiglu_rows(up.data(), act.data(), 1, F);
    for (int i = 0; i < F; ++i) {
        double g = up[i];
        double ref = (g / (1.0 + std::exp(-g))) * up[F + i];
        EXPECT_NEAR(act[i], ref, 1e-4);
    }

    // Softmax
    std::vector<float> scores(37);
    for (int i = 0; i < 37; ++i) scores[i] = std::sin(static_cast<float>(i) * 0.5f) * 4.0f;
    std::vector<float> sm = scores;
    softmax_inplace(sm.data(), 37);
    double mx = scores[0];
    for (float v : scores) if (v > mx) mx = v;
    double sum = 0.0;
    for (float v : scores) sum += std::exp(v - mx);
    for (int i = 0; i < 37; ++i) {
        EXPECT_NEAR(sm[i], std::exp(scores[i] - mx) / sum, 1e-5);
    }

    // L2 normalize
    std::vector<float> vec = {3.0f, 4.0f, 0.0f, 0.0f};
    l2_normalize_inplace(vec.data(), 4);
    EXPECT_NEAR(vec[0], 0.6, 1e-6);
    EXPECT_NEAR(vec[1], 0.8, 1e-6);
}

void test_gguf_rejects_invalid_files() {
    using namespace lore_embed;
    const std::string bad_path = "/tmp/lore_embed_test_bad.gguf";
    {
        std::ofstream f(bad_path, std::ios::binary);
        const char bad_magic[16] = "NOT_A_GGUF_FILE";
        f.write(bad_magic, sizeof(bad_magic));
    }
    GgufModel model;
    std::string err;
    EXPECT_TRUE(!model.load(bad_path, err));
    EXPECT_TRUE(!err.empty());
    std::remove(bad_path.c_str());

    // Non-existent file fails cleanly
    err.clear();
    EXPECT_TRUE(!model.load("/tmp/lore_embed_does_not_exist_12345.gguf", err));
    EXPECT_TRUE(!err.empty());
}

} // namespace

int main() {
    test_unicode_tables();
    test_varlen_swa_cls_pruning();
    test_cpu_math_kernels();
    test_gguf_rejects_invalid_files();
    if (g_failures > 0) {
        std::cerr << g_failures << " test assertion(s) failed\n";
        return 1;
    }
    std::cout << "PASS: lore_embed_tests (4/4 suites)\n";
    return 0;
}
