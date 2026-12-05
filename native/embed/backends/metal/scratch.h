#pragma once

#import <Metal/Metal.h>

#include <algorithm>
#include <cstddef>
#include <cstdint>

namespace lore_embed::metal {

struct EmbdParams { uint32_t T, D; float eps; uint32_t dtype; };
struct NormParams { uint32_t T; float eps; };
struct RopeParams { uint32_t T; float freq_base; };
struct AttnParams { int32_t swa_half; };

// Double-buffered scratch buffers for one Varlen GPU batch.
struct MetalScratchSlot {
    size_t max_tokens = 0;
    size_t max_docs   = 0;
    size_t max_tiles  = 0;

    id<MTLBuffer> token_ids   = nil;
    id<MTLBuffer> x           = nil; // [T, 384] f16
    id<MTLBuffer> x_alt       = nil; // [T, 384] f16 (gather compaction)
    id<MTLBuffer> norm_buf    = nil; // [T, 384] f16
    id<MTLBuffer> qkv         = nil; // [T, 1152] f16
    id<MTLBuffer> Q           = nil; // [T, 384] f16
    id<MTLBuffer> K           = nil; // [T, 384] f16
    id<MTLBuffer> V           = nil; // [T, 384] f16
    id<MTLBuffer> attn_out    = nil; // [T, 384] f16
    id<MTLBuffer> ffn_up      = nil; // [T, 3072] f16
    id<MTLBuffer> ffn_act     = nil; // [T, 1536] f16
    id<MTLBuffer> out_f32     = nil; // [docs, 384] f32

    // Stage metadata buffers (0=full, 1=l9, 2=l10, 3=l11).
    id<MTLBuffer> cu_kv[4]        = {};
    id<MTLBuffer> kv_local_pos[4] = {};
    id<MTLBuffer> kv_to_q[4]      = {};
    id<MTLBuffer> keep_indices[4] = {};
    id<MTLBuffer> tile_info[4]    = {};

    bool ensure(id<MTLDevice> dev, size_t n_toks, size_t n_docs, size_t n_tiles) {
        if (n_toks <= max_tokens && n_docs <= max_docs && n_tiles <= max_tiles) return true;
        const size_t new_tokens = std::max(max_tokens, std::max<size_t>(n_toks, 4096));
        const size_t new_docs   = std::max(max_docs,   std::max<size_t>(n_docs, 64));
        const size_t new_tiles  = std::max(max_tiles,  std::max<size_t>(n_tiles, 512));

        const MTLResourceOptions opt = MTLResourceStorageModeShared;
        auto mk = [&](size_t bytes) -> id<MTLBuffer> {
            return [dev newBufferWithLength:std::max<size_t>(bytes, 64) options:opt];
        };

        token_ids = mk(new_tokens * sizeof(int32_t));
        x         = mk(new_tokens * 384 * sizeof(uint16_t));
        x_alt     = mk(new_tokens * 384 * sizeof(uint16_t));
        norm_buf  = mk(new_tokens * 384 * sizeof(uint16_t));
        qkv       = mk(new_tokens * 1152 * sizeof(uint16_t));
        Q         = mk(new_tokens * 384 * sizeof(uint16_t));
        K         = mk(new_tokens * 384 * sizeof(uint16_t));
        V         = mk(new_tokens * 384 * sizeof(uint16_t));
        attn_out  = mk(new_tokens * 384 * sizeof(uint16_t));
        ffn_up    = mk(new_tokens * 3072 * sizeof(uint16_t));
        ffn_act   = mk(new_tokens * 1536 * sizeof(uint16_t));
        out_f32   = mk(new_docs * 384 * sizeof(float));

        bool ok = token_ids && x && x_alt && norm_buf && qkv && Q && K && V &&
                  attn_out && ffn_up && ffn_act && out_f32;
        for (int s = 0; s < 4; ++s) {
            cu_kv[s]        = mk((new_docs + 1) * sizeof(int32_t));
            kv_local_pos[s] = mk(new_tokens * sizeof(int32_t));
            kv_to_q[s]      = mk(new_tokens * sizeof(int32_t));
            keep_indices[s] = mk(new_tokens * sizeof(int32_t));
            tile_info[s]    = mk(new_tiles * 4 * sizeof(int32_t));
            ok = ok && cu_kv[s] && kv_local_pos[s] && kv_to_q[s] && keep_indices[s] && tile_info[s];
        }
        if (ok) {
            max_tokens = new_tokens;
            max_docs   = new_docs;
            max_tiles  = new_tiles;
            return true;
        }
        max_tokens = 0;
        max_docs   = 0;
        max_tiles  = 0;
        return false;
    }
};

} // namespace lore_embed::metal
