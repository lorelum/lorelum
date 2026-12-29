// First-party CUDA kernels for Lorelum ModernBERT (d=384, h=12, hd=32, ff=1536).
// Compiled offline to portable sm_75 PTX (CUDA 11.8+ / PTX 7.8) and embedded in
// lore-model so runtime execution requires only nvcuda.dll / libcuda.so.1.

#include <cuda_fp16.h>
#include <mma.h>

using namespace nvcuda;

namespace {

__device__ __forceinline__ float warp_sum(float v) {
#pragma unroll
    for (int offset = 16; offset > 0; offset >>= 1) {
        v += __shfl_xor_sync(0xFFFFFFFFu, v, offset);
    }
    return v;
}

__device__ __forceinline__ float warp_max(float v) {
#pragma unroll
    for (int offset = 16; offset > 0; offset >>= 1) {
        v = fmaxf(v, __shfl_xor_sync(0xFFFFFFFFu, v, offset));
    }
    return v;
}

// Center 12 per-lane elements (32 lanes * 12 = 384) in place and return 1 / sqrt(var + eps).
__device__ __forceinline__ float warp_layernorm_384(float (&vals)[12], float sum, float eps) {
    const float mean = warp_sum(sum) * (1.0f / 384.0f);
    float var_sum = 0.0f;
#pragma unroll
    for (unsigned int b = 0; b < 12u; ++b) {
        const float d = vals[b] - mean;
        vals[b] = d;
        var_sum += d * d;
    }
    return rsqrtf(warp_sum(var_sum) * (1.0f / 384.0f) + eps);
}

} // namespace

// ============================================================================
// 1. Fused Embedding Lookup (Q4_0 / Q8_0 / F16) + tok_norm LayerNorm -> FP16
//    Grid:  ((n_tokens + 3) / 4, 1, 1)
//    Block: (128, 1, 1) -> 4 warps = 4 rows/block, 12 elems/lane (32*12 = 384)
// ============================================================================
extern "C" __global__ void fused_embd_layernorm(
    const unsigned char * __restrict__ table,
    const int *           __restrict__ token_ids,
    const __half *        __restrict__ norm_w,
    __half *              __restrict__ out,
    unsigned int                       n_tokens,
    float                              eps,
    unsigned int                       dtype) {
    const unsigned int warp = threadIdx.x >> 5;
    const unsigned int lane = threadIdx.x & 31u;
    const unsigned int row  = blockIdx.x * 4u + warp;
    if (row >= n_tokens) return;

    const unsigned long long tok_id = static_cast<unsigned long long>(token_ids[row]);
    float vals[12];
    float sum = 0.0f;

    if (dtype == 2u) {
        // Q4_0: 12 blocks/row, 18 bytes/block (2B fp16 scale + 16B packed nibbles)
        const unsigned long long row_base = tok_id * 12ull * 18ull;
        const unsigned int qidx = (lane < 16u) ? lane : (lane - 16u);
#pragma unroll
        for (unsigned int b = 0; b < 12u; ++b) {
            const unsigned long long boff = row_base + static_cast<unsigned long long>(b) * 18ull;
            const unsigned short dbits = static_cast<unsigned short>(table[boff]) |
                                         (static_cast<unsigned short>(table[boff + 1ull]) << 8);
            const float d = __half2float(__ushort_as_half(dbits));
            const unsigned char packed = table[boff + 2ull + qidx];
            const int nib = (lane < 16u) ? static_cast<int>(packed & 0x0Fu)
                                         : static_cast<int>(packed >> 4);
            const float v = static_cast<float>(nib - 8) * d;
            vals[b] = v;
            sum += v;
        }
    } else if (dtype == 8u) {
        // Q8_0: 12 blocks/row, 34 bytes/block (2B fp16 scale + 32B int8)
        const unsigned long long row_base = tok_id * 12ull * 34ull;
#pragma unroll
        for (unsigned int b = 0; b < 12u; ++b) {
            const unsigned long long boff = row_base + static_cast<unsigned long long>(b) * 34ull;
            const unsigned short dbits = static_cast<unsigned short>(table[boff]) |
                                         (static_cast<unsigned short>(table[boff + 1ull]) << 8);
            const float d = __half2float(__ushort_as_half(dbits));
            const signed char q = static_cast<signed char>(table[boff + 2ull + lane]);
            const float v = static_cast<float>(q) * d;
            vals[b] = v;
            sum += v;
        }
    } else {
        // F16: 384 halfs/row
        const __half * hrow = reinterpret_cast<const __half *>(table) + tok_id * 384ull;
#pragma unroll
        for (unsigned int b = 0; b < 12u; ++b) {
            const float v = __half2float(hrow[b * 32u + lane]);
            vals[b] = v;
            sum += v;
        }
    }

    const float inv_std = warp_layernorm_384(vals, sum, eps);

    __half * dst = out + static_cast<unsigned long long>(row) * 384ull;
#pragma unroll
    for (unsigned int b = 0; b < 12u; ++b) {
        const unsigned int col = b * 32u + lane;
        dst[col] = __float2half(vals[b] * inv_std * __half2float(norm_w[col]));
    }
}

