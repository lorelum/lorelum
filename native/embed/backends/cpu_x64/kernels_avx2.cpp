#include "dispatch.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <immintrin.h>

namespace lore_embed::x64 {

namespace {

constexpr int kAvx2Mr = 6;
constexpr int kAvx2Nr = 16;

inline float hsum256_ps(__m256 v) {
    __m128 hi = _mm256_extractf128_ps(v, 1);
    __m128 lo = _mm256_castps256_ps128(v);
    __m128 s  = _mm_add_ps(lo, hi);
    __m128 sh = _mm_movehdup_ps(s);
    s = _mm_add_ps(s, sh);
    sh = _mm_movehl_ps(sh, s);
    return _mm_cvtss_f32(_mm_add_ss(s, sh));
}

// Fast degree-5 minimax expf (~1e-6 relative error) using AVX2 + FMA.
inline __m256 exp_ps_avx2(__m256 x) {
    const __m256 lo = _mm256_set1_ps(-87.33654475f);
    const __m256 hi = _mm256_set1_ps(88.72283905f);
    x = _mm256_max_ps(_mm256_min_ps(x, hi), lo);

    const __m256 log2e  = _mm256_set1_ps(1.44269504088896341f);
    const __m256 ln2_hi = _mm256_set1_ps(0.693359375f);
    const __m256 ln2_lo = _mm256_set1_ps(-2.12194440e-4f);

    __m256 z = _mm256_round_ps(_mm256_mul_ps(x, log2e), _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC);
    __m256 r = _mm256_fnmadd_ps(z, ln2_hi, x);
    r = _mm256_fnmadd_ps(z, ln2_lo, r);

    __m256 p = _mm256_set1_ps(1.9875691500e-4f);
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(1.3981999507e-3f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(8.3334519073e-3f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(4.1665795894e-2f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(1.6666665459e-1f));
    p = _mm256_fmadd_ps(p, r, _mm256_set1_ps(5.0000001201e-1f));
    __m256 r2 = _mm256_mul_ps(r, r);
    __m256 y  = _mm256_fmadd_ps(p, r2, _mm256_add_ps(_mm256_set1_ps(1.0f), r));

    __m256i n = _mm256_cvtps_epi32(z);
    __m256i pow2n = _mm256_slli_epi32(_mm256_add_epi32(n, _mm256_set1_epi32(127)), 23);
    return _mm256_mul_ps(y, _mm256_castsi256_ps(pow2n));
}

// Classic BLIS 6x16 AVX2+FMA micro-kernel: 12 YMM accumulators + 2 B + 2 A = 16/16 YMM registers (zero spills).
inline void micro_6x16_avx2(
    const float * A, int lda,
    const float * B,
    float * C, int ldc,
    int kb, bool acc) {
    __m256 c00, c01, c10, c11, c20, c21, c30, c31, c40, c41, c50, c51;
    if (acc) {
        c00 = _mm256_loadu_ps(C + 0 * ldc + 0); c01 = _mm256_loadu_ps(C + 0 * ldc + 8);
        c10 = _mm256_loadu_ps(C + 1 * ldc + 0); c11 = _mm256_loadu_ps(C + 1 * ldc + 8);
        c20 = _mm256_loadu_ps(C + 2 * ldc + 0); c21 = _mm256_loadu_ps(C + 2 * ldc + 8);
        c30 = _mm256_loadu_ps(C + 3 * ldc + 0); c31 = _mm256_loadu_ps(C + 3 * ldc + 8);
        c40 = _mm256_loadu_ps(C + 4 * ldc + 0); c41 = _mm256_loadu_ps(C + 4 * ldc + 8);
        c50 = _mm256_loadu_ps(C + 5 * ldc + 0); c51 = _mm256_loadu_ps(C + 5 * ldc + 8);
    } else {
        c00 = c01 = c10 = c11 = c20 = c21 = _mm256_setzero_ps();
        c30 = c31 = c40 = c41 = c50 = c51 = _mm256_setzero_ps();
    }
    const float * a0 = A + 0 * lda;
    const float * a1 = A + 1 * lda;
    const float * a2 = A + 2 * lda;
    const float * a3 = A + 3 * lda;
    const float * a4 = A + 4 * lda;
    const float * a5 = A + 5 * lda;
    for (int k = 0; k < kb; ++k) {
        __m256 b0 = _mm256_loadu_ps(B + 0);
        __m256 b1 = _mm256_loadu_ps(B + 8);
        B += kAvx2Nr;
        __m256 va;
        va = _mm256_broadcast_ss(a0 + k); c00 = _mm256_fmadd_ps(va, b0, c00); c01 = _mm256_fmadd_ps(va, b1, c01);
        va = _mm256_broadcast_ss(a1 + k); c10 = _mm256_fmadd_ps(va, b0, c10); c11 = _mm256_fmadd_ps(va, b1, c11);
        va = _mm256_broadcast_ss(a2 + k); c20 = _mm256_fmadd_ps(va, b0, c20); c21 = _mm256_fmadd_ps(va, b1, c21);
        va = _mm256_broadcast_ss(a3 + k); c30 = _mm256_fmadd_ps(va, b0, c30); c31 = _mm256_fmadd_ps(va, b1, c31);
        va = _mm256_broadcast_ss(a4 + k); c40 = _mm256_fmadd_ps(va, b0, c40); c41 = _mm256_fmadd_ps(va, b1, c41);
        va = _mm256_broadcast_ss(a5 + k); c50 = _mm256_fmadd_ps(va, b0, c50); c51 = _mm256_fmadd_ps(va, b1, c51);
    }
    _mm256_storeu_ps(C + 0 * ldc + 0, c00); _mm256_storeu_ps(C + 0 * ldc + 8, c01);
    _mm256_storeu_ps(C + 1 * ldc + 0, c10); _mm256_storeu_ps(C + 1 * ldc + 8, c11);
    _mm256_storeu_ps(C + 2 * ldc + 0, c20); _mm256_storeu_ps(C + 2 * ldc + 8, c21);
    _mm256_storeu_ps(C + 3 * ldc + 0, c30); _mm256_storeu_ps(C + 3 * ldc + 8, c31);
    _mm256_storeu_ps(C + 4 * ldc + 0, c40); _mm256_storeu_ps(C + 4 * ldc + 8, c41);
    _mm256_storeu_ps(C + 5 * ldc + 0, c50); _mm256_storeu_ps(C + 5 * ldc + 8, c51);
}

void sgemm_packed_avx2(
    const float * A, int lda,
    const float * B_packed,
    float * C, int ldc,
    int M, int N, int K,
    bool add_residual) {
    constexpr int KC = 384;
    constexpr int MC = 96; // Exact multiple of kAvx2Mr (6)
    for (int k0 = 0; k0 < K; k0 += KC) {
        int kb = std::min(KC, K - k0);
        bool acc = add_residual || (k0 > 0);
        for (int i0 = 0; i0 < M; i0 += MC) {
            int mb = std::min(MC, M - i0);
            for (int j = 0; j < N; j += kAvx2Nr) {
                const float * bp = B_packed + static_cast<size_t>(j) * K + static_cast<size_t>(k0) * kAvx2Nr;
                int i = 0;
                for (; i + kAvx2Mr <= mb; i += kAvx2Mr) {
                    micro_6x16_avx2(A + static_cast<size_t>(i0 + i) * lda + k0, lda, bp,
                                    C + static_cast<size_t>(i0 + i) * ldc + j, ldc, kb, acc);
                }
                for (; i < mb; ++i) {
                    const float * ap = A + static_cast<size_t>(i0 + i) * lda + k0;
                    float * cp = C + static_cast<size_t>(i0 + i) * ldc + j;
                    __m256 c0 = acc ? _mm256_loadu_ps(cp + 0) : _mm256_setzero_ps();
                    __m256 c1 = acc ? _mm256_loadu_ps(cp + 8) : _mm256_setzero_ps();
                    const float * bk = bp;
                    for (int k = 0; k < kb; ++k) {
                        __m256 va = _mm256_broadcast_ss(ap + k);
                        c0 = _mm256_fmadd_ps(va, _mm256_loadu_ps(bk + 0), c0);
                        c1 = _mm256_fmadd_ps(va, _mm256_loadu_ps(bk + 8), c1);
                        bk += kAvx2Nr;
                    }
                    _mm256_storeu_ps(cp + 0, c0);
                    _mm256_storeu_ps(cp + 8, c1);
                }
            }
        }
    }
}

void sgemm_nt_avx2(
    const float * A, int lda,
    const float * B, int ldb,
    float * C, int ldc,
    int M, int N, int K,
    float scale) {
    // Optimized for head_dim = 32 (4 AVX2 vectors per dot product), 4 query rows x 4 key rows unrolled!
    if (K == 32) {
        int i = 0;
        for (; i + 3 < M; i += 4) {
            const float * a0 = A + static_cast<size_t>(i + 0) * lda;
            const float * a1 = A + static_cast<size_t>(i + 1) * lda;
            const float * a2 = A + static_cast<size_t>(i + 2) * lda;
            const float * a3 = A + static_cast<size_t>(i + 3) * lda;
            __m256 q00 = _mm256_loadu_ps(a0 + 0),  q01 = _mm256_loadu_ps(a0 + 8),
                   q02 = _mm256_loadu_ps(a0 + 16), q03 = _mm256_loadu_ps(a0 + 24);
            __m256 q10 = _mm256_loadu_ps(a1 + 0),  q11 = _mm256_loadu_ps(a1 + 8),
                   q12 = _mm256_loadu_ps(a1 + 16), q13 = _mm256_loadu_ps(a1 + 24);
            __m256 q20 = _mm256_loadu_ps(a2 + 0),  q21 = _mm256_loadu_ps(a2 + 8),
                   q22 = _mm256_loadu_ps(a2 + 16), q23 = _mm256_loadu_ps(a2 + 24);
            __m256 q30 = _mm256_loadu_ps(a3 + 0),  q31 = _mm256_loadu_ps(a3 + 8),
                   q32 = _mm256_loadu_ps(a3 + 16), q33 = _mm256_loadu_ps(a3 + 24);
            float * c0 = C + static_cast<size_t>(i + 0) * ldc;
            float * c1 = C + static_cast<size_t>(i + 1) * ldc;
            float * c2 = C + static_cast<size_t>(i + 2) * ldc;
            float * c3 = C + static_cast<size_t>(i + 3) * ldc;
            for (int j = 0; j < N; ++j) {
                const float * bj = B + static_cast<size_t>(j) * ldb;
                __m256 k0 = _mm256_loadu_ps(bj + 0),  k1 = _mm256_loadu_ps(bj + 8),
                       k2 = _mm256_loadu_ps(bj + 16), k3 = _mm256_loadu_ps(bj + 24);
                __m256 d0 = _mm256_fmadd_ps(q03, k3, _mm256_fmadd_ps(q02, k2, _mm256_fmadd_ps(q01, k1, _mm256_mul_ps(q00, k0))));
                __m256 d1 = _mm256_fmadd_ps(q13, k3, _mm256_fmadd_ps(q12, k2, _mm256_fmadd_ps(q11, k1, _mm256_mul_ps(q10, k0))));
                __m256 d2 = _mm256_fmadd_ps(q23, k3, _mm256_fmadd_ps(q22, k2, _mm256_fmadd_ps(q21, k1, _mm256_mul_ps(q20, k0))));
                __m256 d3 = _mm256_fmadd_ps(q33, k3, _mm256_fmadd_ps(q32, k2, _mm256_fmadd_ps(q31, k1, _mm256_mul_ps(q30, k0))));
                c0[j] = hsum256_ps(d0) * scale;
                c1[j] = hsum256_ps(d1) * scale;
                c2[j] = hsum256_ps(d2) * scale;
                c3[j] = hsum256_ps(d3) * scale;
            }
        }
        for (; i < M; ++i) {
            const float * ai = A + static_cast<size_t>(i) * lda;
            __m256 q0 = _mm256_loadu_ps(ai + 0),  q1 = _mm256_loadu_ps(ai + 8),
                   q2 = _mm256_loadu_ps(ai + 16), q3 = _mm256_loadu_ps(ai + 24);
            float * ci = C + static_cast<size_t>(i) * ldc;
            for (int j = 0; j < N; ++j) {
                const float * bj = B + static_cast<size_t>(j) * ldb;
                __m256 d = _mm256_fmadd_ps(q3, _mm256_loadu_ps(bj + 24),
                           _mm256_fmadd_ps(q2, _mm256_loadu_ps(bj + 16),
                           _mm256_fmadd_ps(q1, _mm256_loadu_ps(bj + 8),
                                           _mm256_mul_ps(q0, _mm256_loadu_ps(bj + 0)))));
                ci[j] = hsum256_ps(d) * scale;
            }
        }
        return;
    }
    for (int i = 0; i < M; ++i) {
        const float * ai = A + static_cast<size_t>(i) * lda;
        float * ci = C + static_cast<size_t>(i) * ldc;
        for (int j = 0; j < N; ++j) {
            const float * bj = B + static_cast<size_t>(j) * ldb;
            __m256 s = _mm256_setzero_ps();
            int k = 0;
            for (; k + 7 < K; k += 8) s = _mm256_fmadd_ps(_mm256_loadu_ps(ai + k), _mm256_loadu_ps(bj + k), s);
            float sum = hsum256_ps(s);
            for (; k < K; ++k) sum += ai[k] * bj[k];
            ci[j] = sum * scale;
        }
    }
}

void sgemm_nn_avx2(
    const float * A, int lda,
    const float * B, int ldb,
    float * C, int ldc,
    int M, int N, int K) {
    if (N == 32) {
        // 3 rows x 32 cols = 12 YMM accumulators + 4 B regs = 16/16 YMM regs!
        int i = 0;
        for (; i + 2 < M; i += 3) {
            const float * a0 = A + static_cast<size_t>(i + 0) * lda;
            const float * a1 = A + static_cast<size_t>(i + 1) * lda;
            const float * a2 = A + static_cast<size_t>(i + 2) * lda;
            __m256 c00 = _mm256_setzero_ps(), c01 = _mm256_setzero_ps(), c02 = _mm256_setzero_ps(), c03 = _mm256_setzero_ps();
            __m256 c10 = _mm256_setzero_ps(), c11 = _mm256_setzero_ps(), c12 = _mm256_setzero_ps(), c13 = _mm256_setzero_ps();
            __m256 c20 = _mm256_setzero_ps(), c21 = _mm256_setzero_ps(), c22 = _mm256_setzero_ps(), c23 = _mm256_setzero_ps();
            for (int k = 0; k < K; ++k) {
                const float * bk = B + static_cast<size_t>(k) * ldb;
                __m256 v0 = _mm256_loadu_ps(bk + 0),  v1 = _mm256_loadu_ps(bk + 8),
                       v2 = _mm256_loadu_ps(bk + 16), v3 = _mm256_loadu_ps(bk + 24);
                __m256 p0 = _mm256_broadcast_ss(a0 + k);
                c00 = _mm256_fmadd_ps(p0, v0, c00); c01 = _mm256_fmadd_ps(p0, v1, c01);
                c02 = _mm256_fmadd_ps(p0, v2, c02); c03 = _mm256_fmadd_ps(p0, v3, c03);
                __m256 p1 = _mm256_broadcast_ss(a1 + k);
                c10 = _mm256_fmadd_ps(p1, v0, c10); c11 = _mm256_fmadd_ps(p1, v1, c11);
                c12 = _mm256_fmadd_ps(p1, v2, c12); c13 = _mm256_fmadd_ps(p1, v3, c13);
                __m256 p2 = _mm256_broadcast_ss(a2 + k);
                c20 = _mm256_fmadd_ps(p2, v0, c20); c21 = _mm256_fmadd_ps(p2, v1, c21);
                c22 = _mm256_fmadd_ps(p2, v2, c22); c23 = _mm256_fmadd_ps(p2, v3, c23);
            }
            float * o0 = C + static_cast<size_t>(i + 0) * ldc;
            float * o1 = C + static_cast<size_t>(i + 1) * ldc;
            float * o2 = C + static_cast<size_t>(i + 2) * ldc;
            _mm256_storeu_ps(o0 + 0, c00); _mm256_storeu_ps(o0 + 8, c01); _mm256_storeu_ps(o0 + 16, c02); _mm256_storeu_ps(o0 + 24, c03);
            _mm256_storeu_ps(o1 + 0, c10); _mm256_storeu_ps(o1 + 8, c11); _mm256_storeu_ps(o1 + 16, c12); _mm256_storeu_ps(o1 + 24, c13);
            _mm256_storeu_ps(o2 + 0, c20); _mm256_storeu_ps(o2 + 8, c21); _mm256_storeu_ps(o2 + 16, c22); _mm256_storeu_ps(o2 + 24, c23);
        }
        for (; i < M; ++i) {
            const float * ai = A + static_cast<size_t>(i) * lda;
            __m256 c0 = _mm256_setzero_ps(), c1 = _mm256_setzero_ps(), c2 = _mm256_setzero_ps(), c3 = _mm256_setzero_ps();
            for (int k = 0; k < K; ++k) {
                const float * bk = B + static_cast<size_t>(k) * ldb;
                __m256 p = _mm256_broadcast_ss(ai + k);
                c0 = _mm256_fmadd_ps(p, _mm256_loadu_ps(bk + 0),  c0);
                c1 = _mm256_fmadd_ps(p, _mm256_loadu_ps(bk + 8),  c1);
                c2 = _mm256_fmadd_ps(p, _mm256_loadu_ps(bk + 16), c2);
                c3 = _mm256_fmadd_ps(p, _mm256_loadu_ps(bk + 24), c3);
            }
            float * oi = C + static_cast<size_t>(i) * ldc;
            _mm256_storeu_ps(oi + 0, c0); _mm256_storeu_ps(oi + 8, c1);
            _mm256_storeu_ps(oi + 16, c2); _mm256_storeu_ps(oi + 24, c3);
        }
        return;
    }
    for (int i = 0; i < M; ++i) {
        const float * ai = A + static_cast<size_t>(i) * lda;
        float * ci = C + static_cast<size_t>(i) * ldc;
        std::memset(ci, 0, static_cast<size_t>(N) * sizeof(float));
        for (int k = 0; k < K; ++k) {
            __m256 va = _mm256_broadcast_ss(ai + k);
            const float * bk = B + static_cast<size_t>(k) * ldb;
            int j = 0;
            for (; j + 7 < N; j += 8) _mm256_storeu_ps(ci + j, _mm256_fmadd_ps(va, _mm256_loadu_ps(bk + j), _mm256_loadu_ps(ci + j)));
            for (; j < N; ++j) ci[j] += ai[k] * bk[j];
        }
    }
}

void gemm_q4_0_rows_avx2(
    const float * A, const BlockQ4_0 * wb, float * C,
    int M, int N, int K, int r0, int r1, bool add_residual) {
    const int nb = K / 32;
    const __m128i m4 = _mm_set1_epi8(0x0F);
    const __m128i s8 = _mm_set1_epi8(8);

    auto unpack_block = [&](const BlockQ4_0 & blk, __m256 out[4]) {
        __m128i q = _mm_loadu_si128(reinterpret_cast<const __m128i *>(blk.qs));
        __m128i wl = _mm_sub_epi8(_mm_and_si128(q, m4), s8);
        __m128i wh = _mm_sub_epi8(_mm_and_si128(_mm_srli_epi16(q, 4), m4), s8);
        float d = _cvtsh_ss(blk.d);
        __m256 vd = _mm256_set1_ps(d);
        out[0] = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(wl)), vd);
        out[1] = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_srli_si128(wl, 8))), vd);
        out[2] = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(wh)), vd);
        out[3] = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_srli_si128(wh, 8))), vd);
    };

    int r = r0;
    for (; r + 1 < r1; r += 2) {
        const BlockQ4_0 * w0 = wb + static_cast<size_t>(r + 0) * nb;
        const BlockQ4_0 * w1 = wb + static_cast<size_t>(r + 1) * nb;
        float acc0[64], acc1[64];
        for (int m = 0; m < M; ++m) { acc0[m] = 0.0f; acc1[m] = 0.0f; }
        for (int b = 0; b < nb; ++b) {
            __m256 f0[4], f1[4];
            unpack_block(w0[b], f0);
            unpack_block(w1[b], f1);
            const int k_off = b * 32;
            for (int m = 0; m < M; ++m) {
                const float * xm = A + static_cast<size_t>(m) * K + k_off;
                __m256 x0 = _mm256_loadu_ps(xm + 0),  x1 = _mm256_loadu_ps(xm + 8),
                       x2 = _mm256_loadu_ps(xm + 16), x3 = _mm256_loadu_ps(xm + 24);
                __m256 s0 = _mm256_fmadd_ps(f0[3], x3, _mm256_fmadd_ps(f0[2], x2, _mm256_fmadd_ps(f0[1], x1, _mm256_mul_ps(f0[0], x0))));
                __m256 s1 = _mm256_fmadd_ps(f1[3], x3, _mm256_fmadd_ps(f1[2], x2, _mm256_fmadd_ps(f1[1], x1, _mm256_mul_ps(f1[0], x0))));
                acc0[m] += hsum256_ps(s0);
                acc1[m] += hsum256_ps(s1);
            }
        }
        for (int m = 0; m < M; ++m) {
            float * cm = C + static_cast<size_t>(m) * N + r;
            if (add_residual) { cm[0] += acc0[m]; cm[1] += acc1[m]; }
            else              { cm[0]  = acc0[m]; cm[1]  = acc1[m]; }
        }
    }
    for (; r < r1; ++r) {
        const BlockQ4_0 * wr = wb + static_cast<size_t>(r) * nb;
        float acc_m[64];
        for (int m = 0; m < M; ++m) acc_m[m] = 0.0f;
        for (int b = 0; b < nb; ++b) {
            __m256 f[4];
            unpack_block(wr[b], f);
            const int k_off = b * 32;
            for (int m = 0; m < M; ++m) {
                const float * xm = A + static_cast<size_t>(m) * K + k_off;
                __m256 s = _mm256_fmadd_ps(f[3], _mm256_loadu_ps(xm + 24),
                           _mm256_fmadd_ps(f[2], _mm256_loadu_ps(xm + 16),
                           _mm256_fmadd_ps(f[1], _mm256_loadu_ps(xm + 8),
                                           _mm256_mul_ps(f[0], _mm256_loadu_ps(xm + 0)))));
                acc_m[m] += hsum256_ps(s);
            }
        }
        for (int m = 0; m < M; ++m) {
            float & dst = C[static_cast<size_t>(m) * N + r];
            dst = add_residual ? (dst + acc_m[m]) : acc_m[m];
        }
    }
}

