#include "../../core/backend.h"
#include "../cpu/kernels.h"
#include "../cpu/query_pool.h"
#include "dispatch.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <mutex>
#include <numeric>
#include <string>
#include <thread>
#include <vector>

namespace lore_embed {

namespace {

struct RerankLayerRaw {
    const GgufTensor * wq       = nullptr;
    const GgufTensor * wk       = nullptr;
    const GgufTensor * wv       = nullptr;
    const GgufTensor * wo       = nullptr;
    const GgufTensor * ffn_up   = nullptr;
    const GgufTensor * ffn_down = nullptr;

    std::vector<float> bq;
    std::vector<float> bk;
    std::vector<float> bv;
    std::vector<float> bo;
    std::vector<float> attn_norm_w;
    std::vector<float> attn_norm_b;
    std::vector<float> b_up;
    std::vector<float> b_down;
    std::vector<float> ffn_norm_w;
    std::vector<float> ffn_norm_b;
};

struct RerankPackedQ4Mat {
    std::vector<uint8_t> u;
    std::vector<float>   d;
};

struct RerankLayerPackedQ4 {
    RerankPackedQ4Mat wq;
    RerankPackedQ4Mat wk;
    RerankPackedQ4Mat wv;
    RerankPackedQ4Mat wo;
    RerankPackedQ4Mat ffn_up;
    RerankPackedQ4Mat ffn_down;
};

struct RerankLayerPackedF32 {
    std::vector<float> wq;
    std::vector<float> wk;
    std::vector<float> wv;
    std::vector<float> wo;
    std::vector<float> ffn_up;
    std::vector<float> ffn_down;
};

struct RerankWorkspace {
    static constexpr int ATTN_TILE = 64;
    std::vector<float>   x;
    std::vector<float>   q_proj, k_proj, v_proj;
    std::vector<float>   Q, K, V, attn_out, attn_concat;
    std::vector<float>   ffn_up;
    std::vector<float>   cls_hidden;
    std::vector<float>   scores, k_packed;
    std::vector<int8_t>  qa;
    std::vector<float>   sa;
    std::vector<int32_t> ca;

    void ensure(int max_n, int d_model, int n_heads, int head_dim, int d_ff, int nr) {
        const int max_n_pad = ((max_n + nr - 1) / nr) * nr;
        if (static_cast<int>(x.size()) >= max_n * d_model &&
            static_cast<int>(scores.size()) >= std::min(max_n, ATTN_TILE) * max_n_pad) {
            return;
        }
        x.resize(static_cast<size_t>(max_n) * d_model);
        q_proj.resize(static_cast<size_t>(max_n) * d_model);
        k_proj.resize(static_cast<size_t>(max_n) * d_model);
        v_proj.resize(static_cast<size_t>(max_n) * d_model);
        Q.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        K.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        V.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        attn_out.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        attn_concat.resize(static_cast<size_t>(max_n) * d_model);
        ffn_up.resize(static_cast<size_t>(max_n) * d_ff);
        cls_hidden.resize(static_cast<size_t>(d_model));
        scores.resize(static_cast<size_t>(std::min(max_n, ATTN_TILE)) * max_n_pad);
        k_packed.resize(static_cast<size_t>(max_n_pad) * head_dim);
        const int max_k = std::max(d_model, d_ff);
        qa.resize(static_cast<size_t>(max_n) * max_k);
        sa.resize(static_cast<size_t>(max_n) * (max_k / 32));
        ca.resize(static_cast<size_t>(max_n) * (max_k / 32));
    }
};

inline void add_bias_rows(float * dst, const float * bias, int rows, int cols) {
    for (int r = 0; r < rows; ++r) {
        float * row = dst + static_cast<size_t>(r) * cols;
        for (int c = 0; c < cols; ++c) row[c] += bias[c];
    }
}

inline void layernorm_bias_inplace(
    float * x,
    const float * w,
    const float * b,
    int n_rows,
    int dim,
    float eps) {
    for (int r = 0; r < n_rows; ++r) {
        float * xr = x + static_cast<size_t>(r) * dim;
        double sum = 0.0;
        for (int i = 0; i < dim; ++i) sum += xr[i];
        const float mean = static_cast<float>(sum / static_cast<double>(dim));
        double var = 0.0;
        for (int i = 0; i < dim; ++i) {
            const float d = xr[i] - mean;
            var += static_cast<double>(d) * static_cast<double>(d);
        }
        const float inv = 1.0f / std::sqrt(static_cast<float>(var / static_cast<double>(dim)) + eps);
        for (int i = 0; i < dim; ++i) {
            xr[i] = (xr[i] - mean) * inv * w[i] + b[i];
        }
    }
}

inline void gelu_inplace(float * x, size_t n) {
    constexpr float kInvSqrt2 = 0.7071067811865475244f;
    for (size_t i = 0; i < n; ++i) {
        const float v = x[i];
        x[i] = 0.5f * v * (1.0f + std::erff(v * kInvSqrt2));
    }
}

class RerankCpuX64Backend final : public RerankBackend {
public:
    RerankCpuX64Backend(const GgufModel & model, int32_t threads)
        : model_(model),
          hp_(model.hparams()),
          threads_(resolve_threads(threads)),
          kernels_(x64::select_x64_kernels()),
          pool_(threads_),
          thread_ws_(static_cast<size_t>(threads_)) {}

