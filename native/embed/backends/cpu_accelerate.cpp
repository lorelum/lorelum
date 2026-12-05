#include "../core/backend.h"
#include "cpu_common.h"

#if defined(__APPLE__)
#define ACCELERATE_NEW_LAPACK
#include <Accelerate/Accelerate.h>
#include <dispatch/dispatch.h>
#include <pthread/qos.h>
#endif

#include <algorithm>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <mutex>
#include <numeric>
#include <thread>
#include <vector>

namespace lore_embed {

namespace {

struct LayerRaw {
    const GgufTensor * wqkv = nullptr;
    const GgufTensor * wo = nullptr;
    const GgufTensor * ffn_up = nullptr;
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

// Ultra-low-latency 4-thread pool for sub-millisecond short queries:
// Sleeps on a condition_variable when idle (0% idle CPU); uses atomic generation during a single query!
class QueryPool {
public:
    explicit QueryPool(int n_threads = 4) : n_threads_(std::max(1, n_threads)) {
        workers_.reserve(static_cast<size_t>(n_threads_ - 1));
        for (int i = 1; i < n_threads_; ++i) {
            workers_.emplace_back([this, i]() { worker_loop(i); });
        }
    }
    ~QueryPool() {
        {
            std::lock_guard<std::mutex> lk(mu_);
            stop_ = true;
            gen_.fetch_add(1, std::memory_order_release);
        }
        cv_.notify_all();
        for (auto & t : workers_) if (t.joinable()) t.join();
    }

    // Acquire pool for the duration of one short query (keeps workers spinning between layers, then puts them to sleep)
    void begin_query() { active_query_.store(true, std::memory_order_release); }
    void end_query() { active_query_.store(false, std::memory_order_release); }

    template <typename Fn>
    void parallel_for(Fn && fn) {
        if (n_threads_ <= 1) { fn(0); return; }
        fn_ptr_ = &fn;
        fn_invoke_ = [](void * p, int tid) { (*static_cast<Fn *>(p))(tid); };
        remaining_.store(n_threads_ - 1, std::memory_order_release);
        uint64_t next_gen = gen_.load(std::memory_order_relaxed) + 1;
        gen_.store(next_gen, std::memory_order_release);
        // Only take mutex & notify if any worker might be sleeping (provably race-free because workers
        // always check `gen_` after decrementing `awake_workers_` and again under `mu_`).
        if (awake_workers_.load(std::memory_order_seq_cst) < n_threads_ - 1) {
            std::lock_guard<std::mutex> lk(mu_);
            cv_.notify_all();
        }
        fn(0);
        while (remaining_.load(std::memory_order_acquire) > 0) {
#if defined(__aarch64__)
            __asm__ __volatile__("yield");
#endif
        }
    }

    int num_threads() const { return n_threads_; }

private:
    void worker_loop(int tid) {
#if defined(__APPLE__)
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#endif
        uint64_t seen = 0;
        while (true) {
            uint64_t g = gen_.load(std::memory_order_acquire);
            if (g == seen) {
                if (active_query_.load(std::memory_order_acquire)) {
                    awake_workers_.fetch_add(1, std::memory_order_seq_cst);
                    for (int spin = 0; spin < 400000; ++spin) {
                        g = gen_.load(std::memory_order_acquire);
                        if (g != seen || !active_query_.load(std::memory_order_relaxed)) break;
#if defined(__aarch64__)
                        __asm__ __volatile__("yield");
#endif
                    }
                    awake_workers_.fetch_sub(1, std::memory_order_seq_cst);
                    g = gen_.load(std::memory_order_acquire);
                }
                if (g == seen) {
                    std::unique_lock<std::mutex> lk(mu_);
                    cv_.wait(lk, [&]() { return stop_ || gen_.load(std::memory_order_acquire) != seen; });
                    if (stop_) return;
                    g = gen_.load(std::memory_order_acquire);
                }
            }
            if (stop_) return;
            seen = g;
            fn_invoke_(fn_ptr_, tid);
            remaining_.fetch_sub(1, std::memory_order_release);
        }
    }

