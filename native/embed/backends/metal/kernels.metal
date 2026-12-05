#include <metal_stdlib>
#include <metal_simdgroup_matrix>
using namespace metal;

// ============================================================================
// 1. Fused Embedding Lookup (Q4_0 / Q8_0 / F16) + tok_norm LayerNorm -> FP16
//    1 simdgroup (32 lanes) per token row, 12 elements per lane (32*12 = 384).
//    Zero shared memory, zero threadgroup barriers — pure register simd_sum!
// ============================================================================
struct EmbdParams {
    uint  n_tokens;
    uint  d_model;
    float eps;
    uint  dtype; /* 1=F16, 2=Q4_0, 8=Q8_0 */
};

kernel void fused_embd_layernorm(
    const device uchar *    table      [[buffer(0)]],
    const device int *      token_ids  [[buffer(1)]],
    const device half *     norm_w     [[buffer(2)]],
    device half *           out        [[buffer(3)]],
    constant EmbdParams &   p          [[buffer(4)]],
    uint                    tg_id      [[threadgroup_position_in_grid]],
    uint                    sg_id      [[simdgroup_index_in_threadgroup]],
    uint                    lane       [[thread_index_in_simdgroup]]
) {
    // 4 simdgroups (128 threads) per threadgroup -> 4 rows per threadgroup
    uint row = tg_id * 4 + sg_id;
    if (row >= p.n_tokens) return;

    int tok_id = token_ids[row];
    float vals[12]; // 32 lanes * 12 = 384 (supports d_model == 384 fast path)
    float sum = 0.0f;

    if (p.dtype == 2u) {
        // Q4_0: 12 blocks per row, each block = 18 bytes (2B fp16 scale + 16B nibbles)
        // Lane l reads element l from each of the 12 blocks? Even cleaner:
        // Block b (0..11) has 32 elems -> lane (0..31) reads element `lane` of block `b`!
        // Coalesced across all 32 lanes!
        uint row_base = uint(tok_id) * 12u * 18u;
        for (uint b = 0; b < 12u; ++b) {
            uint boff = row_base + b * 18u;
            ushort dbits = ushort(table[boff]) | (ushort(table[boff + 1u]) << 8);
            float d = float(as_type<half>(dbits));
            uint qidx = (lane < 16u) ? lane : (lane - 16u);
            uchar packed = table[boff + 2u + qidx];
            int nib = (lane < 16u) ? int(packed & 0x0Fu) : int(packed >> 4);
            float v = float(nib - 8) * d;
            vals[b] = v;
            sum += v;
        }
    } else if (p.dtype == 8u) {
        // Q8_0: 12 blocks per row, each block = 34 bytes (2B fp16 scale + 32B int8)
        uint row_base = uint(tok_id) * 12u * 34u;
        for (uint b = 0; b < 12u; ++b) {
            uint boff = row_base + b * 34u;
            ushort dbits = ushort(table[boff]) | (ushort(table[boff + 1u]) << 8);
            float d = float(as_type<half>(dbits));
            int8_t q = as_type<int8_t>(table[boff + 2u + lane]);
            float v = float(q) * d;
            vals[b] = v;
            sum += v;
        }
    } else {
        // F16: 384 halfs per row
        const device half * hrow = reinterpret_cast<const device half *>(table) + uint(tok_id) * 384u;
        for (uint b = 0; b < 12u; ++b) {
            float v = float(hrow[b * 32u + lane]);
            vals[b] = v;
            sum += v;
        }
    }

    float mean = simd_sum(sum) * (1.0f / 384.0f);
    float var_sum = 0.0f;
    for (uint b = 0; b < 12u; ++b) {
        float diff = vals[b] - mean;
        vals[b] = diff;
        var_sum += diff * diff;
    }
    float inv_std = rsqrt(simd_sum(var_sum) * (1.0f / 384.0f) + p.eps);

    device half * dst = out + row * 384u;
    for (uint b = 0; b < 12u; ++b) {
        uint col = b * 32u + lane;
        dst[col] = half(vals[b] * inv_std * float(norm_w[col]));
    }
}

// ============================================================================
// 2. Fast Warp-Level LayerNorm (d_model = 384) -> FP16
//    1 simdgroup (32 lanes) per row, 4 rows per threadgroup.
// ============================================================================
struct NormParams {
    uint  n_rows;
    float eps;
};