// ============================================================================
// 2. Fast Warp-Level LayerNorm (d_model = 384) -> FP16
//    Grid:  ((n_rows + 3) / 4, 1, 1)
//    Block: (128, 1, 1) -> 4 warps = 4 rows/block
// ============================================================================
extern "C" __global__ void layernorm_f16_384(
    const __half * __restrict__ x,
    const __half * __restrict__ w,
    __half *       __restrict__ y,
    unsigned int                n_rows,
    float                       eps) {
    const unsigned int warp = threadIdx.x >> 5;
    const unsigned int lane = threadIdx.x & 31u;
    const unsigned int row  = blockIdx.x * 4u + warp;
    if (row >= n_rows) return;

    const __half * xr = x + static_cast<unsigned long long>(row) * 384ull;
    float vals[12];
    float sum = 0.0f;
#pragma unroll
    for (unsigned int b = 0; b < 12u; ++b) {
        const float v = __half2float(xr[b * 32u + lane]);
        vals[b] = v;
        sum += v;
    }

    const float inv_std = warp_layernorm_384(vals, sum, eps);

    __half * yr = y + static_cast<unsigned long long>(row) * 384ull;
#pragma unroll
    for (unsigned int b = 0; b < 12u; ++b) {
        const unsigned int col = b * 32u + lane;
        yr[col] = __float2half(vals[b] * inv_std * __half2float(w[col]));
    }
}

// ============================================================================
// 3. Gather rows for Backward SWA-CLS residual compaction: dst[i] = src[idx[i]]
//    Grid:  ((n_rows * 96 + 255) / 256, 1, 1)
//    Block: (256, 1, 1) -> 96 uint2 (4 halfs each = 384 halfs) per row
// ============================================================================
extern "C" __global__ void gather_rows_f16_384(
    const __half * __restrict__ src,
    const int *    __restrict__ indices,
    __half *       __restrict__ dst,
    unsigned int                n_rows) {
    const unsigned int gid = blockIdx.x * blockDim.x + threadIdx.x;
    const unsigned int row = gid / 96u;
    const unsigned int col = gid % 96u;
    if (row >= n_rows) return;

    const unsigned long long src_row = static_cast<unsigned long long>(indices[row]);
    const uint2 * s4 = reinterpret_cast<const uint2 *>(src) + src_row * 96ull;
    uint2 *       d4 = reinterpret_cast<uint2 *>(dst) + static_cast<unsigned long long>(row) * 96ull;
    d4[col] = s4[col];
}