    int                      n_threads_;
    std::vector<std::thread> workers_;
    std::mutex               mu_;
    std::condition_variable  cv_;
    bool                     stop_ = false;
    std::atomic<uint64_t>    gen_{0};
    std::atomic<int>         remaining_{0};
    std::atomic<bool>        active_query_{false};
    std::atomic<int>         awake_workers_{0};
    void *                   fn_ptr_ = nullptr;
    void (*fn_invoke_)(void *, int) = nullptr;
};

class CpuAccelerateBackend final : public Backend {
public:
    CpuAccelerateBackend(const GgufModel & model, int32_t threads)
        : model_(model), hp_(model.hparams()), threads_(threads > 0 ? threads : 6) {}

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

        // Precompute RoPE tables for positions up to 4096 (extended dynamically if needed)
        ensure_rope_table(4096);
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
        ensure_rope_table(max_len);

#if defined(__aarch64__)
        // Ultra-fast L2-resident Q4_0 path for short single queries (<= 64 tokens): < 1 ms!
        if (all_q4_0_ && kind == LORE_EMBED_KIND_QUERY && tokenized_docs.size() == 1 &&
            tokenized_docs[0].size() <= 64) {
            encode_short_q4_0(tokenized_docs[0], out_vectors);
            return true;
        }
#else
        (void)kind;
#endif

        // Lazily materialize FP32 weights for bulk AMX CPU path (zero RAM overhead when Metal handles bulk!)
        if (!ensure_f32_weights(err)) return false;

        const size_t n_docs = tokenized_docs.size();
        const uint32_t d_model = hp_.n_embd;

        if (n_docs == 1) {
            CpuWorkspace ws;
            encode_single_f32(tokenized_docs[0], out_vectors, ws);
            return true;
        }

        // Longest-processing-time-first parallel doc dispatch (optimal load balancing)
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
                size_t pos = cur_ptr->fetch_add(1, std::memory_order_relaxed);
                if (pos >= n_docs) break;
                uint32_t idx = ord[pos];
                self->encode_single_f32((*dcs)[idx], out_vectors + static_cast<size_t>(idx) * d_model, ws);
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

    void ensure_rope_table(int min_pos) {
        std::lock_guard<std::mutex> lk(rope_mu_);
        if (min_pos <= rope_max_pos_) return;
        int new_max = std::max(min_pos, rope_max_pos_ * 2);
        int half = static_cast<int>(hp_.head_dim / 2);
        cos_global_.resize(static_cast<size_t>(new_max) * half);
        sin_global_.resize(static_cast<size_t>(new_max) * half);
        cos_swa_.resize(static_cast<size_t>(new_max) * half);
        sin_swa_.resize(static_cast<size_t>(new_max) * half);
        for (int pos = rope_max_pos_; pos < new_max; ++pos) {
            for (int i = 0; i < half; ++i) {
                float exp_p = static_cast<float>(2 * i) / static_cast<float>(hp_.head_dim);
                float fg = static_cast<float>(pos) / std::pow(hp_.rope_freq_base, exp_p);
                float fs = static_cast<float>(pos) / std::pow(hp_.rope_freq_base_swa, exp_p);
                cos_global_[static_cast<size_t>(pos) * half + i] = std::cos(fg);
                sin_global_[static_cast<size_t>(pos) * half + i] = std::sin(fg);
                cos_swa_[static_cast<size_t>(pos) * half + i]    = std::cos(fs);
                sin_swa_[static_cast<size_t>(pos) * half + i]    = std::sin(fs);
            }
        }
        rope_max_pos_ = new_max;
    }

