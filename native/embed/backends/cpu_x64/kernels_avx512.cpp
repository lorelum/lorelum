#include "dispatch.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <immintrin.h>

namespace lore_embed::x64 {

namespace {

constexpr int kAvx512Mr = 12;
constexpr int kAvx512Nr = 32;

// Fast degree-5 minimax expf (~1e-6 relative error) using AVX-512F.
inline __m512 exp_ps_avx512(__m512 x) {
    const __m512 lo = _mm512_set1_ps(-87.33654475f);
    const __m512 hi = _mm512_set1_ps(88.72283905f);
    x = _mm512_max_ps(_mm512_min_ps(x, hi), lo);

    const __m512 log2e  = _mm512_set1_ps(1.44269504088896341f);
    const __m512 ln2_hi = _mm512_set1_ps(0.693359375f);
    const __m512 ln2_lo = _mm512_set1_ps(-2.12194440e-4f);

    __m512 z = _mm512_roundscale_ps(_mm512_mul_ps(x, log2e), _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC);
    __m512 r = _mm512_fnmadd_ps(z, ln2_hi, x);
    r = _mm512_fnmadd_ps(z, ln2_lo, r);

    __m512 p = _mm512_set1_ps(1.9875691500e-4f);
    p = _mm512_fmadd_ps(p, r, _mm512_set1_ps(1.3981999507e-3f));
    p = _mm512_fmadd_ps(p, r, _mm512_set1_ps(8.3334519073e-3f));
    p = _mm512_fmadd_ps(p, r, _mm512_set1_ps(4.1665795894e-2f));
    p = _mm512_fmadd_ps(p, r, _mm512_set1_ps(1.6666665459e-1f));
    p = _mm512_fmadd_ps(p, r, _mm512_set1_ps(5.0000001201e-1f));
    __m512 r2 = _mm512_mul_ps(r, r);
    __m512 y  = _mm512_fmadd_ps(p, r2, _mm512_add_ps(_mm512_set1_ps(1.0f), r));

    __m512i n = _mm512_cvtps_epi32(z);
    __m512i pow2n = _mm512_slli_epi32(_mm512_add_epi32(n, _mm512_set1_epi32(127)), 23);
    return _mm512_mul_ps(y, _mm512_castsi512_ps(pow2n));
}

// High-intensity 12x32 AVX-512 micro-kernel: 24 ZMM accumulators + 2 B + 2 A = 28/32 ZMM registers (zero spills).
inline void micro_12x32_avx512(
    const float * A, int lda,
    const float * B,
    float * C, int ldc,
    int kb, bool acc) {
    __m512 c00, c01, c10, c11, c20, c21, c30, c31;
    __m512 c40, c41, c50, c51, c60, c61, c70, c71;
    __m512 c80, c81, c90, c91, ca0, ca1, cb0, cb1;
    if (acc) {
        c00 = _mm512_loadu_ps(C +  0 * ldc + 0); c01 = _mm512_loadu_ps(C +  0 * ldc + 16);
        c10 = _mm512_loadu_ps(C +  1 * ldc + 0); c11 = _mm512_loadu_ps(C +  1 * ldc + 16);
        c20 = _mm512_loadu_ps(C +  2 * ldc + 0); c21 = _mm512_loadu_ps(C +  2 * ldc + 16);
        c30 = _mm512_loadu_ps(C +  3 * ldc + 0); c31 = _mm512_loadu_ps(C +  3 * ldc + 16);
        c40 = _mm512_loadu_ps(C +  4 * ldc + 0); c41 = _mm512_loadu_ps(C +  4 * ldc + 16);
        c50 = _mm512_loadu_ps(C +  5 * ldc + 0); c51 = _mm512_loadu_ps(C +  5 * ldc + 16);
        c60 = _mm512_loadu_ps(C +  6 * ldc + 0); c61 = _mm512_loadu_ps(C +  6 * ldc + 16);
        c70 = _mm512_loadu_ps(C +  7 * ldc + 0); c71 = _mm512_loadu_ps(C +  7 * ldc + 16);
        c80 = _mm512_loadu_ps(C +  8 * ldc + 0); c81 = _mm512_loadu_ps(C +  8 * ldc + 16);
        c90 = _mm512_loadu_ps(C +  9 * ldc + 0); c91 = _mm512_loadu_ps(C +  9 * ldc + 16);
        ca0 = _mm512_loadu_ps(C + 10 * ldc + 0); ca1 = _mm512_loadu_ps(C + 10 * ldc + 16);
        cb0 = _mm512_loadu_ps(C + 11 * ldc + 0); cb1 = _mm512_loadu_ps(C + 11 * ldc + 16);
    } else {
        c00 = c01 = c10 = c11 = c20 = c21 = c30 = c31 = _mm512_setzero_ps();
        c40 = c41 = c50 = c51 = c60 = c61 = c70 = c71 = _mm512_setzero_ps();
        c80 = c81 = c90 = c91 = ca0 = ca1 = cb0 = cb1 = _mm512_setzero_ps();
    }
    const float * a0 = A +  0 * lda; const float * a1 = A +  1 * lda;
    const float * a2 = A +  2 * lda; const float * a3 = A +  3 * lda;
    const float * a4 = A +  4 * lda; const float * a5 = A +  5 * lda;
    const float * a6 = A +  6 * lda; const float * a7 = A +  7 * lda;
    const float * a8 = A +  8 * lda; const float * a9 = A +  9 * lda;
    const float * aa = A + 10 * lda; const float * ab = A + 11 * lda;

    for (int k = 0; k < kb; ++k) {
        __m512 b0 = _mm512_loadu_ps(B + 0);
        __m512 b1 = _mm512_loadu_ps(B + 16);
        B += kAvx512Nr;
        __m512 va;
        va = _mm512_set1_ps(a0[k]); c00 = _mm512_fmadd_ps(va, b0, c00); c01 = _mm512_fmadd_ps(va, b1, c01);
        va = _mm512_set1_ps(a1[k]); c10 = _mm512_fmadd_ps(va, b0, c10); c11 = _mm512_fmadd_ps(va, b1, c11);
        va = _mm512_set1_ps(a2[k]); c20 = _mm512_fmadd_ps(va, b0, c20); c21 = _mm512_fmadd_ps(va, b1, c21);
        va = _mm512_set1_ps(a3[k]); c30 = _mm512_fmadd_ps(va, b0, c30); c31 = _mm512_fmadd_ps(va, b1, c31);
        va = _mm512_set1_ps(a4[k]); c40 = _mm512_fmadd_ps(va, b0, c40); c41 = _mm512_fmadd_ps(va, b1, c41);
        va = _mm512_set1_ps(a5[k]); c50 = _mm512_fmadd_ps(va, b0, c50); c51 = _mm512_fmadd_ps(va, b1, c51);
        va = _mm512_set1_ps(a6[k]); c60 = _mm512_fmadd_ps(va, b0, c60); c61 = _mm512_fmadd_ps(va, b1, c61);
        va = _mm512_set1_ps(a7[k]); c70 = _mm512_fmadd_ps(va, b0, c70); c71 = _mm512_fmadd_ps(va, b1, c71);
        va = _mm512_set1_ps(a8[k]); c80 = _mm512_fmadd_ps(va, b0, c80); c81 = _mm512_fmadd_ps(va, b1, c81);
        va = _mm512_set1_ps(a9[k]); c90 = _mm512_fmadd_ps(va, b0, c90); c91 = _mm512_fmadd_ps(va, b1, c91);
        va = _mm512_set1_ps(aa[k]); ca0 = _mm512_fmadd_ps(va, b0, ca0); ca1 = _mm512_fmadd_ps(va, b1, ca1);
        va = _mm512_set1_ps(ab[k]); cb0 = _mm512_fmadd_ps(va, b0, cb0); cb1 = _mm512_fmadd_ps(va, b1, cb1);
    }
    _mm512_storeu_ps(C +  0 * ldc + 0, c00); _mm512_storeu_ps(C +  0 * ldc + 16, c01);
    _mm512_storeu_ps(C +  1 * ldc + 0, c10); _mm512_storeu_ps(C +  1 * ldc + 16, c11);
    _mm512_storeu_ps(C +  2 * ldc + 0, c20); _mm512_storeu_ps(C +  2 * ldc + 16, c21);
    _mm512_storeu_ps(C +  3 * ldc + 0, c30); _mm512_storeu_ps(C +  3 * ldc + 16, c31);
    _mm512_storeu_ps(C +  4 * ldc + 0, c40); _mm512_storeu_ps(C +  4 * ldc + 16, c41);
    _mm512_storeu_ps(C +  5 * ldc + 0, c50); _mm512_storeu_ps(C +  5 * ldc + 16, c51);
    _mm512_storeu_ps(C +  6 * ldc + 0, c60); _mm512_storeu_ps(C +  6 * ldc + 16, c61);
    _mm512_storeu_ps(C +  7 * ldc + 0, c70); _mm512_storeu_ps(C +  7 * ldc + 16, c71);
    _mm512_storeu_ps(C +  8 * ldc + 0, c80); _mm512_storeu_ps(C +  8 * ldc + 16, c81);
    _mm512_storeu_ps(C +  9 * ldc + 0, c90); _mm512_storeu_ps(C +  9 * ldc + 16, c91);
    _mm512_storeu_ps(C + 10 * ldc + 0, ca0); _mm512_storeu_ps(C + 10 * ldc + 16, ca1);
    _mm512_storeu_ps(C + 11 * ldc + 0, cb0); _mm512_storeu_ps(C + 11 * ldc + 16, cb1);
}

void sgemm_packed_avx512(
    const float * A, int lda,
    const float * B_packed,
    float * C, int ldc,
    int M, int N, int K,
    bool add_residual) {
    constexpr int KC = 384;
    constexpr int MC = 96; // Exact multiple of kAvx512Mr (12)
    for (int k0 = 0; k0 < K; k0 += KC) {
        int kb = std::min(KC, K - k0);
        bool acc = add_residual || (k0 > 0);
        for (int i0 = 0; i0 < M; i0 += MC) {
            int mb = std::min(MC, M - i0);
            for (int j = 0; j < N; j += kAvx512Nr) {
                const float * bp = B_packed + static_cast<size_t>(j) * K + static_cast<size_t>(k0) * kAvx512Nr;
                int i = 0;
                for (; i + kAvx512Mr <= mb; i += kAvx512Mr) {
                    micro_12x32_avx512(A + static_cast<size_t>(i0 + i) * lda + k0, lda, bp,
                                       C + static_cast<size_t>(i0 + i) * ldc + j, ldc, kb, acc);
                }
                for (; i + 4 <= mb; i += 4) {
                    const float * a0 = A + static_cast<size_t>(i0 + i + 0) * lda + k0;
                    const float * a1 = A + static_cast<size_t>(i0 + i + 1) * lda + k0;
                    const float * a2 = A + static_cast<size_t>(i0 + i + 2) * lda + k0;
                    const float * a3 = A + static_cast<size_t>(i0 + i + 3) * lda + k0;
                    float * cp0 = C + static_cast<size_t>(i0 + i + 0) * ldc + j;
                    float * cp1 = C + static_cast<size_t>(i0 + i + 1) * ldc + j;
                    float * cp2 = C + static_cast<size_t>(i0 + i + 2) * ldc + j;
                    float * cp3 = C + static_cast<size_t>(i0 + i + 3) * ldc + j;
                    __m512 c00 = acc ? _mm512_loadu_ps(cp0 + 0) : _mm512_setzero_ps();
                    __m512 c01 = acc ? _mm512_loadu_ps(cp0 + 16) : _mm512_setzero_ps();
                    __m512 c10 = acc ? _mm512_loadu_ps(cp1 + 0) : _mm512_setzero_ps();
                    __m512 c11 = acc ? _mm512_loadu_ps(cp1 + 16) : _mm512_setzero_ps();
                    __m512 c20 = acc ? _mm512_loadu_ps(cp2 + 0) : _mm512_setzero_ps();
                    __m512 c21 = acc ? _mm512_loadu_ps(cp2 + 16) : _mm512_setzero_ps();
                    __m512 c30 = acc ? _mm512_loadu_ps(cp3 + 0) : _mm512_setzero_ps();
                    __m512 c31 = acc ? _mm512_loadu_ps(cp3 + 16) : _mm512_setzero_ps();
                    const float * bk = bp;
                    for (int k = 0; k < kb; ++k) {
                        __m512 b0 = _mm512_loadu_ps(bk + 0);
                        __m512 b1 = _mm512_loadu_ps(bk + 16);
                        bk += kAvx512Nr;
                        __m512 va;
                        va = _mm512_set1_ps(a0[k]); c00 = _mm512_fmadd_ps(va, b0, c00); c01 = _mm512_fmadd_ps(va, b1, c01);
                        va = _mm512_set1_ps(a1[k]); c10 = _mm512_fmadd_ps(va, b0, c10); c11 = _mm512_fmadd_ps(va, b1, c11);
                        va = _mm512_set1_ps(a2[k]); c20 = _mm512_fmadd_ps(va, b0, c20); c21 = _mm512_fmadd_ps(va, b1, c21);
                        va = _mm512_set1_ps(a3[k]); c30 = _mm512_fmadd_ps(va, b0, c30); c31 = _mm512_fmadd_ps(va, b1, c31);
                    }
                    _mm512_storeu_ps(cp0 + 0, c00); _mm512_storeu_ps(cp0 + 16, c01);
                    _mm512_storeu_ps(cp1 + 0, c10); _mm512_storeu_ps(cp1 + 16, c11);
                    _mm512_storeu_ps(cp2 + 0, c20); _mm512_storeu_ps(cp2 + 16, c21);
                    _mm512_storeu_ps(cp3 + 0, c30); _mm512_storeu_ps(cp3 + 16, c31);
                }
                for (; i < mb; ++i) {
                    const float * ap = A + static_cast<size_t>(i0 + i) * lda + k0;
                    float * cp = C + static_cast<size_t>(i0 + i) * ldc + j;
                    __m512 c0 = acc ? _mm512_loadu_ps(cp + 0) : _mm512_setzero_ps();
                    __m512 c1 = acc ? _mm512_loadu_ps(cp + 16) : _mm512_setzero_ps();
                    const float * bk = bp;
                    for (int k = 0; k < kb; ++k) {
                        __m512 va = _mm512_set1_ps(ap[k]);
                        c0 = _mm512_fmadd_ps(va, _mm512_loadu_ps(bk + 0), c0);
                        c1 = _mm512_fmadd_ps(va, _mm512_loadu_ps(bk + 16), c1);
                        bk += kAvx512Nr;
                    }
                    _mm512_storeu_ps(cp + 0, c0);
                    _mm512_storeu_ps(cp + 16, c1);
                }
            }
        }
    }
}

void sgemm_nt_avx512(
    const float * A, int lda,
    const float * B, int ldb,
    float * C, int ldc,
    int M, int N, int K,
    float scale) {
    // Optimized for head_dim = 32 (2 ZMM vectors per dot product), 8 query rows unrolled!
    if (K == 32) {
        int i = 0;
        for (; i + 7 < M; i += 8) {
            __m512 q0[8], q1[8];
            float * cp[8];
            for (int r = 0; r < 8; ++r) {
                const float * ar = A + static_cast<size_t>(i + r) * lda;
                q0[r] = _mm512_loadu_ps(ar + 0);
                q1[r] = _mm512_loadu_ps(ar + 16);
                cp[r] = C + static_cast<size_t>(i + r) * ldc;
            }
            for (int j = 0; j < N; ++j) {
                const float * bj = B + static_cast<size_t>(j) * ldb;
                __m512 k0 = _mm512_loadu_ps(bj + 0);
                __m512 k1 = _mm512_loadu_ps(bj + 16);
                for (int r = 0; r < 8; ++r) {
                    __m512 d = _mm512_fmadd_ps(q1[r], k1, _mm512_mul_ps(q0[r], k0));
                    cp[r][j] = _mm512_reduce_add_ps(d) * scale;
                }
            }
        }
        for (; i < M; ++i) {
            const float * ai = A + static_cast<size_t>(i) * lda;
            __m512 q0 = _mm512_loadu_ps(ai + 0);
            __m512 q1 = _mm512_loadu_ps(ai + 16);
            float * ci = C + static_cast<size_t>(i) * ldc;
            for (int j = 0; j < N; ++j) {
                const float * bj = B + static_cast<size_t>(j) * ldb;
                __m512 d = _mm512_fmadd_ps(q1, _mm512_loadu_ps(bj + 16), _mm512_mul_ps(q0, _mm512_loadu_ps(bj + 0)));
                ci[j] = _mm512_reduce_add_ps(d) * scale;
            }
        }
        return;
    }
    for (int i = 0; i < M; ++i) {
        const float * ai = A + static_cast<size_t>(i) * lda;
        float * ci = C + static_cast<size_t>(i) * ldc;
        for (int j = 0; j < N; ++j) {
            const float * bj = B + static_cast<size_t>(j) * ldb;
            __m512 s = _mm512_setzero_ps();
            int k = 0;
            for (; k + 15 < K; k += 16) s = _mm512_fmadd_ps(_mm512_loadu_ps(ai + k), _mm512_loadu_ps(bj + k), s);
            float sum = _mm512_reduce_add_ps(s);
            for (; k < K; ++k) sum += ai[k] * bj[k];
            ci[j] = sum * scale;
        }
    }
}

void sgemm_nn_avx512(
    const float * A, int lda,
    const float * B, int ldb,
    float * C, int ldc,
    int M, int N, int K) {
    if (N == 32) {
        // 8 rows x 32 cols = 16 ZMM accumulators + 2 B regs = 18/32 ZMM regs!
        int i = 0;
        for (; i + 7 < M; i += 8) {
            __m512 c0[8], c1[8];
            const float * ap[8];
            for (int r = 0; r < 8; ++r) {
                c0[r] = _mm512_setzero_ps();
                c1[r] = _mm512_setzero_ps();
                ap[r] = A + static_cast<size_t>(i + r) * lda;
            }
            for (int k = 0; k < K; ++k) {
                const float * bk = B + static_cast<size_t>(k) * ldb;
                __m512 v0 = _mm512_loadu_ps(bk + 0);
                __m512 v1 = _mm512_loadu_ps(bk + 16);
                for (int r = 0; r < 8; ++r) {
                    __m512 p = _mm512_set1_ps(ap[r][k]);
                    c0[r] = _mm512_fmadd_ps(p, v0, c0[r]);
                    c1[r] = _mm512_fmadd_ps(p, v1, c1[r]);
                }
            }
            for (int r = 0; r < 8; ++r) {
                float * out = C + static_cast<size_t>(i + r) * ldc;
                _mm512_storeu_ps(out + 0, c0[r]);
                _mm512_storeu_ps(out + 16, c1[r]);
            }
        }
        for (; i < M; ++i) {
            const float * ai = A + static_cast<size_t>(i) * lda;
            __m512 c0 = _mm512_setzero_ps(), c1 = _mm512_setzero_ps();
            for (int k = 0; k < K; ++k) {
                const float * bk = B + static_cast<size_t>(k) * ldb;
                __m512 p = _mm512_set1_ps(ai[k]);
                c0 = _mm512_fmadd_ps(p, _mm512_loadu_ps(bk + 0), c0);
                c1 = _mm512_fmadd_ps(p, _mm512_loadu_ps(bk + 16), c1);
            }
            float * oi = C + static_cast<size_t>(i) * ldc;
            _mm512_storeu_ps(oi + 0, c0);
            _mm512_storeu_ps(oi + 16, c1);
        }
        return;
    }
    for (int i = 0; i < M; ++i) {
        const float * ai = A + static_cast<size_t>(i) * lda;
        float * ci = C + static_cast<size_t>(i) * ldc;
        std::memset(ci, 0, static_cast<size_t>(N) * sizeof(float));
        for (int k = 0; k < K; ++k) {
            __m512 va = _mm512_set1_ps(ai[k]);
            const float * bk = B + static_cast<size_t>(k) * ldb;
            int j = 0;
            for (; j + 15 < N; j += 16) _mm512_storeu_ps(ci + j, _mm512_fmadd_ps(va, _mm512_loadu_ps(bk + j), _mm512_loadu_ps(ci + j)));
            for (; j < N; ++j) ci[j] += ai[k] * bk[j];
        }
    }
}

void gemm_q4_0_rows_avx512(
    const float * A, const BlockQ4_0 * wb, float * C,
    int M, int N, int K, int r0, int r1, bool add_residual) {
    const int nb = K / 32;
    const __m128i m4 = _mm_set1_epi8(0x0F);
    const __m128i s8 = _mm_set1_epi8(8);

    auto unpack_block = [&](const BlockQ4_0 & blk, __m512 & lo, __m512 & hi) {
        __m128i q = _mm_loadu_si128(reinterpret_cast<const __m128i *>(blk.qs));
        __m128i wl = _mm_sub_epi8(_mm_and_si128(q, m4), s8);
        __m128i wh = _mm_sub_epi8(_mm_and_si128(_mm_srli_epi16(q, 4), m4), s8);
        __m512 vd = _mm512_set1_ps(_cvtsh_ss(blk.d));
        lo = _mm512_mul_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(wl)), vd);
        hi = _mm512_mul_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(wh)), vd);
    };

    int r = r0;
    for (; r + 3 < r1; r += 4) {
        const BlockQ4_0 * w0 = wb + static_cast<size_t>(r + 0) * nb;
        const BlockQ4_0 * w1 = wb + static_cast<size_t>(r + 1) * nb;
        const BlockQ4_0 * w2 = wb + static_cast<size_t>(r + 2) * nb;
        const BlockQ4_0 * w3 = wb + static_cast<size_t>(r + 3) * nb;
        float acc0[64], acc1[64], acc2[64], acc3[64];
        for (int m = 0; m < M; ++m) acc0[m] = acc1[m] = acc2[m] = acc3[m] = 0.0f;
        for (int b = 0; b < nb; ++b) {
            __m512 l0, h0, l1, h1, l2, h2, l3, h3;
            unpack_block(w0[b], l0, h0);
            unpack_block(w1[b], l1, h1);
            unpack_block(w2[b], l2, h2);
            unpack_block(w3[b], l3, h3);
            const int k_off = b * 32;
            for (int m = 0; m < M; ++m) {
                const float * xm = A + static_cast<size_t>(m) * K + k_off;
                __m512 x0 = _mm512_loadu_ps(xm + 0);
                __m512 x1 = _mm512_loadu_ps(xm + 16);
                acc0[m] += _mm512_reduce_add_ps(_mm512_fmadd_ps(h0, x1, _mm512_mul_ps(l0, x0)));
                acc1[m] += _mm512_reduce_add_ps(_mm512_fmadd_ps(h1, x1, _mm512_mul_ps(l1, x0)));
                acc2[m] += _mm512_reduce_add_ps(_mm512_fmadd_ps(h2, x1, _mm512_mul_ps(l2, x0)));
                acc3[m] += _mm512_reduce_add_ps(_mm512_fmadd_ps(h3, x1, _mm512_mul_ps(l3, x0)));
            }
        }
        for (int m = 0; m < M; ++m) {
            float * cm = C + static_cast<size_t>(m) * N + r;
            if (add_residual) { cm[0] += acc0[m]; cm[1] += acc1[m]; cm[2] += acc2[m]; cm[3] += acc3[m]; }
            else              { cm[0]  = acc0[m]; cm[1]  = acc1[m]; cm[2]  = acc2[m]; cm[3]  = acc3[m]; }
        }
    }
    for (; r < r1; ++r) {
        const BlockQ4_0 * wr = wb + static_cast<size_t>(r) * nb;
        float acc_m[64];
        for (int m = 0; m < M; ++m) acc_m[m] = 0.0f;
        for (int b = 0; b < nb; ++b) {
            __m512 lo, hi;
            unpack_block(wr[b], lo, hi);
            const int k_off = b * 32;
            for (int m = 0; m < M; ++m) {
                const float * xm = A + static_cast<size_t>(m) * K + k_off;
                acc_m[m] += _mm512_reduce_add_ps(
                    _mm512_fmadd_ps(hi, _mm512_loadu_ps(xm + 16), _mm512_mul_ps(lo, _mm512_loadu_ps(xm + 0))));
            }
        }
        for (int m = 0; m < M; ++m) {
            float & dst = C[static_cast<size_t>(m) * N + r];
            dst = add_residual ? (dst + acc_m[m]) : acc_m[m];
        }
    }
}

