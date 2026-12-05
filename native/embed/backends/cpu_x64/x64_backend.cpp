#include "../../core/backend.h"
#include "../cpu/kernels.h"
#include "../cpu/query_pool.h"
#include "../cpu/rope.h"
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

struct LayerRaw {
    const GgufTensor * wqkv     = nullptr;
    const GgufTensor * wo       = nullptr;
    const GgufTensor * ffn_up   = nullptr;
    const GgufTensor * ffn_down = nullptr;
    std::vector<float> attn_norm;
    std::vector<float> ffn_norm;
};

struct LayerPackedF32 {
    std::vector<float> wqkv;     // [3*d, d] packed in [N/nr, K, nr]
    std::vector<float> wo;       // [d, d] packed
    std::vector<float> ffn_up;   // [2*ff, d] packed
    std::vector<float> ffn_down; // [d, ff] packed
};

struct PackedQ4Mat {
    std::vector<uint8_t> u; // [N/q4_nr, K/32, 8, q4_nr, 4]
    std::vector<float>   d; // [N/q4_nr, K/32, q4_nr]
};

struct LayerPackedQ4 {
    PackedQ4Mat wqkv;     // [3*d, d]
    PackedQ4Mat wo;       // [d, d]
    PackedQ4Mat ffn_up;   // [2*ff, d]
    PackedQ4Mat ffn_down; // [d, ff]
};

struct X64Workspace {
    static constexpr int ATTN_TILE = 64;
    std::vector<float>   x, norm_buf, qkv, Q, K, V, attn_out, attn_concat, ffn_up, ffn_act;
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
        norm_buf.resize(static_cast<size_t>(max_n) * d_model);
        qkv.resize(static_cast<size_t>(max_n) * 3 * d_model);
        Q.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        K.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        V.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        attn_out.resize(static_cast<size_t>(n_heads) * max_n * head_dim);
        attn_concat.resize(static_cast<size_t>(max_n) * d_model);
        ffn_up.resize(static_cast<size_t>(max_n) * 2 * d_ff);
        ffn_act.resize(static_cast<size_t>(max_n) * d_ff);
        scores.resize(static_cast<size_t>(std::min(max_n, ATTN_TILE)) * max_n_pad);
        k_packed.resize(static_cast<size_t>(max_n_pad) * head_dim);
        const int max_k = std::max(d_model, d_ff);
        qa.resize(static_cast<size_t>(max_n) * max_k);
        sa.resize(static_cast<size_t>(max_n) * (max_k / 32));
        ca.resize(static_cast<size_t>(max_n) * (max_k / 32));
    }
};