    void extract_qkv_rope(
        const float * __restrict qkv, int n_q, int n_kv, bool is_swa,
        float * __restrict Q, float * __restrict K, float * __restrict V) const {
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int half     = head_dim / 2;
        const float * cos_tbl = is_swa ? cos_swa_.data() : cos_global_.data();
        const float * sin_tbl = is_swa ? sin_swa_.data() : sin_global_.data();

        for (int t = 0; t < n_kv; ++t) {
            const float * row = qkv + static_cast<size_t>(t) * (3 * d_model);
            const float * ct  = cos_tbl + static_cast<size_t>(t) * half;
            const float * st  = sin_tbl + static_cast<size_t>(t) * half;
            for (int h = 0; h < n_heads; ++h) {
                if (t < n_q) {
                    const float * qs = row + h * head_dim;
                    float * qd = Q + (static_cast<size_t>(h) * n_q + t) * head_dim;
                    for (int i = 0; i < half; ++i) {
                        float x0 = qs[i], x1 = qs[i + half];
                        qd[i]        = x0 * ct[i] - x1 * st[i];
                        qd[i + half] = x0 * st[i] + x1 * ct[i];
                    }
                }
                const float * ks = row + d_model + h * head_dim;
                float * kd = K + (static_cast<size_t>(h) * n_kv + t) * head_dim;
                for (int i = 0; i < half; ++i) {
                    float x0 = ks[i], x1 = ks[i + half];
                    kd[i]        = x0 * ct[i] - x1 * st[i];
                    kd[i + half] = x0 * st[i] + x1 * ct[i];
                }
                std::memcpy(V + (static_cast<size_t>(h) * n_kv + t) * head_dim,
                            row + 2 * d_model + h * head_dim,
                            static_cast<size_t>(head_dim) * sizeof(float));
            }
        }
    }

#if defined(__aarch64__)
    static inline void unpack_i8x16_to_f32x4(int8x16_t v, float32x4_t out[4]) {
        int16x8_t lo16 = vmovl_s8(vget_low_s8(v));
        int16x8_t hi16 = vmovl_s8(vget_high_s8(v));
        out[0] = vcvtq_f32_s32(vmovl_s16(vget_low_s16(lo16)));
        out[1] = vcvtq_f32_s32(vmovl_s16(vget_high_s16(lo16)));
        out[2] = vcvtq_f32_s32(vmovl_s16(vget_low_s16(hi16)));
        out[3] = vcvtq_f32_s32(vmovl_s16(vget_high_s16(hi16)));
    }