// ============================================================================
// 4. Fused NeoX RoPE + QKV Split + CLS-Pruned Q Filter
//    QKV: [T_kv, 1152] -> Q[T_q, 12, 32], K[T_kv, 12, 32], V[T_kv, 12, 32]
//    Grid:  ((total_kv + 3) / 4, 12, 1)
//    Block: (64, 1, 1) -> 4 tokens/block * 16 pairs/head = 2 full warps
// ============================================================================
extern "C" __global__ void varlen_rope_split(
    const __half * __restrict__ QKV,
    const int *    __restrict__ kv_local_pos,
    const int *    __restrict__ kv_to_q,
    __half *       __restrict__ Q,
    __half *       __restrict__ K,
    __half *       __restrict__ V,
    unsigned int                total_kv,
    float                       freq_base) {
    const unsigned int local_t = threadIdx.x >> 4;  // 0..3
    const unsigned int i       = threadIdx.x & 15u; // 0..15
    const unsigned int t       = blockIdx.x * 4u + local_t;
    const unsigned int head    = blockIdx.y;
    if (t >= total_kv) return;

    const int pos = kv_local_pos[t];
    const float theta = static_cast<float>(pos) / powf(freq_base, static_cast<float>(2u * i) / 32.0f);
    float s, c;
    sincosf(theta, &s, &c);

    const unsigned long long row    = static_cast<unsigned long long>(t) * 1152ull;
    const unsigned long long out_kv = (static_cast<unsigned long long>(t) * 12ull + head) * 32ull;

    const unsigned long long kh = row + 384ull + static_cast<unsigned long long>(head) * 32ull;
    const float kx0 = __half2float(QKV[kh + i]);
    const float kx1 = __half2float(QKV[kh + i + 16u]);
    K[out_kv + i]       = __float2half(kx0 * c - kx1 * s);
    K[out_kv + i + 16u] = __float2half(kx0 * s + kx1 * c);

    const unsigned long long vh = row + 768ull + static_cast<unsigned long long>(head) * 32ull;
    V[out_kv + i]       = QKV[vh + i];
    V[out_kv + i + 16u] = QKV[vh + i + 16u];

    const int q_dst = kv_to_q[t];
    if (q_dst >= 0) {
        const unsigned long long qh    = row + static_cast<unsigned long long>(head) * 32ull;
        const float qx0 = __half2float(QKV[qh + i]);
        const float qx1 = __half2float(QKV[qh + i + 16u]);
        const unsigned long long out_q = (static_cast<unsigned long long>(q_dst) * 12ull + head) * 32ull;
        Q[out_q + i]       = __float2half(qx0 * c - qx1 * s);
        Q[out_q + i + 16u] = __float2half(qx0 * s + qx1 * c);
    }
}