    bool init(std::string & err) {
        if (hp_.n_embd % static_cast<uint32_t>(kernels_.nr) != 0 ||
            hp_.n_ff % static_cast<uint32_t>(kernels_.nr) != 0) {
            err = "reranker dimensions are not a multiple of x64 kernel panel width";
            return false;
        }

        tok_embd_ = model_.find_tensor("token_embd.weight");
        pos_embd_ = model_.find_tensor("position_embd.weight");
        const auto * tok_types = model_.find_tensor("token_types.weight");
        const auto * tok_nw    = model_.find_tensor("token_embd_norm.weight");
        const auto * tok_nb    = model_.find_tensor("token_embd_norm.bias");
        cls_w_                 = model_.find_tensor("cls.weight");
        const auto * cls_b     = model_.find_tensor("cls.bias");
        const auto * cls_ow    = model_.find_tensor("cls.output.weight");
        const auto * cls_ob    = model_.find_tensor("cls.output.bias");
        if (!tok_embd_ || !pos_embd_ || !tok_types || !tok_nw || !tok_nb ||
            !cls_w_ || !cls_b || !cls_ow || !cls_ob) {
            err = "missing required BERT reranker tensors";
            return false;
        }

        std::vector<float> tt_full;
        if (!GgufModel::dequantize_to_f32(*tok_types, tt_full, err) || tt_full.size() < hp_.n_embd) {
            return false;
        }
        tok_type0_.assign(tt_full.begin(), tt_full.begin() + hp_.n_embd);

        if (!GgufModel::dequantize_to_f32(*tok_nw, tok_norm_w_, err) ||
            !GgufModel::dequantize_to_f32(*tok_nb, tok_norm_b_, err) ||
            !GgufModel::dequantize_to_f32(*cls_b, cls_b_, err) ||
            !GgufModel::dequantize_to_f32(*cls_ow, cls_out_w_, err) ||
            !GgufModel::dequantize_to_f32(*cls_ob, cls_out_b_, err)) {
            return false;
        }

        layers_raw_.resize(hp_.n_layers);
        all_q4_0_ = (cls_w_->type == GgmlType::Q4_0);
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            std::string pre = "blk." + std::to_string(l) + ".";
            auto & lr = layers_raw_[l];
            lr.wq       = model_.find_tensor(pre + "attn_q.weight");
            lr.wk       = model_.find_tensor(pre + "attn_k.weight");
            lr.wv       = model_.find_tensor(pre + "attn_v.weight");
            lr.wo       = model_.find_tensor(pre + "attn_output.weight");
            lr.ffn_up   = model_.find_tensor(pre + "ffn_up.weight");
            lr.ffn_down = model_.find_tensor(pre + "ffn_down.weight");
            if (!lr.wq || !lr.wk || !lr.wv || !lr.wo || !lr.ffn_up || !lr.ffn_down) {
                err = "missing reranker layer weights in " + pre;
                return false;
            }
            if (lr.wq->type != GgmlType::Q4_0 || lr.wk->type != GgmlType::Q4_0 ||
                lr.wv->type != GgmlType::Q4_0 || lr.wo->type != GgmlType::Q4_0 ||
                lr.ffn_up->type != GgmlType::Q4_0 || lr.ffn_down->type != GgmlType::Q4_0) {
                all_q4_0_ = false;
            }

            auto load_1d = [&](const std::string & suffix, std::vector<float> & dst) -> bool {
                const auto * t = model_.find_tensor(pre + suffix);
                if (!t) { err = "missing " + pre + suffix; return false; }
                return GgufModel::dequantize_to_f32(*t, dst, err);
            };
            if (!load_1d("attn_q.bias", lr.bq) ||
                !load_1d("attn_k.bias", lr.bk) ||
                !load_1d("attn_v.bias", lr.bv) ||
                !load_1d("attn_output.bias", lr.bo) ||
                !load_1d("attn_output_norm.weight", lr.attn_norm_w) ||
                !load_1d("attn_output_norm.bias", lr.attn_norm_b) ||
                !load_1d("ffn_up.bias", lr.b_up) ||
                !load_1d("ffn_down.bias", lr.b_down) ||
                !load_1d("layer_output_norm.weight", lr.ffn_norm_w) ||
                !load_1d("layer_output_norm.bias", lr.ffn_norm_b)) {
                return false;
            }
        }

