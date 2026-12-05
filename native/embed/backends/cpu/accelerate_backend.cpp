#include "../../core/backend.h"
#include "kernels.h"
#include "query_pool.h"
#include "rope.h"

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

struct LayerRaw {
    const GgufTensor * wqkv     = nullptr;
    const GgufTensor * wo       = nullptr;
    const GgufTensor * ffn_up   = nullptr;
    const GgufTensor * ffn_down = nullptr;
    std::vector<float> attn_norm;
    std::vector<float> ffn_norm;
};

struct LayerF32 {
    std::vector<float> wqkv;
    std::vector<float> wo;
    std::vector<float> ffn_up;
    std::vector<float> ffn_down;
};

struct CpuWorkspace {
    static constexpr int ATTN_TILE = 64;
    std::vector<float> x, norm_buf, qkv, Q, K, V, attn_out, attn_concat, ffn_up, ffn_act, scores;

    void ensure(int max_n, int d_model, int n_heads, int head_dim, int d_ff) {
        if (static_cast<int>(x.size()) >= max_n * d_model) return;
        x.resize(static_cast<size_t>(max_n) * d_model);
        norm_buf.resize(static_cast<size_t>(max_n) * d_model);
        qkv.resize(static_cast<size_t>(max_n) * 3 * d_model);
        Q.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        K.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        V.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        attn_out.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        attn_concat.resize(static_cast<size_t>(max_n) * d_model);
        ffn_up.resize(static_cast<size_t>(max_n) * 2 * d_ff);
        ffn_act.resize(static_cast<size_t>(max_n) * d_ff);
        scores.resize(static_cast<size_t>(std::min(max_n, ATTN_TILE)) * max_n);
    }
};

void compute_layer_cone(uint32_t layer, uint32_t n_layers, int cur_n, int swa_half, int & n_q, int & n_kv) {
    n_kv = cur_n;
    n_q  = cur_n;
    if (layer == n_layers - 1) {
        n_kv = std::min(cur_n, swa_half + 1);
        n_q  = 1;
    } else if (layer == n_layers - 2) {
        n_kv = std::min(cur_n, 2 * swa_half + 1);
        n_q  = std::min(cur_n, swa_half + 1);
    } else if (layer == n_layers - 3) {
        n_q  = std::min(cur_n, 2 * swa_half + 1);
    }
}

void compute_attention_cpu(
    const float * Q,
    const float * K,
    const float * V,
    float * attn_out,
    float * scores,
    int n_q,
    int n_kv,
    int n_heads,
    int head_dim,
    bool is_swa,
    int swa_half,
    float scale) {
    constexpr int TILE = CpuWorkspace::ATTN_TILE;
    if (!is_swa) {
        for (int h = 0; h < n_heads; ++h) {
            const float * Qh = Q + static_cast<size_t>(h) * n_q * head_dim;
            const float * Kh = K + static_cast<size_t>(h) * n_kv * head_dim;
            const float * Vh = V + static_cast<size_t>(h) * n_kv * head_dim;
            float * Oh       = attn_out + static_cast<size_t>(h) * n_q * head_dim;
            for (int q0 = 0; q0 < n_q; q0 += TILE) {
                int qb = std::min(TILE, n_q - q0);
#if defined(__APPLE__)
                cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                            qb, n_kv, head_dim,
                            scale, Qh + static_cast<size_t>(q0) * head_dim, head_dim,
                            Kh, head_dim,
                            0.0f, scores, n_kv);
                for (int i = 0; i < qb; ++i) {
                    cpu::softmax_inplace(scores + static_cast<size_t>(i) * n_kv, n_kv);
                }
                cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans,
                            qb, head_dim, n_kv,
                            1.0f, scores, n_kv,
                            Vh, head_dim,
                            0.0f, Oh + static_cast<size_t>(q0) * head_dim, head_dim);
#endif
            }
        }
        return;
    }

    alignas(64) float tile_scores[TILE * (3 * TILE)];
    for (int h = 0; h < n_heads; ++h) {
        const float * Qh = Q + static_cast<size_t>(h) * n_q * head_dim;
        const float * Kh = K + static_cast<size_t>(h) * n_kv * head_dim;
        const float * Vh = V + static_cast<size_t>(h) * n_kv * head_dim;
        float * Oh       = attn_out + static_cast<size_t>(h) * n_q * head_dim;
        for (int q0 = 0; q0 < n_q; q0 += TILE) {
            int qb = std::min(TILE, n_q - q0);
            int k0 = std::max(0, q0 - swa_half);
            int k1 = std::min(n_kv, q0 + qb - 1 + swa_half + 1);
            int kb = k1 - k0;
#if defined(__APPLE__)
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                        qb, kb, head_dim,
                        scale, Qh + static_cast<size_t>(q0) * head_dim, head_dim,
                        Kh + static_cast<size_t>(k0) * head_dim, head_dim,
                        0.0f, tile_scores, kb);
            for (int ri = 0; ri < qb; ++ri) {
                int qi = q0 + ri;
                int lo = std::max(0, qi - swa_half) - k0;
                int hi = std::min(n_kv - 1, qi + swa_half) - k0;
                float * srow = tile_scores + ri * kb;
                for (int ci = 0; ci < lo; ++ci) srow[ci] = 0.0f;
                cpu::softmax_inplace(srow + lo, hi - lo + 1);
                for (int ci = hi + 1; ci < kb; ++ci) srow[ci] = 0.0f;
            }
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans,
                        qb, head_dim, kb,
                        1.0f, tile_scores, kb,
                        Vh + static_cast<size_t>(k0) * head_dim, head_dim,
                        0.0f, Oh + static_cast<size_t>(q0) * head_dim, head_dim);
