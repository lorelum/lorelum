#include "dispatch.h"

#include <immintrin.h>

#include <algorithm>
#include <cstdint>

namespace lore_embed::x64 {

namespace {

void gemm_q8_q4_packed_avx2_vnni(
    const int8_t * qa, const float * sa, const int32_t * ca,
    const uint8_t * bp_all, const float * dp_all,
    float * C, int ldc, int M, int N, int K, bool add_residual) {
    const int nb = K / 32;
    constexpr int MR = 3, NR = 16;
    for (int jc = 0; jc < N; jc += NR) {
        const uint8_t * bp_base = bp_all + static_cast<size_t>(jc / NR) * nb * 8 * NR * 4;
        const float *   dp_base = dp_all + static_cast<size_t>(jc / NR) * nb * NR;
        for (int ic = 0; ic < M; ic += MR) {
            const int mb = std::min(MR, M - ic);
            const int r1 = std::min(1, mb - 1);
            const int r2 = std::min(2, mb - 1);
            __m256 f00 = _mm256_setzero_ps(), f01 = _mm256_setzero_ps();
            __m256 f10 = _mm256_setzero_ps(), f11 = _mm256_setzero_ps();
            __m256 f20 = _mm256_setzero_ps(), f21 = _mm256_setzero_ps();
            const int8_t * a0 = qa + static_cast<size_t>(ic + 0)  * K;
            const int8_t * a1 = qa + static_cast<size_t>(ic + r1) * K;
            const int8_t * a2 = qa + static_cast<size_t>(ic + r2) * K;

            for (int b = 0; b < nb; ++b) {
                const uint8_t * bp = bp_base + static_cast<size_t>(b) * 8 * 64;
                const float *   dp = dp_base + static_cast<size_t>(b) * 16;
                const size_t i0 = static_cast<size_t>(ic + 0)  * nb + b;
                const size_t i1 = static_cast<size_t>(ic + r1) * nb + b;
                const size_t i2 = static_cast<size_t>(ic + r2) * nb + b;

                __m256i c00 = _mm256_set1_epi32(ca[i0]), c01 = c00;
                __m256i c10 = _mm256_set1_epi32(ca[i1]), c11 = c10;
                __m256i c20 = _mm256_set1_epi32(ca[i2]), c21 = c20;

                const int32_t * p0 = reinterpret_cast<const int32_t *>(a0 + b * 32);
                const int32_t * p1 = reinterpret_cast<const int32_t *>(a1 + b * 32);
                const int32_t * p2 = reinterpret_cast<const int32_t *>(a2 + b * 32);

                #if defined(__GNUC__) && !defined(__clang__)
                #pragma GCC unroll 8
                #endif
                for (int g = 0; g < 8; ++g) {
                    __m256i b0 = _mm256_loadu_si256(reinterpret_cast<const __m256i *>(bp + g * 64));
                    __m256i b1 = _mm256_loadu_si256(reinterpret_cast<const __m256i *>(bp + g * 64 + 32));
                    __m256i x0 = _mm256_set1_epi32(p0[g]);
                    c00 = _mm256_dpbusd_epi32(c00, b0, x0);
                    c01 = _mm256_dpbusd_epi32(c01, b1, x0);
                    __m256i x1 = _mm256_set1_epi32(p1[g]);
                    c10 = _mm256_dpbusd_epi32(c10, b0, x1);
                    c11 = _mm256_dpbusd_epi32(c11, b1, x1);
                    __m256i x2 = _mm256_set1_epi32(p2[g]);
                    c20 = _mm256_dpbusd_epi32(c20, b0, x2);
                    c21 = _mm256_dpbusd_epi32(c21, b1, x2);
                }

                __m256 dw0 = _mm256_loadu_ps(dp);
                __m256 dw1 = _mm256_loadu_ps(dp + 8);
                __m256 s0 = _mm256_set1_ps(sa[i0]);
                f00 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(c00), _mm256_mul_ps(s0, dw0), f00);
                f01 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(c01), _mm256_mul_ps(s0, dw1), f01);
                __m256 s1 = _mm256_set1_ps(sa[i1]);
                f10 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(c10), _mm256_mul_ps(s1, dw0), f10);
                f11 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(c11), _mm256_mul_ps(s1, dw1), f11);
                __m256 s2 = _mm256_set1_ps(sa[i2]);
                f20 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(c20), _mm256_mul_ps(s2, dw0), f20);
                f21 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(c21), _mm256_mul_ps(s2, dw1), f21);
            }

            __m256 fs[3][2] = {{f00, f01}, {f10, f11}, {f20, f21}};
            for (int r = 0; r < mb; ++r) {
                float * out = C + static_cast<size_t>(ic + r) * ldc + jc;
                if (add_residual) {
                    _mm256_storeu_ps(out + 0, _mm256_add_ps(_mm256_loadu_ps(out + 0), fs[r][0]));
                    _mm256_storeu_ps(out + 8, _mm256_add_ps(_mm256_loadu_ps(out + 8), fs[r][1]));
                } else {
                    _mm256_storeu_ps(out + 0, fs[r][0]);
                    _mm256_storeu_ps(out + 8, fs[r][1]);
                }
            }
        }
    }
}

} // namespace

const CpuX64Kernels & kernels_avx2_vnni() {
    static const CpuX64Kernels k = []() {
        CpuX64Kernels t = kernels_avx2();
        t.level            = CpuIsaLevel::AVX2_VNNI;
        t.name             = "avx2_vnni";
        t.q4_nr            = 16;
        t.gemm_q8_q4_packed = gemm_q8_q4_packed_avx2_vnni;
        return t;
    }();
    return k;
}

} // namespace lore_embed::x64
