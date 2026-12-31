#include "../backends/cpu/kernels.h"
#include "../backends/cpu/query_pool.h"
#if (defined(__x86_64__) || defined(_M_X64)) && !defined(__APPLE__)
#include "../backends/cpu_x64/dispatch.h"
#include "../backends/cuda/cuda_driver.h"
#include "cuda_kernels_embedded.h"
#endif
#include "../core/gguf.h"
#include "../core/plan.h"
#include "../core/tokenizer.h"
#include "../core/unicode_tables.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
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
    const auto tmp_dir = std::filesystem::temp_directory_path();
    const std::string bad_path = (tmp_dir / "lore_embed_test_bad.gguf").string();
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
    const std::string missing_path = (tmp_dir / "lore_embed_does_not_exist_12345.gguf").string();
    EXPECT_TRUE(!model.load(missing_path, err));
    EXPECT_TRUE(!err.empty());
}

void test_query_pool_consecutive_dispatch() {
    constexpr int workers = 4;
    constexpr int rounds = 2048;
    lore_embed::cpu::QueryPool pool(workers);
    int completed[workers] = {};
    for (int i = 0; i < rounds; ++i) {
        pool.begin_query();
        pool.parallel_for([&](int tid) {
            if ((i + tid) % 4 == 0) std::this_thread::yield();
            completed[tid] = i + 1;
        });
        pool.end_query();
        for (const auto count : completed) EXPECT_EQ(count, i + 1);
    }
}