#endif
        }
    }
}

class CpuAccelerateBackend final : public Backend {
public:
    CpuAccelerateBackend(const GgufModel & model, int32_t threads)
        : model_(model), hp_(model.hparams()), threads_(threads > 0 ? threads : 6), rope_(hp_) {}

    bool init(std::string & err) {
        tok_embd_ = model_.find_tensor("token_embd.weight");
        const auto * tok_norm = model_.find_tensor("token_embd_norm.weight");
        const auto * out_norm = model_.find_tensor("output_norm.weight");
        if (!tok_embd_ || !tok_norm || !out_norm) {
            err = "missing required ModernBERT embedding/output tensors";
            return false;
        }
        if (!GgufModel::dequantize_to_f32(*tok_norm, tok_norm_, err) ||
            !GgufModel::dequantize_to_f32(*out_norm, output_norm_, err)) {
            return false;
        }

        layers_raw_.resize(hp_.n_layers);
        all_q4_0_ = true;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            std::string pre = "blk." + std::to_string(l) + ".";
            auto & lr = layers_raw_[l];
            if (l > 0) {
                const auto * an = model_.find_tensor(pre + "attn_norm.weight");
                if (!an || !GgufModel::dequantize_to_f32(*an, lr.attn_norm, err)) return false;
            }
            const auto * fn = model_.find_tensor(pre + "ffn_norm.weight");
            if (!fn || !GgufModel::dequantize_to_f32(*fn, lr.ffn_norm, err)) return false;

            lr.wqkv     = model_.find_tensor(pre + "attn_qkv.weight");
            lr.wo       = model_.find_tensor(pre + "attn_output.weight");
            lr.ffn_up   = model_.find_tensor(pre + "ffn_up.weight");
            lr.ffn_down = model_.find_tensor(pre + "ffn_down.weight");
            if (!lr.wqkv || !lr.wo || !lr.ffn_up || !lr.ffn_down) {
                err = "missing layer tensor in " + pre;
                return false;
            }
            if (lr.wqkv->type != GgmlType::Q4_0 || lr.wo->type != GgmlType::Q4_0 ||
                lr.ffn_up->type != GgmlType::Q4_0 || lr.ffn_down->type != GgmlType::Q4_0) {
                all_q4_0_ = false;
            }
        }

