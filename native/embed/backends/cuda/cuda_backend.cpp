#include "../../core/backend.h"
#include "../../core/plan.h"
#include "cuda_driver.h"
#include "cuda_kernels_embedded.h"

#include <algorithm>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace lore_embed {

namespace {

using namespace lore_embed::cuda;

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
};

struct CudaScratchSlot {
    size_t max_tokens = 0;
    size_t max_docs   = 0;
    size_t max_tiles  = 0;
    size_t meta_cap   = 0;

    DeviceBuffer x;        // [T, 384] f16
    DeviceBuffer x_alt;    // [T, 384] f16
    DeviceBuffer norm_buf; // [T, 384] f16
    DeviceBuffer Q;        // [T, 384] f16
    DeviceBuffer K;        // [T, 384] f16
    DeviceBuffer V;        // [T, 384] f16
    DeviceBuffer attn_out; // [T, 384] f16
    DeviceBuffer ffn_up;   // [T, 3072] f16 (also aliased as qkv [T, 1152] during attention)
    DeviceBuffer ffn_act;  // [T, 1536] f16
    DeviceBuffer out_f32;  // [docs, 384] f32

    DeviceBuffer     d_meta;
    PinnedHostBuffer h_meta;
    PinnedHostBuffer h_out_f32;

    // Device pointers into d_meta populated per batch before launch.
    CUdeviceptr d_token_ids       = 0;
    CUdeviceptr d_cu_kv[4]        = {};
    CUdeviceptr d_kv_local_pos[4] = {};
    CUdeviceptr d_kv_to_q[4]      = {};
    CUdeviceptr d_keep_indices[4] = {};
    CUdeviceptr d_tile_info[4]    = {};

    bool ensure(
        const CudaDriverApi & api,
        size_t                n_toks,
        size_t                n_docs,
        size_t                n_tiles,
        size_t                meta_bytes,
        std::string &         err) {
        if (n_toks > max_tokens || n_docs > max_docs || n_tiles > max_tiles) {
            const size_t new_tokens = std::max(max_tokens, std::max<size_t>(n_toks, 4096));
            const size_t new_docs   = std::max(max_docs,   std::max<size_t>(n_docs, 64));
            const size_t new_tiles  = std::max(max_tiles,  std::max<size_t>(n_tiles, 512));

            if (!x.alloc(api, new_tokens * 384u * sizeof(uint16_t), err) ||
                !x_alt.alloc(api, new_tokens * 384u * sizeof(uint16_t), err) ||
                !norm_buf.alloc(api, new_tokens * 384u * sizeof(uint16_t), err) ||
                !Q.alloc(api, new_tokens * 384u * sizeof(uint16_t), err) ||
                !K.alloc(api, new_tokens * 384u * sizeof(uint16_t), err) ||
                !V.alloc(api, new_tokens * 384u * sizeof(uint16_t), err) ||
                !attn_out.alloc(api, new_tokens * 384u * sizeof(uint16_t), err) ||
                !ffn_up.alloc(api, new_tokens * 3072u * sizeof(uint16_t), err) ||
                !ffn_act.alloc(api, new_tokens * 1536u * sizeof(uint16_t), err) ||
                !out_f32.alloc(api, new_docs * 384u * sizeof(float), err) ||
                !h_out_f32.alloc(api, new_docs * 384u * sizeof(float), err)) {
                reset();
                return false;
            }
            max_tokens = new_tokens;
            max_docs   = new_docs;
            max_tiles  = new_tiles;
        }

        if (meta_bytes > meta_cap) {
            const size_t new_meta = std::max<size_t>(meta_bytes, 256u * 1024u);
            if (!d_meta.alloc(api, new_meta, err) || !h_meta.alloc(api, new_meta, err)) {
                d_meta.reset();
                h_meta.reset();
                meta_cap = 0;
                return false;
            }
            meta_cap = new_meta;
        }
        return true;
    }