// ============================================================================
// 5. Tensor Core WMMA Tiled FlashAttention-2 + Banded SWA (HEAD_DIM=32)
//    Grid:  (n_tiles, 12, 1)
//    Block: (128, 1, 1) -> 4 warps arranged as 2x2 quadrants of 16x16 WMMA
// ============================================================================
extern "C" __global__ void tiled_fa_hd32(
    const __half * __restrict__ Q,
    const __half * __restrict__ K,
    const __half * __restrict__ V,
    const int *    __restrict__ tile_info,
    const int *    __restrict__ cu_kv,
    __half *       __restrict__ O,
    int                         swa_half) {
    const unsigned int tile_idx = blockIdx.x;
    const unsigned int head     = blockIdx.y;
    const unsigned int tid      = threadIdx.x;
    const unsigned int warp     = tid >> 5;  // 0..3
    const unsigned int lane     = tid & 31u; // 0..31

    const int doc_id = tile_info[tile_idx * 4u + 0u];
    const int q_g0   = tile_info[tile_idx * 4u + 1u];
    const int q_l0   = tile_info[tile_idx * 4u + 2u];
    const int q_len  = tile_info[tile_idx * 4u + 3u];

    const int kv_start   = cu_kv[doc_id];
    const int kv_end     = cu_kv[doc_id + 1];
    const int doc_kv_len = kv_end - kv_start;

    int k_tile_lo = 0;
    int k_tile_hi = doc_kv_len;
    if (swa_half > 0) {
        const int lo = q_l0 - swa_half;
        const int hi = q_l0 + q_len + swa_half;
        k_tile_lo = lo > 0 ? lo : 0;
        k_tile_hi = hi < doc_kv_len ? hi : doc_kv_len;
    }

    // Explicit 16-byte alignment is required by PTX ISA for st.shared.v4.u32 and wmma.load.sync.aligned.
    // Padded stride 40 (32 + 8 halfs = 80 bytes = 5 * 16B) preserves 16B row alignment & avoids bank conflicts.
    __shared__ alignas(16) __half Q_s[32][40];
    __shared__ alignas(16) __half KV_s[32][40]; // Holds K for QK^T, then reused for P in PV
    __shared__ alignas(16) __half V_s[32][40];
    __shared__ alignas(16) float  S_s[32][32];
    __shared__ alignas(16) float  O_s[32][32];
    __shared__ float              m_row[32];
    __shared__ float              l_row[32];

    const float scale = 0.1767766952966369f; // 1 / sqrt(32)
    {
        const unsigned int r_base = tid >> 2;        // 0..31
        const unsigned int c_base = (tid & 3u) * 8u; // 0, 8, 16, 24
        if (static_cast<int>(r_base) < q_len) {
            const __half * qp = Q + (static_cast<unsigned long long>(q_g0 + r_base) * 12ull + head) * 32ull + c_base;
#pragma unroll
            for (unsigned int c = 0; c < 8u; ++c) {
                Q_s[r_base][c_base + c] = __float2half(__half2float(qp[c]) * scale);
            }
        } else {
#pragma unroll
            for (unsigned int c = 0; c < 8u; ++c) {
                Q_s[r_base][c_base + c] = __float2half(0.0f);
            }
        }
#pragma unroll
        for (unsigned int c = 0; c < 8u; ++c) {
            O_s[r_base][c_base + c] = 0.0f;
        }
    }
    if (tid < 32u) {
        m_row[tid] = -1e30f;
        l_row[tid] = 0.0f;
    }
    __syncthreads();

    // Warp quadrant for 16x16 WMMA operations across the 32x32 tile.
    const unsigned int wr = (warp >> 1) * 16u; // 0 or 16
    const unsigned int wc = (warp & 1u) * 16u; // 0 or 16

    // Preload Q fragments for this warp's 16 rows (K=32 split into two 16-wide tiles).
    wmma::fragment<wmma::matrix_a, 16, 16, 16, __half, wmma::row_major> q_frag[2];
    wmma::load_matrix_sync(q_frag[0], &Q_s[wr][0],  40);
    wmma::load_matrix_sync(q_frag[1], &Q_s[wr][16], 40);

    for (int k0 = k_tile_lo; k0 < k_tile_hi; k0 += 32) {
        const int kb = (k_tile_hi - k0 < 32) ? (k_tile_hi - k0) : 32;
        {
            const unsigned int r_base = tid >> 2;
            const unsigned int c_base = (tid & 3u) * 8u;
            if (static_cast<int>(r_base) < kb) {
                const unsigned long long kv_g = static_cast<unsigned long long>(kv_start + k0) + r_base;
                const __half * kp = K + (kv_g * 12ull + head) * 32ull + c_base;
                const __half * vp = V + (kv_g * 12ull + head) * 32ull + c_base;
                *reinterpret_cast<uint4 *>(&KV_s[r_base][c_base]) = *reinterpret_cast<const uint4 *>(kp);
                *reinterpret_cast<uint4 *>(&V_s[r_base][c_base])  = *reinterpret_cast<const uint4 *>(vp);
            } else {
                const uint4 z = make_uint4(0u, 0u, 0u, 0u);
                *reinterpret_cast<uint4 *>(&KV_s[r_base][c_base]) = z;
                *reinterpret_cast<uint4 *>(&V_s[r_base][c_base])  = z;
            }
        }
        __syncthreads();

        // S = Q @ K^T via Tensor Core WMMA (16x16 per warp)
        wmma::fragment<wmma::accumulator, 16, 16, 16, float> s_acc;
        wmma::fill_fragment(s_acc, 0.0f);
        {
            wmma::fragment<wmma::matrix_b, 16, 16, 16, __half, wmma::col_major> k_frag;
            wmma::load_matrix_sync(k_frag, &KV_s[wc][0], 40);
            wmma::mma_sync(s_acc, q_frag[0], k_frag, s_acc);
            wmma::load_matrix_sync(k_frag, &KV_s[wc][16], 40);
            wmma::mma_sync(s_acc, q_frag[1], k_frag, s_acc);
        }
        wmma::store_matrix_sync(&S_s[wr][wc], s_acc, 32, wmma::mem_row_major);
        __syncthreads();

        // Online softmax over 8 rows per warp; rescale O_s and pack P into KV_s.
#pragma unroll
        for (unsigned int r = 0; r < 8u; ++r) {
            const unsigned int row_idx = warp * 8u + r;
            float s_val = S_s[row_idx][lane];
            const int qi = q_l0 + static_cast<int>(row_idx);
            const int ki = k0 + static_cast<int>(lane);
            bool valid = static_cast<int>(lane) < kb;
            if (swa_half > 0) {
                const int diff = qi - ki;
                valid = valid && (diff >= -swa_half && diff <= swa_half);
            }
            if (!valid) s_val = -1e30f;

            const float tile_max = warp_max(s_val);
            const float m_old    = m_row[row_idx];
            const float m_new    = fmaxf(m_old, tile_max);
            const float alpha    = __expf(m_old - m_new);
            const float p_val    = valid ? __expf(s_val - m_new) : 0.0f;
            const float p_sum    = warp_sum(p_val);

            KV_s[row_idx][lane] = __float2half(p_val);
            O_s[row_idx][lane] *= alpha;
            if (lane == 0u) {
                l_row[row_idx] = l_row[row_idx] * alpha + p_sum;
                m_row[row_idx] = m_new;
            }
        }
        __syncthreads();

        // O += P @ V via Tensor Core WMMA (16x16 per warp)
        wmma::fragment<wmma::accumulator, 16, 16, 16, float> o_acc;
        wmma::load_matrix_sync(o_acc, &O_s[wr][wc], 32, wmma::mem_row_major);
        {
            wmma::fragment<wmma::matrix_a, 16, 16, 16, __half, wmma::row_major> p_frag;
            wmma::fragment<wmma::matrix_b, 16, 16, 16, __half, wmma::row_major> v_frag;
            wmma::load_matrix_sync(p_frag, &KV_s[wr][0], 40);
            wmma::load_matrix_sync(v_frag, &V_s[0][wc],  40);
            wmma::mma_sync(o_acc, p_frag, v_frag, o_acc);

            wmma::load_matrix_sync(p_frag, &KV_s[wr][16], 40);
            wmma::load_matrix_sync(v_frag, &V_s[16][wc],  40);
            wmma::mma_sync(o_acc, p_frag, v_frag, o_acc);
        }
        wmma::store_matrix_sync(&O_s[wr][wc], o_acc, 32, wmma::mem_row_major);
        __syncthreads();
    }

#pragma unroll
    for (unsigned int r = 0; r < 8u; ++r) {
        const unsigned int row_idx = warp * 8u + r;
        if (static_cast<int>(row_idx) < q_len) {
            const float inv_l = 1.0f / l_row[row_idx];
            const unsigned long long out_off =
                (static_cast<unsigned long long>(q_g0 + row_idx) * 12ull + head) * 32ull + lane;
            O[out_off] = __float2half(O_s[row_idx][lane] * inv_l);
        }
    }
}

