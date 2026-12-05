#pragma once

#include "../core/gguf.h"

#include <cmath>
#include <cstdint>
#include <cstring>

#if defined(__aarch64__)
#include <arm_neon.h>
#endif

namespace lore_embed {

#if defined(__aarch64__)
// Fast accurate NEON expf (~1e-6 relative error, degree-5 minimax polynomial on [-ln2/2, ln2/2])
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

// Quantize one float32 row (length multiple of 32) to Q8_0 blocks for fast ARM dotprod GEMV/GEMM.
inline void quantize_row_q8_0(const float * __restrict x, BlockQ8_0 * __restrict y, int n) {
    int nb = n / 32;
    for (int b = 0; b < nb; ++b) {
        const float * xb = x + b * 32;
        float32x4_t vmax0 = vdupq_n_f32(0.0f);
        float32x4_t vmax1 = vdupq_n_f32(0.0f);
        for (int j = 0; j < 32; j += 8) {
            vmax0 = vmaxq_f32(vmax0, vabsq_f32(vld1q_f32(xb + j)));
            vmax1 = vmaxq_f32(vmax1, vabsq_f32(vld1q_f32(xb + j + 4)));
        }
        float amax = vmaxvq_f32(vmaxq_f32(vmax0, vmax1));
        float d = amax / 127.0f;
        float id = (d != 0.0f) ? (1.0f / d) : 0.0f;
        y[b].d = f32_to_fp16_bits(d);
        float32x4_t vid = vdupq_n_f32(id);
        for (int j = 0; j < 32; j += 4) {
            int32x4_t q = vcvtnq_s32_f32(vmulq_f32(vld1q_f32(xb + j), vid));
            y[b].qs[j + 0] = static_cast<int8_t>(vgetq_lane_s32(q, 0));
            y[b].qs[j + 1] = static_cast<int8_t>(vgetq_lane_s32(q, 1));
            y[b].qs[j + 2] = static_cast<int8_t>(vgetq_lane_s32(q, 2));
            y[b].qs[j + 3] = static_cast<int8_t>(vgetq_lane_s32(q, 3));
        }
    }
}

// Fast ARMv8.4 SDOT dot product between one Q4_0 weight row and one Q8_0 activation row (length = nb*32).
inline float dot_q4_0_q8_0(const BlockQ4_0 * __restrict w, const BlockQ8_0 * __restrict x, int nb) {
    const uint8x16_t m4b = vdupq_n_u8(0x0F);
    const int8x16_t  s8b = vdupq_n_s8(8);
    float sum = 0.0f;
    for (int b = 0; b < nb; ++b) {
        uint8x16_t q4 = vld1q_u8(w[b].qs);
        int8x16_t  w0 = vsubq_s8(vreinterpretq_s8_u8(vandq_u8(q4, m4b)), s8b);
        int8x16_t  w1 = vsubq_s8(vreinterpretq_s8_u8(vshrq_n_u8(q4, 4)), s8b);

        int8x16_t  x0 = vld1q_s8(x[b].qs);
        int8x16_t  x1 = vld1q_s8(x[b].qs + 16);

        int32x4_t acc = vdupq_n_s32(0);
#if defined(__ARM_FEATURE_DOTPROD)
        acc = vdotq_s32(acc, w0, x0);
        acc = vdotq_s32(acc, w1, x1);
#else
        int16x8_t p0 = vmull_s8(vget_low_s8(w0), vget_low_s8(x0));
        int16x8_t p1 = vmull_s8(vget_high_s8(w0), vget_high_s8(x0));
        int16x8_t p2 = vmull_s8(vget_low_s8(w1), vget_low_s8(x1));
        int16x8_t p3 = vmull_s8(vget_high_s8(w1), vget_high_s8(x1));
        acc = vaddq_s32(vpaddlq_s16(vaddq_s16(p0, p1)), vpaddlq_s16(vaddq_s16(p2, p3)));
#endif
        float dw = fp16_bits_to_f32(w[b].d);
        float dx = fp16_bits_to_f32(x[b].d);
        sum += static_cast<float>(vaddvq_s32(acc)) * (dw * dx);
    }
    return sum;
}

// 4-row unrolled Q4_0 x Q8_0 dot product: amortizes x loads 4x across output rows!
inline void dot4_q4_0_q8_0(
    const BlockQ4_0 * __restrict w0,
    const BlockQ4_0 * __restrict w1,
    const BlockQ4_0 * __restrict w2,
    const BlockQ4_0 * __restrict w3,
    const BlockQ8_0 * __restrict x,
    int nb,
    float & s0, float & s1, float & s2, float & s3) {
    const uint8x16_t m4b = vdupq_n_u8(0x0F);
    const int8x16_t  s8b = vdupq_n_s8(8);
    s0 = s1 = s2 = s3 = 0.0f;
    for (int b = 0; b < nb; ++b) {
        int8x16_t x0 = vld1q_s8(x[b].qs);
        int8x16_t x1 = vld1q_s8(x[b].qs + 16);
        float dx = fp16_bits_to_f32(x[b].d);

        #define ACC_ROW(wr, sr) { \
            uint8x16_t q4 = vld1q_u8((wr)[b].qs); \
            int8x16_t wl = vsubq_s8(vreinterpretq_s8_u8(vandq_u8(q4, m4b)), s8b); \
            int8x16_t wh = vsubq_s8(vreinterpretq_s8_u8(vshrq_n_u8(q4, 4)), s8b); \
            int32x4_t acc = vdupq_n_s32(0); \
            acc = vdotq_s32(acc, wl, x0); \
            acc = vdotq_s32(acc, wh, x1); \
            (sr) += static_cast<float>(vaddvq_s32(acc)) * (fp16_bits_to_f32((wr)[b].d) * dx); \
        }
        ACC_ROW(w0, s0);
        ACC_ROW(w1, s1);
        ACC_ROW(w2, s2);
        ACC_ROW(w3, s3);
        #undef ACC_ROW
    }
}
#endif

