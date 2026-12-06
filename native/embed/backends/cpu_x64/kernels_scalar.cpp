#include "dispatch.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace lore_embed::x64 {

namespace {

constexpr int kScalarNr = 8;

void sgemm_packed_scalar(
    const float * A, int lda,
    const float * B_packed,
    float * C, int ldc,
    int M, int N, int K,
    bool add_residual) {
    constexpr int KC = 384;
    for (int k0 = 0; k0 < K; k0 += KC) {
        int kb = std::min(KC, K - k0);
        bool acc = add_residual || (k0 > 0);
        for (int j = 0; j < N; j += kScalarNr) {
            const float * bp = B_packed + static_cast<size_t>(j) * K + static_cast<size_t>(k0) * kScalarNr;
            for (int i = 0; i < M; ++i) {
                const float * ap = A + static_cast<size_t>(i) * lda + k0;
                float * cp = C + static_cast<size_t>(i) * ldc + j;
                float c[kScalarNr];
                if (acc) {
                    for (int u = 0; u < kScalarNr; ++u) c[u] = cp[u];
                } else {
                    for (int u = 0; u < kScalarNr; ++u) c[u] = 0.0f;
                }
                for (int k = 0; k < kb; ++k) {
                    float a = ap[k];
                    const float * bk = bp + static_cast<size_t>(k) * kScalarNr;
                    for (int u = 0; u < kScalarNr; ++u) c[u] += a * bk[u];
                }
                for (int u = 0; u < kScalarNr; ++u) cp[u] = c[u];
            }
        }
    }
}

void sgemm_nt_scalar(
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
            float sum = 0.0f;
            for (int k = 0; k < K; ++k) sum += ai[k] * bj[k];
            ci[j] = sum * scale;
        }
    }
}

void sgemm_nn_scalar(
    const float * A, int lda,
    const float * B, int ldb,
    float * C, int ldc,
    int M, int N, int K) {
    for (int i = 0; i < M; ++i) {
        const float * ai = A + static_cast<size_t>(i) * lda;
        float * ci = C + static_cast<size_t>(i) * ldc;
        std::memset(ci, 0, static_cast<size_t>(N) * sizeof(float));
        for (int k = 0; k < K; ++k) {
            float a = ai[k];
            const float * bk = B + static_cast<size_t>(k) * ldb;
            for (int j = 0; j < N; ++j) ci[j] += a * bk[j];
        }
    }
}

void gemm_q4_0_rows_scalar(
    const float * A, const BlockQ4_0 * wb, float * C,
    int M, int N, int K, int r0, int r1, bool add_residual) {
    const int nb = K / 32;
    for (int r = r0; r < r1; ++r) {
        const BlockQ4_0 * wr = wb + static_cast<size_t>(r) * nb;
        for (int m = 0; m < M; ++m) {
            const float * am = A + static_cast<size_t>(m) * K;
            float sum = 0.0f;
            for (int b = 0; b < nb; ++b) {
                float d = fp16_bits_to_f32(wr[b].d);
                const uint8_t * qs = wr[b].qs;
                const float * ab = am + b * 32;
                float bsum = 0.0f;
                for (int j = 0; j < 16; ++j) {
                    uint8_t v = qs[j];
                    bsum += static_cast<float>(static_cast<int>(v & 0x0Fu) - 8) * ab[j];
                    bsum += static_cast<float>(static_cast<int>(v >> 4) - 8) * ab[j + 16];
                }
                sum += bsum * d;
            }
            float & dst = C[static_cast<size_t>(m) * N + r];
            dst = add_residual ? (dst + sum) : sum;
        }
    }
}

void layernorm_rows_scalar(const float * x, const float * w, float * y, int n_rows, int dim, float eps) {
    for (int r = 0; r < n_rows; ++r) {
        const float * xr = x + static_cast<size_t>(r) * dim;
        float * yr = y + static_cast<size_t>(r) * dim;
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
    }
}

void swiglu_rows_scalar(const float * x, float * y, int n_rows, int d_ff) {
    for (int r = 0; r < n_rows; ++r) {
        const float * gate = x + static_cast<size_t>(r) * (2 * d_ff);
        const float * val  = gate + d_ff;
        float * out        = y + static_cast<size_t>(r) * d_ff;
        for (int i = 0; i < d_ff; ++i) {
            out[i] = (gate[i] / (1.0f + std::exp(-gate[i]))) * val[i];
        }
    }
}

void softmax_inplace_scalar(float * row, int n) {
    float maxv = row[0];
    for (int i = 1; i < n; ++i) if (row[i] > maxv) maxv = row[i];
    float sum = 0.0f;
    for (int i = 0; i < n; ++i) {
        row[i] = std::exp(row[i] - maxv);
        sum += row[i];
    }
    float inv = 1.0f / sum;
    for (int i = 0; i < n; ++i) row[i] *= inv;
}

} // namespace

const CpuX64Kernels & kernels_scalar() {
    static const CpuX64Kernels k{
        CpuIsaLevel::SCALAR,
        "scalar",
        kScalarNr,
        0,
        sgemm_packed_scalar,
        nullptr,
        nullptr,
        sgemm_nt_scalar,
        sgemm_nn_scalar,
        gemm_q4_0_rows_scalar,
        layernorm_rows_scalar,
        swiglu_rows_scalar,
        softmax_inplace_scalar,
    };
    return k;
}

} // namespace lore_embed::x64