    void reset() {
        x.reset();
        x_alt.reset();
        norm_buf.reset();
        Q.reset();
        K.reset();
        V.reset();
        attn_out.reset();
        ffn_up.reset();
        ffn_act.reset();
        out_f32.reset();
        d_meta.reset();
        h_meta.reset();
        h_out_f32.reset();
        max_tokens = 0;
        max_docs   = 0;
        max_tiles  = 0;
        meta_cap   = 0;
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

        auto get_fn = [&](CUfunction & fn, const char * name) -> bool {
            CUresult fr = api.cuModuleGetFunction(&fn, mod, name);
            if (fr != CUDA_SUCCESS || !fn) {
                err = api.format_error(name, fr);
                return false;
            }
            return true;
        };

        if (!get_fn(embd_ln,    "fused_embd_layernorm") ||
            !get_fn(ln,         "layernorm_f16_384") ||
            !get_fn(gather,     "gather_rows_f16_384") ||
            !get_fn(rope,       "varlen_rope_split") ||
            !get_fn(attn,       "tiled_fa_hd32") ||
            !get_fn(swiglu,     "fused_swiglu_f16_1536") ||
            !get_fn(final_norm, "cls_final_norm_l2") ||
            !get_fn(gemm,       "gemm_f16_nt_tc")) {
            unload(api);
            return false;
        }
        return true;
    }

    void unload(const CudaDriverApi & api) {
        if (mod) {
            api.cuModuleUnload(mod);
            mod = nullptr;
        }
        embd_ln = ln = gather = rope = attn = swiglu = final_norm = gemm = nullptr;
    }
};

class CudaBackend final : public Backend {
public:
    CudaBackend(const GgufModel & model, Backend * cpu_short_query)
        : model_(model),
          hp_(model.hparams()),
          cpu_short_query_(cpu_short_query),
          api_(CudaDriverApi::instance()) {}

    ~CudaBackend() override {
        std::lock_guard<std::mutex> lk(mu_);
        cleanup_locked();
    }

    bool init(std::string & err) {
        if (hp_.n_embd != 384 || hp_.n_heads != 12 || hp_.head_dim != 32 || hp_.n_ff != 1536) {
            err = "CUDA backend specializes for ModernBERT d=384, h=12, hd=32, ff=1536";
            return false;
        }

        SelectedCudaDevice selected;
        if (!select_and_create_cuda_context(api_, selected, err)) {
            return false;
        }
        ctx_ = selected.context;

        bool ok = false;
        {
            ScopedCudaContext guard(api_, ctx_);
            if (!guard.ok()) {
                err = "failed to bind CUDA context";
            } else if (kernels_.init(api_, err)) {
                bool streams_ok = true;
                for (int i = 0; i < 2; ++i) {
                    CUresult sr = api_.cuStreamCreate(&streams_[i], CU_STREAM_NON_BLOCKING);
                    if (sr != CUDA_SUCCESS || !streams_[i]) {
                        err = api_.format_error("cuStreamCreate", sr);
                        streams_ok = false;
                        break;
                    }
                }
                if (streams_ok &&
                    upload_weights(err) &&
                    slots_[0].ensure(api_, 4096, 64, 512, 256u * 1024u, err) &&
                    slots_[1].ensure(api_, 4096, 64, 512, 256u * 1024u, err)) {
                    ok = true;
                }
            }
        }
        if (!ok) {
            cleanup_locked();
            return false;
        }
        return true;
    }

    lore_embed_device device_type() const override { return LORE_EMBED_DEVICE_CUDA; }
    const char *      device_name() const override { return "cuda"; }