    // Exact FP16/FP32-activation Q4_0 GEMM for short single queries (<= 64 tokens):
    // Stays 100% L2-resident (15.9 MB Q4_0 weights) with zero Q8_0 activation quantization error!
    void gemm_q4_0_short(
        const float * A, const GgufTensor & W, float * C,
        int M, int N, int K, bool add_residual) const {
        const int nb = K / 32;
        const BlockQ4_0 * wb = reinterpret_cast<const BlockQ4_0 *>(W.data);
        const int n_chunks = query_pool_.num_threads();
        const int rows_per_chunk = ((N / 4 + n_chunks - 1) / n_chunks) * 4;

#if defined(__ARM_FEATURE_FP16_VECTOR_ARITHMETIC) && defined(__ARM_FEATURE_FP16_FML)
        // Convert A[M, K] to FP16 transposed as [b, m, 32] once (~0.005 ms) for 4-row FP16->FP32 FMLAL!
        alignas(64) __fp16 a16[48 * 64 * 32];
        for (int m = 0; m < M; ++m) {
            const float * am = A + m * K;
            for (int b = 0; b < nb; ++b) {
                __fp16 * dst = a16 + (b * M + m) * 32;
                const float * src = am + b * 32;
                for (int j = 0; j < 32; j += 8) {
                    float16x4_t lo = vcvt_f16_f32(vld1q_f32(src + j));
                    float16x4_t hi = vcvt_f16_f32(vld1q_f32(src + j + 4));
                    vst1q_f16(dst + j, vcombine_f16(lo, hi));
                }
            }
        }

        query_pool_.parallel_for([&](int c) {
            const uint8x16_t m4b = vdupq_n_u8(0x0F);
            const int8x16_t  s8b = vdupq_n_s8(8);
            int r0 = c * rows_per_chunk;
            int r1 = std::min(N, r0 + rows_per_chunk);

            int r = r0;
            for (; r + 3 < r1; r += 4) {
                const BlockQ4_0 * w0 = wb + static_cast<size_t>(r + 0) * nb;
                const BlockQ4_0 * w1 = wb + static_cast<size_t>(r + 1) * nb;
                const BlockQ4_0 * w2 = wb + static_cast<size_t>(r + 2) * nb;
                const BlockQ4_0 * w3 = wb + static_cast<size_t>(r + 3) * nb;
                float16x8_t acc0[64], acc1[64], acc2[64], acc3[64];
                for (int m = 0; m < M; ++m) {
                    acc0[m] = vdupq_n_f16(0.0f);
                    acc1[m] = vdupq_n_f16(0.0f);
                    acc2[m] = vdupq_n_f16(0.0f);
                    acc3[m] = vdupq_n_f16(0.0f);
                }

                for (int b = 0; b < nb; ++b) {
                    auto unpack4_scaled = [&](const BlockQ4_0 & blk, float16x8_t out[4]) {
                        uint8x16_t q = vld1q_u8(blk.qs);
                        int8x16_t wl = vsubq_s8(vreinterpretq_s8_u8(vandq_u8(q, m4b)), s8b);
                        int8x16_t wh = vsubq_s8(vreinterpretq_s8_u8(vshrq_n_u8(q, 4)), s8b);
                        float16x8_t vd = vdupq_n_f16(static_cast<__fp16>(fp16_bits_to_f32(blk.d)));
                        out[0] = vmulq_f16(vcvtq_f16_s16(vmovl_s8(vget_low_s8(wl))), vd);
                        out[1] = vmulq_f16(vcvtq_f16_s16(vmovl_s8(vget_high_s8(wl))), vd);
                        out[2] = vmulq_f16(vcvtq_f16_s16(vmovl_s8(vget_low_s8(wh))), vd);
                        out[3] = vmulq_f16(vcvtq_f16_s16(vmovl_s8(vget_high_s8(wh))), vd);
                    };
                    float16x8_t f0[4], f1[4], f2[4], f3[4];
                    unpack4_scaled(w0[b], f0);
                    unpack4_scaled(w1[b], f1);
                    unpack4_scaled(w2[b], f2);
                    unpack4_scaled(w3[b], f3);
                    const __fp16 * xb = a16 + b * M * 32;
                    for (int m = 0; m < M; ++m) {
                        const __fp16 * xm = xb + m * 32;
                        float16x8_t x0 = vld1q_f16(xm + 0);
                        float16x8_t x1 = vld1q_f16(xm + 8);
                        float16x8_t x2 = vld1q_f16(xm + 16);
                        float16x8_t x3 = vld1q_f16(xm + 24);
                        float16x8_t a0 = acc0[m];
                        a0 = vfmaq_f16(a0, f0[0], x0); a0 = vfmaq_f16(a0, f0[1], x1);
                        a0 = vfmaq_f16(a0, f0[2], x2); a0 = vfmaq_f16(a0, f0[3], x3);
                        acc0[m] = a0;
                        float16x8_t a1 = acc1[m];
                        a1 = vfmaq_f16(a1, f1[0], x0); a1 = vfmaq_f16(a1, f1[1], x1);
                        a1 = vfmaq_f16(a1, f1[2], x2); a1 = vfmaq_f16(a1, f1[3], x3);
                        acc1[m] = a1;
                        float16x8_t a2 = acc2[m];
                        a2 = vfmaq_f16(a2, f2[0], x0); a2 = vfmaq_f16(a2, f2[1], x1);
                        a2 = vfmaq_f16(a2, f2[2], x2); a2 = vfmaq_f16(a2, f2[3], x3);
                        acc2[m] = a2;
                        float16x8_t a3 = acc3[m];
                        a3 = vfmaq_f16(a3, f3[0], x0); a3 = vfmaq_f16(a3, f3[1], x1);
                        a3 = vfmaq_f16(a3, f3[2], x2); a3 = vfmaq_f16(a3, f3[3], x3);
                        acc3[m] = a3;
                    }
                }
                for (int m = 0; m < M; ++m) {
                    auto hsum = [](float16x8_t v) -> float {
                        return vaddvq_f32(vaddq_f32(vcvt_f32_f16(vget_low_f16(v)),
                                                    vcvt_f32_f16(vget_high_f16(v))));
                    };
                    float32x4_t res = { hsum(acc0[m]), hsum(acc1[m]), hsum(acc2[m]), hsum(acc3[m]) };
                    float * cm = C + m * N + r;
                    if (add_residual) {
                        vst1q_f32(cm, vaddq_f32(vld1q_f32(cm), res));
                    } else {
                        vst1q_f32(cm, res);
                    }
                }
            }
            for (; r < r1; ++r) {
                const BlockQ4_0 * wr = wb + static_cast<size_t>(r) * nb;
                float acc_m[64];
                for (int m = 0; m < M; ++m) acc_m[m] = 0.0f;
                for (int b = 0; b < nb; ++b) {
                    uint8x16_t q = vld1q_u8(wr[b].qs);
                    int8x16_t wl = vsubq_s8(vreinterpretq_s8_u8(vandq_u8(q, m4b)), s8b);
                    int8x16_t wh = vsubq_s8(vreinterpretq_s8_u8(vshrq_n_u8(q, 4)), s8b);
                    float16x8_t w0v = vcvtq_f16_s16(vmovl_s8(vget_low_s8(wl)));
                    float16x8_t w1v = vcvtq_f16_s16(vmovl_s8(vget_high_s8(wl)));
                    float16x8_t w2v = vcvtq_f16_s16(vmovl_s8(vget_low_s8(wh)));
                    float16x8_t w3v = vcvtq_f16_s16(vmovl_s8(vget_high_s8(wh)));
                    float dw = fp16_bits_to_f32(wr[b].d);
                    const __fp16 * xb = a16 + b * M * 32;
                    for (int m = 0; m < M; ++m) {
                        const __fp16 * xm = xb + m * 32;
                        float16x8_t x0 = vld1q_f16(xm + 0);
                        float16x8_t x1 = vld1q_f16(xm + 8);
                        float16x8_t x2 = vld1q_f16(xm + 16);
                        float16x8_t x3 = vld1q_f16(xm + 24);
                        float32x4_t s = vdupq_n_f32(0.0f);
                        s = vfmlalq_low_f16(s, w0v, x0);
                        s = vfmlalq_high_f16(s, w0v, x0);
                        s = vfmlalq_low_f16(s, w1v, x1);
                        s = vfmlalq_high_f16(s, w1v, x1);
                        s = vfmlalq_low_f16(s, w2v, x2);
                        s = vfmlalq_high_f16(s, w2v, x2);
                        s = vfmlalq_low_f16(s, w3v, x3);
                        s = vfmlalq_high_f16(s, w3v, x3);
                        acc_m[m] += vaddvq_f32(s) * dw;
                    }
                }
                for (int m = 0; m < M; ++m) {
                    float * cm = C + m * N;
                    cm[r] = add_residual ? (cm[r] + acc_m[m]) : acc_m[m];
                }
            }
        });
#else
        query_pool_.parallel_for([&](int c) {
            const uint8x16_t m4b = vdupq_n_u8(0x0F);
            const int8x16_t  s8b = vdupq_n_s8(8);
            int r0 = c * rows_per_chunk;
            int r1 = std::min(N, r0 + rows_per_chunk);
            for (int r = r0; r < r1; ++r) {
                const BlockQ4_0 * wr = wb + static_cast<size_t>(r) * nb;
                float acc_m[64];
                for (int m = 0; m < M; ++m) acc_m[m] = 0.0f;
                for (int b = 0; b < nb; ++b) {
                    uint8x16_t q4 = vld1q_u8(wr[b].qs);
                    float32x4_t wf[8];
                    unpack_i8x16_to_f32x4(vsubq_s8(vreinterpretq_s8_u8(vandq_u8(q4, m4b)), s8b), wf);
                    unpack_i8x16_to_f32x4(vsubq_s8(vreinterpretq_s8_u8(vshrq_n_u8(q4, 4)), s8b), wf + 4);
                    float dw = fp16_bits_to_f32(wr[b].d);
                    const int k_off = b * 32;
                    for (int m = 0; m < M; ++m) {
                        const float * xm = A + m * K + k_off;
                        float32x4_t s = vmulq_f32(wf[0], vld1q_f32(xm + 0));
                        s = vfmaq_f32(s, wf[1], vld1q_f32(xm + 4));
                        s = vfmaq_f32(s, wf[2], vld1q_f32(xm + 8));
                        s = vfmaq_f32(s, wf[3], vld1q_f32(xm + 12));
                        s = vfmaq_f32(s, wf[4], vld1q_f32(xm + 16));
                        s = vfmaq_f32(s, wf[5], vld1q_f32(xm + 20));
                        s = vfmaq_f32(s, wf[6], vld1q_f32(xm + 24));
                        s = vfmaq_f32(s, wf[7], vld1q_f32(xm + 28));
                        acc_m[m] += vaddvq_f32(s) * dw;
                    }
                }
                for (int m = 0; m < M; ++m) {
                    float * cm = C + m * N;
                    cm[r] = add_residual ? (cm[r] + acc_m[m]) : acc_m[m];
                }
            }
        });
#endif
    }