        rope_.ensure(4096);
        return true;
    }

    lore_embed_device device_type() const override { return LORE_EMBED_DEVICE_CPU; }
    const char *      device_name() const override { return "cpu"; }

    bool encode_batch(
        lore_embed_input_kind                     kind,
        const std::vector<std::vector<int32_t>> & tokenized_docs,
        float *                                   out_vectors,
        std::string &                             err) override {
        if (tokenized_docs.empty()) return true;

        int max_len = 0;
        for (const auto & d : tokenized_docs) {
            if (static_cast<int>(d.size()) > max_len) max_len = static_cast<int>(d.size());
        }
        rope_.ensure(max_len);

#if defined(__aarch64__)
        if (all_q4_0_ && kind == LORE_EMBED_KIND_QUERY && tokenized_docs.size() == 1 &&
            tokenized_docs[0].size() <= 64 && hp_.n_ff <= 1536) {
            encode_short_q4_0(tokenized_docs[0], out_vectors);
            return true;
        }
#else
        (void)kind;
#endif

        if (!ensure_f32_weights(err)) return false;

        const size_t n_docs = tokenized_docs.size();
        const uint32_t d_model = hp_.n_embd;

        if (n_docs == 1) {
            CpuWorkspace ws;
            encode_single_f32(tokenized_docs[0], out_vectors, ws);
            return true;
        }

        std::vector<uint32_t> order(n_docs);
        std::iota(order.begin(), order.end(), 0);
        std::sort(order.begin(), order.end(), [&](uint32_t a, uint32_t b) {
            return tokenized_docs[a].size() > tokenized_docs[b].size();
        });

        size_t nw = std::min<size_t>(n_docs, static_cast<size_t>(std::max(1, std::min(threads_, 6))));
        std::atomic<size_t> cursor{0};
#if defined(__APPLE__)
        auto * cur_ptr   = &cursor;
        const auto * ord = order.data();
        const auto * dcs = &tokenized_docs;
        const auto * self = this;
        dispatch_apply(nw, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t) {
            CpuWorkspace ws;
            while (true) {
                size_t idx = cur_ptr->fetch_add(1, std::memory_order_relaxed);
                if (idx >= n_docs) break;
                uint32_t di = ord[idx];
                self->encode_single_f32((*dcs)[di], out_vectors + static_cast<size_t>(di) * d_model, ws);
            }
        });
#else
        CpuWorkspace ws;
        for (size_t i = 0; i < n_docs; ++i) {
            encode_single_f32(tokenized_docs[i], out_vectors + i * d_model, ws);
        }
#endif
        return true;
    }

private:
    bool ensure_f32_weights(std::string & err) {
        std::lock_guard<std::mutex> lk(f32_mu_);
        if (f32_ready_) return true;
        layers_f32_.resize(hp_.n_layers);
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            auto & lf = layers_f32_[l];
            if (!GgufModel::dequantize_to_f32(*lr.wqkv, lf.wqkv, err) ||
                !GgufModel::dequantize_to_f32(*lr.wo, lf.wo, err) ||
                !GgufModel::dequantize_to_f32(*lr.ffn_up, lf.ffn_up, err) ||
                !GgufModel::dequantize_to_f32(*lr.ffn_down, lf.ffn_down, err)) {
                return false;
            }
        }
        f32_ready_ = true;
        return true;
    }