kernel void layernorm_f16_384(
    const device half *   x      [[buffer(0)]],
    const device half *   w      [[buffer(1)]],
    device half *         y      [[buffer(2)]],
    constant NormParams & p      [[buffer(3)]],
    uint                  tg_id  [[threadgroup_position_in_grid]],
    uint                  sg_id  [[simdgroup_index_in_threadgroup]],
    uint                  lane   [[thread_index_in_simdgroup]]
) {
    uint row = tg_id * 4 + sg_id;
    if (row >= p.n_rows) return;

    const device half * xr = x + row * 384u;
    float vals[12];
    float sum = 0.0f;
    for (uint b = 0; b < 12u; ++b) {
        float v = float(xr[b * 32u + lane]);
        vals[b] = v;
        sum += v;
    }
    float mean = simd_sum(sum) * (1.0f / 384.0f);
    float var_sum = 0.0f;
    for (uint b = 0; b < 12u; ++b) {
        float d = vals[b] - mean;
        vals[b] = d;
        var_sum += d * d;
    }
    float inv_std = rsqrt(simd_sum(var_sum) * (1.0f / 384.0f) + p.eps);

    device half * yr = y + row * 384u;
    for (uint b = 0; b < 12u; ++b) {
        uint col = b * 32u + lane;
        yr[col] = half(vals[b] * inv_std * float(w[col]));
    }
}

// ============================================================================
// 3. Gather rows for Backward SWA-CLS residual compaction: dst[i] = src[idx[i]]
// ============================================================================
kernel void gather_rows_f16_384(
    const device half * src     [[buffer(0)]],
    const device int *  indices [[buffer(1)]],
    device half *       dst     [[buffer(2)]],
    constant uint &     n_rows  [[buffer(3)]],
    uint                gid     [[thread_position_in_grid]]
) {
    uint row = gid / 96u; // 96 half4s = 384 halfs per row!
    uint col = gid % 96u;
    if (row >= n_rows) return;
    uint src_row = uint(indices[row]);
    const device half4 * s4 = reinterpret_cast<const device half4 *>(src) + src_row * 96u;
    device half4 *       d4 = reinterpret_cast<device half4 *>(dst) + row * 96u;
    d4[col] = s4[col];
}

// ============================================================================
// 4. Fused NeoX RoPE + QKV Split + CLS-Pruned Q Filter
//    QKV: [T_kv, 1152] -> Q[T_q, 12, 32], K[T_kv, 12, 32], V[T_kv, 12, 32]
// ============================================================================
struct RopeParams {
    uint  total_kv;
    float freq_base;
};

kernel void varlen_rope_split(
    const device half *   QKV          [[buffer(0)]],
    const device int *    kv_local_pos [[buffer(1)]],
    const device int *    kv_to_q      [[buffer(2)]],
    device half *         Q            [[buffer(3)]],
    device half *         K            [[buffer(4)]],
    device half *         V            [[buffer(5)]],
    constant RopeParams & p            [[buffer(6)]],
    uint2                 tg_id        [[threadgroup_position_in_grid]],
    uint                  i            [[thread_index_in_threadgroup]] // 0..15
) {
    uint t    = tg_id.x;
    uint head = tg_id.y;
    if (t >= p.total_kv) return;

    int pos = kv_local_pos[t];
    float theta = float(pos) / metal::pow(p.freq_base, float(2u * i) / 32.0f);
    float s, c;
    s = metal::sincos(theta, c);

    uint row = t * 1152u;
    uint out_kv = (t * 12u + head) * 32u;

    uint kh = row + 384u + head * 32u;
    float kx0 = float(QKV[kh + i]);
    float kx1 = float(QKV[kh + i + 16u]);
    K[out_kv + i]       = half(kx0 * c - kx1 * s);
    K[out_kv + i + 16u] = half(kx0 * s + kx1 * c);

    uint vh = row + 768u + head * 32u;
    V[out_kv + i]       = QKV[vh + i];
    V[out_kv + i + 16u] = QKV[vh + i + 16u];

    int q_dst = kv_to_q[t];
    if (q_dst >= 0) {
        uint qh = row + head * 32u;
        float qx0 = float(QKV[qh + i]);
        float qx1 = float(QKV[qh + i + 16u]);
        uint out_q = (uint(q_dst) * 12u + head) * 32u;
        Q[out_q + i]       = half(qx0 * c - qx1 * s);
        Q[out_q + i + 16u] = half(qx0 * s + qx1 * c);
    }
}

// ============================================================================
// 5. Hardware simdgroup_half8x8 Tiled FlashAttention-2 + Banded SWA (HEAD_DIM=32)
//    Zero padding, zero mask tensor, 14 KB SRAM per threadgroup!
// ============================================================================
struct AttnParams {
    int swa_half; /* 0 = global, >0 = symmetric |i - j| <= swa_half */
};