// ============================================================================
// 6. Fused SwiGLU: inp[T, 3072] -> out[T, 1536]
//    Grid:  ((n_rows * 384 + 255) / 256, 1, 1)
//    Block: (256, 1, 1) -> 4 halfs (2 half2s) per thread
// ============================================================================
extern "C" __global__ void fused_swiglu_f16_1536(
    const __half * __restrict__ inp,
    __half *       __restrict__ out,
    unsigned int                n_rows) {
    const unsigned int gid = blockIdx.x * blockDim.x + threadIdx.x;
    const unsigned int row = gid / 384u; // 1536 / 4 = 384
    const unsigned int col = gid % 384u;
    if (row >= n_rows) return;

    const unsigned long long in_base  = static_cast<unsigned long long>(row) * 768ull;
    const unsigned long long out_base = static_cast<unsigned long long>(row) * 384ull;

    const uint2 g_raw = reinterpret_cast<const uint2 *>(inp)[in_base + col];
    const uint2 v_raw = reinterpret_cast<const uint2 *>(inp)[in_base + 384ull + col];
    const __half * gh = reinterpret_cast<const __half *>(&g_raw);
    const __half * vh = reinterpret_cast<const __half *>(&v_raw);

    uint2 out_raw;
    __half * oh = reinterpret_cast<__half *>(&out_raw);
#pragma unroll
    for (int i = 0; i < 4; ++i) {
        const float g = __half2float(gh[i]);
        const float v = __half2float(vh[i]);
        const float s = g / (1.0f + __expf(-g));
        oh[i] = __float2half(s * v);
    }
    reinterpret_cast<uint2 *>(out)[out_base + col] = out_raw;
}

