#include "dispatch.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <smmintrin.h>

namespace lore_embed::x64 {

namespace {

constexpr int kSseMr = 4;
constexpr int kSseNr = 8;

inline float hsum_ps(__m128 v) {
    __m128 shuf = _mm_movehdup_ps(v);
    __m128 sums = _mm_add_ps(v, shuf);
    shuf = _mm_movehl_ps(shuf, sums);
    sums = _mm_add_ss(sums, shuf);
    return _mm_cvtss_f32(sums);
}

// Fast degree-5 minimax expf (~1e-6 relative error) using SSE4.2.
inline __m128 exp_ps_sse(__m128 x) {
    const __m128 lo = _mm_set1_ps(-87.33654475f);
    const __m128 hi = _mm_set1_ps(88.72283905f);
    x = _mm_max_ps(_mm_min_ps(x, hi), lo);

    const __m128 log2e  = _mm_set1_ps(1.44269504088896341f);
    const __m128 ln2_hi = _mm_set1_ps(0.693359375f);
    const __m128 ln2_lo = _mm_set1_ps(-2.12194440e-4f);

    __m128 z = _mm_round_ps(_mm_mul_ps(x, log2e), _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC);
    __m128 r = _mm_sub_ps(x, _mm_mul_ps(z, ln2_hi));
    r = _mm_sub_ps(r, _mm_mul_ps(z, ln2_lo));

    __m128 p = _mm_set1_ps(1.9875691500e-4f);
    p = _mm_add_ps(_mm_mul_ps(p, r), _mm_set1_ps(1.3981999507e-3f));
    p = _mm_add_ps(_mm_mul_ps(p, r), _mm_set1_ps(8.3334519073e-3f));
    p = _mm_add_ps(_mm_mul_ps(p, r), _mm_set1_ps(4.1665795894e-2f));
    p = _mm_add_ps(_mm_mul_ps(p, r), _mm_set1_ps(1.6666665459e-1f));
    p = _mm_add_ps(_mm_mul_ps(p, r), _mm_set1_ps(5.0000001201e-1f));
    __m128 r2 = _mm_mul_ps(r, r);
    __m128 y = _mm_add_ps(_mm_add_ps(_mm_set1_ps(1.0f), r), _mm_mul_ps(p, r2));

    __m128i n = _mm_cvtps_epi32(z);
    __m128i pow2n = _mm_slli_epi32(_mm_add_epi32(n, _mm_set1_epi32(127)), 23);
    return _mm_mul_ps(y, _mm_castsi128_ps(pow2n));
}

void micro_4x8_sse(
    const float * A, int lda,
    const float * B,
    float * C, int ldc,
    int kb, bool acc) {
    __m128 c00, c01, c10, c11, c20, c21, c30, c31;
    if (acc) {
        c00 = _mm_loadu_ps(C + 0 * ldc + 0); c01 = _mm_loadu_ps(C + 0 * ldc + 4);
        c10 = _mm_loadu_ps(C + 1 * ldc + 0); c11 = _mm_loadu_ps(C + 1 * ldc + 4);
        c20 = _mm_loadu_ps(C + 2 * ldc + 0); c21 = _mm_loadu_ps(C + 2 * ldc + 4);
        c30 = _mm_loadu_ps(C + 3 * ldc + 0); c31 = _mm_loadu_ps(C + 3 * ldc + 4);
    } else {
        c00 = c01 = c10 = c11 = c20 = c21 = c30 = c31 = _mm_setzero_ps();
    }
    const float * a0 = A + 0 * lda;
    const float * a1 = A + 1 * lda;
    const float * a2 = A + 2 * lda;
    const float * a3 = A + 3 * lda;
    for (int k = 0; k < kb; ++k) {
        __m128 b0 = _mm_loadu_ps(B + 0);
        __m128 b1 = _mm_loadu_ps(B + 4);
        B += kSseNr;
        __m128 va0 = _mm_set1_ps(a0[k]);
        c00 = _mm_add_ps(c00, _mm_mul_ps(va0, b0)); c01 = _mm_add_ps(c01, _mm_mul_ps(va0, b1));
        __m128 va1 = _mm_set1_ps(a1[k]);
        c10 = _mm_add_ps(c10, _mm_mul_ps(va1, b0)); c11 = _mm_add_ps(c11, _mm_mul_ps(va1, b1));
        __m128 va2 = _mm_set1_ps(a2[k]);
        c20 = _mm_add_ps(c20, _mm_mul_ps(va2, b0)); c21 = _mm_add_ps(c21, _mm_mul_ps(va2, b1));
        __m128 va3 = _mm_set1_ps(a3[k]);
        c30 = _mm_add_ps(c30, _mm_mul_ps(va3, b0)); c31 = _mm_add_ps(c31, _mm_mul_ps(va3, b1));
    }
    _mm_storeu_ps(C + 0 * ldc + 0, c00); _mm_storeu_ps(C + 0 * ldc + 4, c01);
    _mm_storeu_ps(C + 1 * ldc + 0, c10); _mm_storeu_ps(C + 1 * ldc + 4, c11);
    _mm_storeu_ps(C + 2 * ldc + 0, c20); _mm_storeu_ps(C + 2 * ldc + 4, c21);
    _mm_storeu_ps(C + 3 * ldc + 0, c30); _mm_storeu_ps(C + 3 * ldc + 4, c31);
}

void sgemm_packed_sse42(
    const float * A, int lda,
    const float * B_packed,
    float * C, int ldc,
    int M, int N, int K,
    bool add_residual) {
    constexpr int KC = 384;
    for (int k0 = 0; k0 < K; k0 += KC) {
        int kb = std::min(KC, K - k0);
        bool acc = add_residual || (k0 > 0);
        for (int j = 0; j < N; j += kSseNr) {
            const float * bp = B_packed + static_cast<size_t>(j) * K + static_cast<size_t>(k0) * kSseNr;
            int i = 0;
            for (; i + kSseMr <= M; i += kSseMr) {
                micro_4x8_sse(A + static_cast<size_t>(i) * lda + k0, lda, bp,
                              C + static_cast<size_t>(i) * ldc + j, ldc, kb, acc);
            }
            for (; i < M; ++i) {
                const float * ap = A + static_cast<size_t>(i) * lda + k0;
                float * cp = C + static_cast<size_t>(i) * ldc + j;
                __m128 c0 = acc ? _mm_loadu_ps(cp + 0) : _mm_setzero_ps();
                __m128 c1 = acc ? _mm_loadu_ps(cp + 4) : _mm_setzero_ps();
                const float * bk = bp;
                for (int k = 0; k < kb; ++k) {
                    __m128 va = _mm_set1_ps(ap[k]);
                    c0 = _mm_add_ps(c0, _mm_mul_ps(va, _mm_loadu_ps(bk + 0)));
                    c1 = _mm_add_ps(c1, _mm_mul_ps(va, _mm_loadu_ps(bk + 4)));
                    bk += kSseNr;
                }
                _mm_storeu_ps(cp + 0, c0);
                _mm_storeu_ps(cp + 4, c1);
            }
        }
    }
}

void sgemm_nt_sse42(
    const float * A, int lda,
    const float * B, int ldb,
    float * C, int ldc,
    int M, int N, int K,
    float scale) {
    for (int i = 0; i < M; ++i) {
        const float * ai = A + static_cast<size_t>(i) * lda;
        float * ci = C + static_cast<size_t>(i) * ldc;
        for (int j = 0; j < N; ++j) {
            const float * bj = B + static_cast<size_t>(j) * ldb;
            __m128 s0 = _mm_setzero_ps();
            __m128 s1 = _mm_setzero_ps();
            int k = 0;
            for (; k + 7 < K; k += 8) {
                s0 = _mm_add_ps(s0, _mm_mul_ps(_mm_loadu_ps(ai + k),     _mm_loadu_ps(bj + k)));
                s1 = _mm_add_ps(s1, _mm_mul_ps(_mm_loadu_ps(ai + k + 4), _mm_loadu_ps(bj + k + 4)));
            }
            float sum = hsum_ps(_mm_add_ps(s0, s1));
            for (; k < K; ++k) sum += ai[k] * bj[k];
            ci[j] = sum * scale;
        }
    }
}

void sgemm_nn_sse42(
    const float * A, int lda,
    const float * B, int ldb,
    float * C, int ldc,
    int M, int N, int K) {
    for (int i = 0; i < M; ++i) {
        const float * ai = A + static_cast<size_t>(i) * lda;
        float * ci = C + static_cast<size_t>(i) * ldc;
        std::memset(ci, 0, static_cast<size_t>(N) * sizeof(float));
        for (int k = 0; k < K; ++k) {
            __m128 va = _mm_set1_ps(ai[k]);
            const float * bk = B + static_cast<size_t>(k) * ldb;
            int j = 0;
            for (; j + 7 < N; j += 8) {
                _mm_storeu_ps(ci + j,     _mm_add_ps(_mm_loadu_ps(ci + j),     _mm_mul_ps(va, _mm_loadu_ps(bk + j))));
                _mm_storeu_ps(ci + j + 4, _mm_add_ps(_mm_loadu_ps(ci + j + 4), _mm_mul_ps(va, _mm_loadu_ps(bk + j + 4))));
            }
            for (; j < N; ++j) ci[j] += ai[k] * bk[j];
        }
    }
}

void gemm_q4_0_rows_sse42(
    const float * A, const BlockQ4_0 * wb, float * C,
    int M, int N, int K, int r0, int r1, bool add_residual) {
    const int nb = K / 32;
    const __m128i m4 = _mm_set1_epi8(0x0F);
    const __m128i s8 = _mm_set1_epi8(8);
    for (int r = r0; r < r1; ++r) {
        const BlockQ4_0 * wr = wb + static_cast<size_t>(r) * nb;
        float acc_m[64];
        for (int m = 0; m < M; ++m) acc_m[m] = 0.0f;
        for (int b = 0; b < nb; ++b) {
            __m128i q = _mm_loadu_si128(reinterpret_cast<const __m128i *>(wr[b].qs));
            __m128i wl = _mm_sub_epi8(_mm_and_si128(q, m4), s8);
            __m128i wh = _mm_sub_epi8(_mm_and_si128(_mm_srli_epi16(q, 4), m4), s8);
            __m128 wf[8];
            wf[0] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(wl));
            wf[1] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(_mm_srli_si128(wl, 4)));
            wf[2] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(_mm_srli_si128(wl, 8)));
            wf[3] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(_mm_srli_si128(wl, 12)));
            wf[4] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(wh));
            wf[5] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(_mm_srli_si128(wh, 4)));
            wf[6] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(_mm_srli_si128(wh, 8)));
            wf[7] = _mm_cvtepi32_ps(_mm_cvtepi8_epi32(_mm_srli_si128(wh, 12)));
            float dw = fp16_bits_to_f32(wr[b].d);
            const int k_off = b * 32;
            for (int m = 0; m < M; ++m) {
                const float * xm = A + static_cast<size_t>(m) * K + k_off;
                __m128 s = _mm_mul_ps(wf[0], _mm_loadu_ps(xm + 0));
                s = _mm_add_ps(s, _mm_mul_ps(wf[1], _mm_loadu_ps(xm + 4)));
                s = _mm_add_ps(s, _mm_mul_ps(wf[2], _mm_loadu_ps(xm + 8)));
                s = _mm_add_ps(s, _mm_mul_ps(wf[3], _mm_loadu_ps(xm + 12)));
                s = _mm_add_ps(s, _mm_mul_ps(wf[4], _mm_loadu_ps(xm + 16)));
                s = _mm_add_ps(s, _mm_mul_ps(wf[5], _mm_loadu_ps(xm + 20)));
                s = _mm_add_ps(s, _mm_mul_ps(wf[6], _mm_loadu_ps(xm + 24)));
                s = _mm_add_ps(s, _mm_mul_ps(wf[7], _mm_loadu_ps(xm + 28)));
                acc_m[m] += hsum_ps(s) * dw;
            }
        }
        for (int m = 0; m < M; ++m) {
            float & dst = C[static_cast<size_t>(m) * N + r];
            dst = add_residual ? (dst + acc_m[m]) : acc_m[m];
        }
    }
}