        use_q8_q4_ = all_q4_0_ &&
                     kernels_.gemm_q8_q4_packed != nullptr &&
                     kernels_.quantize_a_q8_0 != nullptr &&
                     kernels_.q4_nr > 0 &&
                     (hp_.n_embd % static_cast<uint32_t>(kernels_.q4_nr) == 0) &&
                     (hp_.n_ff % static_cast<uint32_t>(kernels_.q4_nr) == 0) &&
                     (hp_.n_embd % 32 == 0) &&
                     (hp_.n_ff % 32 == 0);
        return true;
    }

    lore_embed_device device_type() const override { return LORE_EMBED_DEVICE_CPU; }
    const char *      device_name() const override { return "cpu"; }

    bool score_batch(
        const std::vector<std::vector<int32_t>> & tokenized_pairs,
        float *                                   out_scores,
        std::string &                             err) override {
        if (tokenized_pairs.empty()) return true;

        std::lock_guard<std::mutex> lk(exec_mu_);
        if (!ensure_packed_weights(err)) return false;

        const size_t n_pairs = tokenized_pairs.size();
        if (n_pairs == 1) {
            out_scores[0] = score_single_parallel(tokenized_pairs[0]);
            return true;
        }

        // LPT dynamic work stealing across pairs for high L2 locality and zero inter-layer sync.
        std::vector<uint32_t> order(n_pairs);
        std::iota(order.begin(), order.end(), 0);
        std::sort(order.begin(), order.end(), [&](uint32_t a, uint32_t b) {
            return tokenized_pairs[a].size() > tokenized_pairs[b].size();
        });

        std::atomic<size_t> cursor{0};
        pool_.begin_query();
        struct Guard {
            cpu::QueryPool & p;
            ~Guard() { p.end_query(); }
        } guard{pool_};

        pool_.parallel_for([&](int tid) {
            RerankWorkspace & ws = thread_ws_[static_cast<size_t>(tid)];
            while (true) {
                size_t idx = cursor.fetch_add(1, std::memory_order_relaxed);
                if (idx >= n_pairs) break;
                uint32_t pi = order[idx];
                out_scores[pi] = score_single_serial(tokenized_pairs[pi], ws);
            }
        });
        return true;
    }

private:
    static int resolve_threads(int32_t req) {
        if (req > 0) return std::min<int>(req, 64);
        unsigned int hc = std::thread::hardware_concurrency();
        return hc > 0 ? static_cast<int>(std::min<unsigned int>(hc, 16u)) : 4;
    }