#if defined(__aarch64__)
    void encode_short_q4_0(const std::vector<int32_t> & tokens, float * out_vec) const {
        std::lock_guard<std::mutex> qlk(query_mu_);
        query_pool_.begin_query();
        struct Guard {
            cpu::QueryPool & p;
            ~Guard() { p.end_query(); }
        } guard{query_pool_};

        const int N        = static_cast<int>(tokens.size());
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int d_ff     = static_cast<int>(hp_.n_ff);
        const int swa_half = static_cast<int>(hp_.swa_window / 2);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        static thread_local CpuWorkspace ws;
        ws.ensure(64, d_model, n_heads, head_dim, d_ff);

        for (int i = 0; i < N; ++i) {
            GgufModel::dequantize_row_f32(*tok_embd_, static_cast<size_t>(tokens[i]), ws.x.data() + i * d_model);
        }
        cpu::layernorm_rows(ws.x.data(), tok_norm_.data(), ws.x.data(), N, d_model, hp_.norm_eps);

        int cur_n = N;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int n_q = 0, n_kv = 0;
            compute_layer_cone(l, hp_.n_layers, cur_n, swa_half, n_q, n_kv);

            const float * attn_in = ws.x.data();
            if (l > 0) {
                cpu::layernorm_rows(ws.x.data(), lr.attn_norm.data(), ws.norm_buf.data(), n_kv, d_model, hp_.norm_eps);
                attn_in = ws.norm_buf.data();
            }

            cpu::gemm_q4_0_short_neon(query_pool_, attn_in, *lr.wqkv, ws.qkv.data(), n_kv, 3 * d_model, d_model, false);
            rope_.extract_qkv(ws.qkv.data(), n_q, n_kv, is_swa, ws.Q.data(), ws.K.data(), ws.V.data());

            for (int h = 0; h < n_heads; ++h) {
                const float * Qh = ws.Q.data() + static_cast<size_t>(h) * n_q * head_dim;
                const float * Kh = ws.K.data() + static_cast<size_t>(h) * n_kv * head_dim;
                const float * Vh = ws.V.data() + static_cast<size_t>(h) * n_kv * head_dim;
                float * Oh       = ws.attn_out.data() + static_cast<size_t>(h) * n_q * head_dim;
                for (int i = 0; i < n_q; ++i) {
                    int lo = is_swa ? std::max(0, i - swa_half) : 0;
                    int hi = is_swa ? std::min(n_kv - 1, i + swa_half) : (n_kv - 1);
                    int len = hi - lo + 1;
                    float srow[64];
                    const float * qi = Qh + i * head_dim;
                    for (int j = 0; j < len; ++j) {
                        const float * kj = Kh + (lo + j) * head_dim;
                        float32x4_t acc0 = vdupq_n_f32(0.0f), acc1 = vdupq_n_f32(0.0f);
                        for (int d = 0; d < head_dim; d += 8) {
                            acc0 = vfmaq_f32(acc0, vld1q_f32(qi + d),     vld1q_f32(kj + d));
                            acc1 = vfmaq_f32(acc1, vld1q_f32(qi + d + 4), vld1q_f32(kj + d + 4));
                        }
                        srow[j] = vaddvq_f32(vaddq_f32(acc0, acc1)) * scale;
                    }
                    cpu::softmax_inplace(srow, len);
                    float * oi = Oh + i * head_dim;
                    for (int d = 0; d < head_dim; d += 4) vst1q_f32(oi + d, vdupq_n_f32(0.0f));
                    for (int j = 0; j < len; ++j) {
                        float32x4_t wv = vdupq_n_f32(srow[j]);
                        const float * vj = Vh + (lo + j) * head_dim;
                        for (int d = 0; d < head_dim; d += 4) {
                            vst1q_f32(oi + d, vfmaq_f32(vld1q_f32(oi + d), wv, vld1q_f32(vj + d)));
                        }
                    }
                }
            }

            for (int t = 0; t < n_q; ++t) {
                float * dst = ws.attn_concat.data() + t * d_model;
                for (int h = 0; h < n_heads; ++h) {
                    std::memcpy(dst + h * head_dim, ws.attn_out.data() + (h * n_q + t) * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
                }
            }

            cpu::gemm_q4_0_short_neon(query_pool_, ws.attn_concat.data(), *lr.wo, ws.x.data(), n_q, d_model, d_model, true);
            cpu::layernorm_rows(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
            cpu::gemm_q4_0_short_neon(query_pool_, ws.norm_buf.data(), *lr.ffn_up, ws.ffn_up.data(), n_q, 2 * d_ff, d_model, false);
            cpu::swiglu_rows(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
            cpu::gemm_q4_0_short_neon(query_pool_, ws.ffn_act.data(), *lr.ffn_down, ws.x.data(), n_q, d_model, d_ff, true);
            cur_n = n_q;
        }

        cpu::layernorm_rows(ws.x.data(), output_norm_.data(), out_vec, 1, d_model, hp_.norm_eps);
        cpu::l2_normalize_inplace(out_vec, d_model);
    }
#endif

    void encode_single_f32(const std::vector<int32_t> & tokens, float * out_vec, CpuWorkspace & ws) const {
        const int N        = static_cast<int>(tokens.size());
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int d_ff     = static_cast<int>(hp_.n_ff);
        const int swa_half = static_cast<int>(hp_.swa_window / 2);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        ws.ensure(N, d_model, n_heads, head_dim, d_ff);

        for (int i = 0; i < N; ++i) {
            GgufModel::dequantize_row_f32(*tok_embd_, static_cast<size_t>(tokens[i]), ws.x.data() + i * d_model);
        }
        cpu::layernorm_rows(ws.x.data(), tok_norm_.data(), ws.x.data(), N, d_model, hp_.norm_eps);

        int cur_n = N;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            const auto & lf = layers_f32_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int n_q = 0, n_kv = 0;
            compute_layer_cone(l, hp_.n_layers, cur_n, swa_half, n_q, n_kv);

            const float * attn_in = ws.x.data();
            if (l > 0) {
                cpu::layernorm_rows(ws.x.data(), lr.attn_norm.data(), ws.norm_buf.data(), n_kv, d_model, hp_.norm_eps);
                attn_in = ws.norm_buf.data();
            }

#if defined(__APPLE__)
            if (n_q == n_kv) {
                cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                            n_kv, 3 * d_model, d_model,
                            1.0f, attn_in, d_model,
                            lf.wqkv.data(), d_model,
                            0.0f, ws.qkv.data(), 3 * d_model);
            } else {
                cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                            n_q, 3 * d_model, d_model,
                            1.0f, attn_in, d_model,
                            lf.wqkv.data(), d_model,
                            0.0f, ws.qkv.data(), 3 * d_model);
                cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                            n_kv - n_q, 2 * d_model, d_model,
                            1.0f, attn_in + static_cast<size_t>(n_q) * d_model, d_model,
                            lf.wqkv.data() + static_cast<size_t>(d_model) * d_model, d_model,
                            0.0f, ws.qkv.data() + static_cast<size_t>(n_q) * 3 * d_model + d_model, 3 * d_model);
            }