void layernorm_rows_avx512(const float * x, const float * w, float * y, int n_rows, int dim, float eps) {
    for (int r = 0; r < n_rows; ++r) {
        const float * xr = x + static_cast<size_t>(r) * dim;
        float * yr = y + static_cast<size_t>(r) * dim;
        __m512 s0 = _mm512_setzero_ps(), s1 = _mm512_setzero_ps();
        int i = 0;
        for (; i + 31 < dim; i += 32) {
            s0 = _mm512_add_ps(s0, _mm512_loadu_ps(xr + i));
            s1 = _mm512_add_ps(s1, _mm512_loadu_ps(xr + i + 16));
        }
        float sum = _mm512_reduce_add_ps(_mm512_add_ps(s0, s1));
        for (; i < dim; ++i) sum += xr[i];
        float mean = sum / static_cast<float>(dim);
        __m512 vmean = _mm512_set1_ps(mean);
        __m512 v0 = _mm512_setzero_ps(), v1 = _mm512_setzero_ps();
        i = 0;
        for (; i + 31 < dim; i += 32) {
            __m512 d0 = _mm512_sub_ps(_mm512_loadu_ps(xr + i), vmean);
            __m512 d1 = _mm512_sub_ps(_mm512_loadu_ps(xr + i + 16), vmean);
            v0 = _mm512_fmadd_ps(d0, d0, v0);
            v1 = _mm512_fmadd_ps(d1, d1, v1);
        }
        float var = _mm512_reduce_add_ps(_mm512_add_ps(v0, v1));
        for (; i < dim; ++i) { float d = xr[i] - mean; var += d * d; }
        float inv = 1.0f / std::sqrt(var / static_cast<float>(dim) + eps);
        __m512 vinv = _mm512_set1_ps(inv);
        i = 0;
        for (; i + 31 < dim; i += 32) {
            __m512 d0 = _mm512_mul_ps(_mm512_sub_ps(_mm512_loadu_ps(xr + i), vmean), vinv);
            __m512 d1 = _mm512_mul_ps(_mm512_sub_ps(_mm512_loadu_ps(xr + i + 16), vmean), vinv);
            _mm512_storeu_ps(yr + i,      _mm512_mul_ps(d0, _mm512_loadu_ps(w + i)));
            _mm512_storeu_ps(yr + i + 16, _mm512_mul_ps(d1, _mm512_loadu_ps(w + i + 16)));
        }
        for (; i < dim; ++i) yr[i] = (xr[i] - mean) * inv * w[i];
    }
}