    bool ensure_packed_weights(std::string & err) {
        std::lock_guard<std::mutex> lk(pack_mu_);
        if (packed_ready_) return true;

        const int d  = static_cast<int>(hp_.n_embd);
        const int ff = static_cast<int>(hp_.n_ff);

        if (use_q8_q4_) {
            const int q4_nr = kernels_.q4_nr;
            layers_q4_.resize(hp_.n_layers);
            auto pack_q4 = [&](const GgufTensor & t, int N, int K, RerankPackedQ4Mat & out) {
                out.u.resize(static_cast<size_t>(N) * K);
                out.d.resize(static_cast<size_t>(N) * (K / 32));
                const BlockQ4_0 * wb = reinterpret_cast<const BlockQ4_0 *>(t.data);
                x64::pack_q4_0_weights(wb, N, K, q4_nr, out.u.data(), out.d.data());
            };
            for (uint32_t l = 0; l < hp_.n_layers; ++l) {
                const auto & lr = layers_raw_[l];
                auto & lq = layers_q4_[l];
                pack_q4(*lr.wq,       d,  d,  lq.wq);
                pack_q4(*lr.wk,       d,  d,  lq.wk);
                pack_q4(*lr.wv,       d,  d,  lq.wv);
                pack_q4(*lr.wo,       d,  d,  lq.wo);
                pack_q4(*lr.ffn_up,   ff, d,  lq.ffn_up);
                pack_q4(*lr.ffn_down, d,  ff, lq.ffn_down);
            }
            pack_q4(*cls_w_, d, d, cls_w_q4_);
        } else {
            const int nr = kernels_.nr;
            layers_f32_.resize(hp_.n_layers);
            auto pack_f32 = [&](const GgufTensor & t, int N, int K, std::vector<float> & out) -> bool {
                std::vector<float> tmp;
                if (!GgufModel::dequantize_to_f32(t, tmp, err)) return false;
                out.resize(static_cast<size_t>(N) * K);
                x64::pack_weight_matrix(tmp.data(), N, K, nr, out.data());
                return true;
            };
            for (uint32_t l = 0; l < hp_.n_layers; ++l) {
                const auto & lr = layers_raw_[l];
                auto & lp = layers_f32_[l];
                if (!pack_f32(*lr.wq,       d,  d,  lp.wq) ||
                    !pack_f32(*lr.wk,       d,  d,  lp.wk) ||
                    !pack_f32(*lr.wv,       d,  d,  lp.wv) ||
                    !pack_f32(*lr.wo,       d,  d,  lp.wo) ||
                    !pack_f32(*lr.ffn_up,   ff, d,  lp.ffn_up) ||
                    !pack_f32(*lr.ffn_down, d,  ff, lp.ffn_down)) {
                    return false;
                }
            }
            if (!pack_f32(*cls_w_, d, d, cls_w_f32_)) return false;
        }
        packed_ready_ = true;
        return true;
    }

    void serial_linear(
        const float * A, int lda,
        const RerankPackedQ4Mat * w_q4,
        const std::vector<float> * w_f32,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual,
        RerankWorkspace & ws) const {
        if (use_q8_q4_) {
            kernels_.quantize_a_q8_0(A, lda, M, K, ws.qa.data(), ws.sa.data(), ws.ca.data());
            kernels_.gemm_q8_q4_packed(
                ws.qa.data(), ws.sa.data(), ws.ca.data(),
                w_q4->u.data(), w_q4->d.data(),
                C, ldc, M, N, K, add_residual);
        } else {
            kernels_.sgemm_packed(A, lda, w_f32->data(), C, ldc, M, N, K, add_residual);
        }
    }

