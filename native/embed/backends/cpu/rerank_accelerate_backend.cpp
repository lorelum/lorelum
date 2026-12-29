#include "../../core/backend.h"
#include "kernels.h"

#if defined(__APPLE__)
#define ACCELERATE_NEW_LAPACK
#include <Accelerate/Accelerate.h>
#include <dispatch/dispatch.h>
#endif

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <mutex>
#include <numeric>
#include <string>
#include <vector>

namespace lore_embed {

namespace {

struct AccelRerankLayerRaw {
    const GgufTensor * wq       = nullptr;
    const GgufTensor * wk       = nullptr;
    const GgufTensor * wv       = nullptr;
    const GgufTensor * wo       = nullptr;
    const GgufTensor * ffn_up   = nullptr;
    const GgufTensor * ffn_down = nullptr;

    std::vector<float> bq, bk, bv, bo;
    std::vector<float> attn_norm_w, attn_norm_b;
    std::vector<float> b_up, b_down;
    std::vector<float> ffn_norm_w, ffn_norm_b;
};

struct AccelRerankLayerF32 {
    std::vector<float> wq, wk, wv, wo, ffn_up, ffn_down;
};

struct AccelRerankWorkspace {
    static constexpr int ATTN_TILE = 64;
    std::vector<float> x, q_proj, k_proj, v_proj, Q, K, V, attn_out, attn_concat, ffn_up, cls_hidden, scores;

    void ensure(int max_n, int d_model, int n_heads, int head_dim, int d_ff) {
        if (static_cast<int>(x.size()) >= max_n * d_model) return;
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
        scores.resize(static_cast<size_t>(std::min(max_n, ATTN_TILE)) * max_n);
    }
};

inline void add_bias_rows(float * dst, const float * bias, int rows, int cols) {
    for (int r = 0; r < rows; ++r) {
        float * row = dst + static_cast<size_t>(r) * cols;
        for (int c = 0; c < cols; ++c) row[c] += bias[c];
    }
}

inline void layernorm_bias_inplace(float * x, const float * w, const float * b, int n_rows, int dim, float eps) {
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
        for (int i = 0; i < dim; ++i) xr[i] = (xr[i] - mean) * inv * w[i] + b[i];
    }
}

inline void gelu_inplace(float * x, size_t n) {
    constexpr float kInvSqrt2 = 0.7071067811865475244f;
    for (size_t i = 0; i < n; ++i) {
        const float v = x[i];
        x[i] = 0.5f * v * (1.0f + std::erff(v * kInvSqrt2));
    }
}

class RerankCpuAccelerateBackend final : public RerankBackend {
public:
    RerankCpuAccelerateBackend(const GgufModel & model, int32_t threads)
        : model_(model), hp_(model.hparams()), threads_(threads > 0 ? threads : 4) {}