void layernorm_rows_avx2(const float * x, const float * w, float * y, int n_rows, int dim, float eps) {
    for (int r = 0; r < n_rows; ++r) {
        const float * xr = x + static_cast<size_t>(r) * dim;
        float * yr = y + static_cast<size_t>(r) * dim;
        __m256 s0 = _mm256_setzero_ps(), s1 = _mm256_setzero_ps();
        int i = 0;
        for (; i + 15 < dim; i += 16) {
            s0 = _mm256_add_ps(s0, _mm256_loadu_ps(xr + i));
            s1 = _mm256_add_ps(s1, _mm256_loadu_ps(xr + i + 8));
        }
        float sum = hsum256_ps(_mm256_add_ps(s0, s1));
        for (; i < dim; ++i) sum += xr[i];
        float mean = sum / static_cast<float>(dim);
        __m256 vmean = _mm256_set1_ps(mean);
        __m256 v0 = _mm256_setzero_ps(), v1 = _mm256_setzero_ps();
        i = 0;
        for (; i + 15 < dim; i += 16) {
            __m256 d0 = _mm256_sub_ps(_mm256_loadu_ps(xr + i), vmean);
            __m256 d1 = _mm256_sub_ps(_mm256_loadu_ps(xr + i + 8), vmean);
            v0 = _mm256_fmadd_ps(d0, d0, v0);
            v1 = _mm256_fmadd_ps(d1, d1, v1);
        }
        float var = hsum256_ps(_mm256_add_ps(v0, v1));
        for (; i < dim; ++i) { float d = xr[i] - mean; var += d * d; }
        float inv = 1.0f / std::sqrt(var / static_cast<float>(dim) + eps);
        __m256 vinv = _mm256_set1_ps(inv);
        i = 0;
        for (; i + 15 < dim; i += 16) {
            __m256 d0 = _mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(xr + i), vmean), vinv);
            __m256 d1 = _mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(xr + i + 8), vmean), vinv);
            _mm256_storeu_ps(yr + i,     _mm256_mul_ps(d0, _mm256_loadu_ps(w + i)));
            _mm256_storeu_ps(yr + i + 8, _mm256_mul_ps(d1, _mm256_loadu_ps(w + i + 8)));
        }
        for (; i < dim; ++i) yr[i] = (xr[i] - mean) * inv * w[i];
    }
}