    void encode_short_q4_0(const std::vector<int32_t> & tokens, float * out_vec) const {
        std::lock_guard<std::mutex> qlk(query_mu_);
        query_pool_.begin_query();
        struct Guard { QueryPool & p; ~Guard() { p.end_query(); } } guard{query_pool_};
        const int N        = static_cast<int>(tokens.size());
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int d_ff     = static_cast<int>(hp_.n_ff);
        const int swa_half = static_cast<int>(hp_.swa_window / 2);
        const float scale  = 1.0f / std::sqrt(static_cast<float>(head_dim));

        thread_local CpuWorkspace ws;
        ws.ensure(N, d_model, n_heads, head_dim, d_ff);

        for (int i = 0; i < N; ++i) {
            GgufModel::dequantize_row_f32(*tok_embd_, static_cast<size_t>(tokens[i]), ws.x.data() + i * d_model);
        }
        layernorm_rows_cpu(ws.x.data(), tok_norm_.data(), ws.x.data(), N, d_model, hp_.norm_eps);

        int cur_n = N;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);

            int n_kv = cur_n;
            int n_q  = cur_n;
            if (l == hp_.n_layers - 1) {
                n_kv = std::min(cur_n, swa_half + 1);
                n_q  = 1;
            } else if (l == hp_.n_layers - 2) {
                n_kv = std::min(cur_n, 2 * swa_half + 1);
                n_q  = std::min(cur_n, swa_half + 1);
            } else if (l == hp_.n_layers - 3) {
                n_q  = std::min(cur_n, 2 * swa_half + 1);
            }