void layernorm_rows_sse42(const float * x, const float * w, float * y, int n_rows, int dim, float eps) {
    for (int r = 0; r < n_rows; ++r) {
        const float * xr = x + static_cast<size_t>(r) * dim;
        float * yr = y + static_cast<size_t>(r) * dim;
        __m128 s0 = _mm_setzero_ps(), s1 = _mm_setzero_ps();
        int i = 0;
        for (; i + 7 < dim; i += 8) {
            s0 = _mm_add_ps(s0, _mm_loadu_ps(xr + i));
            s1 = _mm_add_ps(s1, _mm_loadu_ps(xr + i + 4));
        }
        float sum = hsum_ps(_mm_add_ps(s0, s1));
        for (; i < dim; ++i) sum += xr[i];
        float mean = sum / static_cast<float>(dim);
        __m128 vmean = _mm_set1_ps(mean);
        __m128 v0 = _mm_setzero_ps(), v1 = _mm_setzero_ps();
        i = 0;
        for (; i + 7 < dim; i += 8) {
            __m128 d0 = _mm_sub_ps(_mm_loadu_ps(xr + i), vmean);
            __m128 d1 = _mm_sub_ps(_mm_loadu_ps(xr + i + 4), vmean);
            v0 = _mm_add_ps(v0, _mm_mul_ps(d0, d0));
            v1 = _mm_add_ps(v1, _mm_mul_ps(d1, d1));
        }
        float var = hsum_ps(_mm_add_ps(v0, v1));
        for (; i < dim; ++i) { float d = xr[i] - mean; var += d * d; }
        float inv = 1.0f / std::sqrt(var / static_cast<float>(dim) + eps);
        __m128 vinv = _mm_set1_ps(inv);
        i = 0;
        for (; i + 7 < dim; i += 8) {
            __m128 d0 = _mm_mul_ps(_mm_sub_ps(_mm_loadu_ps(xr + i), vmean), vinv);
            __m128 d1 = _mm_mul_ps(_mm_sub_ps(_mm_loadu_ps(xr + i + 4), vmean), vinv);
            _mm_storeu_ps(yr + i,     _mm_mul_ps(d0, _mm_loadu_ps(w + i)));
            _mm_storeu_ps(yr + i + 4, _mm_mul_ps(d1, _mm_loadu_ps(w + i + 4)));
        }
        for (; i < dim; ++i) yr[i] = (xr[i] - mean) * inv * w[i];
    }
}