void swiglu_rows_avx2(const float * x, float * y, int n_rows, int d_ff) {
    const __m256 one = _mm256_set1_ps(1.0f);
    const __m256 neg_zero = _mm256_set1_ps(-0.0f);
    for (int r = 0; r < n_rows; ++r) {
        const float * gate = x + static_cast<size_t>(r) * (2 * d_ff);
        const float * val  = gate + d_ff;
        float * out        = y + static_cast<size_t>(r) * d_ff;
        int i = 0;
        for (; i + 7 < d_ff; i += 8) {
            __m256 g = _mm256_loadu_ps(gate + i);
            __m256 v = _mm256_loadu_ps(val + i);
            __m256 e = exp_ps_avx2(_mm256_xor_ps(g, neg_zero));
            _mm256_storeu_ps(out + i, _mm256_mul_ps(_mm256_div_ps(g, _mm256_add_ps(one, e)), v));
        }
        for (; i < d_ff; ++i) out[i] = (gate[i] / (1.0f + std::exp(-gate[i]))) * val[i];
    }
}

void softmax_inplace_avx2(float * row, int n) {
    int i = 0;
    __m256 vmax = _mm256_set1_ps(-1e30f);
    for (; i + 7 < n; i += 8) vmax = _mm256_max_ps(vmax, _mm256_loadu_ps(row + i));
    float tmp[8];
    _mm256_storeu_ps(tmp, vmax);
    float maxv = std::max({tmp[0], tmp[1], tmp[2], tmp[3], tmp[4], tmp[5], tmp[6], tmp[7]});
    for (; i < n; ++i) if (row[i] > maxv) maxv = row[i];

    __m256 vm = _mm256_set1_ps(maxv);
    __m256 vsum = _mm256_setzero_ps();
    i = 0;
    for (; i + 7 < n; i += 8) {
        __m256 e = exp_ps_avx2(_mm256_sub_ps(_mm256_loadu_ps(row + i), vm));
        _mm256_storeu_ps(row + i, e);
        vsum = _mm256_add_ps(vsum, e);
    }
    float sum = hsum256_ps(vsum);
    for (; i < n; ++i) {
        float e = std::exp(row[i] - maxv);
        row[i] = e;
        sum += e;
    }
    float inv = 1.0f / sum;
    __m256 vinv = _mm256_set1_ps(inv);
    i = 0;
    for (; i + 7 < n; i += 8) _mm256_storeu_ps(row + i, _mm256_mul_ps(_mm256_loadu_ps(row + i), vinv));
    for (; i < n; ++i) row[i] *= inv;
}