    void parallel_linear(
        const float * A, int lda,
        const RerankPackedQ4Mat * w_q4,
        const std::vector<float> * w_f32,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual,
        RerankWorkspace & ws) const {
        const int nt = pool_.num_threads();
        if (use_q8_q4_) {
            kernels_.quantize_a_q8_0(A, lda, M, K, ws.qa.data(), ws.sa.data(), ws.ca.data());
            const int nr = kernels_.q4_nr;
            const int total_panels = N / nr;
            const int nb_k = K / 32;
            if (nt <= 1 || total_panels < 2) {
                kernels_.gemm_q8_q4_packed(
                    ws.qa.data(), ws.sa.data(), ws.ca.data(),
                    w_q4->u.data(), w_q4->d.data(),
                    C, ldc, M, N, K, add_residual);
                return;
            }
            pool_.parallel_for([&](int tid) {
                int p0 = (total_panels * tid) / nt;
                int p1 = (total_panels * (tid + 1)) / nt;
                if (p0 >= p1) return;
                int j0 = p0 * nr;
                int n_cols = (p1 - p0) * nr;
                kernels_.gemm_q8_q4_packed(
                    ws.qa.data(), ws.sa.data(), ws.ca.data(),
                    w_q4->u.data() + static_cast<size_t>(j0) * K,
                    w_q4->d.data() + static_cast<size_t>(j0) * nb_k,
                    C + j0, ldc, M, n_cols, K, add_residual);
            });
            return;
        }
        const int nr = kernels_.nr;
        const int total_panels = N / nr;
        if (nt <= 1 || total_panels < 2) {
            kernels_.sgemm_packed(A, lda, w_f32->data(), C, ldc, M, N, K, add_residual);
            return;
        }
        pool_.parallel_for([&](int tid) {
            int p0 = (total_panels * tid) / nt;
            int p1 = (total_panels * (tid + 1)) / nt;
            if (p0 >= p1) return;
            int j0 = p0 * nr;
            int nb = (p1 - p0) * nr;
            kernels_.sgemm_packed(
                A, lda,
                w_f32->data() + static_cast<size_t>(j0) * K,
                C + j0, ldc, M, nb, K, add_residual);
        });
    }

    void compute_attention_head(
        int h,
        const RerankWorkspace & ws,
        float * attn_out,
        float * scores_buf,
        float * k_packed_buf,
        int n_q, int n_kv, int head_dim,
        float scale) const {
        constexpr int TILE = RerankWorkspace::ATTN_TILE;
        const int nr = kernels_.nr;
        const float * Qh = ws.Q.data() + static_cast<size_t>(h) * n_q * head_dim;
        const float * Kh = ws.K.data() + static_cast<size_t>(h) * n_kv * head_dim;
        const float * Vh = ws.V.data() + static_cast<size_t>(h) * n_kv * head_dim;
        float * Oh       = attn_out + static_cast<size_t>(h) * n_q * head_dim;

        const bool use_packed_k = (head_dim <= 64) && (n_kv >= nr);
        if (use_packed_k) {
            x64::pack_k_padded(Kh, n_kv, head_dim, nr, k_packed_buf);
            alignas(64) float q_scaled[TILE * 64];
            const int n_kv_pad = ((n_kv + nr - 1) / nr) * nr;
            for (int q0 = 0; q0 < n_q; q0 += TILE) {
                const int qb = std::min(TILE, n_q - q0);
                const float * qsrc = Qh + static_cast<size_t>(q0) * head_dim;
                const int n_el = qb * head_dim;
                for (int i = 0; i < n_el; ++i) q_scaled[i] = qsrc[i] * scale;

                kernels_.sgemm_packed(
                    q_scaled, head_dim,
                    k_packed_buf,
                    scores_buf, n_kv_pad,
                    qb, n_kv_pad, head_dim, false);
                for (int i = 0; i < qb; ++i) {
                    kernels_.softmax_inplace(scores_buf + static_cast<size_t>(i) * n_kv_pad, n_kv);
                }
                kernels_.sgemm_nn(
                    scores_buf, n_kv_pad,
                    Vh, head_dim,
                    Oh + static_cast<size_t>(q0) * head_dim, head_dim,
                    qb, head_dim, n_kv);
            }
            return;
        }

        for (int q0 = 0; q0 < n_q; q0 += TILE) {
            const int qb = std::min(TILE, n_q - q0);
            kernels_.sgemm_nt(
                Qh + static_cast<size_t>(q0) * head_dim, head_dim,
                Kh, head_dim,
                scores_buf, n_kv,
                qb, n_kv, head_dim, scale);
            for (int i = 0; i < qb; ++i) {
                kernels_.softmax_inplace(scores_buf + static_cast<size_t>(i) * n_kv, n_kv);
            }
            kernels_.sgemm_nn(
                scores_buf, n_kv,
                Vh, head_dim,
                Oh + static_cast<size_t>(q0) * head_dim, head_dim,
                qb, head_dim, n_kv);
        }
    }