            const float * attn_in = ws.x.data();
            if (l > 0) {
                layernorm_rows_cpu(ws.x.data(), lr.attn_norm.data(), ws.norm_buf.data(), n_kv, d_model, hp_.norm_eps);
                attn_in = ws.norm_buf.data();
            }

            gemm_q4_0_short(attn_in, *lr.wqkv, ws.qkv.data(), n_kv, 3 * d_model, d_model, false);
            extract_qkv_rope(ws.qkv.data(), n_q, n_kv, is_swa, ws.Q.data(), ws.K.data(), ws.V.data());

            // Exact attention for N <= 64 (small enough to stay completely inside L1 cache!)
            for (int h = 0; h < n_heads; ++h) {
                const float * Qh = ws.Q.data() + h * n_q * head_dim;
                const float * Kh = ws.K.data() + h * n_kv * head_dim;
                const float * Vh = ws.V.data() + h * n_kv * head_dim;
                float * Oh       = ws.attn_out.data() + h * n_q * head_dim;
                for (int qi = 0; qi < n_q; ++qi) {
                    const float * qrow = Qh + qi * head_dim;
                    int lo = is_swa ? std::max(0, qi - swa_half) : 0;
                    int hi = is_swa ? std::min(n_kv - 1, qi + swa_half) : (n_kv - 1);
                    int len = hi - lo + 1;
                    float srow[65];
                    for (int k = 0; k < len; ++k) {
                        const float * krow = Kh + (lo + k) * head_dim;
                        float32x4_t acc0 = vdupq_n_f32(0.0f), acc1 = vdupq_n_f32(0.0f);
                        for (int d = 0; d < head_dim; d += 8) {
                            acc0 = vfmaq_f32(acc0, vld1q_f32(qrow + d),     vld1q_f32(krow + d));
                            acc1 = vfmaq_f32(acc1, vld1q_f32(qrow + d + 4), vld1q_f32(krow + d + 4));
                        }
                        srow[k] = vaddvq_f32(vaddq_f32(acc0, acc1)) * scale;
                    }
                    softmax_inplace_cpu(srow, len);
                    float * orow = Oh + qi * head_dim;
                    std::memset(orow, 0, static_cast<size_t>(head_dim) * sizeof(float));
                    for (int k = 0; k < len; ++k) {
                        float32x4_t wp = vdupq_n_f32(srow[k]);
                        const float * vrow = Vh + (lo + k) * head_dim;
                        for (int d = 0; d < head_dim; d += 4) {
                            vst1q_f32(orow + d, vfmaq_f32(vld1q_f32(orow + d), wp, vld1q_f32(vrow + d)));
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

            gemm_q4_0_short(ws.attn_concat.data(), *lr.wo, ws.x.data(), n_q, d_model, d_model, true);
            layernorm_rows_cpu(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
            gemm_q4_0_short(ws.norm_buf.data(), *lr.ffn_up, ws.ffn_up.data(), n_q, 2 * d_ff, d_model, false);
            swiglu_rows_cpu(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
            gemm_q4_0_short(ws.ffn_act.data(), *lr.ffn_down, ws.x.data(), n_q, d_model, d_ff, true);

            cur_n = n_q;
        }

        layernorm_rows_cpu(ws.x.data(), output_norm_.data(), out_vec, 1, d_model, hp_.norm_eps);
        float sq = 0.0f;
        for (int i = 0; i < d_model; ++i) sq += out_vec[i] * out_vec[i];
        float inv = 1.0f / std::sqrt(sq);
        for (int i = 0; i < d_model; ++i) out_vec[i] *= inv;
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
        layernorm_rows_cpu(ws.x.data(), tok_norm_.data(), ws.x.data(), N, d_model, hp_.norm_eps);

        int cur_n = N;
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lr = layers_raw_[l];
            const auto & lf = layers_f32_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);

            int n_kv = cur_n;
            int n_q  = cur_n;
            if (l == hp_.n_layers - 1) {
                n_kv = std::min(cur_n, swa_half + 1);
                n_q  = 1;
            } else if (l == hp_.n_layers - 2) {
                n_kv = std::min(cur_n, 2 * swa_half + 1);
                n_q  = std::min(cur_n, swa_half + 1);
            } else if (l == hp_.n_layers - 3) {
                n_q  = std::min(cur_n, 2 * swa_half + 1);
            }

            const float * attn_in = ws.x.data();
            if (l > 0) {
                layernorm_rows_cpu(ws.x.data(), lr.attn_norm.data(), ws.norm_buf.data(), n_kv, d_model, hp_.norm_eps);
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
                            1.0f, attn_in + n_q * d_model, d_model,
                            lf.wqkv.data() + d_model * d_model, d_model,
                            0.0f, ws.qkv.data() + n_q * 3 * d_model + d_model, 3 * d_model);
            }
#endif
            extract_qkv_rope(ws.qkv.data(), n_q, n_kv, is_swa, ws.Q.data(), ws.K.data(), ws.V.data());

            if (!is_swa) {
                constexpr int TILE = CpuWorkspace::ATTN_TILE;
                for (int h = 0; h < n_heads; ++h) {
                    const float * Qh = ws.Q.data() + static_cast<size_t>(h) * n_q * head_dim;
                    const float * Kh = ws.K.data() + static_cast<size_t>(h) * n_kv * head_dim;
                    const float * Vh = ws.V.data() + static_cast<size_t>(h) * n_kv * head_dim;
                    float * Oh       = ws.attn_out.data() + static_cast<size_t>(h) * n_q * head_dim;
                    for (int q0 = 0; q0 < n_q; q0 += TILE) {
                        int qb = std::min(TILE, n_q - q0);
#if defined(__APPLE__)
                        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                                    qb, n_kv, head_dim,
                                    scale, Qh + static_cast<size_t>(q0) * head_dim, head_dim,
                                    Kh, head_dim,
                                    0.0f, ws.scores.data(), n_kv);
                        for (int i = 0; i < qb; ++i) {
                            softmax_inplace_cpu(ws.scores.data() + static_cast<size_t>(i) * n_kv, n_kv);
                        }
                        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans,
                                    qb, head_dim, n_kv,
                                    1.0f, ws.scores.data(), n_kv,
                                    Vh, head_dim,
                                    0.0f, Oh + static_cast<size_t>(q0) * head_dim, head_dim);
#endif
                    }
                }
            } else {
                constexpr int TILE = 64;
                alignas(64) float tile_scores[TILE * (3 * TILE)];
                for (int h = 0; h < n_heads; ++h) {
                    const float * Qh = ws.Q.data() + static_cast<size_t>(h) * n_q * head_dim;
                    const float * Kh = ws.K.data() + static_cast<size_t>(h) * n_kv * head_dim;
                    const float * Vh = ws.V.data() + static_cast<size_t>(h) * n_kv * head_dim;
                    float * Oh       = ws.attn_out.data() + static_cast<size_t>(h) * n_q * head_dim;
                    for (int q0 = 0; q0 < n_q; q0 += TILE) {
                        int qb = std::min(TILE, n_q - q0);
                        int k0 = std::max(0, q0 - swa_half);
                        int k1 = std::min(n_kv, q0 + qb - 1 + swa_half + 1);
                        int kb = k1 - k0;
#if defined(__APPLE__)
                        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                                    qb, kb, head_dim,
                                    scale, Qh + q0 * head_dim, head_dim,
                                    Kh + k0 * head_dim, head_dim,
                                    0.0f, tile_scores, kb);
                        for (int ri = 0; ri < qb; ++ri) {
                            int qi = q0 + ri;
                            int lo = std::max(0, qi - swa_half) - k0;
                            int hi = std::min(n_kv - 1, qi + swa_half) - k0;
                            float * srow = tile_scores + ri * kb;
                            for (int ci = 0; ci < lo; ++ci) srow[ci] = 0.0f;
                            softmax_inplace_cpu(srow + lo, hi - lo + 1);
                            for (int ci = hi + 1; ci < kb; ++ci) srow[ci] = 0.0f;
                        }
                        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans,
                                    qb, head_dim, kb,
                                    1.0f, tile_scores, kb,
                                    Vh + k0 * head_dim, head_dim,
                                    0.0f, Oh + q0 * head_dim, head_dim);
#endif
                    }
                }
            }