void quantize_a_q8_0_avx2(
    const float * A, int lda, int M, int K,
    int8_t * q, float * scale, int32_t * corr) {
    const int nb = K / 32;
    const __m256 sign_mask = _mm256_set1_ps(-0.0f);
    const __m256i v127 = _mm256_set1_epi32(127);
    const __m256i vm127 = _mm256_set1_epi32(-127);
    for (int m = 0; m < M; ++m) {
        const float * row = A + static_cast<size_t>(m) * lda;
        int8_t * qrow = q + static_cast<size_t>(m) * K;
        float * srow = scale + static_cast<size_t>(m) * nb;
        int32_t * crow = corr + static_cast<size_t>(m) * nb;
        for (int b = 0; b < nb; ++b) {
            const float * x = row + b * 32;
            __m256 x0 = _mm256_loadu_ps(x + 0);
            __m256 x1 = _mm256_loadu_ps(x + 8);
            __m256 x2 = _mm256_loadu_ps(x + 16);
            __m256 x3 = _mm256_loadu_ps(x + 24);
            __m256 vm = _mm256_max_ps(
                _mm256_max_ps(_mm256_andnot_ps(sign_mask, x0), _mm256_andnot_ps(sign_mask, x1)),
                _mm256_max_ps(_mm256_andnot_ps(sign_mask, x2), _mm256_andnot_ps(sign_mask, x3)));
            __m128 m4 = _mm_max_ps(_mm256_castps256_ps128(vm), _mm256_extractf128_ps(vm, 1));
            m4 = _mm_max_ps(m4, _mm_movehl_ps(m4, m4));
            m4 = _mm_max_ss(m4, _mm_shuffle_ps(m4, m4, 1));
            float amax = _mm_cvtss_f32(m4);
            float sc = amax * (1.0f / 127.0f);
            float isc = amax > 0.0f ? (127.0f / amax) : 0.0f;
            srow[b] = sc;

            __m256 visc = _mm256_set1_ps(isc);
            __m256i q0 = _mm256_max_epi32(vm127, _mm256_min_epi32(v127, _mm256_cvtps_epi32(_mm256_mul_ps(x0, visc))));
            __m256i q1 = _mm256_max_epi32(vm127, _mm256_min_epi32(v127, _mm256_cvtps_epi32(_mm256_mul_ps(x1, visc))));
            __m256i q2 = _mm256_max_epi32(vm127, _mm256_min_epi32(v127, _mm256_cvtps_epi32(_mm256_mul_ps(x2, visc))));
            __m256i q3 = _mm256_max_epi32(vm127, _mm256_min_epi32(v127, _mm256_cvtps_epi32(_mm256_mul_ps(x3, visc))));

            __m256i vsum = _mm256_add_epi32(_mm256_add_epi32(q0, q1), _mm256_add_epi32(q2, q3));
            __m128i s4 = _mm_add_epi32(_mm256_castsi256_si128(vsum), _mm256_extracti128_si256(vsum, 1));
            s4 = _mm_add_epi32(s4, _mm_shuffle_epi32(s4, _MM_SHUFFLE(1, 0, 3, 2)));
            s4 = _mm_add_epi32(s4, _mm_shuffle_epi32(s4, _MM_SHUFFLE(2, 3, 0, 1)));
            crow[b] = -8 * _mm_cvtsi128_si32(s4);

            // Pack 32 x int32 -> 32 x int8 preserving exact lane order [0..31]
            __m256i p01 = _mm256_packs_epi32(q0, q1); // lane0: [0..3, 8..11], lane1: [4..7, 12..15]
            __m256i p23 = _mm256_packs_epi32(q2, q3); // lane0: [16..19, 24..27], lane1: [20..23, 28..31]
            __m256i b03 = _mm256_packs_epi16(p01, p23); // lane0: [0..3,8..11,16..19,24..27], lane1: [4..7,12..15,20..23,28..31]
            // Fix 256-bit cross-lane pack order with permute + unpack:
            __m256i lo = _mm256_unpacklo_epi32(b03, _mm256_permute2x128_si256(b03, b03, 0x01));
            __m256i hi = _mm256_unpackhi_epi32(b03, _mm256_permute2x128_si256(b03, b03, 0x01));
            // lo lane0: [0..7, 8..15], hi lane0: [16..23, 24..31]
            __m128i out_lo = _mm256_castsi256_si128(lo);
            __m128i out_hi = _mm256_castsi256_si128(hi);
            int8_t * dst = qrow + b * 32;
            _mm_storeu_si128(reinterpret_cast<__m128i *>(dst + 0), out_lo);
            _mm_storeu_si128(reinterpret_cast<__m128i *>(dst + 16), out_hi);
        }
    }
}

