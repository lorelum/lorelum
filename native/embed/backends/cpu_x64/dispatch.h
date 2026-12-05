#pragma once

#include "../../core/gguf.h"

#include <cstddef>
#include <cstdint>

namespace lore_embed::x64 {

enum class CpuIsaLevel : int {
    SCALAR      = 0,
    SSE42       = 1,
    AVX2        = 2,
    AVX2_VNNI   = 3,
    AVX512      = 4,
    AVX512_VNNI = 5,
};

struct CpuIsaCaps {
    bool sse42       = false;
    bool avx2        = false;
    bool avx2_vnni   = false;
    bool avx512      = false;
    bool avx512_vnni = false;
};

struct CpuX64Kernels {
    CpuIsaLevel  level;
    const char * name;
    int          nr;    // Packed FP32 B column panel width (8 for scalar/sse42, 16 for avx2, 32 for avx512)
    int          q4_nr; // Packed Q4_0 B column panel width (0=none, 8=sse42/avx2, 16=avx2_vnni, 32=avx512/avx512_vnni)

    // Pre-packed FP32 GEMM: C[M, N] = (add_residual ? C : 0) + A[M, K] @ B_packed[N/nr, K, nr]
    void (*sgemm_packed)(
        const float * A, int lda,
        const float * B_packed,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual);

    // Dynamic per-32-block symmetric Q8_0 quantization of A[M, K]:
    //   q[M, K]      in [-127, 127]
    //   scale[M, nb] = max_abs / 127.0f
    //   corr[M, nb]  = -8 * sum_{k=0..31}(q[k])   (zero-point offset for unsigned Q4_0 nibbles u = w + 8)
    void (*quantize_a_q8_0)(
        const float * A, int lda,
        int M, int K,
        int8_t * q, float * scale, int32_t * corr);

    // Pre-packed Q8_0 x Q4_0 GEMM:
    //   bp: uint8_t[N/q4_nr, K/32, 8, q4_nr, 4]  (raw unsigned 4-bit nibbles in [0, 15])
    //   dp: float[N/q4_nr, K/32, q4_nr]          (per-block FP32 scales)
    void (*gemm_q8_q4_packed)(
        const int8_t * qa, const float * sa, const int32_t * ca,
        const uint8_t * bp, const float * dp,
        float * C, int ldc,
        int M, int N, int K,
        bool add_residual);

    // Row-major attention scores: C[M, N] = scale * A[M, K] @ B[N, K]^T
    void (*sgemm_nt)(
        const float * A, int lda,
        const float * B, int ldb,
        float * C, int ldc,
        int M, int N, int K,
        float scale);

    // Row-major attention value mix: C[M, N] = A[M, K] @ B[K, N]
    void (*sgemm_nn)(
        const float * A, int lda,
        const float * B, int ldb,
        float * C, int ldc,
        int M, int N, int K);

    // L2-resident Q4_0 GEMM for short queries on output rows [r0, r1) with exact FP32 activations.
    void (*gemm_q4_0_rows)(
        const float * A, const BlockQ4_0 * wb, float * C,
        int M, int N, int K, int r0, int r1, bool add_residual);