void swiglu_rows_sse42(const float * x, float * y, int n_rows, int d_ff) {
    const __m128 one = _mm_set1_ps(1.0f);
    const __m128 neg_zero = _mm_set1_ps(-0.0f);
    for (int r = 0; r < n_rows; ++r) {
        const float * gate = x + static_cast<size_t>(r) * (2 * d_ff);
        const float * val  = gate + d_ff;
        float * out        = y + static_cast<size_t>(r) * d_ff;
        int i = 0;
        for (; i + 3 < d_ff; i += 4) {
            __m128 g = _mm_loadu_ps(gate + i);
            __m128 v = _mm_loadu_ps(val + i);
            __m128 e = exp_ps_sse(_mm_xor_ps(g, neg_zero));
            _mm_storeu_ps(out + i, _mm_mul_ps(_mm_div_ps(g, _mm_add_ps(one, e)), v));
        }
        for (; i < d_ff; ++i) out[i] = (gate[i] / (1.0f + std::exp(-gate[i]))) * val[i];
    }
}

void softmax_inplace_sse42(float * row, int n) {
    int i = 0;
    __m128 vmax = _mm_set1_ps(-1e30f);
    for (; i + 3 < n; i += 4) vmax = _mm_max_ps(vmax, _mm_loadu_ps(row + i));
    float tmp[4];
    _mm_storeu_ps(tmp, vmax);
    float maxv = std::max({tmp[0], tmp[1], tmp[2], tmp[3]});
    for (; i < n; ++i) if (row[i] > maxv) maxv = row[i];

    __m128 vm = _mm_set1_ps(maxv);
    __m128 vsum = _mm_setzero_ps();
    i = 0;
    for (; i + 3 < n; i += 4) {
        __m128 e = exp_ps_sse(_mm_sub_ps(_mm_loadu_ps(row + i), vm));
        _mm_storeu_ps(row + i, e);
        vsum = _mm_add_ps(vsum, e);
    }
    float sum = hsum_ps(vsum);
    for (; i < n; ++i) {
        float e = std::exp(row[i] - maxv);
        row[i] = e;
        sum += e;
    }
    float inv = 1.0f / sum;
    __m128 vinv = _mm_set1_ps(inv);
    i = 0;
    for (; i + 3 < n; i += 4) _mm_storeu_ps(row + i, _mm_mul_ps(_mm_loadu_ps(row + i), vinv));
    for (; i < n; ++i) row[i] *= inv;
}