#endif
            rope_.extract_qkv(ws.qkv.data(), n_q, n_kv, is_swa, ws.Q.data(), ws.K.data(), ws.V.data());
            compute_attention_cpu(
                ws.Q.data(), ws.K.data(), ws.V.data(),
                ws.attn_out.data(), ws.scores.data(),
                n_q, n_kv, n_heads, head_dim, is_swa, swa_half, scale);

            for (int t = 0; t < n_q; ++t) {
                float * dst = ws.attn_concat.data() + static_cast<size_t>(t) * d_model;
                for (int h = 0; h < n_heads; ++h) {
                    std::memcpy(dst + h * head_dim,
                                ws.attn_out.data() + (static_cast<size_t>(h) * n_q + t) * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
                }
            }

#if defined(__APPLE__)
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                        n_q, d_model, d_model,
                        1.0f, ws.attn_concat.data(), d_model,
                        lf.wo.data(), d_model,
                        1.0f, ws.x.data(), d_model);
#endif
            cpu::layernorm_rows(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
#if defined(__APPLE__)
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                        n_q, 2 * d_ff, d_model,
                        1.0f, ws.norm_buf.data(), d_model,
                        lf.ffn_up.data(), d_model,
                        0.0f, ws.ffn_up.data(), 2 * d_ff);
#endif
            cpu::swiglu_rows(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
#if defined(__APPLE__)
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                        n_q, d_model, d_ff,
                        1.0f, ws.ffn_act.data(), d_ff,
                        lf.ffn_down.data(), d_ff,
                        1.0f, ws.x.data(), d_model);
#endif
            cur_n = n_q;
        }

        cpu::layernorm_rows(ws.x.data(), output_norm_.data(), out_vec, 1, d_model, hp_.norm_eps);
        cpu::l2_normalize_inplace(out_vec, d_model);
    }

    const GgufModel &     model_;
    ModernBertHParams     hp_;
    int32_t               threads_;
    bool                  all_q4_0_ = false;
    const GgufTensor *    tok_embd_ = nullptr;
    std::vector<float>    tok_norm_;
    std::vector<float>    output_norm_;
    std::vector<LayerRaw> layers_raw_;

    mutable std::mutex    f32_mu_;
    bool                  f32_ready_ = false;
    std::vector<LayerF32> layers_f32_;

    mutable std::mutex     query_mu_;
    mutable cpu::QueryPool query_pool_{4};
    cpu::RopeTable         rope_;
};

} // namespace

std::unique_ptr<Backend> create_cpu_accelerate_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err) {
    auto b = std::make_unique<CpuAccelerateBackend>(model, threads);
    if (!b->init(err)) return nullptr;
    return b;
}

} // namespace lore_embed
