#pragma once

#include "../../core/gguf.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>

#if defined(__aarch64__)
#include <arm_neon.h>
#endif

namespace lore_embed::cpu {

#if defined(__aarch64__)
// Fast accurate NEON expf (~1e-6 relative error, degree-5 minimax polynomial on [-ln2/2, ln2/2]).
inline float32x4_t vexpq_f32_fast(float32x4_t x) {
    const float32x4_t lo = vdupq_n_f32(-87.33654475f);
    const float32x4_t hi = vdupq_n_f32(88.72283905f);
    x = vmaxq_f32(vminq_f32(x, hi), lo);

    const float32x4_t log2e  = vdupq_n_f32(1.44269504088896341f);
    const float32x4_t ln2_hi = vdupq_n_f32(0.693359375f);
    const float32x4_t ln2_lo = vdupq_n_f32(-2.12194440e-4f);

    float32x4_t z = vrndnq_f32(vmulq_f32(x, log2e));
    float32x4_t r = vfmsq_f32(x, z, ln2_hi);
    r = vfmsq_f32(r, z, ln2_lo);

    float32x4_t p = vdupq_n_f32(1.9875691500e-4f);
    p = vfmaq_f32(vdupq_n_f32(1.3981999507e-3f), p, r);
    p = vfmaq_f32(vdupq_n_f32(8.3334519073e-3f), p, r);
    p = vfmaq_f32(vdupq_n_f32(4.1665795894e-2f), p, r);
    p = vfmaq_f32(vdupq_n_f32(1.6666665459e-1f), p, r);
    p = vfmaq_f32(vdupq_n_f32(5.0000001201e-1f), p, r);
    float32x4_t r2 = vmulq_f32(r, r);
    float32x4_t y  = vfmaq_f32(vaddq_f32(vdupq_n_f32(1.0f), r), p, r2);

    int32x4_t n = vcvtq_s32_f32(z);
    int32x4_t pow2n = vshlq_n_s32(vaddq_s32(n, vdupq_n_s32(127)), 23);
    return vmulq_f32(y, vreinterpretq_f32_s32(pow2n));
}

inline void unpack_i8x16_to_f32x4(int8x16_t v, float32x4_t out[4]) {
    int16x8_t lo16 = vmovl_s8(vget_low_s8(v));
    int16x8_t hi16 = vmovl_s8(vget_high_s8(v));
    out[0] = vcvtq_f32_s32(vmovl_s16(vget_low_s16(lo16)));
    out[1] = vcvtq_f32_s32(vmovl_s16(vget_high_s16(lo16)));
    out[2] = vcvtq_f32_s32(vmovl_s16(vget_low_s16(hi16)));
    out[3] = vcvtq_f32_s32(vmovl_s16(vget_high_s16(hi16)));
}
#endif

// LayerNorm over rows; `x` and `y` may alias for in-place normalization.
inline void layernorm_rows(
    const float * x,
    const float * __restrict w,
    float * y,
    int n_rows,
    int dim,
    float eps) {
    for (int r = 0; r < n_rows; ++r) {
        const float * xr = x + static_cast<size_t>(r) * dim;
        float * yr = y + static_cast<size_t>(r) * dim;
#if defined(__aarch64__)
        float32x4_t s0 = vdupq_n_f32(0.0f);
        float32x4_t s1 = vdupq_n_f32(0.0f);
        int i = 0;
        for (; i + 7 < dim; i += 8) {
            s0 = vaddq_f32(s0, vld1q_f32(xr + i));
            s1 = vaddq_f32(s1, vld1q_f32(xr + i + 4));
        }
        float sum = vaddvq_f32(vaddq_f32(s0, s1));
        for (; i < dim; ++i) sum += xr[i];
        float mean = sum / static_cast<float>(dim);
        float32x4_t vmean = vdupq_n_f32(mean);
        float32x4_t v0 = vdupq_n_f32(0.0f);
        float32x4_t v1 = vdupq_n_f32(0.0f);
        i = 0;
        for (; i + 7 < dim; i += 8) {
            float32x4_t d0 = vsubq_f32(vld1q_f32(xr + i), vmean);
            float32x4_t d1 = vsubq_f32(vld1q_f32(xr + i + 4), vmean);
            v0 = vfmaq_f32(v0, d0, d0);
            v1 = vfmaq_f32(v1, d1, d1);
        }
        float var = vaddvq_f32(vaddq_f32(v0, v1));
        for (; i < dim; ++i) {
            float d = xr[i] - mean;
            var += d * d;
        }
        float inv = 1.0f / std::sqrt(var / static_cast<float>(dim) + eps);
        float32x4_t vinv = vdupq_n_f32(inv);
        i = 0;
        for (; i + 7 < dim; i += 8) {
            float32x4_t d0 = vsubq_f32(vld1q_f32(xr + i), vmean);
            float32x4_t d1 = vsubq_f32(vld1q_f32(xr + i + 4), vmean);
            vst1q_f32(yr + i,     vmulq_f32(vmulq_f32(d0, vinv), vld1q_f32(w + i)));
            vst1q_f32(yr + i + 4, vmulq_f32(vmulq_f32(d1, vinv), vld1q_f32(w + i + 4)));
        }
        for (; i < dim; ++i) yr[i] = (xr[i] - mean) * inv * w[i];
#else
        float sum = 0.0f;
        for (int i = 0; i < dim; ++i) sum += xr[i];
        float mean = sum / static_cast<float>(dim);
        float var = 0.0f;
        for (int i = 0; i < dim; ++i) {
            float d = xr[i] - mean;
            var += d * d;
        }
        float inv = 1.0f / std::sqrt(var / static_cast<float>(dim) + eps);
        for (int i = 0; i < dim; ++i) yr[i] = (xr[i] - mean) * inv * w[i];
#endif
    }
}

inline void swiglu_rows(const float * __restrict x, float * __restrict y, int n_rows, int d_ff) {
    for (int r = 0; r < n_rows; ++r) {
        const float * gate = x + static_cast<size_t>(r) * (2 * d_ff);
        const float * val  = gate + d_ff;
        float * out        = y + static_cast<size_t>(r) * d_ff;
#if defined(__aarch64__)
        const float32x4_t one = vdupq_n_f32(1.0f);
        int i = 0;
        for (; i + 7 < d_ff; i += 8) {
            float32x4_t g0 = vld1q_f32(gate + i);
            float32x4_t g1 = vld1q_f32(gate + i + 4);
            float32x4_t v0 = vld1q_f32(val + i);
            float32x4_t v1 = vld1q_f32(val + i + 4);
            float32x4_t e0 = vexpq_f32_fast(vnegq_f32(g0));
            float32x4_t e1 = vexpq_f32_fast(vnegq_f32(g1));
            vst1q_f32(out + i,     vmulq_f32(vdivq_f32(g0, vaddq_f32(one, e0)), v0));
            vst1q_f32(out + i + 4, vmulq_f32(vdivq_f32(g1, vaddq_f32(one, e1)), v1));
        }
        for (; i < d_ff; ++i) out[i] = (gate[i] / (1.0f + std::exp(-gate[i]))) * val[i];
#else
        for (int i = 0; i < d_ff; ++i) out[i] = (gate[i] / (1.0f + std::exp(-gate[i]))) * val[i];
#endif
    }
}

inline void softmax_inplace(float * __restrict row, int n) {
#if defined(__aarch64__)
    int i = 0;
    float32x4_t vmax = vdupq_n_f32(-1e30f);
    for (; i + 3 < n; i += 4) vmax = vmaxq_f32(vmax, vld1q_f32(row + i));
    float maxv = vmaxvq_f32(vmax);
    for (; i < n; ++i) if (row[i] > maxv) maxv = row[i];

    float32x4_t vm = vdupq_n_f32(maxv);
    float32x4_t vsum = vdupq_n_f32(0.0f);
    i = 0;
    for (; i + 3 < n; i += 4) {
        float32x4_t e = vexpq_f32_fast(vsubq_f32(vld1q_f32(row + i), vm));
        vst1q_f32(row + i, e);
        vsum = vaddq_f32(vsum, e);
    }
    float sum = vaddvq_f32(vsum);
    for (; i < n; ++i) {
        float e = std::exp(row[i] - maxv);
        row[i] = e;
        sum += e;
    }
    float inv = 1.0f / sum;
    float32x4_t vinv = vdupq_n_f32(inv);
    i = 0;
    for (; i + 3 < n; i += 4) vst1q_f32(row + i, vmulq_f32(vld1q_f32(row + i), vinv));
    for (; i < n; ++i) row[i] *= inv;
#else
    float maxv = row[0];
    for (int i = 1; i < n; ++i) if (row[i] > maxv) maxv = row[i];
    float sum = 0.0f;
    for (int i = 0; i < n; ++i) {
        row[i] = std::exp(row[i] - maxv);
        sum += row[i];
    }
    float inv = 1.0f / sum;
    for (int i = 0; i < n; ++i) row[i] *= inv;
#endif
}

inline void l2_normalize_inplace(float * vec, int dim) {
    float sq = 0.0f;
    for (int i = 0; i < dim; ++i) sq += vec[i] * vec[i];
    float inv = 1.0f / std::sqrt(sq);
    for (int i = 0; i < dim; ++i) vec[i] *= inv;
}

#if defined(__aarch64__)
// L2-resident Q4_0 GEMM for short single queries (M <= 64, K <= 1536) without Q8_0 activation quantization.
template <typename Pool>
inline void gemm_q4_0_short_neon(
    Pool & pool,
    const float * A,
    const GgufTensor & W,
    float * C,
    int M,
    int N,
    int K,
    bool add_residual) {
    const int nb = K / 32;
    const BlockQ4_0 * wb = reinterpret_cast<const BlockQ4_0 *>(W.data);
    const int n_chunks = pool.num_threads();
    const int rows_per_chunk = ((N / 4 + n_chunks - 1) / n_chunks) * 4;

#if defined(__ARM_FEATURE_FP16_VECTOR_ARITHMETIC)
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

    pool.parallel_for([&](int c) {
        const uint8x16_t m4b = vdupq_n_u8(0x0F);
        const int8x16_t  s8b = vdupq_n_s8(8);
        int r0 = c * rows_per_chunk;
        int r1 = std::min(N, r0 + rows_per_chunk);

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
        auto hsum16 = [](float16x8_t v) -> float {
            return vaddvq_f32(vaddq_f32(vcvt_f32_f16(vget_low_f16(v)),
                                        vcvt_f32_f16(vget_high_f16(v))));
        };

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
                    auto mac4 = [&](float16x8_t a, const float16x8_t f[4]) {
                        a = vfmaq_f16(a, f[0], x0);
                        a = vfmaq_f16(a, f[1], x1);
                        a = vfmaq_f16(a, f[2], x2);
                        return vfmaq_f16(a, f[3], x3);
                    };
                    acc0[m] = mac4(acc0[m], f0);
                    acc1[m] = mac4(acc1[m], f1);
                    acc2[m] = mac4(acc2[m], f2);
                    acc3[m] = mac4(acc3[m], f3);
                }
            }
            for (int m = 0; m < M; ++m) {
                float32x4_t res = { hsum16(acc0[m]), hsum16(acc1[m]), hsum16(acc2[m]), hsum16(acc3[m]) };
                float * cm = C + m * N + r;
                vst1q_f32(cm, add_residual ? vaddq_f32(vld1q_f32(cm), res) : res);
            }
        }
        for (; r < r1; ++r) {
            const BlockQ4_0 * wr = wb + static_cast<size_t>(r) * nb;
            float16x8_t acc[64];
            for (int m = 0; m < M; ++m) acc[m] = vdupq_n_f16(0.0f);
            for (int b = 0; b < nb; ++b) {
                float16x8_t f[4];
                unpack4_scaled(wr[b], f);
                const __fp16 * xb = a16 + b * M * 32;
                for (int m = 0; m < M; ++m) {
                    const __fp16 * xm = xb + m * 32;
                    float16x8_t a = acc[m];
                    a = vfmaq_f16(a, f[0], vld1q_f16(xm + 0));
                    a = vfmaq_f16(a, f[1], vld1q_f16(xm + 8));
                    a = vfmaq_f16(a, f[2], vld1q_f16(xm + 16));
                    acc[m] = vfmaq_f16(a, f[3], vld1q_f16(xm + 24));
                }
            }
            for (int m = 0; m < M; ++m) {
                float * cm = C + m * N;
                float val = hsum16(acc[m]);
                cm[r] = add_residual ? (cm[r] + val) : val;
            }
        }
    });
#else
    pool.parallel_for([&](int c) {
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
#endif

} // namespace lore_embed::cpu