inline void layernorm_rows_cpu(
    const float * x,
    const float * __restrict w,
    float * y,
    int n_rows,
    int dim,
    float eps) {
    for (int r = 0; r < n_rows; ++r) {
        const float * xr = x + r * dim;
        float * yr = y + r * dim;
#if defined(__aarch64__)
        float32x4_t s0 = vdupq_n_f32(0.0f), s1 = vdupq_n_f32(0.0f);
        int i = 0;
        for (; i + 7 < dim; i += 8) {
            s0 = vaddq_f32(s0, vld1q_f32(xr + i));
            s1 = vaddq_f32(s1, vld1q_f32(xr + i + 4));
        }
        float sum = vaddvq_f32(vaddq_f32(s0, s1));
        for (; i < dim; ++i) sum += xr[i];
        float mean = sum / static_cast<float>(dim);
        float32x4_t vmean = vdupq_n_f32(mean);
        float32x4_t v0 = vdupq_n_f32(0.0f), v1 = vdupq_n_f32(0.0f);
        i = 0;
        for (; i + 7 < dim; i += 8) {
            float32x4_t d0 = vsubq_f32(vld1q_f32(xr + i), vmean);
            float32x4_t d1 = vsubq_f32(vld1q_f32(xr + i + 4), vmean);
            v0 = vfmaq_f32(v0, d0, d0);
            v1 = vfmaq_f32(v1, d1, d1);
        }
        float var = vaddvq_f32(vaddq_f32(v0, v1));
        for (; i < dim; ++i) { float d = xr[i] - mean; var += d * d; }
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
        for (int i = 0; i < dim; ++i) { float d = xr[i] - mean; var += d * d; }
        float inv = 1.0f / std::sqrt(var / static_cast<float>(dim) + eps);
        for (int i = 0; i < dim; ++i) yr[i] = (xr[i] - mean) * inv * w[i];
#endif
    }
}

inline void swiglu_rows_cpu(const float * __restrict x, float * __restrict y, int n_rows, int d_ff) {
    for (int r = 0; r < n_rows; ++r) {
        const float * gate = x + r * (2 * d_ff);
        const float * val  = gate + d_ff;
        float * out        = y + r * d_ff;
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

inline void softmax_inplace_cpu(float * __restrict row, int n) {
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
    for (int i = 0; i < n; ++i) { row[i] = std::exp(row[i] - maxv); sum += row[i]; }
    float inv = 1.0f / sum;
    for (int i = 0; i < n; ++i) row[i] *= inv;
#endif
}

} // namespace lore_embed