    bool init(std::string & err) {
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
        if (!GgufModel::dequantize_to_f32(*tok_types, tt_full, err) || tt_full.size() < hp_.n_embd) return false;
        tok_type0_.assign(tt_full.begin(), tt_full.begin() + hp_.n_embd);

        if (!GgufModel::dequantize_to_f32(*tok_nw, tok_norm_w_, err) ||
            !GgufModel::dequantize_to_f32(*tok_nb, tok_norm_b_, err) ||
            !GgufModel::dequantize_to_f32(*cls_b, cls_b_, err) ||
            !GgufModel::dequantize_to_f32(*cls_ow, cls_out_w_, err) ||
            !GgufModel::dequantize_to_f32(*cls_ob, cls_out_b_, err)) {
            return false;
        }

        layers_raw_.resize(hp_.n_layers);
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
        if (!ensure_f32_weights(err)) return false;

        const size_t n_pairs = tokenized_pairs.size();
#if defined(__APPLE__)
        if (n_pairs > 1) {
            std::vector<size_t> order(n_pairs);
            std::iota(order.begin(), order.end(), 0);
            std::sort(order.begin(), order.end(), [&](size_t a, size_t b) {
                return tokenized_pairs[a].size() > tokenized_pairs[b].size();
            });
            const size_t workers = std::min<size_t>(n_pairs, static_cast<size_t>(std::max(1, threads_)));
            std::atomic<size_t> cursor{0};
            std::atomic<size_t> * cursor_ptr = &cursor;
            const auto * pairs_ptr = &tokenized_pairs;
            const auto * order_ptr = &order;
            dispatch_apply(workers, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t) {
                AccelRerankWorkspace ws;
                while (true) {
                    size_t idx = cursor_ptr->fetch_add(1, std::memory_order_relaxed);
                    if (idx >= n_pairs) break;
                    size_t pi = (*order_ptr)[idx];
                    out_scores[pi] = score_single((*pairs_ptr)[pi], ws);
                }
            });
            return true;
        }
#endif
        AccelRerankWorkspace ws;
        for (size_t i = 0; i < n_pairs; ++i) {
            out_scores[i] = score_single(tokenized_pairs[i], ws);
        }
        return true;
    }

private:
    bool ensure_f32_weights(std::string & err) {
        if (f32_ready_) return true;
        layers_f32_.resize(hp_.n_layers);
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            auto & lf = layers_f32_[l];
            if (!GgufModel::dequantize_to_f32(*lr.wq, lf.wq, err) ||
                !GgufModel::dequantize_to_f32(*lr.wk, lf.wk, err) ||
                !GgufModel::dequantize_to_f32(*lr.wv, lf.wv, err) ||
                !GgufModel::dequantize_to_f32(*lr.wo, lf.wo, err) ||
                !GgufModel::dequantize_to_f32(*lr.ffn_up, lf.ffn_up, err) ||
                !GgufModel::dequantize_to_f32(*lr.ffn_down, lf.ffn_down, err)) {
                return false;
            }
        }
        if (!GgufModel::dequantize_to_f32(*cls_w_, cls_w_f32_, err)) return false;
        f32_ready_ = true;
        return true;
    }

    static void gemm_nt(const float * A, const float * B, float * C, int M, int N, int K, float beta) {
#if defined(__APPLE__)
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, M, N, K, 1.0f, A, K, B, K, beta, C, N);
#else
        for (int m = 0; m < M; ++m) {
            for (int n = 0; n < N; ++n) {
                float acc = (beta == 0.0f) ? 0.0f : C[m * N + n] * beta;
                const float * a = A + static_cast<size_t>(m) * K;
                const float * b = B + static_cast<size_t>(n) * K;
                for (int k = 0; k < K; ++k) acc += a[k] * b[k];
                C[m * N + n] = acc;
            }
        }