void swiglu_rows_avx512(const float * x, float * y, int n_rows, int d_ff) {
    const __m512 one = _mm512_set1_ps(1.0f);
    const __m512 zero = _mm512_setzero_ps();
    for (int r = 0; r < n_rows; ++r) {
        const float * gate = x + static_cast<size_t>(r) * (2 * d_ff);
        const float * val  = gate + d_ff;
        float * out        = y + static_cast<size_t>(r) * d_ff;
        int i = 0;
        for (; i + 15 < d_ff; i += 16) {
            __m512 g = _mm512_loadu_ps(gate + i);
            __m512 v = _mm512_loadu_ps(val + i);
            __m512 e = exp_ps_avx512(_mm512_sub_ps(zero, g));
            _mm512_storeu_ps(out + i, _mm512_mul_ps(_mm512_div_ps(g, _mm512_add_ps(one, e)), v));
        }
        for (; i < d_ff; ++i) out[i] = (gate[i] / (1.0f + std::exp(-gate[i]))) * val[i];
    }
}

void softmax_inplace_avx512(float * row, int n) {
    int i = 0;
    __m512 vmax = _mm512_set1_ps(-1e30f);
    for (; i + 15 < n; i += 16) vmax = _mm512_max_ps(vmax, _mm512_loadu_ps(row + i));
    float maxv = _mm512_reduce_max_ps(vmax);
    for (; i < n; ++i) if (row[i] > maxv) maxv = row[i];

    __m512 vm = _mm512_set1_ps(maxv);
    __m512 vsum = _mm512_setzero_ps();
    i = 0;
    for (; i + 15 < n; i += 16) {
        __m512 e = exp_ps_avx512(_mm512_sub_ps(_mm512_loadu_ps(row + i), vm));
        _mm512_storeu_ps(row + i, e);
        vsum = _mm512_add_ps(vsum, e);
    }
    float sum = _mm512_reduce_add_ps(vsum);
    for (; i < n; ++i) {
        float e = std::exp(row[i] - maxv);
        row[i] = e;
        sum += e;
    }
    float inv = 1.0f / sum;
    __m512 vinv = _mm512_set1_ps(inv);
    i = 0;
    for (; i + 15 < n; i += 16) _mm512_storeu_ps(row + i, _mm512_mul_ps(_mm512_loadu_ps(row + i), vinv));
    for (; i < n; ++i) row[i] *= inv;
}

