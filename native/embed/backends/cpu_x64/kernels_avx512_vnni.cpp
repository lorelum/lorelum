#include "dispatch.h"

#include <immintrin.h>

#include <algorithm>
#include <cstdint>

namespace lore_embed::x64 {

namespace {

void gemm_q8_q4_packed_avx512_vnni(
    const int8_t * qa, const float * sa, const int32_t * ca,
    const uint8_t * bp_all, const float * dp_all,
    float * C, int ldc, int M, int N, int K, bool add_residual) {
    const int nb = K / 32;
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
                const size_t i0 = static_cast<size_t>(ic + 0)  * nb + b;
                const size_t i1 = static_cast<size_t>(ic + r1) * nb + b;
                const size_t i2 = static_cast<size_t>(ic + r2) * nb + b;
                const size_t i3 = static_cast<size_t>(ic + r3) * nb + b;
                const size_t i4 = static_cast<size_t>(ic + r4) * nb + b;
                const size_t i5 = static_cast<size_t>(ic + r5) * nb + b;

                __m512i c00 = _mm512_set1_epi32(ca[i0]), c01 = c00;
                __m512i c10 = _mm512_set1_epi32(ca[i1]), c11 = c10;
                __m512i c20 = _mm512_set1_epi32(ca[i2]), c21 = c20;
                __m512i c30 = _mm512_set1_epi32(ca[i3]), c31 = c30;
                __m512i c40 = _mm512_set1_epi32(ca[i4]), c41 = c40;
                __m512i c50 = _mm512_set1_epi32(ca[i5]), c51 = c50;

                const int32_t * p0 = reinterpret_cast<const int32_t *>(a0 + b * 32);
                const int32_t * p1 = reinterpret_cast<const int32_t *>(a1 + b * 32);
                const int32_t * p2 = reinterpret_cast<const int32_t *>(a2 + b * 32);
                const int32_t * p3 = reinterpret_cast<const int32_t *>(a3 + b * 32);
                const int32_t * p4 = reinterpret_cast<const int32_t *>(a4 + b * 32);
                const int32_t * p5 = reinterpret_cast<const int32_t *>(a5 + b * 32);

                #if defined(__GNUC__) && !defined(__clang__)
                #pragma GCC unroll 8
                #endif
                for (int g = 0; g < 8; ++g) {
                    __m512i b0 = _mm512_loadu_si512(bp + g * 128);
                    __m512i b1 = _mm512_loadu_si512(bp + g * 128 + 64);
                    __m512i x0 = _mm512_set1_epi32(p0[g]);
                    c00 = _mm512_dpbusd_epi32(c00, b0, x0); c01 = _mm512_dpbusd_epi32(c01, b1, x0);
                    __m512i x1 = _mm512_set1_epi32(p1[g]);
                    c10 = _mm512_dpbusd_epi32(c10, b0, x1); c11 = _mm512_dpbusd_epi32(c11, b1, x1);
                    __m512i x2 = _mm512_set1_epi32(p2[g]);
                    c20 = _mm512_dpbusd_epi32(c20, b0, x2); c21 = _mm512_dpbusd_epi32(c21, b1, x2);
                    __m512i x3 = _mm512_set1_epi32(p3[g]);
                    c30 = _mm512_dpbusd_epi32(c30, b0, x3); c31 = _mm512_dpbusd_epi32(c31, b1, x3);
                    __m512i x4 = _mm512_set1_epi32(p4[g]);
                    c40 = _mm512_dpbusd_epi32(c40, b0, x4); c41 = _mm512_dpbusd_epi32(c41, b1, x4);
                    __m512i x5 = _mm512_set1_epi32(p5[g]);
                    c50 = _mm512_dpbusd_epi32(c50, b0, x5); c51 = _mm512_dpbusd_epi32(c51, b1, x5);
                }

                __m512 dw0 = _mm512_loadu_ps(dp);
                __m512 dw1 = _mm512_loadu_ps(dp + 16);
                __m512 s0 = _mm512_set1_ps(sa[i0]);
                f00 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c00), _mm512_mul_ps(s0, dw0), f00);
                f01 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c01), _mm512_mul_ps(s0, dw1), f01);
                __m512 s1 = _mm512_set1_ps(sa[i1]);
                f10 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c10), _mm512_mul_ps(s1, dw0), f10);
                f11 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c11), _mm512_mul_ps(s1, dw1), f11);
                __m512 s2 = _mm512_set1_ps(sa[i2]);
                f20 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c20), _mm512_mul_ps(s2, dw0), f20);
                f21 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c21), _mm512_mul_ps(s2, dw1), f21);
                __m512 s3 = _mm512_set1_ps(sa[i3]);
                f30 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c30), _mm512_mul_ps(s3, dw0), f30);
                f31 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c31), _mm512_mul_ps(s3, dw1), f31);
                __m512 s4 = _mm512_set1_ps(sa[i4]);
                f40 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c40), _mm512_mul_ps(s4, dw0), f40);
                f41 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c41), _mm512_mul_ps(s4, dw1), f41);
                __m512 s5 = _mm512_set1_ps(sa[i5]);
                f50 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c50), _mm512_mul_ps(s5, dw0), f50);
                f51 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(c51), _mm512_mul_ps(s5, dw1), f51);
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

const CpuX64Kernels & kernels_avx512_vnni() {
    static const CpuX64Kernels k = []() {
        CpuX64Kernels t = kernels_avx512();
        t.level             = CpuIsaLevel::AVX512_VNNI;
        t.name              = "avx512_vnni";
        t.q4_nr             = 32;
        t.gemm_q8_q4_packed = gemm_q8_q4_packed_avx512_vnni;
        return t;
    }();
    return k;
}

} // namespace lore_embed::x64