void gemm_q8_q4_packed_avx2(
    const int8_t * qa, const float * sa, const int32_t * ca,
    const uint8_t * bp_all, const float * dp_all,
    float * C, int ldc, int M, int N, int K, bool add_residual) {
    const int nb = K / 32;
    const __m256i ones = _mm256_set1_epi16(1);
    constexpr int MR = 4, NR = 8;
    for (int jc = 0; jc < N; jc += NR) {
        const uint8_t * bp_base = bp_all + static_cast<size_t>(jc / NR) * nb * 8 * NR * 4;
        const float *   dp_base = dp_all + static_cast<size_t>(jc / NR) * nb * NR;
        for (int ic = 0; ic < M; ic += MR) {
            const int mb = std::min(MR, M - ic);
            const int r1 = std::min(1, mb - 1);
            const int r2 = std::min(2, mb - 1);
            const int r3 = std::min(3, mb - 1);
            __m256 f0 = _mm256_setzero_ps(), f1 = _mm256_setzero_ps(),
                   f2 = _mm256_setzero_ps(), f3 = _mm256_setzero_ps();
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

                __m256i bv = _mm256_loadu_si256(reinterpret_cast<const __m256i *>(bp));
                __m256i c0 = _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p0[0]));
                __m256i c1 = _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p1[0]));
                __m256i c2 = _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p2[0]));
                __m256i c3 = _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p3[0]));

                #if defined(__GNUC__) && !defined(__clang__)
                #pragma GCC unroll 7
                #endif
                for (int g = 1; g < 8; ++g) {
                    bv = _mm256_loadu_si256(reinterpret_cast<const __m256i *>(bp + g * 32));
                    c0 = _mm256_add_epi16(c0, _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p0[g])));
                    c1 = _mm256_add_epi16(c1, _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p1[g])));
                    c2 = _mm256_add_epi16(c2, _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p2[g])));
                    c3 = _mm256_add_epi16(c3, _mm256_maddubs_epi16(bv, _mm256_set1_epi32(p3[g])));
                }

                __m256 dw = _mm256_loadu_ps(dp);
                auto acc = [&](__m256 & f, __m256i c, int r) {
                    size_t idx = static_cast<size_t>(ic + r) * nb + b;
                    __m256i d = _mm256_add_epi32(_mm256_madd_epi16(c, ones), _mm256_set1_epi32(ca[idx]));
                    f = _mm256_fmadd_ps(_mm256_cvtepi32_ps(d), _mm256_mul_ps(_mm256_set1_ps(sa[idx]), dw), f);
                };
                acc(f0, c0, 0);
                acc(f1, c1, r1);
                acc(f2, c2, r2);
                acc(f3, c3, r3);
            }

            __m256 fs[4] = {f0, f1, f2, f3};
            for (int r = 0; r < mb; ++r) {
                float * out = C + static_cast<size_t>(ic + r) * ldc + jc;
                _mm256_storeu_ps(out, add_residual ? _mm256_add_ps(_mm256_loadu_ps(out), fs[r]) : fs[r]);
            }
        }
    }
}

} // namespace

const CpuX64Kernels & kernels_avx2() {
    static const CpuX64Kernels k{
        CpuIsaLevel::AVX2,
        "avx2",
        kAvx2Nr,
        8,
        sgemm_packed_avx2,
        quantize_a_q8_0_avx2,
        gemm_q8_q4_packed_avx2,
        sgemm_nt_avx2,
        sgemm_nn_avx2,
        gemm_q4_0_rows_avx2,
        layernorm_rows_avx2,
        swiglu_rows_avx2,
        softmax_inplace_avx2,
    };
    return k;
}

} // namespace lore_embed::x64