    void (*layernorm_rows)(const float * x, const float * w, float * y, int n_rows, int dim, float eps);
    void (*swiglu_rows)(const float * x, float * y, int n_rows, int d_ff);
    void (*softmax_inplace)(float * row, int n);
};

// Runtime CPUID + XGETBV probe (compiled with baseline x86-64, zero AVX instructions).
CpuIsaCaps  detect_host_caps();
CpuIsaLevel detect_host_isa();
bool        host_supports(CpuIsaLevel level);

// Returns the active kernel table (honoring LORE_EMBED_CPU_LEVEL, capped to host-supported ISAs).
const CpuX64Kernels & select_x64_kernels();

// Direct accessors for unit tests verifying parity across all ISA tiers supported on the host.
const CpuX64Kernels & kernels_scalar();
const CpuX64Kernels & kernels_sse42();
const CpuX64Kernels & kernels_avx2();
const CpuX64Kernels & kernels_avx2_vnni();
const CpuX64Kernels & kernels_avx512();
const CpuX64Kernels & kernels_avx512_vnni();
const CpuX64Kernels & kernels_for_level(CpuIsaLevel level);

// Pack row-major weight matrix W[N, K] into micro-kernel panels [N/nr, K, nr].
inline void pack_weight_matrix(const float * W, int N, int K, int nr, float * dst) {
    for (int jc = 0; jc < N; jc += nr) {
        float * panel = dst + static_cast<size_t>(jc) * K;
        for (int k = 0; k < K; ++k) {
            float * out = panel + static_cast<size_t>(k) * nr;
            for (int j = 0; j < nr; ++j) {
                out[j] = W[static_cast<size_t>(jc + j) * K + k];
            }
        }
    }
}

// Pack K[N, hd] into panels [ceil(N/nr), hd, nr] with zero-padding on tail columns for vertical-FMA Q@K^T.
inline void pack_k_padded(const float * K_mat, int N, int hd, int nr, float * dst) {
    const int n_pad = ((N + nr - 1) / nr) * nr;
    for (int jc = 0; jc < n_pad; jc += nr) {
        float * panel = dst + static_cast<size_t>(jc) * hd;
        const int valid = (jc + nr <= N) ? nr : (N - jc);
        if (valid == nr) {
            for (int k = 0; k < hd; ++k) {
                float * out = panel + static_cast<size_t>(k) * nr;
                for (int j = 0; j < nr; ++j) {
                    out[j] = K_mat[static_cast<size_t>(jc + j) * hd + k];
                }
            }
        } else {
            for (int k = 0; k < hd; ++k) {
                float * out = panel + static_cast<size_t>(k) * nr;
                int j = 0;
                for (; j < valid; ++j) out[j] = K_mat[static_cast<size_t>(jc + j) * hd + k];
                for (; j < nr; ++j)    out[j] = 0.0f;
            }
        }
    }
}

// Pack Q4_0 weight matrix W[N, K] into VNNI / maddubs panels:
//   u_dst: [N/nr, K/32, 8, nr, 4] of raw unsigned 4-bit nibbles in [0, 15]
//   d_dst: [N/nr, K/32, nr]       of per-block FP32 scales
inline void pack_q4_0_weights(
    const BlockQ4_0 * wb, int N, int K, int nr,
    uint8_t * u_dst, float * d_dst) {
    const int nb = K / 32;
    const int n_panels = N / nr;
    for (int p = 0; p < n_panels; ++p) {
        const int jc = p * nr;
        for (int b = 0; b < nb; ++b) {
            uint8_t * u_blk = u_dst + (static_cast<size_t>(p) * nb + b) * 8 * nr * 4;
            float *   d_blk = d_dst + (static_cast<size_t>(p) * nb + b) * nr;
            for (int j = 0; j < nr; ++j) {
                const BlockQ4_0 & blk = wb[static_cast<size_t>(jc + j) * nb + b];
                d_blk[j] = fp16_bits_to_f32(blk.d);
                uint8_t nib[32];
                for (int i = 0; i < 16; ++i) {
                    nib[i]      = static_cast<uint8_t>(blk.qs[i] & 0x0Fu);
                    nib[i + 16] = static_cast<uint8_t>((blk.qs[i] >> 4) & 0x0Fu);
                }
                for (int g = 0; g < 8; ++g) {
                    uint8_t * dst4 = u_blk + (static_cast<size_t>(g) * nr + j) * 4;
                    dst4[0] = nib[g * 4 + 0];
                    dst4[1] = nib[g * 4 + 1];
                    dst4[2] = nib[g * 4 + 2];
                    dst4[3] = nib[g * 4 + 3];
                }
            }
        }
    }
}

} // namespace lore_embed::x64
