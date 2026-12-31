#pragma once

#include "../../core/plan.h"
#include "cuda_driver.h"
#include "cuda_kernels_embedded.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

namespace lore_embed::cuda {

constexpr size_t align_up(size_t value, size_t alignment) {
    return (value + alignment - 1u) & ~(alignment - 1u);
}

struct CudaLayerWeights {
    DeviceBuffer attn_norm;
    DeviceBuffer ffn_norm;
    DeviceBuffer wqkv;
    DeviceBuffer wo;
    DeviceBuffer ffn_up;
    DeviceBuffer ffn_down;

    void reset() {
        attn_norm.reset();
        ffn_norm.reset();
        wqkv.reset();
        wo.reset();
        ffn_up.reset();
        ffn_down.reset();
    }

    void detach() noexcept {
        attn_norm.detach();
        ffn_norm.detach();
        wqkv.detach();
        wo.detach();
        ffn_up.detach();
        ffn_down.detach();
    }
};

struct CudaKernels {
    CUmodule   mod        = nullptr;
    CUfunction embd_ln    = nullptr;
    CUfunction ln         = nullptr;
    CUfunction gather     = nullptr;
    CUfunction rope       = nullptr;
    CUfunction attn       = nullptr;
    CUfunction swiglu     = nullptr;
    CUfunction final_norm = nullptr;
    CUfunction gemm       = nullptr;

    bool init(const CudaDriverApi & api, std::string & err) {
        char error_log[4096] = {};
        size_t error_log_size = sizeof(error_log);
        CUjit_option opts[2] = {
            CU_JIT_ERROR_LOG_BUFFER,
            CU_JIT_ERROR_LOG_BUFFER_SIZE_BYTES,
        };
        void * opt_vals[2] = {
            static_cast<void *>(error_log),
            reinterpret_cast<void *>(error_log_size),
        };

        CUresult r = api.cuModuleLoadDataEx(&mod, kCudaKernelsPtx, 2u, opts, opt_vals);
        if (r != CUDA_SUCCESS || !mod) {
            error_log[sizeof(error_log) - 1] = '\0';
            err = api.format_error("cuModuleLoadDataEx", r);
            if (error_log[0] != '\0') {
                err += ": ";
                err += error_log;
            }
            return false;
        }

        const struct {
            CUfunction * fn;
            const char * name;
        } table[] = {
            {&embd_ln,    "fused_embd_layernorm"},
            {&ln,         "layernorm_f16_384"},
            {&gather,     "gather_rows_f16_384"},
            {&rope,       "varlen_rope_split"},
            {&attn,       "tiled_fa_hd32"},
            {&swiglu,     "fused_swiglu_f16_1536"},
            {&final_norm, "cls_final_norm_l2"},
            {&gemm,       "gemm_f16_nt_tc"},
        };
        for (const auto & entry : table) {
            CUresult fr = api.cuModuleGetFunction(entry.fn, mod, entry.name);
            if (fr != CUDA_SUCCESS || !*entry.fn) {
                err = api.format_error(entry.name, fr);
                unload(api);
                return false;
            }
        }
        return true;
    }

    void unload(const CudaDriverApi & api) {
        if (mod) {
            api.cuModuleUnload(mod);
        }
        detach();
    }

    void detach() noexcept {
        mod = nullptr;
        embd_ln = ln = gather = rope = attn = swiglu = final_norm = gemm = nullptr;
    }
};

// Orthogonal double-buffered scratch slot:
//   1. token_arena: single contiguous device allocation sliced into 9 activation buffers.
//   2. out_f32 + h_out_f32: doc-count-sized output pair.
//   3. d_meta + h_meta: packed plan metadata pair (single async H2D transfer per batch).
// Each group grows independently and swaps atomically so OOM preserves existing buffers.
struct CudaScratchSlot {
    size_t max_tokens = 0;
    size_t max_docs   = 0;
    size_t meta_cap   = 0;

    DeviceBuffer token_arena;
    CUdeviceptr  x        = 0; // [T, 384] f16
    CUdeviceptr  x_alt    = 0; // [T, 384] f16
    CUdeviceptr  norm_buf = 0; // [T, 384] f16
    CUdeviceptr  Q        = 0; // [T, 384] f16
    CUdeviceptr  K        = 0; // [T, 384] f16
    CUdeviceptr  V        = 0; // [T, 384] f16
    CUdeviceptr  attn_out = 0; // [T, 384] f16
    CUdeviceptr  ffn_up   = 0; // [T, 3072] f16 (also aliased as qkv [T, 1152] during attention)
    CUdeviceptr  ffn_act  = 0; // [T, 1536] f16

    DeviceBuffer     out_f32;   // [docs, 384] f32
    PinnedHostBuffer h_out_f32; // [docs, 384] f32

    DeviceBuffer     d_meta;
    PinnedHostBuffer h_meta;

    // Device pointers into d_meta populated per batch before launch.
    CUdeviceptr d_token_ids       = 0;
    CUdeviceptr d_cu_kv[4]        = {};
    CUdeviceptr d_kv_local_pos[4] = {};
    CUdeviceptr d_kv_to_q[4]      = {};
    CUdeviceptr d_keep_indices[4] = {};
    CUdeviceptr d_tile_info[4]    = {};

    bool needs_grow(size_t n_toks, size_t n_docs, size_t meta_bytes) const {
        return n_toks > max_tokens || n_docs > max_docs || meta_bytes > meta_cap;
    }