kernel void tiled_fa_hd32(
    const device half *   Q         [[buffer(0)]],
    const device half *   K         [[buffer(1)]],
    const device half *   V         [[buffer(2)]],
    const device int *    tile_info [[buffer(3)]],
    const device int *    cu_kv     [[buffer(4)]],
    device half *         O         [[buffer(5)]],
    constant AttnParams & p         [[buffer(6)]],
    uint2                 tg_id     [[threadgroup_position_in_grid]],
    uint                  tid       [[thread_index_in_threadgroup]],
    uint                  sg        [[simdgroup_index_in_threadgroup]],
    uint                  lane      [[thread_index_in_simdgroup]]
) {
    uint tile_idx = tg_id.x;
    uint head     = tg_id.y;
    int swa_half  = p.swa_half;

    int doc_id     = tile_info[tile_idx * 4u + 0u];
    int q_g0       = tile_info[tile_idx * 4u + 1u];
    int q_l0       = tile_info[tile_idx * 4u + 2u];
    int q_len      = tile_info[tile_idx * 4u + 3u];

    int kv_start   = cu_kv[doc_id];
    int kv_end     = cu_kv[doc_id + 1];
    int doc_kv_len = kv_end - kv_start;

    int k_tile_lo = 0;
    int k_tile_hi = doc_kv_len;
    if (swa_half > 0) {
        k_tile_lo = max(0, q_l0 - swa_half);
        k_tile_hi = min(doc_kv_len, q_l0 + q_len - 1 + swa_half + 1);
    }

    threadgroup half  Q_s[32 * 32];
    threadgroup half  K_s[32 * 32];
    threadgroup half  V_s[32 * 32];
    threadgroup float S_s[32 * 32];
    threadgroup float O_s[32 * 32];
    threadgroup float m_row[32];
    threadgroup float l_row[32];

    const float scale = 0.1767766952966369f; // 1/sqrt(32)
    {
        uint r_base = tid >> 2;
        uint c_base = (tid & 3u) * 8u;
        if (int(r_base) < q_len) {
            const device half * qp = Q + ((uint(q_g0) + r_base) * 12u + head) * 32u + c_base;
            for (uint c = 0; c < 8u; ++c) {
                Q_s[r_base * 32u + c_base + c] = half(float(qp[c]) * scale);
            }
        } else {
            for (uint c = 0; c < 8u; ++c) Q_s[r_base * 32u + c_base + c] = half(0.0h);
        }
        for (uint c = 0; c < 8u; ++c) O_s[r_base * 32u + c_base + c] = 0.0f;
    }
    if (tid < 32u) {
        m_row[tid] = -1e30f;
        l_row[tid] = 0.0f;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    simdgroup_half8x8 q_frag[4];
    for (uint k = 0; k < 4u; ++k) {
        simdgroup_load(q_frag[k], Q_s + (sg * 8u) * 32u + k * 8u, 32);
    }
    simdgroup_float8x8 o_acc[4];
    for (uint d = 0; d < 4u; ++d) o_acc[d] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);

    for (int k0 = k_tile_lo; k0 < k_tile_hi; k0 += 32) {
        int kb = min(32, k_tile_hi - k0);
        uint r_base = tid >> 2;
        uint c_base = (tid & 3u) * 8u;
        if (int(r_base) < kb) {
            uint kv_g = uint(kv_start + k0) + r_base;
            const device half * kp = K + (kv_g * 12u + head) * 32u + c_base;
            const device half * vp = V + (kv_g * 12u + head) * 32u + c_base;
            for (uint c = 0; c < 8u; ++c) {
                K_s[r_base * 32u + c_base + c] = kp[c];
                V_s[r_base * 32u + c_base + c] = vp[c];
            }
        } else {
            for (uint c = 0; c < 8u; ++c) {
                K_s[r_base * 32u + c_base + c] = half(0.0h);
                V_s[r_base * 32u + c_base + c] = half(0.0h);
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        for (uint n = 0; n < 4u; ++n) {
            simdgroup_float8x8 s_frag = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
            for (uint k = 0; k < 4u; ++k) {
                simdgroup_half8x8 k_frag;
                simdgroup_load(k_frag, K_s + (n * 8u) * 32u + k * 8u, 32, ulong2(0, 0), true);
                simdgroup_multiply_accumulate(s_frag, q_frag[k], k_frag, s_frag);
            }
            simdgroup_store(s_frag, S_s + (sg * 8u) * 32u + n * 8u, 32);
        }
        simdgroup_barrier(mem_flags::mem_threadgroup);

        float alphas[8];
        for (uint r = 0; r < 8u; ++r) {
            uint row_idx = sg * 8u + r;
            float s_val = S_s[row_idx * 32u + lane];
            int qi = q_l0 + int(row_idx);
            int ki = k0 + int(lane);
            bool valid = (int(lane) < kb);
            if (swa_half > 0) valid = valid && (abs(qi - ki) <= swa_half);
            if (!valid) s_val = -1e30f;

            float tile_max = simd_max(s_val);
            float m_old = m_row[row_idx];
            float m_new = max(m_old, tile_max);
            float alpha = fast::exp(m_old - m_new);
            float p_val = valid ? fast::exp(s_val - m_new) : 0.0f;
            float p_sum = simd_sum(p_val);

            S_s[row_idx * 32u + lane] = p_val;
            alphas[r] = alpha;
            if (lane == 0u) {
                l_row[row_idx] = l_row[row_idx] * alpha + p_sum;
                m_row[row_idx] = m_new;
            }
        }
        simdgroup_barrier(mem_flags::mem_threadgroup);

        for (uint d = 0; d < 4u; ++d) {
            simdgroup_store(o_acc[d], O_s + (sg * 8u) * 32u + d * 8u, 32);
        }
        simdgroup_barrier(mem_flags::mem_threadgroup);
        for (uint r = 0; r < 8u; ++r) {
            uint row_idx = sg * 8u + r;
            O_s[row_idx * 32u + lane] *= alphas[r];
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint r = 0; r < 8u; ++r) {
            uint row_idx = sg * 8u + r;
            K_s[row_idx * 32u + lane] = half(S_s[row_idx * 32u + lane]);
        }
        simdgroup_barrier(mem_flags::mem_threadgroup);

        for (uint d = 0; d < 4u; ++d) {
            simdgroup_load(o_acc[d], O_s + (sg * 8u) * 32u + d * 8u, 32);
            for (uint k = 0; k < 4u; ++k) {
                simdgroup_half8x8 p_frag, v_frag;
                simdgroup_load(p_frag, K_s + (sg * 8u) * 32u + k * 8u, 32);
                simdgroup_load(v_frag, V_s + (k * 8u) * 32u + d * 8u, 32);
                simdgroup_multiply_accumulate(o_acc[d], p_frag, v_frag, o_acc[d]);
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }

    for (uint d = 0; d < 4u; ++d) {
        simdgroup_store(o_acc[d], O_s + (sg * 8u) * 32u + d * 8u, 32);
    }
    simdgroup_barrier(mem_flags::mem_threadgroup);

    for (uint r = 0; r < 8u; ++r) {
        uint row_idx = sg * 8u + r;
        if (int(row_idx) < q_len) {
            float inv_l = 1.0f / l_row[row_idx];
            O[((uint(q_g0) + row_idx) * 12u + head) * 32u + lane] = half(O_s[row_idx * 32u + lane] * inv_l);
        }
    }
}

// ============================================================================
// 6. Fused SwiGLU: inp[T, 3072] -> out[T, 1536] (vectorized half4 = 384 half4s/row)
// ============================================================================
kernel void fused_swiglu_f16_1536(
    const device half4 * inp    [[buffer(0)]],
    device half4 *       out    [[buffer(1)]],
    constant uint &      n_rows [[buffer(2)]],
    uint                 gid    [[thread_position_in_grid]]
) {
    uint row = gid / 384u; // 1536 / 4 = 384
    uint col = gid % 384u;
    if (row >= n_rows) return;
    float4 g = float4(inp[row * 768u + col]);
    float4 v = float4(inp[row * 768u + 384u + col]);
    float4 s = g / (1.0f + fast::exp(-g));
    out[row * 384u + col] = half4(s * v);
}

// ============================================================================
// 7. Fused Final output_norm + L2 Normalize -> FP32 [n_docs, 384]
// ============================================================================
kernel void cls_final_norm_l2(
    const device half *   x      [[buffer(0)]],
    const device half *   w      [[buffer(1)]],
    device float *        out    [[buffer(2)]],
    constant NormParams & p      [[buffer(3)]],
    uint                  tg_id  [[threadgroup_position_in_grid]],
    uint                  sg_id  [[simdgroup_index_in_threadgroup]],
    uint                  lane   [[thread_index_in_simdgroup]]
) {
    uint row = tg_id * 4 + sg_id;
    if (row >= p.n_rows) return;

    const device half * xr = x + row * 384u;
    float vals[12];
    float sum = 0.0f;
    for (uint b = 0; b < 12u; ++b) {
        float v = float(xr[b * 32u + lane]);
        vals[b] = v;
        sum += v;
    }
    float mean = simd_sum(sum) * (1.0f / 384.0f);
    float var_sum = 0.0f;
    for (uint b = 0; b < 12u; ++b) {
        float d = vals[b] - mean;
        vals[b] = d;
        var_sum += d * d;
    }
    float inv_std = rsqrt(simd_sum(var_sum) * (1.0f / 384.0f) + p.eps);

    float norm_sq = 0.0f;
    for (uint b = 0; b < 12u; ++b) {
        uint col = b * 32u + lane;
        float nv = vals[b] * inv_std * float(w[col]);
        vals[b] = nv;
        norm_sq += nv * nv;
    }
    float inv_l2 = rsqrt(simd_sum(norm_sq));
    device float * dst = out + row * 384u;
    for (uint b = 0; b < 12u; ++b) {
        dst[b * 32u + lane] = vals[b] * inv_l2;
    }
}