#if (defined(__x86_64__) || defined(_M_X64)) && !defined(__APPLE__)
void test_x64_isa_parity() {
    using namespace lore_embed;
    using namespace lore_embed::x64;
    const auto & ref = kernels_scalar();

    constexpr int M = 19, N = 64, K = 64;
    std::vector<float> A(M * K), W(N * K);
    for (int i = 0; i < M * K; ++i) A[i] = std::sin(static_cast<float>(i) * 0.17f);
    for (int i = 0; i < N * K; ++i) W[i] = std::cos(static_cast<float>(i) * 0.11f);

    std::vector<float> B_ref(N * K), C_ref(M * N, 0.25f);
    pack_weight_matrix(W.data(), N, K, ref.nr, B_ref.data());
    ref.sgemm_packed(A.data(), K, B_ref.data(), C_ref.data(), N, M, N, K, true);

    std::vector<float> Q(13 * 32), Km(21 * 32), Vm(21 * 32), S_ref(13 * 21), O_ref(13 * 32);
    for (size_t i = 0; i < Q.size(); ++i) Q[i] = std::sin(static_cast<float>(i) * 0.23f);
    for (size_t i = 0; i < Km.size(); ++i) Km[i] = std::cos(static_cast<float>(i) * 0.19f);
    for (size_t i = 0; i < Vm.size(); ++i) Vm[i] = std::sin(static_cast<float>(i) * 0.07f);
    ref.sgemm_nt(Q.data(), 32, Km.data(), 32, S_ref.data(), 21, 13, 21, 32, 0.1767767f);
    for (int i = 0; i < 13; ++i) ref.softmax_inplace(S_ref.data() + i * 21, 21);
    ref.sgemm_nn(S_ref.data(), 21, Vm.data(), 32, O_ref.data(), 32, 13, 32, 21);

    std::vector<float> ln_in(384), ln_w(384), ln_ref(384);
    for (int i = 0; i < 384; ++i) {
        ln_in[i] = std::sin(static_cast<float>(i) * 0.13f) * 2.0f;
        ln_w[i]  = 0.7f + 0.3f * std::cos(static_cast<float>(i) * 0.05f);
    }
    ref.layernorm_rows(ln_in.data(), ln_w.data(), ln_ref.data(), 1, 384, 1e-5f);

    std::vector<float> sw_in(128), sw_ref(64);
    for (int i = 0; i < 128; ++i) sw_in[i] = (static_cast<float>(i) - 64.0f) * 0.12f;
    ref.swiglu_rows(sw_in.data(), sw_ref.data(), 1, 64);

    // Synthetic Q4_0 weights [N, K]
    std::vector<BlockQ4_0> q4(N * (K / 32));
    for (size_t b = 0; b < q4.size(); ++b) {
        q4[b].d = f32_to_fp16_bits(0.125f + 0.01f * static_cast<float>(b % 7));
        for (int j = 0; j < 16; ++j) q4[b].qs[j] = static_cast<uint8_t>(((b + j) & 0xF) | (((b * 3 + j) & 0xF) << 4));
    }
    std::vector<float> q4_ref(M * N, 0.0f);
    ref.gemm_q4_0_rows(A.data(), q4.data(), q4_ref.data(), M, N, K, 0, N, false);

    // Exact Q8_0 reference for A to verify quantized GEMM parity across SIMD tiers
    const int nb = K / 32;
    std::vector<int8_t> qa_ref(M * K);
    std::vector<float> sa_ref(M * nb);
    std::vector<int32_t> ca_ref(M * nb);
    std::vector<float> A_deq(M * K);
    for (int m = 0; m < M; ++m) {
        for (int b = 0; b < nb; ++b) {
            float amax = 0.0f;
            for (int i = 0; i < 32; ++i) amax = std::max(amax, std::fabs(A[m * K + b * 32 + i]));
            float sc = amax / 127.0f;
            float isc = amax > 0.0f ? 127.0f / amax : 0.0f;
            sa_ref[m * nb + b] = sc;
            int32_t sum = 0;
            for (int i = 0; i < 32; ++i) {
                int v = std::clamp(static_cast<int>(std::lrintf(A[m * K + b * 32 + i] * isc)), -127, 127);
                qa_ref[m * K + b * 32 + i] = static_cast<int8_t>(v);
                A_deq[m * K + b * 32 + i] = static_cast<float>(v) * sc;
                sum += v;
            }
            ca_ref[m * nb + b] = -8 * sum;
        }
    }
    std::vector<float> q8_q4_ref(M * N, 0.25f);
    ref.gemm_q4_0_rows(A_deq.data(), q4.data(), q8_q4_ref.data(), M, N, K, 0, N, true);

    const CpuIsaLevel tiers[] = {
        CpuIsaLevel::SSE42,
        CpuIsaLevel::AVX2,
        CpuIsaLevel::AVX2_VNNI,
        CpuIsaLevel::AVX512,
        CpuIsaLevel::AVX512_VNNI,
    };
    for (CpuIsaLevel lvl : tiers) {
        if (!host_supports(lvl)) continue;
        const auto & k = kernels_for_level(lvl);
        std::vector<float> B_p(N * K), C_p(M * N, 0.25f);
        pack_weight_matrix(W.data(), N, K, k.nr, B_p.data());
        k.sgemm_packed(A.data(), K, B_p.data(), C_p.data(), N, M, N, K, true);
        for (size_t i = 0; i < C_ref.size(); ++i) EXPECT_NEAR(C_p[i], C_ref[i], 1e-4);

        std::vector<float> S_p(13 * 21), O_p(13 * 32);
        k.sgemm_nt(Q.data(), 32, Km.data(), 32, S_p.data(), 21, 13, 21, 32, 0.1767767f);
        for (int i = 0; i < 13; ++i) k.softmax_inplace(S_p.data() + i * 21, 21);
        k.sgemm_nn(S_p.data(), 21, Vm.data(), 32, O_p.data(), 32, 13, 32, 21);
        for (size_t i = 0; i < O_ref.size(); ++i) EXPECT_NEAR(O_p[i], O_ref[i], 1e-4);

        std::vector<float> ln_p(384);
        k.layernorm_rows(ln_in.data(), ln_w.data(), ln_p.data(), 1, 384, 1e-5f);
        for (int i = 0; i < 384; ++i) EXPECT_NEAR(ln_p[i], ln_ref[i], 1e-4);

        std::vector<float> sw_p(64);
        k.swiglu_rows(sw_in.data(), sw_p.data(), 1, 64);
        for (int i = 0; i < 64; ++i) EXPECT_NEAR(sw_p[i], sw_ref[i], 1e-4);

        std::vector<float> q4_p(M * N, 0.0f);
        k.gemm_q4_0_rows(A.data(), q4.data(), q4_p.data(), M, N, K, 0, N, false);
        for (size_t i = 0; i < q4_ref.size(); ++i) EXPECT_NEAR(q4_p[i], q4_ref[i], 1e-4);

        if (k.gemm_q8_q4_packed != nullptr && k.quantize_a_q8_0 != nullptr) {
            std::vector<int8_t> qa(M * K);
            std::vector<float> sa(M * nb);
            std::vector<int32_t> ca(M * nb);
            k.quantize_a_q8_0(A.data(), K, M, K, qa.data(), sa.data(), ca.data());
            for (size_t i = 0; i < qa.size(); ++i) EXPECT_TRUE(std::abs(static_cast<int>(qa[i]) - static_cast<int>(qa_ref[i])) <= 1);
            std::vector<uint8_t> bp(N * K);
            std::vector<float> dp(N * nb);
            pack_q4_0_weights(q4.data(), N, K, k.q4_nr, bp.data(), dp.data());
            std::vector<float> C_q(M * N, 0.25f);
            k.gemm_q8_q4_packed(qa_ref.data(), sa_ref.data(), ca_ref.data(), bp.data(), dp.data(), C_q.data(), N, M, N, K, true);
            for (size_t i = 0; i < q8_q4_ref.size(); ++i) EXPECT_NEAR(C_q[i], q8_q4_ref[i], 1e-3);
        }
    }
}