    bool encode_batch(
        lore_embed_input_kind                     kind,
        const std::vector<std::vector<int32_t>> & tokenized_docs,
        float *                                   out_vectors,
        std::string &                             err) override {
        if (tokenized_docs.empty()) return true;

        // Keep short single queries on L2-resident CPU Q4_0 fast path (~6-7 ms).
        if (cpu_short_query_ != nullptr && kind == LORE_EMBED_KIND_QUERY &&
            tokenized_docs.size() == 1 && tokenized_docs[0].size() <= 64) {
            return cpu_short_query_->encode_batch(kind, tokenized_docs, out_vectors, err);
        }

        std::lock_guard<std::mutex> lk(mu_);
        if (!ctx_) {
            err = "CUDA context is not initialized";
            return false;
        }
        ScopedCudaContext guard(api_, ctx_);
        if (!guard.ok()) {
            err = "failed to bind CUDA context for encode_batch";
            return false;
        }

        const int32_t swa_half = static_cast<int32_t>(hp_.swa_window / 2);
        auto plans = build_varlen_plans(tokenized_docs, 4096, swa_half, 32);

        const VarlenBatchPlan * pending_plan = nullptr;
        int pending_slot = -1;

        auto drain_pending = [&]() -> bool {
            if (pending_slot < 0) return true;
            CUresult sr = api_.cuStreamSynchronize(streams_[pending_slot]);
            if (sr != CUDA_SUCCESS) {
                err = api_.format_error("cuStreamSynchronize", sr);
                pending_slot = -1;
                pending_plan = nullptr;
                return false;
            }
            const float * src = static_cast<const float *>(slots_[pending_slot].h_out_f32.data());
            for (size_t i = 0; i < pending_plan->doc_indices.size(); ++i) {
                const int32_t orig = pending_plan->doc_indices[i];
                std::memcpy(out_vectors + static_cast<size_t>(orig) * hp_.n_embd,
                            src + i * hp_.n_embd,
                            hp_.n_embd * sizeof(float));
            }
            pending_slot = -1;
            pending_plan = nullptr;
            return true;
        };

        for (size_t p_idx = 0; p_idx < plans.size(); ++p_idx) {
            const auto & plan = plans[p_idx];
            const int slot_idx = static_cast<int>(p_idx & 1u);
            auto & slot = slots_[slot_idx];
            CUstream stream = streams_[slot_idx];

            const size_t max_tiles = std::max({
                static_cast<size_t>(plan.full.n_tiles),
                static_cast<size_t>(plan.l9.n_tiles),
                static_cast<size_t>(plan.l10.n_tiles),
                static_cast<size_t>(plan.l11.n_tiles),
            });
            const size_t meta_bytes = compute_plan_meta_bytes(plan);

            // If we need to grow this slot, synchronize the in-flight slot first so VRAM stays bounded.
            if (plan.flat_tokens.size() > slot.max_tokens ||
                plan.doc_indices.size() > slot.max_docs ||
                max_tiles > slot.max_tiles ||
                meta_bytes > slot.meta_cap) {
                if (!drain_pending()) return false;
            }

            if (!slot.ensure(api_, plan.flat_tokens.size(), plan.doc_indices.size(), max_tiles, meta_bytes, err)) {
                if (pending_slot >= 0) api_.cuStreamSynchronize(streams_[pending_slot]);
                return false;
            }

            if (!upload_plan_metadata_async(slot, plan, stream, err) ||
                !launch_plan(slot, plan, stream, err)) {
                if (pending_slot >= 0) api_.cuStreamSynchronize(streams_[pending_slot]);
                api_.cuStreamSynchronize(stream);
                return false;
            }

            const size_t out_bytes = plan.doc_indices.size() * hp_.n_embd * sizeof(float);
            CUresult dr = api_.cuMemcpyDtoHAsync(slot.h_out_f32.data(), slot.out_f32.ptr(), out_bytes, stream);
            if (dr != CUDA_SUCCESS) {
                err = api_.format_error("cuMemcpyDtoHAsync", dr);
                if (pending_slot >= 0) api_.cuStreamSynchronize(streams_[pending_slot]);
                api_.cuStreamSynchronize(stream);
                return false;
            }

            if (!drain_pending()) {
                api_.cuStreamSynchronize(stream);
                return false;
            }
            pending_slot = slot_idx;
            pending_plan = &plan;
        }

        return drain_pending();
    }

private:
    void cleanup_locked() {
        if (!ctx_) return;
        {
            ScopedCudaContext guard(api_, ctx_);
            for (int i = 0; i < 2; ++i) {
                if (streams_[i]) {
                    api_.cuStreamSynchronize(streams_[i]);
                    api_.cuStreamDestroy(streams_[i]);
                    streams_[i] = nullptr;
                }
            }
            slots_[0].reset();
            slots_[1].reset();
            for (auto & lw : layers_) lw.reset();
            layers_.clear();
            tok_embd_buf_.reset();
            tok_norm_buf_.reset();
            out_norm_buf_.reset();
            kernels_.unload(api_);
        }
        api_.cuCtxDestroy(ctx_);
        ctx_ = nullptr;
    }