#endif
    }

    float score_single(const std::vector<int32_t> & tokens, AccelRerankWorkspace & ws) const {
        const int N        = static_cast<int>(tokens.size());
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int d_ff     = static_cast<int>(hp_.n_ff);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        ws.ensure(N, d_model, n_heads, head_dim, d_ff);
        std::vector<float> pos_row(static_cast<size_t>(d_model));
        for (int t = 0; t < N; ++t) {
            float * dst = ws.x.data() + static_cast<size_t>(t) * d_model;
            const size_t tid = static_cast<size_t>(
                std::clamp<int32_t>(tokens[static_cast<size_t>(t)], 0, static_cast<int32_t>(hp_.n_vocab) - 1));
            GgufModel::dequantize_row_f32(*tok_embd_, tid, dst);
            const size_t pid = std::min<size_t>(static_cast<size_t>(t), static_cast<size_t>(hp_.context_length) - 1);
            GgufModel::dequantize_row_f32(*pos_embd_, pid, pos_row.data());
            for (int c = 0; c < d_model; ++c) dst[c] += pos_row[static_cast<size_t>(c)] + tok_type0_[static_cast<size_t>(c)];
        }
        layernorm_bias_inplace(ws.x.data(), tok_norm_w_.data(), tok_norm_b_.data(), N, d_model, hp_.norm_eps);

        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            const auto & lf = layers_f32_[l];
            const int n_q = (l == hp_.n_layers - 1) ? 1 : N;

            gemm_nt(ws.x.data(), lf.wq.data(), ws.q_proj.data(), n_q, d_model, d_model, 0.0f);
            add_bias_rows(ws.q_proj.data(), lr.bq.data(), n_q, d_model);
            gemm_nt(ws.x.data(), lf.wk.data(), ws.k_proj.data(), N, d_model, d_model, 0.0f);
            add_bias_rows(ws.k_proj.data(), lr.bk.data(), N, d_model);
            gemm_nt(ws.x.data(), lf.wv.data(), ws.v_proj.data(), N, d_model, d_model, 0.0f);
            add_bias_rows(ws.v_proj.data(), lr.bv.data(), N, d_model);

            for (int t = 0; t < n_q; ++t)
                for (int h = 0; h < n_heads; ++h)
                    std::memcpy(ws.Q.data() + (static_cast<size_t>(h) * n_q + t) * head_dim,
                                ws.q_proj.data() + static_cast<size_t>(t) * d_model + h * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
            for (int t = 0; t < N; ++t)
                for (int h = 0; h < n_heads; ++h) {
                    std::memcpy(ws.K.data() + (static_cast<size_t>(h) * N + t) * head_dim,
                                ws.k_proj.data() + static_cast<size_t>(t) * d_model + h * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
                    std::memcpy(ws.V.data() + (static_cast<size_t>(h) * N + t) * head_dim,
                                ws.v_proj.data() + static_cast<size_t>(t) * d_model + h * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
                }

            constexpr int TILE = AccelRerankWorkspace::ATTN_TILE;
            for (int h = 0; h < n_heads; ++h) {
                const float * Qh = ws.Q.data() + static_cast<size_t>(h) * n_q * head_dim;
                const float * Kh = ws.K.data() + static_cast<size_t>(h) * N * head_dim;
                const float * Vh = ws.V.data() + static_cast<size_t>(h) * N * head_dim;
                float * Oh       = ws.attn_out.data() + static_cast<size_t>(h) * n_q * head_dim;
                for (int q0 = 0; q0 < n_q; q0 += TILE) {
                    int qb = std::min(TILE, n_q - q0);
#if defined(__APPLE__)
                    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, qb, N, head_dim,
                                scale, Qh + static_cast<size_t>(q0) * head_dim, head_dim, Kh, head_dim,
                                0.0f, ws.scores.data(), N);
                    for (int i = 0; i < qb; ++i) cpu::softmax_inplace(ws.scores.data() + static_cast<size_t>(i) * N, N);
                    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, qb, head_dim, N,
                                1.0f, ws.scores.data(), N, Vh, head_dim,
                                0.0f, Oh + static_cast<size_t>(q0) * head_dim, head_dim);
#else
                    (void)Qh; (void)Kh; (void)Vh; (void)Oh; (void)qb; (void)scale;
#endif
                }
            }

            for (int t = 0; t < n_q; ++t)
                for (int h = 0; h < n_heads; ++h)
                    std::memcpy(ws.attn_concat.data() + static_cast<size_t>(t) * d_model + h * head_dim,
                                ws.attn_out.data() + (static_cast<size_t>(h) * n_q + t) * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));

            gemm_nt(ws.attn_concat.data(), lf.wo.data(), ws.x.data(), n_q, d_model, d_model, 1.0f);
            add_bias_rows(ws.x.data(), lr.bo.data(), n_q, d_model);
            layernorm_bias_inplace(ws.x.data(), lr.attn_norm_w.data(), lr.attn_norm_b.data(), n_q, d_model, hp_.norm_eps);

            gemm_nt(ws.x.data(), lf.ffn_up.data(), ws.ffn_up.data(), n_q, d_ff, d_model, 0.0f);
            add_bias_rows(ws.ffn_up.data(), lr.b_up.data(), n_q, d_ff);
            gelu_inplace(ws.ffn_up.data(), static_cast<size_t>(n_q) * d_ff);

            gemm_nt(ws.ffn_up.data(), lf.ffn_down.data(), ws.x.data(), n_q, d_model, d_ff, 1.0f);
            add_bias_rows(ws.x.data(), lr.b_down.data(), n_q, d_model);
            layernorm_bias_inplace(ws.x.data(), lr.ffn_norm_w.data(), lr.ffn_norm_b.data(), n_q, d_model, hp_.norm_eps);
        }

        gemm_nt(ws.x.data(), cls_w_f32_.data(), ws.cls_hidden.data(), 1, d_model, d_model, 0.0f);
        double logit = static_cast<double>(cls_out_b_[0]);
        for (int i = 0; i < d_model; ++i) {
            const float h = std::tanh(ws.cls_hidden[static_cast<size_t>(i)] + cls_b_[static_cast<size_t>(i)]);
            logit += static_cast<double>(h) * static_cast<double>(cls_out_w_[static_cast<size_t>(i)]);
        }
        return static_cast<float>(logit);
    }

    const GgufModel &               model_;
    ModernBertHParams               hp_;
    int                             threads_;
    const GgufTensor *              tok_embd_ = nullptr;
    const GgufTensor *              pos_embd_ = nullptr;
    const GgufTensor *              cls_w_    = nullptr;
    std::vector<float>              tok_type0_;
    std::vector<float>              tok_norm_w_, tok_norm_b_;
    std::vector<float>              cls_b_, cls_out_w_, cls_out_b_;
    std::vector<AccelRerankLayerRaw> layers_raw_;
    bool                             f32_ready_ = false;
    std::vector<AccelRerankLayerF32> layers_f32_;
    std::vector<float>               cls_w_f32_;
    mutable std::mutex               exec_mu_;
};

} // namespace

std::unique_ptr<RerankBackend> create_rerank_cpu_accelerate_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err) {
    auto b = std::make_unique<RerankCpuAccelerateBackend>(model, threads);
    if (!b->init(err)) return nullptr;
    return b;
}

} // namespace lore_embed