void test_cuda_eligibility_and_gemm() {
    using namespace lore_embed;
    using namespace lore_embed::cuda;

    std::string reason;
    // Driver < 11.8 rejected
    EXPECT_TRUE(!evaluate_cuda_device_eligibility(11070, 8, 9, kMinFreeVramBytes, reason));
    EXPECT_TRUE(!reason.empty());
    // Compute capability < 7.5 rejected (Pascal 6.1, Volta 7.0)
    EXPECT_TRUE(!evaluate_cuda_device_eligibility(12000, 6, 1, kMinFreeVramBytes, reason));
    EXPECT_TRUE(!evaluate_cuda_device_eligibility(12000, 7, 0, kMinFreeVramBytes, reason));
    // Free VRAM < 512 MiB rejected
    EXPECT_TRUE(!evaluate_cuda_device_eligibility(11080, 7, 5, kMinFreeVramBytes - 1, reason));
    // Exact boundary accepted (11.8, sm_75, 512 MiB)
    EXPECT_TRUE(evaluate_cuda_device_eligibility(11080, 7, 5, kMinFreeVramBytes, reason));
    EXPECT_TRUE(reason.empty());
    // Modern Ada sm_89 accepted
    EXPECT_TRUE(evaluate_cuda_device_eligibility(12080, 8, 9, 6ull * 1024ull * 1024ull * 1024ull, reason));

    // When a supported NVIDIA GPU is present on the host, also verify embedded PTX loading
    // and Tensor Core FP16 GEMM accuracy across unaligned M and beta=0/1 residual adds.
    std::string err;
    const auto * api_ptr = CudaDriverApi::acquire(err);
    if (!api_ptr) {
        return; // Headless / non-NVIDIA host: eligibility tests above still ran.
    }
    const auto & api = *api_ptr;
    SelectedCudaDevice dev;
    if (!select_and_create_cuda_context(api, dev, err)) {
        return;
    }

    {
        ScopedCudaContext guard(api, dev.context);
        EXPECT_TRUE(guard.ok());
        if (guard.ok()) {
            CUmodule mod = nullptr;
            CUresult r = api.cuModuleLoadDataEx(&mod, kCudaKernelsPtx, 0, nullptr, nullptr);
            EXPECT_EQ(r, CUDA_SUCCESS);
            CUfunction gemm_fn = nullptr;
            if (r == CUDA_SUCCESS && mod != nullptr) {
                r = api.cuModuleGetFunction(&gemm_fn, mod, "gemm_f16_nt_tc");
                EXPECT_EQ(r, CUDA_SUCCESS);
            }

            if (r == CUDA_SUCCESS && mod != nullptr && gemm_fn != nullptr) {
                const uint32_t test_ms[] = {1u, 17u, 65u};
                const uint32_t N = 384u;
                const uint32_t K = 384u;
                for (uint32_t M : test_ms) {
                    std::vector<uint16_t> hA(M * K), hB(N * K), hC0(M * N), hC_out(M * N);
                    for (size_t i = 0; i < hA.size(); ++i) hA[i] = f32_to_fp16_bits(std::sin(static_cast<float>(i) * 0.031f) * 0.5f);
                    for (size_t i = 0; i < hB.size(); ++i) hB[i] = f32_to_fp16_bits(std::cos(static_cast<float>(i) * 0.017f) * 0.5f);
                    for (size_t i = 0; i < hC0.size(); ++i) hC0[i] = f32_to_fp16_bits(std::sin(static_cast<float>(i) * 0.07f) * 0.25f);

                    DeviceBuffer dA, dB, dC;
                    const bool alloc_ok = dA.alloc(api, hA.size() * 2, err) &&
                                          dB.alloc(api, hB.size() * 2, err) &&
                                          dC.alloc(api, hC0.size() * 2, err);
                    EXPECT_TRUE(alloc_ok);
                    if (!alloc_ok) break;
                    EXPECT_EQ(api.cuMemcpyHtoD(dA.ptr(), hA.data(), hA.size() * 2), CUDA_SUCCESS);
                    EXPECT_EQ(api.cuMemcpyHtoD(dB.ptr(), hB.data(), hB.size() * 2), CUDA_SUCCESS);

                    for (int add_c = 0; add_c <= 1; ++add_c) {
                        EXPECT_EQ(api.cuMemcpyHtoD(dC.ptr(), hC0.data(), hC0.size() * 2), CUDA_SUCCESS);
                        CUdeviceptr pA = dA.ptr(), pB = dB.ptr(), pC = dC.ptr();
                        uint32_t aM = M, aN = N, aK = K;
                        int aAdd = add_c;
                        void * params[7] = {&pA, &pB, &pC, &aM, &aN, &aK, &aAdd};
                        r = api.cuLaunchKernel(
                            gemm_fn,
                            (N + 63u) / 64u, (M + 63u) / 64u, 1u,
                            128u, 1u, 1u,
                            0u, nullptr, params, nullptr);
                        EXPECT_EQ(r, CUDA_SUCCESS);
                        if (r != CUDA_SUCCESS) break;
                        EXPECT_EQ(api.cuMemcpyDtoHAsync(hC_out.data(), dC.ptr(), hC_out.size() * 2, nullptr), CUDA_SUCCESS);
                        EXPECT_EQ(api.cuStreamSynchronize(nullptr), CUDA_SUCCESS);

                        double max_abs_err = 0.0;
                        for (uint32_t m = 0; m < M; ++m) {
                            for (uint32_t n = 0; n < N; ++n) {
                                double ref = add_c ? static_cast<double>(fp16_bits_to_f32(hC0[m * N + n])) : 0.0;
                                for (uint32_t k = 0; k < K; ++k) {
                                    ref += static_cast<double>(fp16_bits_to_f32(hA[m * K + k])) *
                                           static_cast<double>(fp16_bits_to_f32(hB[n * K + k]));
                                }
                                double got = static_cast<double>(fp16_bits_to_f32(hC_out[m * N + n]));
                                EXPECT_TRUE(std::isfinite(got));
                                max_abs_err = std::max(max_abs_err, std::fabs(got - ref));
                            }
                        }
                        EXPECT_TRUE(max_abs_err < 0.05);
                    }
                }
            }
            if (mod != nullptr) {
                api.cuModuleUnload(mod);
            }
        }
    }
    api.cuCtxDestroy(dev.context);
}
#endif

} // namespace

int main() {
    test_unicode_tables();
    test_varlen_swa_cls_pruning();
    test_cpu_math_kernels();
    test_query_pool_consecutive_dispatch();
    test_gguf_rejects_invalid_files();
#if (defined(__x86_64__) || defined(_M_X64)) && !defined(__APPLE__)
    test_x64_isa_parity();
    test_cuda_eligibility_and_gemm();
#endif
    if (g_failures > 0) {
        std::cerr << g_failures << " test assertion(s) failed\n";
        return 1;
    }
    std::cout << "PASS: lore_embed_tests\n";
    return 0;
}