    // Single source of truth for plan metadata ordering, sizing, and packing.
    template <typename Fn>
    void for_each_plan_meta(const VarlenBatchPlan & plan, Fn && fn) {
        fn(plan.flat_tokens, d_token_ids);
        const StagePlan * stages[4] = {&plan.full, &plan.l9, &plan.l10, &plan.l11};
        for (int s = 0; s < 4; ++s) {
            const auto & st = *stages[s];
            fn(st.cu_kv,        d_cu_kv[s]);
            fn(st.kv_local_pos, d_kv_local_pos[s]);
            fn(st.kv_to_q,      d_kv_to_q[s]);
            fn(st.keep_indices, d_keep_indices[s]);
            fn(st.tile_info,    d_tile_info[s]);
        }
    }

    size_t compute_plan_meta_bytes(const VarlenBatchPlan & plan) {
        size_t total = 0;
        for_each_plan_meta(plan, [&](const std::vector<int32_t> & v, CUdeviceptr &) {
            total += align_up(v.size() * sizeof(int32_t), 256u);
        });
        return std::max<size_t>(total, 256u);
    }

    bool upload_plan_metadata_async(
        const CudaDriverApi &   api,
        const VarlenBatchPlan & plan,
        CUstream                stream,
        std::string &           err) {
        auto * base_h            = static_cast<uint8_t *>(h_meta.data());
        const CUdeviceptr base_d = d_meta.ptr();
        size_t off               = 0;

        for_each_plan_meta(plan, [&](const std::vector<int32_t> & v, CUdeviceptr & dst_ptr) {
            const size_t bytes = v.size() * sizeof(int32_t);
            dst_ptr            = base_d + off;
            if (bytes > 0) {
                std::memcpy(base_h + off, v.data(), bytes);
            }
            off += align_up(bytes, 256u);
        });

        if (off > 0) {
            CUresult r = api.cuMemcpyHtoDAsync(base_d, base_h, off, stream);
            if (r != CUDA_SUCCESS) {
                err = api.format_error("cuMemcpyHtoDAsync(meta)", r);
                return false;
            }
        }
        return true;
    }

    bool ensure(
        const CudaDriverApi & api,
        size_t                n_toks,
        size_t                n_docs,
        size_t                meta_bytes,
        std::string &         err) {
        if (n_toks > max_tokens) {
            const size_t new_tokens = std::max(max_tokens, std::max<size_t>(n_toks, 4096u));
            const size_t s384       = align_up(new_tokens * 384u * sizeof(uint16_t), 256u);
            const size_t s3072      = align_up(new_tokens * 3072u * sizeof(uint16_t), 256u);
            const size_t s1536      = align_up(new_tokens * 1536u * sizeof(uint16_t), 256u);
            const size_t arena_size = s384 * 7u + s3072 + s1536;

            DeviceBuffer next_arena;
            if (!next_arena.alloc(api, arena_size, err)) return false;

            token_arena            = std::move(next_arena);
            const CUdeviceptr base = token_arena.ptr();
            x        = base + s384 * 0u;
            x_alt    = base + s384 * 1u;
            norm_buf = base + s384 * 2u;
            Q        = base + s384 * 3u;
            K        = base + s384 * 4u;
            V        = base + s384 * 5u;
            attn_out = base + s384 * 6u;
            ffn_up   = base + s384 * 7u;
            ffn_act  = base + s384 * 7u + s3072;
            max_tokens = new_tokens;
        }

        if (n_docs > max_docs) {
            const size_t new_docs  = std::max(max_docs, std::max<size_t>(n_docs, 64u));
            const size_t out_bytes = new_docs * 384u * sizeof(float);
            DeviceBuffer next_out;
            PinnedHostBuffer next_h_out;
            if (!next_out.alloc(api, out_bytes, err) ||
                !next_h_out.alloc(api, out_bytes, err)) {
                return false;
            }
            out_f32   = std::move(next_out);
            h_out_f32 = std::move(next_h_out);
            max_docs  = new_docs;
        }

        if (meta_bytes > meta_cap) {
            const size_t new_meta = std::max<size_t>(meta_bytes, 256u * 1024u);
            DeviceBuffer next_d_meta;
            PinnedHostBuffer next_h_meta;
            if (!next_d_meta.alloc(api, new_meta, err) ||
                !next_h_meta.alloc(api, new_meta, err)) {
                return false;
            }
            d_meta   = std::move(next_d_meta);
            h_meta   = std::move(next_h_meta);
            meta_cap = new_meta;
        }
        return true;
    }

    void reset() {
        token_arena.reset();
        out_f32.reset();
        h_out_f32.reset();
        d_meta.reset();
        h_meta.reset();
        clear_ptrs();
    }

    void detach() noexcept {
        token_arena.detach();
        out_f32.detach();
        h_out_f32.detach();
        d_meta.detach();
        h_meta.detach();
        clear_ptrs();
    }

private:
    void clear_ptrs() noexcept {
        x = x_alt = norm_buf = Q = K = V = attn_out = ffn_up = ffn_act = 0;
        d_token_ids = 0;
        for (int s = 0; s < 4; ++s) {
            d_cu_kv[s] = d_kv_local_pos[s] = d_kv_to_q[s] = d_keep_indices[s] = d_tile_info[s] = 0;
        }
        max_tokens = 0;
        max_docs   = 0;
        meta_cap   = 0;
    }
};

} // namespace lore_embed::cuda