void quantize_a_q8_0_sse42(
    const float * A, int lda, int M, int K,
    int8_t * q, float * scale, int32_t * corr) {
    const int nb = K / 32;
    const __m128 sign_mask = _mm_set1_ps(-0.0f);
    const __m128i v127 = _mm_set1_epi32(127);
    const __m128i vm127 = _mm_set1_epi32(-127);
    for (int m = 0; m < M; ++m) {
        const float * row = A + static_cast<size_t>(m) * lda;
        int8_t * qrow = q + static_cast<size_t>(m) * K;
        float * srow = scale + static_cast<size_t>(m) * nb;
        int32_t * crow = corr + static_cast<size_t>(m) * nb;
        for (int b = 0; b < nb; ++b) {
            const float * x = row + b * 32;
            __m128 vmax = _mm_setzero_ps();
            for (int i = 0; i < 32; i += 4) {
                vmax = _mm_max_ps(vmax, _mm_andnot_ps(sign_mask, _mm_loadu_ps(x + i)));
            }
            vmax = _mm_max_ps(vmax, _mm_movehl_ps(vmax, vmax));
            vmax = _mm_max_ss(vmax, _mm_shuffle_ps(vmax, vmax, 1));
            float amax = _mm_cvtss_f32(vmax);
            float sc = amax * (1.0f / 127.0f);
            float isc = amax > 0.0f ? (127.0f / amax) : 0.0f;
            srow[b] = sc;
            __m128 visc = _mm_set1_ps(isc);
            __m128i vsum = _mm_setzero_si128();
            int8_t * dst = qrow + b * 32;
            for (int i = 0; i < 32; i += 16) {
                __m128i q0 = _mm_max_epi32(vm127, _mm_min_epi32(v127, _mm_cvtps_epi32(_mm_mul_ps(_mm_loadu_ps(x + i + 0), visc))));
                __m128i q1 = _mm_max_epi32(vm127, _mm_min_epi32(v127, _mm_cvtps_epi32(_mm_mul_ps(_mm_loadu_ps(x + i + 4), visc))));
                __m128i q2 = _mm_max_epi32(vm127, _mm_min_epi32(v127, _mm_cvtps_epi32(_mm_mul_ps(_mm_loadu_ps(x + i + 8), visc))));
                __m128i q3 = _mm_max_epi32(vm127, _mm_min_epi32(v127, _mm_cvtps_epi32(_mm_mul_ps(_mm_loadu_ps(x + i + 12), visc))));
                vsum = _mm_add_epi32(vsum, _mm_add_epi32(_mm_add_epi32(q0, q1), _mm_add_epi32(q2, q3)));
                __m128i p01 = _mm_packs_epi32(q0, q1);
                __m128i p23 = _mm_packs_epi32(q2, q3);
                _mm_storeu_si128(reinterpret_cast<__m128i *>(dst + i), _mm_packs_epi16(p01, p23));
            }
            vsum = _mm_add_epi32(vsum, _mm_shuffle_epi32(vsum, _MM_SHUFFLE(1, 0, 3, 2)));
            vsum = _mm_add_epi32(vsum, _mm_shuffle_epi32(vsum, _MM_SHUFFLE(2, 3, 0, 1)));
            crow[b] = -8 * _mm_cvtsi128_si32(vsum);
        }
    }
}