// ============================================================================
// 7. Fused Final output_norm + L2 Normalize -> FP32 [n_docs, 384]
//    Grid:  ((n_rows + 3) / 4, 1, 1)
//    Block: (128, 1, 1) -> 4 warps = 4 rows/block
// ============================================================================
extern "C" __global__ void cls_final_norm_l2(
    const __half * __restrict__ x,
    const __half * __restrict__ w,
    float *        __restrict__ out,
    unsigned int                n_rows,
    float                       eps) {
    const unsigned int warp = threadIdx.x >> 5;
    const unsigned int lane = threadIdx.x & 31u;
    const unsigned int row  = blockIdx.x * 4u + warp;
    if (row >= n_rows) return;

    const __half * xr = x + static_cast<unsigned long long>(row) * 384ull;
    float vals[12];
    float sum = 0.0f;
#pragma unroll
    for (unsigned int b = 0; b < 12u; ++b) {
        const float v = __half2float(xr[b * 32u + lane]);
        vals[b] = v;
        sum += v;
    }

    const float inv_std = warp_layernorm_384(vals, sum, eps);

    float norm_sq = 0.0f;
#pragma unroll
    for (unsigned int b = 0; b < 12u; ++b) {
        const unsigned int col = b * 32u + lane;
        const float nv = vals[b] * inv_std * __half2float(w[col]);
        vals[b] = nv;
        norm_sq += nv * nv;
    }
    const float inv_l2 = rsqrtf(warp_sum(norm_sq));

    float * dst = out + static_cast<unsigned long long>(row) * 384ull;
#pragma unroll
    for (unsigned int b = 0; b < 12u; ++b) {
        dst[b * 32u + lane] = vals[b] * inv_l2;
    }
}