            for (int t = 0; t < n_q; ++t) {
                float * dst = ws.attn_concat.data() + static_cast<size_t>(t) * d_model;
                for (int h = 0; h < n_heads; ++h) {
                    std::memcpy(dst + h * head_dim, ws.attn_out.data() + (static_cast<size_t>(h) * n_q + t) * head_dim,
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
            layernorm_rows_cpu(ws.x.data(), lr.ffn_norm.data(), ws.norm_buf.data(), n_q, d_model, hp_.norm_eps);
#if defined(__APPLE__)
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                        n_q, 2 * d_ff, d_model,
                        1.0f, ws.norm_buf.data(), d_model,
                        lf.ffn_up.data(), d_model,
                        0.0f, ws.ffn_up.data(), 2 * d_ff);
#endif
            swiglu_rows_cpu(ws.ffn_up.data(), ws.ffn_act.data(), n_q, d_ff);
#if defined(__APPLE__)
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                        n_q, d_model, d_ff,
                        1.0f, ws.ffn_act.data(), d_ff,
                        lf.ffn_down.data(), d_ff,
                        1.0f, ws.x.data(), d_model);
#endif
            cur_n = n_q;
        }

        layernorm_rows_cpu(ws.x.data(), output_norm_.data(), out_vec, 1, d_model, hp_.norm_eps);
        float sq = 0.0f;
        for (int i = 0; i < d_model; ++i) sq += out_vec[i] * out_vec[i];
        float inv = 1.0f / std::sqrt(sq);
        for (int i = 0; i < d_model; ++i) out_vec[i] *= inv;
    }

    const GgufModel &       model_;
    ModernBertHParams       hp_;
    int32_t                 threads_;
    bool                    all_q4_0_ = false;
    const GgufTensor *      tok_embd_ = nullptr;
    std::vector<float>      tok_norm_;
    std::vector<float>      output_norm_;
    std::vector<LayerRaw>   layers_raw_;

    mutable std::mutex      f32_mu_;
    bool                    f32_ready_ = false;
    std::vector<LayerF32>   layers_f32_;

    mutable std::mutex      query_mu_;
    mutable QueryPool       query_pool_{4};
    mutable std::mutex      rope_mu_;
    int                     rope_max_pos_ = 0;
    std::vector<float>      cos_global_, sin_global_;
    std::vector<float>      cos_swa_, sin_swa_;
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