    void init_embeddings(const std::vector<int32_t> & tokens, RerankWorkspace & ws) const {
        const int N = static_cast<int>(tokens.size());
        const int d_model = static_cast<int>(hp_.n_embd);
        std::vector<float> pos_row(static_cast<size_t>(d_model));
        for (int t = 0; t < N; ++t) {
            float * dst = ws.x.data() + static_cast<size_t>(t) * d_model;
            const size_t tid = static_cast<size_t>(
                std::clamp<int32_t>(tokens[static_cast<size_t>(t)], 0, static_cast<int32_t>(hp_.n_vocab) - 1));
            GgufModel::dequantize_row_f32(*tok_embd_, tid, dst);
            const size_t pid = std::min<size_t>(static_cast<size_t>(t), static_cast<size_t>(hp_.context_length) - 1);
            GgufModel::dequantize_row_f32(*pos_embd_, pid, pos_row.data());
            for (int c = 0; c < d_model; ++c) {
                dst[c] += pos_row[static_cast<size_t>(c)] + tok_type0_[static_cast<size_t>(c)];
            }
        }
        layernorm_bias_inplace(ws.x.data(), tok_norm_w_.data(), tok_norm_b_.data(), N, d_model, hp_.norm_eps);
    }

    static void split_heads(const float * src, float * dst, int n_tok, int n_heads, int head_dim) {
        const int d_model = n_heads * head_dim;
        for (int t = 0; t < n_tok; ++t) {
            const float * srow = src + static_cast<size_t>(t) * d_model;
            for (int h = 0; h < n_heads; ++h) {
                std::memcpy(
                    dst + (static_cast<size_t>(h) * n_tok + t) * head_dim,
                    srow + h * head_dim,
                    static_cast<size_t>(head_dim) * sizeof(float));
            }
        }
    }

    static void concat_heads(const float * src, float * dst, int n_tok, int n_heads, int head_dim) {
        const int d_model = n_heads * head_dim;
        for (int t = 0; t < n_tok; ++t) {
            float * drow = dst + static_cast<size_t>(t) * d_model;
            for (int h = 0; h < n_heads; ++h) {
                std::memcpy(
                    drow + h * head_dim,
                    src + (static_cast<size_t>(h) * n_tok + t) * head_dim,
                    static_cast<size_t>(head_dim) * sizeof(float));
            }
        }
    }

    float compute_cls_logit(RerankWorkspace & ws) const {
        const int d_model = static_cast<int>(hp_.n_embd);
        serial_linear(
            ws.x.data(), d_model,
            use_q8_q4_ ? &cls_w_q4_ : nullptr,
            use_q8_q4_ ? nullptr : &cls_w_f32_,
            ws.cls_hidden.data(), d_model,
            1, d_model, d_model, false, ws);
        double logit = static_cast<double>(cls_out_b_[0]);
        for (int i = 0; i < d_model; ++i) {
            const float h = std::tanh(ws.cls_hidden[static_cast<size_t>(i)] + cls_b_[static_cast<size_t>(i)]);
            logit += static_cast<double>(h) * static_cast<double>(cls_out_w_[static_cast<size_t>(i)]);
        }
        return static_cast<float>(logit);
    }