void quantize_a_q8_0_avx512(
    const float * A, int lda, int M, int K,
    int8_t * q, float * scale, int32_t * corr) {
    const int nb = K / 32;
    const __m512i v127 = _mm512_set1_epi32(127);
    const __m512i vm127 = _mm512_set1_epi32(-127);
    for (int m = 0; m < M; ++m) {
        const float * row = A + static_cast<size_t>(m) * lda;
        int8_t * qrow = q + static_cast<size_t>(m) * K;
        float * srow = scale + static_cast<size_t>(m) * nb;
        int32_t * crow = corr + static_cast<size_t>(m) * nb;
        for (int b = 0; b < nb; ++b) {
            const float * x = row + b * 32;
            __m512 x0 = _mm512_loadu_ps(x + 0);
            __m512 x1 = _mm512_loadu_ps(x + 16);
            __m512 vm = _mm512_max_ps(_mm512_abs_ps(x0), _mm512_abs_ps(x1));
            float amax = _mm512_reduce_max_ps(vm);
            float sc = amax * (1.0f / 127.0f);
            float isc = amax > 0.0f ? (127.0f / amax) : 0.0f;
            srow[b] = sc;

            __m512 visc = _mm512_set1_ps(isc);
            __m512i q0 = _mm512_max_epi32(vm127, _mm512_min_epi32(v127, _mm512_cvtps_epi32(_mm512_mul_ps(x0, visc))));
            __m512i q1 = _mm512_max_epi32(vm127, _mm512_min_epi32(v127, _mm512_cvtps_epi32(_mm512_mul_ps(x1, visc))));
            crow[b] = -8 * _mm512_reduce_add_epi32(_mm512_add_epi32(q0, q1));

            int8_t * dst = qrow + b * 32;
            _mm_storeu_si128(reinterpret_cast<__m128i *>(dst + 0),  _mm512_cvtsepi32_epi8(q0));
            _mm_storeu_si128(reinterpret_cast<__m128i *>(dst + 16), _mm512_cvtsepi32_epi8(q1));
        }
    }
}

