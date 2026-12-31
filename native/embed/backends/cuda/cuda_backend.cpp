#include "../../core/backend.h"
#include "../../core/plan.h"
#include "cuda_driver.h"
#include "scratch.h"

#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace lore_embed {

namespace {

using namespace lore_embed::cuda;

template <typename... Args>
bool launch_kernel(
    const CudaDriverApi & api,
    CUfunction            fn,
    const char *          name,
    unsigned int          grid_x,
    unsigned int          grid_y,
    unsigned int          block_x,
    CUstream              stream,
    std::string &         err,
    Args...               args) {
    void * params[] = {static_cast<void *>(&args)...};
    CUresult r = api.cuLaunchKernel(
        fn, grid_x, grid_y, 1u, block_x, 1u, 1u, 0u, stream, params, nullptr);
    if (r != CUDA_SUCCESS) {
        err = api.format_error(name, r);
        return false;
    }
    return true;
}

class CudaBackend final : public Backend {
public:
    CudaBackend(const GgufModel & model, Backend * cpu_short_query)
        : model_(model), hp_(model.hparams()), cpu_short_query_(cpu_short_query) {}

    ~CudaBackend() override {
        std::lock_guard<std::mutex> lk(mu_);
        cleanup_locked();
    }

    bool init(std::string & err) {
        if (hp_.n_embd != 384 || hp_.n_heads != 12 || hp_.head_dim != 32 || hp_.n_ff != 1536) {
            err = "CUDA backend specializes for ModernBERT d=384, h=12, hd=32, ff=1536";
            return false;
        }

        api_ = CudaDriverApi::acquire(err);
        if (!api_) return false;

        SelectedCudaDevice selected;
        if (!select_and_create_cuda_context(*api_, selected, err)) {
            return false;
        }
        ctx_ = selected.context;

        bool ok = false;
        {
            ScopedCudaContext guard(*api_, ctx_);
            if (!guard.ok()) {
                err = "failed to bind CUDA context";
            } else if (kernels_.init(*api_, err)) {
                bool streams_ok = true;
                for (int i = 0; i < 2; ++i) {
                    CUresult sr = api_->cuStreamCreate(&streams_[i], CU_STREAM_NON_BLOCKING);
                    if (sr != CUDA_SUCCESS || !streams_[i]) {
                        err = api_->format_error("cuStreamCreate", sr);
                        streams_ok = false;
                        break;
                    }
                }
                if (streams_ok &&
                    upload_weights(err) &&
                    slots_[0].ensure(*api_, 4096u, 64u, 256u * 1024u, err) &&
                    slots_[1].ensure(*api_, 4096u, 64u, 256u * 1024u, err)) {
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
        if (!api_ || !ctx_) {
            err = "CUDA context is not initialized";
            return false;
        }
        ScopedCudaContext guard(*api_, ctx_);
        if (!guard.ok()) {
            err = "failed to bind CUDA context for encode_batch";
            return false;
        }

        const int32_t swa_half = static_cast<int32_t>(hp_.swa_window / 2);
        auto plans = build_varlen_plans(tokenized_docs, 4096, swa_half, 32);

        const VarlenBatchPlan * pending_plan = nullptr;
        int pending_slot                     = -1;
        CUstream active_stream               = nullptr;

        // Ensure any in-flight streams finish before returning on error so buffers stay valid.
        struct StreamSyncGuard {
            const CudaDriverApi & api;
            CUstream (&streams)[2];
            int &      pending;
            CUstream & active;
            bool       armed = true;
            ~StreamSyncGuard() {
                if (!armed) return;
                if (pending >= 0 && streams[pending]) api.cuStreamSynchronize(streams[pending]);
                if (active) api.cuStreamSynchronize(active);
            }
        } sync_guard{*api_, streams_, pending_slot, active_stream};

        auto drain_pending = [&]() -> bool {
            if (pending_slot < 0) return true;
            CUresult sr = api_->cuStreamSynchronize(streams_[pending_slot]);
            if (sr != CUDA_SUCCESS) {
                err          = api_->format_error("cuStreamSynchronize", sr);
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
            const auto & plan       = plans[p_idx];
            const int slot_idx      = static_cast<int>(p_idx & 1u);
            auto & slot             = slots_[slot_idx];
            CUstream stream         = streams_[slot_idx];
            const size_t meta_bytes = slot.compute_plan_meta_bytes(plan);

            // Synchronize the in-flight slot before growing this slot so peak VRAM stays bounded.
            if (slot.needs_grow(plan.flat_tokens.size(), plan.doc_indices.size(), meta_bytes)) {
                if (!drain_pending()) return false;
            }
            if (!slot.ensure(*api_, plan.flat_tokens.size(), plan.doc_indices.size(), meta_bytes, err)) {
                return false;
            }

            active_stream = stream;
            if (!slot.upload_plan_metadata_async(*api_, plan, stream, err) ||
                !launch_plan(slot, plan, stream, err)) {
                return false;
            }

            const size_t out_bytes = plan.doc_indices.size() * hp_.n_embd * sizeof(float);
            CUresult dr = api_->cuMemcpyDtoHAsync(slot.h_out_f32.data(), slot.out_f32.ptr(), out_bytes, stream);
            if (dr != CUDA_SUCCESS) {
                err = api_->format_error("cuMemcpyDtoHAsync", dr);
                return false;
            }

            if (!drain_pending()) return false;
            pending_slot  = slot_idx;
            pending_plan  = &plan;
            active_stream = nullptr;
        }

        if (!drain_pending()) return false;
        sync_guard.armed = false;
        return true;
    }

private:
    void cleanup_locked() {
        if (!api_ || !ctx_) return;
        {
            ScopedCudaContext guard(*api_, ctx_);
            if (guard.ok()) {
                for (int i = 0; i < 2; ++i) {
                    if (streams_[i]) {
                        api_->cuStreamSynchronize(streams_[i]);
                        api_->cuStreamDestroy(streams_[i]);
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
                kernels_.unload(*api_);
            } else {
                // Context could not be bound (e.g. after TDR/driver reset): detach handles
                // without issuing frees against an unbound or foreign context.
                streams_[0] = streams_[1] = nullptr;
                slots_[0].detach();
                slots_[1].detach();
                for (auto & lw : layers_) lw.detach();
                layers_.clear();
                tok_embd_buf_.detach();
                tok_norm_buf_.detach();
                out_norm_buf_.detach();
                kernels_.detach();
            }
        }
        api_->cuCtxDestroy(ctx_);
        ctx_ = nullptr;
    }

    bool upload_raw_buffer(const void * data, size_t nbytes, DeviceBuffer & dst, std::string & err) {
        if (!dst.alloc(*api_, nbytes, err)) return false;
        CUresult r = api_->cuMemcpyHtoD(dst.ptr(), data, nbytes);
        if (r != CUDA_SUCCESS) {
            err = api_->format_error("cuMemcpyHtoD", r);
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
        if (!upload_raw_buffer(te->data, te->nbytes, tok_embd_buf_, err) ||
            !upload_f16_tensor(*tn, tok_norm_buf_, err) ||
            !upload_f16_tensor(*on, out_norm_buf_, err)) {
            return false;
        }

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

    bool launch_layernorm(
        CUdeviceptr x, CUdeviceptr w, CUdeviceptr y, uint32_t rows, CUstream stream, std::string & err) const {
        return launch_kernel(
            *api_, kernels_.ln, "launch layernorm_f16_384",
            (rows + 3u) / 4u, 1u, 128u, stream, err,
            x, w, y, rows, hp_.norm_eps);
    }

    bool launch_gemm(
        CUdeviceptr A, uint32_t M, uint32_t K, CUdeviceptr B, uint32_t N, CUdeviceptr C, int add_c,
        CUstream stream, std::string & err) const {
        return launch_kernel(
            *api_, kernels_.gemm, "launch gemm_f16_nt_tc",
            (N + 63u) / 64u, (M + 63u) / 64u, 128u, stream, err,
            A, B, C, M, N, K, add_c);
    }

    bool launch_plan(
        CudaScratchSlot &       s,
        const VarlenBatchPlan & plan,
        CUstream                stream,
        std::string &           err) const {
        const uint32_t T0      = static_cast<uint32_t>(plan.flat_tokens.size());
        const int32_t swa_half = static_cast<int32_t>(hp_.swa_window / 2);

        if (!launch_kernel(
                *api_, kernels_.embd_ln, "launch fused_embd_layernorm",
                (T0 + 3u) / 4u, 1u, 128u, stream, err,
                tok_embd_buf_.ptr(), s.d_token_ids, tok_norm_buf_.ptr(), s.x, T0, hp_.norm_eps, tok_embd_dtype_)) {
            return false;
        }

        CUdeviceptr x_cur           = s.x;
        CUdeviceptr x_nxt           = s.x_alt;
        const CUdeviceptr qkv_buf   = s.ffn_up; // Non-overlapping with FFN stage
        const StagePlan * stages[4] = {&plan.full, &plan.l9, &plan.l10, &plan.l11};

        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lw   = layers_[l];
            const bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int st_idx        = 0;
            if (l == hp_.n_layers - 3) st_idx = 1;
            else if (l == hp_.n_layers - 2) st_idx = 2;
            else if (l == hp_.n_layers - 1) st_idx = 3;

            const StagePlan & st = *stages[st_idx];
            const uint32_t T_kv  = static_cast<uint32_t>(st.total_kv);
            const uint32_t T_q   = static_cast<uint32_t>(st.total_q);

            CUdeviceptr attn_in = x_cur;
            if (l > 0) {
                if (!launch_layernorm(x_cur, lw.attn_norm.ptr(), s.norm_buf, T_kv, stream, err)) return false;
                attn_in = s.norm_buf;
            }
            if (!launch_gemm(attn_in, T_kv, 384u, lw.wqkv.ptr(), 1152u, qkv_buf, 0, stream, err)) return false;

            const float freq_base = is_swa ? hp_.rope_freq_base_swa : hp_.rope_freq_base;
            if (!launch_kernel(
                    *api_, kernels_.rope, "launch varlen_rope_split",
                    (T_kv + 3u) / 4u, 12u, 64u, stream, err,
                    qkv_buf, s.d_kv_local_pos[st_idx], s.d_kv_to_q[st_idx], s.Q, s.K, s.V, T_kv, freq_base)) {
                return false;
            }

            if (!launch_kernel(
                    *api_, kernels_.attn, "launch tiled_fa_hd32",
                    static_cast<unsigned int>(st.n_tiles), 12u, 128u, stream, err,
                    s.Q, s.K, s.V, s.d_tile_info[st_idx], s.d_cu_kv[st_idx], s.attn_out, is_swa ? swa_half : 0)) {
                return false;
            }

            if (T_q < T_kv) {
                if (!launch_kernel(
                        *api_, kernels_.gather, "launch gather_rows_f16_384",
                        (T_q * 96u + 255u) / 256u, 1u, 256u, stream, err,
                        x_cur, s.d_keep_indices[st_idx], x_nxt, T_q)) {
                    return false;
                }
                std::swap(x_cur, x_nxt);
            }

            if (!launch_gemm(s.attn_out, T_q, 384u, lw.wo.ptr(), 384u, x_cur, 1, stream, err) ||
                !launch_layernorm(x_cur, lw.ffn_norm.ptr(), s.norm_buf, T_q, stream, err) ||
                !launch_gemm(s.norm_buf, T_q, 384u, lw.ffn_up.ptr(), 3072u, s.ffn_up, 0, stream, err)) {
                return false;
            }

            if (!launch_kernel(
                    *api_, kernels_.swiglu, "launch fused_swiglu_f16_1536",
                    (T_q * 384u + 255u) / 256u, 1u, 256u, stream, err,
                    s.ffn_up, s.ffn_act, T_q)) {
                return false;
            }

            if (!launch_gemm(s.ffn_act, T_q, 1536u, lw.ffn_down.ptr(), 384u, x_cur, 1, stream, err)) return false;
        }

        const uint32_t n_docs = static_cast<uint32_t>(plan.doc_indices.size());
        return launch_kernel(
            *api_, kernels_.final_norm, "launch cls_final_norm_l2",
            (n_docs + 3u) / 4u, 1u, 128u, stream, err,
            x_cur, out_norm_buf_.ptr(), s.out_f32.ptr(), n_docs, hp_.norm_eps);
    }

    const GgufModel &             model_;
    ModernBertHParams             hp_;
    Backend *                     cpu_short_query_ = nullptr;
    const CudaDriverApi *         api_             = nullptr;
    std::mutex                    mu_;

    CUcontext                     ctx_             = nullptr;
    CUstream                      streams_[2]      = {nullptr, nullptr};
    CudaKernels                   kernels_;

    uint32_t                      tok_embd_dtype_  = 2;
    DeviceBuffer                  tok_embd_buf_;
    DeviceBuffer                  tok_norm_buf_;
    DeviceBuffer                  out_norm_buf_;
    std::vector<CudaLayerWeights> layers_;
    CudaScratchSlot               slots_[2];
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