    float score_single_serial(const std::vector<int32_t> & tokens, RerankWorkspace & ws) const {
        const int N        = static_cast<int>(tokens.size());
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int d_ff     = static_cast<int>(hp_.n_ff);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        ws.ensure(N, d_model, n_heads, head_dim, d_ff, kernels_.nr);
        init_embeddings(tokens, ws);

        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            const auto * lq = use_q8_q4_ ? &layers_q4_[l] : nullptr;
            const auto * lp = use_q8_q4_ ? nullptr : &layers_f32_[l];
            // Last layer only feeds CLS token 0 into classification head.
            const int n_q = (l == hp_.n_layers - 1) ? 1 : N;

            serial_linear(ws.x.data(), d_model, lq ? &lq->wq : nullptr, lp ? &lp->wq : nullptr,
                          ws.q_proj.data(), d_model, n_q, d_model, d_model, false, ws);
            add_bias_rows(ws.q_proj.data(), lr.bq.data(), n_q, d_model);

            serial_linear(ws.x.data(), d_model, lq ? &lq->wk : nullptr, lp ? &lp->wk : nullptr,
                          ws.k_proj.data(), d_model, N, d_model, d_model, false, ws);
            add_bias_rows(ws.k_proj.data(), lr.bk.data(), N, d_model);

            serial_linear(ws.x.data(), d_model, lq ? &lq->wv : nullptr, lp ? &lp->wv : nullptr,
                          ws.v_proj.data(), d_model, N, d_model, d_model, false, ws);
            add_bias_rows(ws.v_proj.data(), lr.bv.data(), N, d_model);

            split_heads(ws.q_proj.data(), ws.Q.data(), n_q, n_heads, head_dim);
            split_heads(ws.k_proj.data(), ws.K.data(), N,   n_heads, head_dim);
            split_heads(ws.v_proj.data(), ws.V.data(), N,   n_heads, head_dim);

            for (int h = 0; h < n_heads; ++h) {
                compute_attention_head(h, ws, ws.attn_out.data(), ws.scores.data(), ws.k_packed.data(),
                                       n_q, N, head_dim, scale);
            }
            concat_heads(ws.attn_out.data(), ws.attn_concat.data(), n_q, n_heads, head_dim);

            serial_linear(ws.attn_concat.data(), d_model, lq ? &lq->wo : nullptr, lp ? &lp->wo : nullptr,
                          ws.x.data(), d_model, n_q, d_model, d_model, true, ws);
            add_bias_rows(ws.x.data(), lr.bo.data(), n_q, d_model);
            layernorm_bias_inplace(ws.x.data(), lr.attn_norm_w.data(), lr.attn_norm_b.data(), n_q, d_model, hp_.norm_eps);

            serial_linear(ws.x.data(), d_model, lq ? &lq->ffn_up : nullptr, lp ? &lp->ffn_up : nullptr,
                          ws.ffn_up.data(), d_ff, n_q, d_ff, d_model, false, ws);
            add_bias_rows(ws.ffn_up.data(), lr.b_up.data(), n_q, d_ff);
            gelu_inplace(ws.ffn_up.data(), static_cast<size_t>(n_q) * d_ff);

            serial_linear(ws.ffn_up.data(), d_ff, lq ? &lq->ffn_down : nullptr, lp ? &lp->ffn_down : nullptr,
                          ws.x.data(), d_model, n_q, d_model, d_ff, true, ws);
            add_bias_rows(ws.x.data(), lr.b_down.data(), n_q, d_model);
            layernorm_bias_inplace(ws.x.data(), lr.ffn_norm_w.data(), lr.ffn_norm_b.data(), n_q, d_model, hp_.norm_eps);
        }

        return compute_cls_logit(ws);
    }