void gemm_q8_q4_packed_avx512(
    const int8_t * qa, const float * sa, const int32_t * ca,
    const uint8_t * bp_all, const float * dp_all,
    float * C, int ldc, int M, int N, int K, bool add_residual) {
    const int nb = K / 32;
    const __m512i ones = _mm512_set1_epi16(1);
    constexpr int MR = 6, NR = 32;
    for (int jc = 0; jc < N; jc += NR) {
        const uint8_t * bp_base = bp_all + static_cast<size_t>(jc / NR) * nb * 8 * NR * 4;
        const float *   dp_base = dp_all + static_cast<size_t>(jc / NR) * nb * NR;
        for (int ic = 0; ic < M; ic += MR) {
            const int mb = std::min(MR, M - ic);
            const int r1 = std::min(1, mb - 1);
            const int r2 = std::min(2, mb - 1);
            const int r3 = std::min(3, mb - 1);
            const int r4 = std::min(4, mb - 1);
            const int r5 = std::min(5, mb - 1);
            __m512 f00 = _mm512_setzero_ps(), f01 = _mm512_setzero_ps();
            __m512 f10 = _mm512_setzero_ps(), f11 = _mm512_setzero_ps();
            __m512 f20 = _mm512_setzero_ps(), f21 = _mm512_setzero_ps();
            __m512 f30 = _mm512_setzero_ps(), f31 = _mm512_setzero_ps();
            __m512 f40 = _mm512_setzero_ps(), f41 = _mm512_setzero_ps();
            __m512 f50 = _mm512_setzero_ps(), f51 = _mm512_setzero_ps();
            const int8_t * a0 = qa + static_cast<size_t>(ic + 0)  * K;
            const int8_t * a1 = qa + static_cast<size_t>(ic + r1) * K;
            const int8_t * a2 = qa + static_cast<size_t>(ic + r2) * K;
            const int8_t * a3 = qa + static_cast<size_t>(ic + r3) * K;
            const int8_t * a4 = qa + static_cast<size_t>(ic + r4) * K;
            const int8_t * a5 = qa + static_cast<size_t>(ic + r5) * K;

            for (int b = 0; b < nb; ++b) {
                const uint8_t * bp = bp_base + static_cast<size_t>(b) * 8 * 128;
                const float *   dp = dp_base + static_cast<size_t>(b) * 32;
                const int32_t * p0 = reinterpret_cast<const int32_t *>(a0 + b * 32);
                const int32_t * p1 = reinterpret_cast<const int32_t *>(a1 + b * 32);
                const int32_t * p2 = reinterpret_cast<const int32_t *>(a2 + b * 32);
                const int32_t * p3 = reinterpret_cast<const int32_t *>(a3 + b * 32);
                const int32_t * p4 = reinterpret_cast<const int32_t *>(a4 + b * 32);
                const int32_t * p5 = reinterpret_cast<const int32_t *>(a5 + b * 32);

                __m512i b0 = _mm512_loadu_si512(bp);
                __m512i b1 = _mm512_loadu_si512(bp + 64);
                __m512i x0 = _mm512_set1_epi32(p0[0]); __m512i c00 = _mm512_maddubs_epi16(b0, x0), c01 = _mm512_maddubs_epi16(b1, x0);
                __m512i x1 = _mm512_set1_epi32(p1[0]); __m512i c10 = _mm512_maddubs_epi16(b0, x1), c11 = _mm512_maddubs_epi16(b1, x1);
                __m512i x2 = _mm512_set1_epi32(p2[0]); __m512i c20 = _mm512_maddubs_epi16(b0, x2), c21 = _mm512_maddubs_epi16(b1, x2);
                __m512i x3 = _mm512_set1_epi32(p3[0]); __m512i c30 = _mm512_maddubs_epi16(b0, x3), c31 = _mm512_maddubs_epi16(b1, x3);
                __m512i x4 = _mm512_set1_epi32(p4[0]); __m512i c40 = _mm512_maddubs_epi16(b0, x4), c41 = _mm512_maddubs_epi16(b1, x4);
                __m512i x5 = _mm512_set1_epi32(p5[0]); __m512i c50 = _mm512_maddubs_epi16(b0, x5), c51 = _mm512_maddubs_epi16(b1, x5);

                #if defined(__GNUC__) && !defined(__clang__)
                #pragma GCC unroll 7
                #endif
                for (int g = 1; g < 8; ++g) {
                    b0 = _mm512_loadu_si512(bp + g * 128);
                    b1 = _mm512_loadu_si512(bp + g * 128 + 64);
                    x0 = _mm512_set1_epi32(p0[g]); c00 = _mm512_add_epi16(c00, _mm512_maddubs_epi16(b0, x0)); c01 = _mm512_add_epi16(c01, _mm512_maddubs_epi16(b1, x0));
                    x1 = _mm512_set1_epi32(p1[g]); c10 = _mm512_add_epi16(c10, _mm512_maddubs_epi16(b0, x1)); c11 = _mm512_add_epi16(c11, _mm512_maddubs_epi16(b1, x1));
                    x2 = _mm512_set1_epi32(p2[g]); c20 = _mm512_add_epi16(c20, _mm512_maddubs_epi16(b0, x2)); c21 = _mm512_add_epi16(c21, _mm512_maddubs_epi16(b1, x2));
                    x3 = _mm512_set1_epi32(p3[g]); c30 = _mm512_add_epi16(c30, _mm512_maddubs_epi16(b0, x3)); c31 = _mm512_add_epi16(c31, _mm512_maddubs_epi16(b1, x3));
                    x4 = _mm512_set1_epi32(p4[g]); c40 = _mm512_add_epi16(c40, _mm512_maddubs_epi16(b0, x4)); c41 = _mm512_add_epi16(c41, _mm512_maddubs_epi16(b1, x4));
                    x5 = _mm512_set1_epi32(p5[g]); c50 = _mm512_add_epi16(c50, _mm512_maddubs_epi16(b0, x5)); c51 = _mm512_add_epi16(c51, _mm512_maddubs_epi16(b1, x5));
                }

                __m512 dw0 = _mm512_loadu_ps(dp);
                __m512 dw1 = _mm512_loadu_ps(dp + 16);
                auto acc = [&](__m512 & fa, __m512 & fb, __m512i ca0, __m512i ca1, int r) {
                    size_t idx = static_cast<size_t>(ic + r) * nb + b;
                    __m512i corr = _mm512_set1_epi32(ca[idx]);
                    __m512 sc = _mm512_set1_ps(sa[idx]);
                    fa = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_add_epi32(_mm512_madd_epi16(ca0, ones), corr)), _mm512_mul_ps(sc, dw0), fa);
                    fb = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_add_epi32(_mm512_madd_epi16(ca1, ones), corr)), _mm512_mul_ps(sc, dw1), fb);
                };
                acc(f00, f01, c00, c01, 0);
                acc(f10, f11, c10, c11, r1);
                acc(f20, f21, c20, c21, r2);
                acc(f30, f31, c30, c31, r3);
                acc(f40, f41, c40, c41, r4);
                acc(f50, f51, c50, c51, r5);
            }

            __m512 fs[6][2] = {{f00, f01}, {f10, f11}, {f20, f21}, {f30, f31}, {f40, f41}, {f50, f51}};
            for (int r = 0; r < mb; ++r) {
                float * out = C + static_cast<size_t>(ic + r) * ldc + jc;
                if (add_residual) {
                    _mm512_storeu_ps(out + 0,  _mm512_add_ps(_mm512_loadu_ps(out + 0),  fs[r][0]));
                    _mm512_storeu_ps(out + 16, _mm512_add_ps(_mm512_loadu_ps(out + 16), fs[r][1]));
                } else {
                    _mm512_storeu_ps(out + 0,  fs[r][0]);
                    _mm512_storeu_ps(out + 16, fs[r][1]);
                }
            }
        }
    }
}

} // namespace

const CpuX64Kernels & kernels_avx512() {
    static const CpuX64Kernels k{
        CpuIsaLevel::AVX512,
        "avx512",
        kAvx512Nr,
        32,
        sgemm_packed_avx512,
        quantize_a_q8_0_avx512,
        gemm_q8_q4_packed_avx512,
        sgemm_nt_avx512,
        sgemm_nn_avx512,
        gemm_q4_0_rows_avx512,
        layernorm_rows_avx512,
        swiglu_rows_avx512,
        softmax_inplace_avx512,
    };
    return k;
}

} // namespace lore_embed::x64