inline void compute_layer_cone(uint32_t layer, uint32_t n_layers, int cur_n, int swa_half, int & n_q, int & n_kv) {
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

class CpuX64Backend final : public Backend {
public:
    CpuX64Backend(const GgufModel & model, int32_t threads)
        : model_(model),
          hp_(model.hparams()),
          threads_(resolve_threads(threads)),
          kernels_(x64::select_x64_kernels()),
          pool_(threads_),
          thread_ws_(static_cast<size_t>(threads_)),
          rope_(hp_) {}

    bool init(std::string & err) {
        if (hp_.n_embd % static_cast<uint32_t>(kernels_.nr) != 0 ||
            hp_.n_ff % static_cast<uint32_t>(kernels_.nr) != 0) {
            err = "model dimensions are not a multiple of x64 kernel panel width";
            return false;
        }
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

        use_q8_q4_ = all_q4_0_ &&
                     kernels_.gemm_q8_q4_packed != nullptr &&
                     kernels_.quantize_a_q8_0 != nullptr &&
                     kernels_.q4_nr > 0 &&
                     (hp_.n_embd % static_cast<uint32_t>(kernels_.q4_nr) == 0) &&
                     (hp_.n_ff % static_cast<uint32_t>(kernels_.q4_nr) == 0) &&
                     (hp_.n_embd % 32 == 0) &&
                     (hp_.n_ff % 32 == 0);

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

        std::lock_guard<std::mutex> lk(exec_mu_);
        rope_.ensure(max_len);

        // Ultra-low-latency L2-resident Q4_0 fast path for short single queries (<= 64 tokens)
        if (all_q4_0_ && kind == LORE_EMBED_KIND_QUERY && tokenized_docs.size() == 1 &&
            tokenized_docs[0].size() <= 64) {
            encode_short_q4_0(tokenized_docs[0], out_vectors);
            return true;
        }

        if (!ensure_packed_weights(err)) return false;

        const size_t n_docs = tokenized_docs.size();
        const uint32_t d_model = hp_.n_embd;

        if (n_docs == 1) {
            encode_single_parallel(tokenized_docs[0], out_vectors);
            return true;
        }

        // Multi-document batch: LPT (longest-processing-time-first) dynamic work-stealing
        // using persistent per-thread workspaces (zero repeated mmap/page-fault overhead).
        std::vector<uint32_t> order(n_docs);
        std::iota(order.begin(), order.end(), 0);
        std::sort(order.begin(), order.end(), [&](uint32_t a, uint32_t b) {
            return tokenized_docs[a].size() > tokenized_docs[b].size();
        });

        std::atomic<size_t> cursor{0};
        pool_.begin_query();
        struct Guard {
            cpu::QueryPool & p;
            ~Guard() { p.end_query(); }
        } guard{pool_};

        pool_.parallel_for([&](int tid) {
            X64Workspace & ws = thread_ws_[static_cast<size_t>(tid)];
            while (true) {
                size_t idx = cursor.fetch_add(1, std::memory_order_relaxed);
                if (idx >= n_docs) break;
                uint32_t di = order[idx];
                encode_single_serial(tokenized_docs[di], out_vectors + static_cast<size_t>(di) * d_model, ws);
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
            auto pack_q4 = [&](const GgufTensor & t, int N, int K, PackedQ4Mat & out) {
                out.u.resize(static_cast<size_t>(N) * K);
                out.d.resize(static_cast<size_t>(N) * (K / 32));
                const BlockQ4_0 * wb = reinterpret_cast<const BlockQ4_0 *>(t.data);
                x64::pack_q4_0_weights(wb, N, K, q4_nr, out.u.data(), out.d.data());
            };
            for (uint32_t l = 0; l < hp_.n_layers; ++l) {
                const auto & lr = layers_raw_[l];
                auto & lq = layers_q4_[l];
                pack_q4(*lr.wqkv,     3 * d,  d,  lq.wqkv);
                pack_q4(*lr.wo,       d,      d,  lq.wo);
                pack_q4(*lr.ffn_up,   2 * ff, d,  lq.ffn_up);
                pack_q4(*lr.ffn_down, d,      ff, lq.ffn_down);
            }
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
                if (!pack_f32(*lr.wqkv,     3 * d,  d,  lp.wqkv) ||
                    !pack_f32(*lr.wo,       d,      d,  lp.wo) ||
                    !pack_f32(*lr.ffn_up,   2 * ff, d,  lp.ffn_up) ||
                    !pack_f32(*lr.ffn_down, d,      ff, lp.ffn_down)) {
                    return false;
                }
            }
        }
        packed_ready_ = true;
        return true;
    }

    void serial_linear_f32(
        const float * A, int lda,
        const float * B_packed,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual) const {
        kernels_.sgemm_packed(A, lda, B_packed, C, ldc, M, N, K, add_residual);
    }

    void serial_linear_q4(
        const float * A, int lda,
        const PackedQ4Mat & W, int col_offset,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual,
        X64Workspace & ws) const {
        kernels_.quantize_a_q8_0(A, lda, M, K, ws.qa.data(), ws.sa.data(), ws.ca.data());
        const size_t u_off = static_cast<size_t>(col_offset) * K;
        const size_t d_off = static_cast<size_t>(col_offset) * (K / 32);
        kernels_.gemm_q8_q4_packed(
            ws.qa.data(), ws.sa.data(), ws.ca.data(),
            W.u.data() + u_off, W.d.data() + d_off,
            C, ldc, M, N, K, add_residual);
    }

    void parallel_linear_f32(
        const float * A, int lda,
        const float * B_packed,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual) const {
        const int nr = kernels_.nr;
        const int total_panels = N / nr;
        const int nt = pool_.num_threads();
        if (nt <= 1 || total_panels < 2) {
            kernels_.sgemm_packed(A, lda, B_packed, C, ldc, M, N, K, add_residual);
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
                B_packed + static_cast<size_t>(j0) * K,
                C + j0, ldc,
                M, nb, K, add_residual);
        });
    }

    void parallel_linear_q4(
        const float * A, int lda,
        const PackedQ4Mat & W, int col_offset,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual,
        X64Workspace & ws) const {
        kernels_.quantize_a_q8_0(A, lda, M, K, ws.qa.data(), ws.sa.data(), ws.ca.data());
        const int nr = kernels_.q4_nr;
        const int total_panels = N / nr;
        const int nt = pool_.num_threads();
        const int nb_k = K / 32;
        if (nt <= 1 || total_panels < 2) {
            kernels_.gemm_q8_q4_packed(
                ws.qa.data(), ws.sa.data(), ws.ca.data(),
                W.u.data() + static_cast<size_t>(col_offset) * K,
                W.d.data() + static_cast<size_t>(col_offset) * nb_k,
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
                W.u.data() + static_cast<size_t>(col_offset + j0) * K,
                W.d.data() + static_cast<size_t>(col_offset + j0) * nb_k,
                C + j0, ldc, M, n_cols, K, add_residual);
        });
    }

    void compute_attention_head(
        int h,
        const X64Workspace & ws,
        float * attn_out,
        float * scores_buf,
        float * k_packed_buf,
        int n_q, int n_kv, int head_dim,
        bool is_swa, int swa_half, float scale) const {
        constexpr int TILE = X64Workspace::ATTN_TILE;
        const int nr = kernels_.nr;
        const float * Qh = ws.Q.data() + static_cast<size_t>(h) * n_q * head_dim;
        const float * Kh = ws.K.data() + static_cast<size_t>(h) * n_kv * head_dim;
        const float * Vh = ws.V.data() + static_cast<size_t>(h) * n_kv * head_dim;
        float * Oh       = attn_out + static_cast<size_t>(h) * n_q * head_dim;

        // Vertical-FMA fast path: pack K[n_kv, head_dim] once per head so Q@K^T uses sgemm_packed
        // with zero horizontal reductions.
        const bool use_packed_k = (head_dim <= 64) && (n_kv >= nr) && (!is_swa || (swa_half % nr == 0 && TILE % nr == 0));
        if (use_packed_k) {
            x64::pack_k_padded(Kh, n_kv, head_dim, nr, k_packed_buf);
            alignas(64) float q_scaled[TILE * 64];

            if (!is_swa) {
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

            // SWA with packed K: k0 = max(0, q0 - swa_half) is an exact multiple of nr!
            // Reuse scores_buf (sized for ATTN_TILE * n_kv_pad) so any GGUF swa_window is safe.
            for (int q0 = 0; q0 < n_q; q0 += TILE) {
                const int qb = std::min(TILE, n_q - q0);
                const int k0 = std::max(0, q0 - swa_half);
                const int k1 = std::min(n_kv, q0 + qb - 1 + swa_half + 1);
                const int kb = k1 - k0;
                const int kb_pad = ((kb + nr - 1) / nr) * nr;
                const float * qsrc = Qh + static_cast<size_t>(q0) * head_dim;
                const int n_el = qb * head_dim;
                for (int i = 0; i < n_el; ++i) q_scaled[i] = qsrc[i] * scale;

                kernels_.sgemm_packed(
                    q_scaled, head_dim,
                    k_packed_buf + static_cast<size_t>(k0) * head_dim,
                    scores_buf, kb_pad,
                    qb, kb_pad, head_dim, false);
                for (int ri = 0; ri < qb; ++ri) {
                    const int qi = q0 + ri;
                    const int lo = std::max(0, qi - swa_half) - k0;
                    const int hi = std::min(n_kv - 1, qi + swa_half) - k0;
                    float * srow = scores_buf + static_cast<size_t>(ri) * kb_pad;
                    for (int ci = 0; ci < lo; ++ci) srow[ci] = 0.0f;
                    kernels_.softmax_inplace(srow + lo, hi - lo + 1);
                    for (int ci = hi + 1; ci < kb; ++ci) srow[ci] = 0.0f;
                }
                kernels_.sgemm_nn(
                    scores_buf, kb_pad,
                    Vh + static_cast<size_t>(k0) * head_dim, head_dim,
                    Oh + static_cast<size_t>(q0) * head_dim, head_dim,
                    qb, head_dim, kb);
            }
            return;
        }

        // Direct fallback for tiny sequences (n_kv < nr) or non-standard head/window dims.
        if (!is_swa) {
            for (int q0 = 0; q0 < n_q; q0 += TILE) {
                int qb = std::min(TILE, n_q - q0);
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
            return;
        }

        for (int q0 = 0; q0 < n_q; q0 += TILE) {
            int qb = std::min(TILE, n_q - q0);
            int k0 = std::max(0, q0 - swa_half);
            int k1 = std::min(n_kv, q0 + qb - 1 + swa_half + 1);
            int kb = k1 - k0;
            kernels_.sgemm_nt(
                Qh + static_cast<size_t>(q0) * head_dim, head_dim,
                Kh + static_cast<size_t>(k0) * head_dim, head_dim,
                scores_buf, kb,
                qb, kb, head_dim, scale);
            for (int ri = 0; ri < qb; ++ri) {
                int qi = q0 + ri;
                int lo = std::max(0, qi - swa_half) - k0;
                int hi = std::min(n_kv - 1, qi + swa_half) - k0;
                float * srow = scores_buf + static_cast<size_t>(ri) * kb;
                for (int ci = 0; ci < lo; ++ci) srow[ci] = 0.0f;
                kernels_.softmax_inplace(srow + lo, hi - lo + 1);
                for (int ci = hi + 1; ci < kb; ++ci) srow[ci] = 0.0f;
            }
            kernels_.sgemm_nn(
                scores_buf, kb,
                Vh + static_cast<size_t>(k0) * head_dim, head_dim,
                Oh + static_cast<size_t>(q0) * head_dim, head_dim,
                qb, head_dim, kb);
        }
    }

    void encode_short_q4_0(const std::vector<int32_t> & tokens, float * out_vec) const {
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
        const int swa_half = static_cast<int>(hp_.swa_window / 2);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        X64Workspace & ws = short_ws_;
        ws.ensure(64, d_model, n_heads, head_dim, d_ff, kernels_.nr);

        for (int i = 0; i < N; ++i) {
            GgufModel::dequantize_row_f32(*tok_embd_, static_cast<size_t>(tokens[i]), ws.x.data() + i * d_model);
        }
        kernels_.layernorm_rows(ws.x.data(), tok_norm_.data(), ws.x.data(), N, d_model, hp_.norm_eps);

        auto run_q4 = [&](const float * A, const GgufTensor & W, float * C, int M, int N_out, int K, bool add_res) {
            const BlockQ4_0 * wb = reinterpret_cast<const BlockQ4_0 *>(W.data);
            const int nt = pool_.num_threads();
            const int rows_per = ((N_out / 4 + nt - 1) / nt) * 4;
            pool_.parallel_for([&](int tid) {
                int r0 = tid * rows_per;
                int r1 = std::min(N_out, r0 + rows_per);
                if (r0 < r1) kernels_.gemm_q4_0_rows(A, wb, C, M, N_out, K, r0, r1, add_res);
            });
        };

        int cur_n = N;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int n_q = 0, n_kv = 0;
            compute_layer_cone(l, hp_.n_layers, cur_n, swa_half, n_q, n_kv);

            const float * attn_in = ws.x.data();
            if (l > 0) {
                kernels_.layernorm_rows(ws.x.data(), lr.attn_norm.data(), ws.norm_buf.data(), n_kv, d_model, hp_.norm_eps);
                attn_in = ws.norm_buf.data();
            }

            run_q4(attn_in, *lr.wqkv, ws.qkv.data(), n_kv, 3 * d_model, d_model, false);
            rope_.extract_qkv(ws.qkv.data(), n_q, n_kv, is_swa, ws.Q.data(), ws.K.data(), ws.V.data());

            for (int h = 0; h < n_heads; ++h) {
                compute_attention_head(h, ws, ws.attn_out.data(), ws.scores.data(), ws.k_packed.data(), n_q, n_kv, head_dim, is_swa, swa_half, scale);
            }

            for (int t = 0; t < n_q; ++t) {
                float * dst = ws.attn_concat.data() + static_cast<size_t>(t) * d_model;
                for (int h = 0; h < n_heads; ++h) {
                    std::memcpy(dst + h * head_dim,
                                ws.attn_out.data() + (static_cast<size_t>(h) * n_q + t) * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
                }
            }

            run_q4(ws.attn_concat.data(), *lr.wo, ws.x.data(), n_q, d_model, d_model, true);
            kernels_.layernorm_rows(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
            run_q4(ws.norm_buf.data(), *lr.ffn_up, ws.ffn_up.data(), n_q, 2 * d_ff, d_model, false);
            kernels_.swiglu_rows(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
            run_q4(ws.ffn_act.data(), *lr.ffn_down, ws.x.data(), n_q, d_model, d_ff, true);
            cur_n = n_q;
        }

        kernels_.layernorm_rows(ws.x.data(), output_norm_.data(), out_vec, 1, d_model, hp_.norm_eps);
        cpu::l2_normalize_inplace(out_vec, d_model);
    }

    void encode_single_parallel(const std::vector<int32_t> & tokens, float * out_vec) const {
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
        const int swa_half = static_cast<int>(hp_.swa_window / 2);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        X64Workspace & ws = thread_ws_[0];
        ws.ensure(N, d_model, n_heads, head_dim, d_ff, kernels_.nr);

        for (int i = 0; i < N; ++i) {
            GgufModel::dequantize_row_f32(*tok_embd_, static_cast<size_t>(tokens[i]), ws.x.data() + static_cast<size_t>(i) * d_model);
        }
        kernels_.layernorm_rows(ws.x.data(), tok_norm_.data(), ws.x.data(), N, d_model, hp_.norm_eps);

        int cur_n = N;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int n_q = 0, n_kv = 0;
            compute_layer_cone(l, hp_.n_layers, cur_n, swa_half, n_q, n_kv);

            const float * attn_in = ws.x.data();
            if (l > 0) {
                kernels_.layernorm_rows(ws.x.data(), lr.attn_norm.data(), ws.norm_buf.data(), n_kv, d_model, hp_.norm_eps);
                attn_in = ws.norm_buf.data();
            }

            if (use_q8_q4_) {
                const auto & lq = layers_q4_[l];
                if (n_q == n_kv) {
                    parallel_linear_q4(attn_in, d_model, lq.wqkv, 0, ws.qkv.data(), 3 * d_model, n_kv, 3 * d_model, d_model, false, ws);
                } else {
                    parallel_linear_q4(attn_in, d_model, lq.wqkv, 0, ws.qkv.data(), 3 * d_model, n_q, 3 * d_model, d_model, false, ws);
                    parallel_linear_q4(
                        attn_in + static_cast<size_t>(n_q) * d_model, d_model,
                        lq.wqkv, d_model,
                        ws.qkv.data() + static_cast<size_t>(n_q) * 3 * d_model + d_model, 3 * d_model,
                        n_kv - n_q, 2 * d_model, d_model, false, ws);
                }
            } else {
                const auto & lp = layers_f32_[l];
                if (n_q == n_kv) {
                    parallel_linear_f32(attn_in, d_model, lp.wqkv.data(), ws.qkv.data(), 3 * d_model, n_kv, 3 * d_model, d_model, false);
                } else {
                    parallel_linear_f32(attn_in, d_model, lp.wqkv.data(), ws.qkv.data(), 3 * d_model, n_q, 3 * d_model, d_model, false);
                    parallel_linear_f32(
                        attn_in + static_cast<size_t>(n_q) * d_model, d_model,
                        lp.wqkv.data() + static_cast<size_t>(d_model) * d_model,
                        ws.qkv.data() + static_cast<size_t>(n_q) * 3 * d_model + d_model, 3 * d_model,
                        n_kv - n_q, 2 * d_model, d_model, false);
                }
            }

            rope_.extract_qkv(ws.qkv.data(), n_q, n_kv, is_swa, ws.Q.data(), ws.K.data(), ws.V.data());

            const int nt = pool_.num_threads();
            const int n_kv_pad = ((n_kv + kernels_.nr - 1) / kernels_.nr) * kernels_.nr;
            pool_.parallel_for([&](int tid) {
                std::vector<float> local_scores(
                    static_cast<size_t>(std::min(n_q, X64Workspace::ATTN_TILE)) * n_kv_pad);
                std::vector<float> local_kp(static_cast<size_t>(n_kv_pad) * head_dim);
                int h0 = (n_heads * tid) / nt;
                int h1 = (n_heads * (tid + 1)) / nt;
                for (int h = h0; h < h1; ++h) {
                    compute_attention_head(h, ws, ws.attn_out.data(), local_scores.data(), local_kp.data(), n_q, n_kv, head_dim, is_swa, swa_half, scale);
                }
            });

            for (int t = 0; t < n_q; ++t) {
                float * dst = ws.attn_concat.data() + static_cast<size_t>(t) * d_model;
                for (int h = 0; h < n_heads; ++h) {
                    std::memcpy(dst + h * head_dim,
                                ws.attn_out.data() + (static_cast<size_t>(h) * n_q + t) * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
                }
            }

            if (use_q8_q4_) {
                const auto & lq = layers_q4_[l];
                parallel_linear_q4(ws.attn_concat.data(), d_model, lq.wo, 0, ws.x.data(), d_model, n_q, d_model, d_model, true, ws);
                kernels_.layernorm_rows(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
                parallel_linear_q4(ws.norm_buf.data(), d_model, lq.ffn_up, 0, ws.ffn_up.data(), 2 * d_ff, n_q, 2 * d_ff, d_model, false, ws);
                kernels_.swiglu_rows(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
                parallel_linear_q4(ws.ffn_act.data(), d_ff, lq.ffn_down, 0, ws.x.data(), d_model, n_q, d_model, d_ff, true, ws);
            } else {
                const auto & lp = layers_f32_[l];
                parallel_linear_f32(ws.attn_concat.data(), d_model, lp.wo.data(), ws.x.data(), d_model, n_q, d_model, d_model, true);
                kernels_.layernorm_rows(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
                parallel_linear_f32(ws.norm_buf.data(), d_model, lp.ffn_up.data(), ws.ffn_up.data(), 2 * d_ff, n_q, 2 * d_ff, d_model, false);
                kernels_.swiglu_rows(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
                parallel_linear_f32(ws.ffn_act.data(), d_ff, lp.ffn_down.data(), ws.x.data(), d_model, n_q, d_model, d_ff, true);
            }
            cur_n = n_q;
        }

        kernels_.layernorm_rows(ws.x.data(), output_norm_.data(), out_vec, 1, d_model, hp_.norm_eps);
        cpu::l2_normalize_inplace(out_vec, d_model);
    }

    void encode_single_serial(const std::vector<int32_t> & tokens, float * out_vec, X64Workspace & ws) const {
        const int N        = static_cast<int>(tokens.size());
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int d_ff     = static_cast<int>(hp_.n_ff);
        const int swa_half = static_cast<int>(hp_.swa_window / 2);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        ws.ensure(N, d_model, n_heads, head_dim, d_ff, kernels_.nr);

        for (int i = 0; i < N; ++i) {
            GgufModel::dequantize_row_f32(*tok_embd_, static_cast<size_t>(tokens[i]), ws.x.data() + static_cast<size_t>(i) * d_model);
        }
        kernels_.layernorm_rows(ws.x.data(), tok_norm_.data(), ws.x.data(), N, d_model, hp_.norm_eps);

        int cur_n = N;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int n_q = 0, n_kv = 0;
            compute_layer_cone(l, hp_.n_layers, cur_n, swa_half, n_q, n_kv);

            const float * attn_in = ws.x.data();
            if (l > 0) {
                kernels_.layernorm_rows(ws.x.data(), lr.attn_norm.data(), ws.norm_buf.data(), n_kv, d_model, hp_.norm_eps);
                attn_in = ws.norm_buf.data();
            }

            if (use_q8_q4_) {
                const auto & lq = layers_q4_[l];
                if (n_q == n_kv) {
                    serial_linear_q4(attn_in, d_model, lq.wqkv, 0, ws.qkv.data(), 3 * d_model, n_kv, 3 * d_model, d_model, false, ws);
                } else {
                    serial_linear_q4(attn_in, d_model, lq.wqkv, 0, ws.qkv.data(), 3 * d_model, n_q, 3 * d_model, d_model, false, ws);
                    serial_linear_q4(
                        attn_in + static_cast<size_t>(n_q) * d_model, d_model,
                        lq.wqkv, d_model,
                        ws.qkv.data() + static_cast<size_t>(n_q) * 3 * d_model + d_model, 3 * d_model,
                        n_kv - n_q, 2 * d_model, d_model, false, ws);
                }
            } else {
                const auto & lp = layers_f32_[l];
                if (n_q == n_kv) {
                    serial_linear_f32(attn_in, d_model, lp.wqkv.data(), ws.qkv.data(), 3 * d_model, n_kv, 3 * d_model, d_model, false);
                } else {
                    serial_linear_f32(attn_in, d_model, lp.wqkv.data(), ws.qkv.data(), 3 * d_model, n_q, 3 * d_model, d_model, false);
                    serial_linear_f32(
                        attn_in + static_cast<size_t>(n_q) * d_model, d_model,
                        lp.wqkv.data() + static_cast<size_t>(d_model) * d_model,
                        ws.qkv.data() + static_cast<size_t>(n_q) * 3 * d_model + d_model, 3 * d_model,
                        n_kv - n_q, 2 * d_model, d_model, false);
                }
            }

            rope_.extract_qkv(ws.qkv.data(), n_q, n_kv, is_swa, ws.Q.data(), ws.K.data(), ws.V.data());

            for (int h = 0; h < n_heads; ++h) {
                compute_attention_head(h, ws, ws.attn_out.data(), ws.scores.data(), ws.k_packed.data(), n_q, n_kv, head_dim, is_swa, swa_half, scale);
            }

            for (int t = 0; t < n_q; ++t) {
                float * dst = ws.attn_concat.data() + static_cast<size_t>(t) * d_model;
                for (int h = 0; h < n_heads; ++h) {
                    std::memcpy(dst + h * head_dim,
                                ws.attn_out.data() + (static_cast<size_t>(h) * n_q + t) * head_dim,
                                static_cast<size_t>(head_dim) * sizeof(float));
                }
            }

            if (use_q8_q4_) {
                const auto & lq = layers_q4_[l];
                serial_linear_q4(ws.attn_concat.data(), d_model, lq.wo, 0, ws.x.data(), d_model, n_q, d_model, d_model, true, ws);
                kernels_.layernorm_rows(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
                serial_linear_q4(ws.norm_buf.data(), d_model, lq.ffn_up, 0, ws.ffn_up.data(), 2 * d_ff, n_q, 2 * d_ff, d_model, false, ws);
                kernels_.swiglu_rows(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
                serial_linear_q4(ws.ffn_act.data(), d_ff, lq.ffn_down, 0, ws.x.data(), d_model, n_q, d_model, d_ff, true, ws);
            } else {
                const auto & lp = layers_f32_[l];
                serial_linear_f32(ws.attn_concat.data(), d_model, lp.wo.data(), ws.x.data(), d_model, n_q, d_model, d_model, true);
                kernels_.layernorm_rows(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
                serial_linear_f32(ws.norm_buf.data(), d_model, lp.ffn_up.data(), ws.ffn_up.data(), 2 * d_ff, n_q, 2 * d_ff, d_model, false);
                kernels_.swiglu_rows(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
                serial_linear_f32(ws.ffn_act.data(), d_ff, lp.ffn_down.data(), ws.x.data(), d_model, n_q, d_model, d_ff, true);
            }
            cur_n = n_q;
        }

        kernels_.layernorm_rows(ws.x.data(), output_norm_.data(), out_vec, 1, d_model, hp_.norm_eps);
        cpu::l2_normalize_inplace(out_vec, d_model);
    }

    const GgufModel &          model_;
    ModernBertHParams          hp_;
    int                        threads_;
    const x64::CpuX64Kernels & kernels_;
    bool                       all_q4_0_ = false;
    bool                       use_q8_q4_ = false;
    const GgufTensor *         tok_embd_ = nullptr;
    std::vector<float>         tok_norm_;
    std::vector<float>         output_norm_;
    std::vector<LayerRaw>      layers_raw_;

    mutable std::mutex          pack_mu_;
    bool                        packed_ready_ = false;
    std::vector<LayerPackedF32> layers_f32_;
    std::vector<LayerPackedQ4>  layers_q4_;

    mutable std::mutex                exec_mu_;
    mutable cpu::QueryPool            pool_;
    mutable X64Workspace              short_ws_;
    mutable std::vector<X64Workspace> thread_ws_;
    cpu::RopeTable                    rope_;
};

} // namespace

std::unique_ptr<Backend> create_cpu_x64_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err) {
    auto b = std::make_unique<CpuX64Backend>(model, threads);
    if (!b->init(err)) return nullptr;
    return b;
}

} // namespace lore_embed