void gemm_q8_q4_packed_sse42(
    const int8_t * qa, const float * sa, const int32_t * ca,
    const uint8_t * bp_all, const float * dp_all,
    float * C, int ldc, int M, int N, int K, bool add_residual) {
    const int nb = K / 32;
    const __m128i ones = _mm_set1_epi16(1);
    constexpr int MR = 4, NR = 8;
    for (int jc = 0; jc < N; jc += NR) {
        const uint8_t * bp_base = bp_all + static_cast<size_t>(jc / NR) * nb * 8 * NR * 4;
        const float *   dp_base = dp_all + static_cast<size_t>(jc / NR) * nb * NR;
        for (int ic = 0; ic < M; ic += MR) {
            const int mb = std::min(MR, M - ic);
            const int r1 = std::min(1, mb - 1);
            const int r2 = std::min(2, mb - 1);
            const int r3 = std::min(3, mb - 1);
            __m128 f00 = _mm_setzero_ps(), f01 = _mm_setzero_ps();
            __m128 f10 = _mm_setzero_ps(), f11 = _mm_setzero_ps();
            __m128 f20 = _mm_setzero_ps(), f21 = _mm_setzero_ps();
            __m128 f30 = _mm_setzero_ps(), f31 = _mm_setzero_ps();
            const int8_t * a0 = qa + static_cast<size_t>(ic + 0)  * K;
            const int8_t * a1 = qa + static_cast<size_t>(ic + r1) * K;
            const int8_t * a2 = qa + static_cast<size_t>(ic + r2) * K;
            const int8_t * a3 = qa + static_cast<size_t>(ic + r3) * K;

            for (int b = 0; b < nb; ++b) {
                const uint8_t * bp = bp_base + static_cast<size_t>(b) * 8 * 32;
                const float *   dp = dp_base + static_cast<size_t>(b) * 8;
                const int32_t * p0 = reinterpret_cast<const int32_t *>(a0 + b * 32);
                const int32_t * p1 = reinterpret_cast<const int32_t *>(a1 + b * 32);
                const int32_t * p2 = reinterpret_cast<const int32_t *>(a2 + b * 32);
                const int32_t * p3 = reinterpret_cast<const int32_t *>(a3 + b * 32);

                __m128i b0 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(bp));
                __m128i b1 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(bp + 16));
                __m128i x0 = _mm_set1_epi32(p0[0]); __m128i c00 = _mm_maddubs_epi16(b0, x0), c01 = _mm_maddubs_epi16(b1, x0);
                __m128i x1 = _mm_set1_epi32(p1[0]); __m128i c10 = _mm_maddubs_epi16(b0, x1), c11 = _mm_maddubs_epi16(b1, x1);
                __m128i x2 = _mm_set1_epi32(p2[0]); __m128i c20 = _mm_maddubs_epi16(b0, x2), c21 = _mm_maddubs_epi16(b1, x2);
                __m128i x3 = _mm_set1_epi32(p3[0]); __m128i c30 = _mm_maddubs_epi16(b0, x3), c31 = _mm_maddubs_epi16(b1, x3);

                for (int g = 1; g < 8; ++g) {
                    b0 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(bp + g * 32));
                    b1 = _mm_loadu_si128(reinterpret_cast<const __m128i *>(bp + g * 32 + 16));
                    x0 = _mm_set1_epi32(p0[g]); c00 = _mm_add_epi16(c00, _mm_maddubs_epi16(b0, x0)); c01 = _mm_add_epi16(c01, _mm_maddubs_epi16(b1, x0));
                    x1 = _mm_set1_epi32(p1[g]); c10 = _mm_add_epi16(c10, _mm_maddubs_epi16(b0, x1)); c11 = _mm_add_epi16(c11, _mm_maddubs_epi16(b1, x1));
                    x2 = _mm_set1_epi32(p2[g]); c20 = _mm_add_epi16(c20, _mm_maddubs_epi16(b0, x2)); c21 = _mm_add_epi16(c21, _mm_maddubs_epi16(b1, x2));
                    x3 = _mm_set1_epi32(p3[g]); c30 = _mm_add_epi16(c30, _mm_maddubs_epi16(b0, x3)); c31 = _mm_add_epi16(c31, _mm_maddubs_epi16(b1, x3));
                }

                __m128 dw0 = _mm_loadu_ps(dp);
                __m128 dw1 = _mm_loadu_ps(dp + 4);
                auto acc = [&](__m128 & fa, __m128 & fb, __m128i ca0, __m128i ca1, int r) {
                    size_t idx = static_cast<size_t>(ic + r) * nb + b;
                    __m128i corr = _mm_set1_epi32(ca[idx]);
                    __m128 sc = _mm_set1_ps(sa[idx]);
                    fa = _mm_add_ps(fa, _mm_mul_ps(_mm_cvtepi32_ps(_mm_add_epi32(_mm_madd_epi16(ca0, ones), corr)), _mm_mul_ps(sc, dw0)));
                    fb = _mm_add_ps(fb, _mm_mul_ps(_mm_cvtepi32_ps(_mm_add_epi32(_mm_madd_epi16(ca1, ones), corr)), _mm_mul_ps(sc, dw1)));
                };
                acc(f00, f01, c00, c01, 0);
                acc(f10, f11, c10, c11, r1);
                acc(f20, f21, c20, c21, r2);
                acc(f30, f31, c30, c31, r3);
            }

            __m128 fs[4][2] = {{f00, f01}, {f10, f11}, {f20, f21}, {f30, f31}};
            for (int r = 0; r < mb; ++r) {
                float * out = C + static_cast<size_t>(ic + r) * ldc + jc;
                if (add_residual) {
                    _mm_storeu_ps(out + 0, _mm_add_ps(_mm_loadu_ps(out + 0), fs[r][0]));
                    _mm_storeu_ps(out + 4, _mm_add_ps(_mm_loadu_ps(out + 4), fs[r][1]));
                } else {
                    _mm_storeu_ps(out + 0, fs[r][0]);
                    _mm_storeu_ps(out + 4, fs[r][1]);
                }
            }
        }
    }
}

} // namespace

const CpuX64Kernels & kernels_sse42() {
    static const CpuX64Kernels k{
        CpuIsaLevel::SSE42,
        "sse42",
        kSseNr,
        8,
        sgemm_packed_sse42,
        quantize_a_q8_0_sse42,
        gemm_q8_q4_packed_sse42,
        sgemm_nt_sse42,
        sgemm_nn_sse42,
        gemm_q4_0_rows_sse42,
        layernorm_rows_sse42,
        swiglu_rows_sse42,
        softmax_inplace_sse42,
    };
    return k;
}

} // namespace lore_embed::x64