    bool upload_raw_buffer(const void * data, size_t nbytes, DeviceBuffer & dst, std::string & err) {
        if (!dst.alloc(api_, nbytes, err)) return false;
        CUresult r = api_.cuMemcpyHtoD(dst.ptr(), data, nbytes);
        if (r != CUDA_SUCCESS) {
            err = api_.format_error("cuMemcpyHtoD", r);
            dst.reset();
            return false;
        }
        return true;
    }

    bool upload_f16_tensor(const GgufTensor & t, DeviceBuffer & dst, std::string & err) {
        std::vector<uint16_t> f16;
        if (!GgufModel::dequantize_to_f16(t, f16, err)) return false;
        return upload_raw_buffer(f16.data(), f16.size() * sizeof(uint16_t), dst, err);
    }

    bool upload_weights(std::string & err) {
        const auto * te = model_.find_tensor("token_embd.weight");
        const auto * tn = model_.find_tensor("token_embd_norm.weight");
        const auto * on = model_.find_tensor("output_norm.weight");
        if (!te || !tn || !on) {
            err = "missing embedding/norm tensors";
            return false;
        }
        if (te->type != GgmlType::Q4_0 && te->type != GgmlType::Q8_0 && te->type != GgmlType::F16) {
            err = "unsupported token_embd dtype for CUDA backend";
            return false;
        }
        tok_embd_dtype_ = static_cast<uint32_t>(te->type);
        if (!upload_raw_buffer(te->data, te->nbytes, tok_embd_buf_, err)) return false;
        if (!upload_f16_tensor(*tn, tok_norm_buf_, err)) return false;
        if (!upload_f16_tensor(*on, out_norm_buf_, err)) return false;

        layers_.resize(hp_.n_layers);
        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const std::string pre = "blk." + std::to_string(l) + ".";
            auto & lw = layers_[l];
            if (l > 0) {
                const auto * an = model_.find_tensor(pre + "attn_norm.weight");
                if (!an) {
                    err = "missing " + pre + "attn_norm.weight";
                    return false;
                }
                if (!upload_f16_tensor(*an, lw.attn_norm, err)) return false;
            }
            const auto * fn   = model_.find_tensor(pre + "ffn_norm.weight");
            const auto * wqkv = model_.find_tensor(pre + "attn_qkv.weight");
            const auto * wo   = model_.find_tensor(pre + "attn_output.weight");
            const auto * wup  = model_.find_tensor(pre + "ffn_up.weight");
            const auto * wdn  = model_.find_tensor(pre + "ffn_down.weight");
            if (!fn || !wqkv || !wo || !wup || !wdn) {
                err = "missing tensor in " + pre;
                return false;
            }
            if (!upload_f16_tensor(*fn,   lw.ffn_norm, err) ||
                !upload_f16_tensor(*wqkv, lw.wqkv,     err) ||
                !upload_f16_tensor(*wo,   lw.wo,       err) ||
                !upload_f16_tensor(*wup,  lw.ffn_up,   err) ||
                !upload_f16_tensor(*wdn,  lw.ffn_down, err)) {
                return false;
            }
        }
        return true;
    }

    static size_t compute_plan_meta_bytes(const VarlenBatchPlan & plan) {
        size_t off = align_up(plan.flat_tokens.size() * sizeof(int32_t), 256u);
        const StagePlan * stages[4] = {&plan.full, &plan.l9, &plan.l10, &plan.l11};
        for (int s = 0; s < 4; ++s) {
            const auto & st = *stages[s];
            off += align_up(st.cu_kv.size() * sizeof(int32_t), 256u);
            off += align_up(st.kv_local_pos.size() * sizeof(int32_t), 256u);
            off += align_up(st.kv_to_q.size() * sizeof(int32_t), 256u);
            off += align_up(st.keep_indices.size() * sizeof(int32_t), 256u);
            off += align_up(st.tile_info.size() * sizeof(int32_t), 256u);
        }
        return std::max<size_t>(off, 256u);
    }

    bool upload_plan_metadata_async(
        CudaScratchSlot &       slot,
        const VarlenBatchPlan & plan,
        CUstream                stream,
        std::string &           err) const {
        auto * base_h = static_cast<uint8_t *>(slot.h_meta.data());
        const CUdeviceptr base_d = slot.d_meta.ptr();
        size_t off = 0;

        auto pack = [&](const std::vector<int32_t> & v) -> CUdeviceptr {
            const size_t bytes = v.size() * sizeof(int32_t);
            const CUdeviceptr ptr = base_d + off;
            if (bytes > 0) {
                std::memcpy(base_h + off, v.data(), bytes);
            }
            off += align_up(bytes, 256u);
            return ptr;
        };

        slot.d_token_ids = pack(plan.flat_tokens);
        const StagePlan * stages[4] = {&plan.full, &plan.l9, &plan.l10, &plan.l11};
        for (int s = 0; s < 4; ++s) {
            const auto & st = *stages[s];
            slot.d_cu_kv[s]        = pack(st.cu_kv);
            slot.d_kv_local_pos[s] = pack(st.kv_local_pos);
            slot.d_kv_to_q[s]      = pack(st.kv_to_q);
            slot.d_keep_indices[s] = pack(st.keep_indices);
            slot.d_tile_info[s]    = pack(st.tile_info);
        }

        if (off > 0) {
            CUresult r = api_.cuMemcpyHtoDAsync(base_d, base_h, off, stream);
            if (r != CUDA_SUCCESS) {
                err = api_.format_error("cuMemcpyHtoDAsync(meta)", r);
                return false;
            }
        }
        return true;
    }

    bool launch_layernorm(
        CUdeviceptr   x,
        CUdeviceptr   w,
        CUdeviceptr   y,
        uint32_t      rows,
        CUstream      stream,
        std::string & err) const {
        float eps = hp_.norm_eps;
        void * params[5] = {&x, &w, &y, &rows, &eps};
        CUresult r = api_.cuLaunchKernel(
            kernels_.ln,
            (rows + 3u) / 4u, 1u, 1u,
            128u, 1u, 1u,
            0u, stream, params, nullptr);
        if (r != CUDA_SUCCESS) {
            err = api_.format_error("launch layernorm_f16_384", r);
            return false;
        }
        return true;
    }

    bool launch_gemm(
        CUdeviceptr   A,
        uint32_t      M,
        uint32_t      K,
        CUdeviceptr   B,
        uint32_t      N,
        CUdeviceptr   C,
        int           add_c,
        CUstream      stream,
        std::string & err) const {
        void * params[7] = {&A, &B, &C, &M, &N, &K, &add_c};
        CUresult r = api_.cuLaunchKernel(
            kernels_.gemm,
            (N + 63u) / 64u, (M + 63u) / 64u, 1u,
            128u, 1u, 1u,
            0u, stream, params, nullptr);
        if (r != CUDA_SUCCESS) {
            err = api_.format_error("launch gemm_f16_nt_tc", r);
            return false;
        }
        return true;
    }

    bool launch_plan(
        CudaScratchSlot &       s,
        const VarlenBatchPlan & plan,
        CUstream                stream,
        std::string &           err) const {
        uint32_t T0 = static_cast<uint32_t>(plan.flat_tokens.size());
        const int32_t swa_half = static_cast<int32_t>(hp_.swa_window / 2);

        // 1. Fused token embedding lookup + tok_norm LayerNorm -> s.x
        {
            CUdeviceptr table = tok_embd_buf_.ptr();
            CUdeviceptr tids  = s.d_token_ids;
            CUdeviceptr nw    = tok_norm_buf_.ptr();
            CUdeviceptr out   = s.x.ptr();
            float eps         = hp_.norm_eps;
            uint32_t dtype    = tok_embd_dtype_;
            void * params[7]  = {&table, &tids, &nw, &out, &T0, &eps, &dtype};
            CUresult r = api_.cuLaunchKernel(
                kernels_.embd_ln,
                (T0 + 3u) / 4u, 1u, 1u,
                128u, 1u, 1u,
                0u, stream, params, nullptr);
            if (r != CUDA_SUCCESS) {
                err = api_.format_error("launch fused_embd_layernorm", r);
                return false;
            }
        }

        CUdeviceptr x_cur = s.x.ptr();
        CUdeviceptr x_nxt = s.x_alt.ptr();
        const CUdeviceptr qkv_buf = s.ffn_up.ptr(); // Non-overlapping with FFN stage
        const StagePlan * stages[4] = {&plan.full, &plan.l9, &plan.l10, &plan.l11};

        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lw = layers_[l];
            const bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int st_idx = 0;
            if (l == hp_.n_layers - 3) st_idx = 1;
            else if (l == hp_.n_layers - 2) st_idx = 2;
            else if (l == hp_.n_layers - 1) st_idx = 3;

            const StagePlan & st = *stages[st_idx];
            uint32_t T_kv = static_cast<uint32_t>(st.total_kv);
            uint32_t T_q  = static_cast<uint32_t>(st.total_q);

            CUdeviceptr attn_in = x_cur;
            if (l > 0) {
                if (!launch_layernorm(x_cur, lw.attn_norm.ptr(), s.norm_buf.ptr(), T_kv, stream, err)) {
                    return false;
                }
                attn_in = s.norm_buf.ptr();
            }

            if (!launch_gemm(attn_in, T_kv, 384u, lw.wqkv.ptr(), 1152u, qkv_buf, 0, stream, err)) {
                return false;
            }

            // NeoX RoPE + QKV split
            {
                CUdeviceptr qkv_p = qkv_buf;
                CUdeviceptr pos_p = s.d_kv_local_pos[st_idx];
                CUdeviceptr k2q_p = s.d_kv_to_q[st_idx];
                CUdeviceptr q_p   = s.Q.ptr();
                CUdeviceptr k_p   = s.K.ptr();
                CUdeviceptr v_p   = s.V.ptr();
                float freq_base   = is_swa ? hp_.rope_freq_base_swa : hp_.rope_freq_base;
                void * params[8]  = {&qkv_p, &pos_p, &k2q_p, &q_p, &k_p, &v_p, &T_kv, &freq_base};
                CUresult r = api_.cuLaunchKernel(
                    kernels_.rope,
                    (T_kv + 3u) / 4u, 12u, 1u,
                    64u, 1u, 1u,
                    0u, stream, params, nullptr);
                if (r != CUDA_SUCCESS) {
                    err = api_.format_error("launch varlen_rope_split", r);
                    return false;
                }
            }

            // Tiled FlashAttention-2 + Banded SWA
            {
                CUdeviceptr q_p  = s.Q.ptr();
                CUdeviceptr k_p  = s.K.ptr();
                CUdeviceptr v_p  = s.V.ptr();
                CUdeviceptr ti_p = s.d_tile_info[st_idx];
                CUdeviceptr cu_p = s.d_cu_kv[st_idx];
                CUdeviceptr o_p  = s.attn_out.ptr();
                int swa_arg      = is_swa ? swa_half : 0;
                void * params[7] = {&q_p, &k_p, &v_p, &ti_p, &cu_p, &o_p, &swa_arg};
                CUresult r = api_.cuLaunchKernel(
                    kernels_.attn,
                    static_cast<unsigned int>(st.n_tiles), 12u, 1u,
                    128u, 1u, 1u,
                    0u, stream, params, nullptr);
                if (r != CUDA_SUCCESS) {
                    err = api_.format_error("launch tiled_fa_hd32", r);
                    return false;
                }
            }

            // Backward SWA-CLS residual compaction when T_q < T_kv
            if (T_q < T_kv) {
                CUdeviceptr src_p = x_cur;
                CUdeviceptr idx_p = s.d_keep_indices[st_idx];
                CUdeviceptr dst_p = x_nxt;
                void * params[4]  = {&src_p, &idx_p, &dst_p, &T_q};
                const uint32_t total_v4 = T_q * 96u;
                CUresult r = api_.cuLaunchKernel(
                    kernels_.gather,
                    (total_v4 + 255u) / 256u, 1u, 1u,
                    256u, 1u, 1u,
                    0u, stream, params, nullptr);
                if (r != CUDA_SUCCESS) {
                    err = api_.format_error("launch gather_rows_f16_384", r);
                    return false;
                }
                std::swap(x_cur, x_nxt);
            }

            // Output projection + residual add: x_cur += attn_out @ wo^T
            if (!launch_gemm(s.attn_out.ptr(), T_q, 384u, lw.wo.ptr(), 384u, x_cur, 1, stream, err)) {
                return false;
            }

            // FFN LayerNorm + Up projection
            if (!launch_layernorm(x_cur, lw.ffn_norm.ptr(), s.norm_buf.ptr(), T_q, stream, err)) {
                return false;
            }
            if (!launch_gemm(s.norm_buf.ptr(), T_q, 384u, lw.ffn_up.ptr(), 3072u, s.ffn_up.ptr(), 0, stream, err)) {
                return false;
            }

            // Fused SwiGLU
            {
                CUdeviceptr in_p  = s.ffn_up.ptr();
                CUdeviceptr out_p = s.ffn_act.ptr();
                void * params[3]  = {&in_p, &out_p, &T_q};
                const uint32_t total_v4 = T_q * 384u;
                CUresult r = api_.cuLaunchKernel(
                    kernels_.swiglu,
                    (total_v4 + 255u) / 256u, 1u, 1u,
                    256u, 1u, 1u,
                    0u, stream, params, nullptr);
                if (r != CUDA_SUCCESS) {
                    err = api_.format_error("launch fused_swiglu_f16_1536", r);
                    return false;
                }
            }

            // FFN Down projection + residual add: x_cur += ffn_act @ ffn_down^T
            if (!launch_gemm(s.ffn_act.ptr(), T_q, 1536u, lw.ffn_down.ptr(), 384u, x_cur, 1, stream, err)) {
                return false;
            }
        }

        // Final output LayerNorm + L2 normalize -> FP32 [n_docs, 384]
        {
            uint32_t n_docs   = static_cast<uint32_t>(plan.doc_indices.size());
            CUdeviceptr x_p   = x_cur;
            CUdeviceptr w_p   = out_norm_buf_.ptr();
            CUdeviceptr out_p = s.out_f32.ptr();
            float eps         = hp_.norm_eps;
            void * params[5]  = {&x_p, &w_p, &out_p, &n_docs, &eps};
            CUresult r = api_.cuLaunchKernel(
                kernels_.final_norm,
                (n_docs + 3u) / 4u, 1u, 1u,
                128u, 1u, 1u,
                0u, stream, params, nullptr);
            if (r != CUDA_SUCCESS) {
                err = api_.format_error("launch cls_final_norm_l2", r);
                return false;
            }
        }
        return true;
    }

    const GgufModel &           model_;
    ModernBertHParams           hp_;
    Backend *                   cpu_short_query_ = nullptr;
    const CudaDriverApi &       api_;
    std::mutex                  mu_;

    CUcontext                   ctx_             = nullptr;
    CUstream                    streams_[2]      = {nullptr, nullptr};
    CudaKernels                 kernels_;

    uint32_t                    tok_embd_dtype_  = 2;
    DeviceBuffer                tok_embd_buf_;
    DeviceBuffer                tok_norm_buf_;
    DeviceBuffer                out_norm_buf_;
    std::vector<CudaLayerWeights> layers_;
    CudaScratchSlot             slots_[2];
};

} // namespace

std::unique_ptr<Backend> create_cuda_backend(
    const GgufModel & model,
    Backend *         cpu_fast_query_fallback,
    std::string &     err) {
    auto b = std::make_unique<CudaBackend>(model, cpu_fast_query_fallback);
    if (!b->init(err)) return nullptr;
    return b;
}

} // namespace lore_embed