// ============================================================================
// 8. Self-contained Tensor Core FP16 GEMM (zero cuBLAS dependency)
//    C[M, N] = A[M, K] @ B[N, K]^T + (add_c ? C[M, N] : 0)
//    A, B, C are row-major FP16; accumulation and residual add are FP32.
//    Requires K % 16 == 0 (ModernBERT uses K in {384, 1536}).
//    Supports arbitrary M >= 1 and N >= 1 safely.
//    Grid:  ((N + 63) / 64, (M + 63) / 64, 1)
//    Block: (128, 1, 1) -> 4 warps in 2x2 layout, each computing 32x32 via WMMA
// ============================================================================
extern "C" __global__ void gemm_f16_nt_tc(
    const __half * __restrict__ A,
    const __half * __restrict__ B,
    __half *       __restrict__ C,
    unsigned int                M,
    unsigned int                N,
    unsigned int                K,
    int                         add_c) {
    const unsigned int block_n = blockIdx.x * 64u;
    const unsigned int block_m = blockIdx.y * 64u;
    const unsigned int tid     = threadIdx.x;
    const unsigned int warp    = tid >> 5;          // 0..3
    const unsigned int wm      = (warp >> 1) * 32u; // 0 or 32
    const unsigned int wn      = (warp & 1u) * 32u; // 0 or 32

    // Explicit 16-byte alignment for st.shared.v4.u32 & wmma.load.sync.aligned.
    // Union keeps total shared memory at 16 KB/block for high SM occupancy.
    __shared__ alignas(16) union {
        struct {
            __half As[64][40]; // 64 x 32 (+8 pad = 80B/row, 16B aligned, bank-conflict-free)
            __half Bs[64][40]; // 64 x 32 (+8 pad)
        } ab;
        float Cs[64][64];
    } smem;

    wmma::fragment<wmma::accumulator, 16, 16, 16, float> acc[2][2];
#pragma unroll
    for (int mi = 0; mi < 2; ++mi) {
#pragma unroll
        for (int ni = 0; ni < 2; ++ni) {
            wmma::fill_fragment(acc[mi][ni], 0.0f);
        }
    }

    const unsigned int load_row0 = tid >> 2;        // 0..31
    const unsigned int load_col  = (tid & 3u) * 8u; // 0, 8, 16, 24
    const uint4 zero4 = make_uint4(0u, 0u, 0u, 0u);

    for (unsigned int k0 = 0; k0 < K; k0 += 32u) {
        const bool k_valid = (k0 + load_col + 8u) <= K;

        // Cooperative 128-bit load of As[64][32] (2 uint4 per thread)
#pragma unroll
        for (unsigned int step = 0; step < 2u; ++step) {
            const unsigned int r  = load_row0 + step * 32u;
            const unsigned int gm = block_m + r;
            if (gm < M && k_valid) {
                *reinterpret_cast<uint4 *>(&smem.ab.As[r][load_col]) =
                    *reinterpret_cast<const uint4 *>(A + static_cast<unsigned long long>(gm) * K + k0 + load_col);
            } else {
                *reinterpret_cast<uint4 *>(&smem.ab.As[r][load_col]) = zero4;
            }
        }

        // Cooperative 128-bit load of Bs[64][32] (2 uint4 per thread)
#pragma unroll
        for (unsigned int step = 0; step < 2u; ++step) {
            const unsigned int r  = load_row0 + step * 32u;
            const unsigned int gn = block_n + r;
            if (gn < N && k_valid) {
                *reinterpret_cast<uint4 *>(&smem.ab.Bs[r][load_col]) =
                    *reinterpret_cast<const uint4 *>(B + static_cast<unsigned long long>(gn) * K + k0 + load_col);
            } else {
                *reinterpret_cast<uint4 *>(&smem.ab.Bs[r][load_col]) = zero4;
            }
        }
        __syncthreads();

        // Two K-steps of 16 across BK=32
#pragma unroll
        for (unsigned int kk = 0; kk < 32u; kk += 16u) {
            wmma::fragment<wmma::matrix_a, 16, 16, 16, __half, wmma::row_major> a_frag[2];
            wmma::fragment<wmma::matrix_b, 16, 16, 16, __half, wmma::col_major> b_frag[2];
            wmma::load_matrix_sync(a_frag[0], &smem.ab.As[wm + 0u][kk],  40);
            wmma::load_matrix_sync(a_frag[1], &smem.ab.As[wm + 16u][kk], 40);
            wmma::load_matrix_sync(b_frag[0], &smem.ab.Bs[wn + 0u][kk],  40);
            wmma::load_matrix_sync(b_frag[1], &smem.ab.Bs[wn + 16u][kk], 40);

            wmma::mma_sync(acc[0][0], a_frag[0], b_frag[0], acc[0][0]);
            wmma::mma_sync(acc[0][1], a_frag[0], b_frag[1], acc[0][1]);
            wmma::mma_sync(acc[1][0], a_frag[1], b_frag[0], acc[1][0]);
            wmma::mma_sync(acc[1][1], a_frag[1], b_frag[1], acc[1][1]);
        }
        __syncthreads();
    }

    // Store FP32 accumulators into shared staging buffer for clean boundary/residual epilogue.
#pragma unroll
    for (int mi = 0; mi < 2; ++mi) {
#pragma unroll
        for (int ni = 0; ni < 2; ++ni) {
            wmma::store_matrix_sync(&smem.Cs[wm + mi * 16u][wn + ni * 16u],
                                    acc[mi][ni], 64, wmma::mem_row_major);
        }
    }
    __syncthreads();

    // Coalesced writeback: 128 threads cover 64 rows x 64 cols (32 elements/thread).
    const unsigned int out_c = tid & 63u; // 0..63
    const unsigned int gn    = block_n + out_c;
    if (gn < N) {
        const unsigned int r_start = tid >> 6; // 0 or 1
#pragma unroll
        for (unsigned int r = r_start; r < 64u; r += 2u) {
            const unsigned int gm = block_m + r;
            if (gm < M) {
                float val = smem.Cs[r][out_c];
                __half * dst = C + static_cast<unsigned long long>(gm) * N + gn;
                if (add_c != 0) {
                    val += __half2float(*dst);
                }
                *dst = __float2half(val);
            }
        }
    }
}