    float score_single_parallel(const std::vector<int32_t> & tokens) const {
        pool_.begin_query();
        struct Guard {
            cpu::QueryPool & p;
            ~Guard() { p.end_query(); }
        } guard{pool_};

        const int N        = static_cast<int>(tokens.size());
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int d_ff     = static_cast<int>(hp_.n_ff);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        RerankWorkspace & ws = thread_ws_[0];
        ws.ensure(N, d_model, n_heads, head_dim, d_ff, kernels_.nr);
        init_embeddings(tokens, ws);

        const int nt = pool_.num_threads();
        const int n_kv_pad = ((N + kernels_.nr - 1) / kernels_.nr) * kernels_.nr;

        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            const auto * lq = use_q8_q4_ ? &layers_q4_[l] : nullptr;
            const auto * lp = use_q8_q4_ ? nullptr : &layers_f32_[l];
            const int n_q = (l == hp_.n_layers - 1) ? 1 : N;

            parallel_linear(ws.x.data(), d_model, lq ? &lq->wq : nullptr, lp ? &lp->wq : nullptr,
                            ws.q_proj.data(), d_model, n_q, d_model, d_model, false, ws);
            add_bias_rows(ws.q_proj.data(), lr.bq.data(), n_q, d_model);

            parallel_linear(ws.x.data(), d_model, lq ? &lq->wk : nullptr, lp ? &lp->wk : nullptr,
                            ws.k_proj.data(), d_model, N, d_model, d_model, false, ws);
            add_bias_rows(ws.k_proj.data(), lr.bk.data(), N, d_model);

            parallel_linear(ws.x.data(), d_model, lq ? &lq->wv : nullptr, lp ? &lp->wv : nullptr,
                            ws.v_proj.data(), d_model, N, d_model, d_model, false, ws);
            add_bias_rows(ws.v_proj.data(), lr.bv.data(), N, d_model);

            split_heads(ws.q_proj.data(), ws.Q.data(), n_q, n_heads, head_dim);
            split_heads(ws.k_proj.data(), ws.K.data(), N,   n_heads, head_dim);
            split_heads(ws.v_proj.data(), ws.V.data(), N,   n_heads, head_dim);

            pool_.parallel_for([&](int tid) {
                std::vector<float> local_scores(
                    static_cast<size_t>(std::min(n_q, RerankWorkspace::ATTN_TILE)) * n_kv_pad);
                std::vector<float> local_kp(static_cast<size_t>(n_kv_pad) * head_dim);
                int h0 = (n_heads * tid) / nt;
                int h1 = (n_heads * (tid + 1)) / nt;
                for (int h = h0; h < h1; ++h) {
                    compute_attention_head(h, ws, ws.attn_out.data(), local_scores.data(), local_kp.data(),
                                           n_q, N, head_dim, scale);
                }
            });
            concat_heads(ws.attn_out.data(), ws.attn_concat.data(), n_q, n_heads, head_dim);

            parallel_linear(ws.attn_concat.data(), d_model, lq ? &lq->wo : nullptr, lp ? &lp->wo : nullptr,
                            ws.x.data(), d_model, n_q, d_model, d_model, true, ws);
            add_bias_rows(ws.x.data(), lr.bo.data(), n_q, d_model);
            layernorm_bias_inplace(ws.x.data(), lr.attn_norm_w.data(), lr.attn_norm_b.data(), n_q, d_model, hp_.norm_eps);

            parallel_linear(ws.x.data(), d_model, lq ? &lq->ffn_up : nullptr, lp ? &lp->ffn_up : nullptr,
                            ws.ffn_up.data(), d_ff, n_q, d_ff, d_model, false, ws);
            add_bias_rows(ws.ffn_up.data(), lr.b_up.data(), n_q, d_ff);
            gelu_inplace(ws.ffn_up.data(), static_cast<size_t>(n_q) * d_ff);

            parallel_linear(ws.ffn_up.data(), d_ff, lq ? &lq->ffn_down : nullptr, lp ? &lp->ffn_down : nullptr,
                            ws.x.data(), d_model, n_q, d_model, d_ff, true, ws);
            add_bias_rows(ws.x.data(), lr.b_down.data(), n_q, d_model);
            layernorm_bias_inplace(ws.x.data(), lr.ffn_norm_w.data(), lr.ffn_norm_b.data(), n_q, d_model, hp_.norm_eps);
        }

        return compute_cls_logit(ws);
    }

    const GgufModel &           model_;
    ModernBertHParams           hp_;
    int                         threads_;
    const x64::CpuX64Kernels &  kernels_;
    bool                        all_q4_0_ = false;
    bool                        use_q8_q4_ = false;
    const GgufTensor *          tok_embd_ = nullptr;
    const GgufTensor *          pos_embd_ = nullptr;
    const GgufTensor *          cls_w_    = nullptr;
    std::vector<float>          tok_type0_;
    std::vector<float>          tok_norm_w_;
    std::vector<float>          tok_norm_b_;
    std::vector<float>          cls_b_;
    std::vector<float>          cls_out_w_;
    std::vector<float>          cls_out_b_;
    std::vector<RerankLayerRaw> layers_raw_;

    mutable std::mutex                pack_mu_;
    bool                              packed_ready_ = false;
    std::vector<RerankLayerPackedQ4>  layers_q4_;
    RerankPackedQ4Mat                 cls_w_q4_;
    std::vector<RerankLayerPackedF32> layers_f32_;
    std::vector<float>                cls_w_f32_;

    mutable std::mutex                   exec_mu_;
    mutable cpu::QueryPool               pool_;
    mutable std::vector<RerankWorkspace> thread_ws_;
};

} // namespace

std::unique_ptr<RerankBackend> create_rerank_cpu_x64_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err) {
    auto b = std::make_unique<RerankCpuX64Backend>(model, threads);
    if (!b->init(err)) return nullptr;
    return b;
}

} // namespace lore_embed
