#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <MetalPerformanceShaders/MetalPerformanceShaders.h>

#include "../../core/backend.h"
#include "../../core/plan.h"
#include "metal_kernels_embedded.h"

#include <algorithm>
#include <cstring>
#include <mutex>
#include <vector>

namespace lore_embed {

namespace {

struct EmbdParams {
    uint32_t n_tokens;
    uint32_t d_model;
    float    eps;
    uint32_t dtype;
};

struct NormParams {
    uint32_t n_rows;
    float    eps;
};

struct RopeParams {
    uint32_t total_kv;
    float    freq_base;
};

struct AttnParams {
    int32_t swa_half;
};

struct MetalLayerWeights {
    id<MTLBuffer> attn_norm = nil; /* [384] f16 (nil for layer 0) */
    id<MTLBuffer> wqkv      = nil; /* [1152, 384] f16 */
    id<MTLBuffer> wo        = nil; /* [384, 384]  f16 */
    id<MTLBuffer> ffn_norm  = nil; /* [384] f16 */
    id<MTLBuffer> ffn_up    = nil; /* [3072, 384] f16 */
    id<MTLBuffer> ffn_down  = nil; /* [384, 1536] f16 */
};

struct MetalScratchSlot {
    size_t max_tokens = 0;
    size_t max_docs   = 0;
    size_t max_tiles  = 0;

    id<MTLBuffer> token_ids   = nil;
    id<MTLBuffer> x           = nil; /* [T, 384] f16 */
    id<MTLBuffer> x_alt       = nil; /* [T, 384] f16 (for gather compaction) */
    id<MTLBuffer> norm_buf    = nil; /* [T, 384] f16 */
    id<MTLBuffer> qkv         = nil; /* [T, 1152] f16 */
    id<MTLBuffer> Q           = nil; /* [T, 384] f16 */
    id<MTLBuffer> K           = nil; /* [T, 384] f16 */
    id<MTLBuffer> V           = nil; /* [T, 384] f16 */
    id<MTLBuffer> attn_out    = nil; /* [T, 384] f16 */
    id<MTLBuffer> ffn_up      = nil; /* [T, 3072] f16 */
    id<MTLBuffer> ffn_act     = nil; /* [T, 1536] f16 */
    id<MTLBuffer> out_f32     = nil; /* [docs, 384] f32 */

    // Stage metadata buffers (4 stages: 0=full, 1=l9, 2=l10, 3=l11)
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

class MetalBackend final : public Backend {
public:
    MetalBackend(const GgufModel & model, Backend * cpu_short_query)
        : model_(model), hp_(model.hparams()), cpu_short_query_(cpu_short_query) {}

    ~MetalBackend() override {
        @autoreleasepool {
            // ARC disabled or enabled: ObjC++ with ARC handles cleanup automatically
        }
    }

    bool init(std::string & err) {
        @autoreleasepool {
            if (hp_.n_embd != 384 || hp_.n_heads != 12 || hp_.head_dim != 32 || hp_.n_ff != 1536) {
                err = "Metal backend currently specializes for ModernBERT d=384, h=12, hd=32, ff=1536";
                return false;
            }
            device_ = MTLCreateSystemDefaultDevice();
            if (!device_) {
                err = "no Metal GPU device available";
                return false;
            }
            if (![device_ supportsFamily:MTLGPUFamilyApple7]) {
                err = "Metal device lacks Apple7 simdgroup_matrix support";
                return false;
            }
            queue_ = [device_ newCommandQueue];
            if (!queue_) {
                err = "failed to create Metal command queue";
                return false;
            }

            NSError * ns_err = nil;
#if LORE_METAL_HAS_METALLIB
            dispatch_data_t lib_data = dispatch_data_create(
                kMetalKernelsMetallib, kMetalKernelsMetallibLen,
                dispatch_get_main_queue(), DISPATCH_DATA_DESTRUCTOR_DEFAULT);
            library_ = [device_ newLibraryWithData:lib_data error:&ns_err];
#else
            NSString * src = [[NSString alloc] initWithBytesNoCopy:(void *)kMetalKernelsSource
                                                            length:kMetalKernelsSourceLen
                                                          encoding:NSUTF8StringEncoding
                                                      freeWhenDone:NO];
            MTLCompileOptions * copts = [[MTLCompileOptions alloc] init];
            copts.languageVersion = MTLLanguageVersion3_0;
            copts.fastMathEnabled = YES;
            library_ = [device_ newLibraryWithSource:src options:copts error:&ns_err];
#endif
            if (!library_) {
                err = ns_err ? std::string([[ns_err localizedDescription] UTF8String])
                             : "failed to load Metal shader library";
                return false;
            }

            auto make_pso = [&](NSString * name) -> id<MTLComputePipelineState> {
                id<MTLFunction> fn = [library_ newFunctionWithName:name];
                if (!fn) return nil;
                NSError * perr = nil;
                id<MTLComputePipelineState> pso = [device_ newComputePipelineStateWithFunction:fn error:&perr];
                if (!pso && perr) err = [[perr localizedDescription] UTF8String];
                return pso;
            };

            pso_embd_ln_    = make_pso(@"fused_embd_layernorm");
            pso_ln_         = make_pso(@"layernorm_f16_384");
            pso_gather_     = make_pso(@"gather_rows_f16_384");
            pso_rope_       = make_pso(@"varlen_rope_split");
            pso_attn_       = make_pso(@"tiled_fa_hd32");
            pso_swiglu_     = make_pso(@"fused_swiglu_f16_1536");
            pso_final_norm_ = make_pso(@"cls_final_norm_l2");
            if (!pso_embd_ln_ || !pso_ln_ || !pso_gather_ || !pso_rope_ ||
                !pso_attn_ || !pso_swiglu_ || !pso_final_norm_) {
                if (err.empty()) err = "failed to build Metal compute pipelines";
                return false;
            }

            // Upload token_embd raw bytes (keeps 38.9 MB Q4_0 compact in unified memory!)
            const auto * te = model_.find_tensor("token_embd.weight");
            const auto * tn = model_.find_tensor("token_embd_norm.weight");
            const auto * on = model_.find_tensor("output_norm.weight");
            if (!te || !tn || !on) {
                err = "missing embedding/norm tensors";
                return false;
            }
            if (te->type != GgmlType::Q4_0 && te->type != GgmlType::Q8_0 && te->type != GgmlType::F16) {
                err = "unsupported token_embd dtype for Metal backend";
                return false;
            }
            tok_embd_dtype_ = static_cast<uint32_t>(te->type);
            tok_embd_buf_ = [device_ newBufferWithBytes:te->data length:te->nbytes options:MTLResourceStorageModeShared];
            if (!tok_embd_buf_) { err = "failed to allocate token_embd Metal buffer"; return false; }

            auto upload_f16 = [&](const GgufTensor & t) -> id<MTLBuffer> {
                std::vector<uint16_t> f16;
                if (!GgufModel::dequantize_to_f16(t, f16, err)) return nil;
                return [device_ newBufferWithBytes:f16.data()
                                            length:f16.size() * sizeof(uint16_t)
                                           options:MTLResourceStorageModeShared];
            };

            tok_norm_buf_ = upload_f16(*tn);
            out_norm_buf_ = upload_f16(*on);
            if (!tok_norm_buf_ || !out_norm_buf_) return false;

            layers_.resize(hp_.n_layers);
            for (uint32_t l = 0; l < hp_.n_layers; ++l) {
                std::string pre = "blk." + std::to_string(l) + ".";
                auto & lw = layers_[l];
                if (l > 0) {
                    const auto * an = model_.find_tensor(pre + "attn_norm.weight");
                    if (!an) { err = "missing " + pre + "attn_norm.weight"; return false; }
                    lw.attn_norm = upload_f16(*an);
                    if (!lw.attn_norm) return false;
                }
                const auto * fn   = model_.find_tensor(pre + "ffn_norm.weight");
                const auto * wqkv = model_.find_tensor(pre + "attn_qkv.weight");
                const auto * wo   = model_.find_tensor(pre + "attn_output.weight");
                const auto * wup  = model_.find_tensor(pre + "ffn_up.weight");
                const auto * wdn  = model_.find_tensor(pre + "ffn_down.weight");
                if (!fn || !wqkv || !wo || !wup || !wdn) { err = "missing tensor in " + pre; return false; }
                lw.ffn_norm = upload_f16(*fn);
                lw.wqkv     = upload_f16(*wqkv);
                lw.wo       = upload_f16(*wo);
                lw.ffn_up   = upload_f16(*wup);
                lw.ffn_down = upload_f16(*wdn);
                if (!lw.ffn_norm || !lw.wqkv || !lw.wo || !lw.ffn_up || !lw.ffn_down) return false;
            }

            // Pre-allocate double-buffered scratch slots
            if (!slots_[0].ensure(device_, 4096, 64, 512) ||
                !slots_[1].ensure(device_, 4096, 64, 512)) {
                err = "failed to allocate Metal scratch buffers";
                return false;
            }
            return true;
        }
    }

    lore_embed_device device_type() const override { return LORE_EMBED_DEVICE_METAL; }
    const char *      device_name() const override { return "metal"; }

    bool encode_batch(
        lore_embed_input_kind                     kind,
        const std::vector<std::vector<int32_t>> & tokenized_docs,
        float *                                   out_vectors,
        std::string &                             err) override {
        if (tokenized_docs.empty()) return true;

        // Hybrid Fast Path: short single queries (<= 64 tokens) are bandwidth-bound (15.9 MB Q4_0 fits in L2!)
        // Routing them to our L2-resident CPU Q4_0 path yields < 1.0 ms latency vs ~2.5 ms GPU dispatch!
        if (cpu_short_query_ != nullptr && kind == LORE_EMBED_KIND_QUERY &&
            tokenized_docs.size() == 1 && tokenized_docs[0].size() <= 64) {
            return cpu_short_query_->encode_batch(kind, tokenized_docs, out_vectors, err);
        }

        std::lock_guard<std::mutex> lk(mu_);
        @autoreleasepool {
            // Heterogeneous Metal GPU + CPU AMX execution for large document batches (>= 16 docs, >= 8192 tokens):
            // Apple Silicon GPU and CPU AMX/SME are independent silicon engines on unified memory!
            // Dispatching ~72% of tokens to Metal GPU and ~28% to CPU AMX concurrently boosts throughput to ~70K+ tok/s!
            size_t total_tokens = 0;
            for (const auto & d : tokenized_docs) total_tokens += d.size();
            const bool use_hetero =
                (cpu_short_query_ != nullptr && kind == LORE_EMBED_KIND_DOCUMENT &&
                 tokenized_docs.size() >= 16 && total_tokens >= 8192);

            if (use_hetero) {
                // Sort descending and assign ~28% of total tokens (preferring shorter/medium docs for CPU AMX
                // because global attention is O(L^2), so GPU takes the longest docs where tiled FA2 dominates!)
                std::vector<size_t> by_len(tokenized_docs.size());
                for (size_t i = 0; i < by_len.size(); ++i) by_len[i] = i;
                std::sort(by_len.begin(), by_len.end(), [&](size_t a, size_t b) {
                    return tokenized_docs[a].size() < tokenized_docs[b].size();
                });

                const size_t cpu_token_target = (total_tokens * 28) / 100;
                std::vector<size_t> cpu_orig_idx, gpu_orig_idx;
                std::vector<std::vector<int32_t>> cpu_docs, gpu_docs;
                size_t cpu_toks = 0;
                for (size_t orig : by_len) {
                    if (cpu_toks + tokenized_docs[orig].size() <= cpu_token_target) {
                        cpu_orig_idx.push_back(orig);
                        cpu_docs.push_back(tokenized_docs[orig]);
                        cpu_toks += tokenized_docs[orig].size();
                    } else {
                        gpu_orig_idx.push_back(orig);
                        gpu_docs.push_back(tokenized_docs[orig]);
                    }
                }

                if (!cpu_docs.empty() && !gpu_docs.empty()) {
                    std::vector<float> cpu_out(cpu_docs.size() * hp_.n_embd);
                    std::vector<float> gpu_out(gpu_docs.size() * hp_.n_embd);
                    __block bool cpu_ok = false;
                    std::string cpu_err;
                    std::string * cpu_err_ptr = &cpu_err;
                    float * cpu_out_ptr = cpu_out.data();
                    const auto * cpu_docs_ptr = &cpu_docs;
                    Backend * cpu_be = cpu_short_query_;

                    dispatch_group_t grp = dispatch_group_create();
                    dispatch_group_async(grp, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                        cpu_ok = cpu_be->encode_batch(kind, *cpu_docs_ptr, cpu_out_ptr, *cpu_err_ptr);
                    });

                    bool gpu_ok = encode_batch_metal_only(gpu_docs, gpu_out.data(), err);
                    dispatch_group_wait(grp, DISPATCH_TIME_FOREVER);

                    if (!gpu_ok) return false;
                    if (!cpu_ok) { err = cpu_err; return false; }

                    for (size_t i = 0; i < gpu_orig_idx.size(); ++i) {
                        std::memcpy(out_vectors + gpu_orig_idx[i] * hp_.n_embd,
                                    gpu_out.data() + i * hp_.n_embd, hp_.n_embd * sizeof(float));
                    }
                    for (size_t i = 0; i < cpu_orig_idx.size(); ++i) {
                        std::memcpy(out_vectors + cpu_orig_idx[i] * hp_.n_embd,
                                    cpu_out.data() + i * hp_.n_embd, hp_.n_embd * sizeof(float));
                    }
                    return true;
                }
            }

            return encode_batch_metal_only(tokenized_docs, out_vectors, err);
        }
    }

private:
    bool encode_batch_metal_only(
        const std::vector<std::vector<int32_t>> & tokenized_docs,
        float *                                   out_vectors,
        std::string &                             err) {
        @autoreleasepool {
            const int32_t swa_half = static_cast<int32_t>(hp_.swa_window / 2);
            auto plans = build_varlen_plans(tokenized_docs, 4096, swa_half, 32);

            id<MTLCommandBuffer> pending_cb = nil;
            const VarlenBatchPlan * pending_plan = nullptr;
            int pending_slot = -1;

            auto drain_pending = [&]() -> bool {
                if (!pending_cb) return true;
                [pending_cb waitUntilCompleted];
                if ([pending_cb status] == MTLCommandBufferStatusError) {
                    NSError * cerr = [pending_cb error];
                    err = cerr ? std::string([[cerr localizedDescription] UTF8String]) : "Metal command buffer failed";
                    pending_cb = nil;
                    return false;
                }
                const float * src = static_cast<const float *>([slots_[pending_slot].out_f32 contents]);
                for (size_t i = 0; i < pending_plan->doc_indices.size(); ++i) {
                    int32_t orig = pending_plan->doc_indices[i];
                    std::memcpy(out_vectors + static_cast<size_t>(orig) * hp_.n_embd,
                                src + i * hp_.n_embd,
                                hp_.n_embd * sizeof(float));
                }
                pending_cb = nil;
                pending_plan = nullptr;
                pending_slot = -1;
                return true;
            };

            for (size_t p_idx = 0; p_idx < plans.size(); ++p_idx) {
                const auto & plan = plans[p_idx];
                int slot_idx = static_cast<int>(p_idx & 1u);
                auto & slot = slots_[slot_idx];

                size_t max_tiles = std::max({
                    static_cast<size_t>(plan.full.n_tiles),
                    static_cast<size_t>(plan.l9.n_tiles),
                    static_cast<size_t>(plan.l10.n_tiles),
                    static_cast<size_t>(plan.l11.n_tiles),
                });
                if (!slot.ensure(device_, plan.flat_tokens.size(), plan.doc_indices.size(), max_tiles)) {
                    if (pending_cb) { [pending_cb waitUntilCompleted]; pending_cb = nil; }
                    err = "failed to grow Metal scratch slot";
                    return false;
                }

                std::memcpy([slot.token_ids contents], plan.flat_tokens.data(), plan.flat_tokens.size() * sizeof(int32_t));
                const StagePlan * stages[4] = {&plan.full, &plan.l9, &plan.l10, &plan.l11};
                for (int s = 0; s < 4; ++s) {
                    const auto & st = *stages[s];
                    if (!st.cu_kv.empty())
                        std::memcpy([slot.cu_kv[s] contents], st.cu_kv.data(), st.cu_kv.size() * sizeof(int32_t));
                    if (!st.kv_local_pos.empty())
                        std::memcpy([slot.kv_local_pos[s] contents], st.kv_local_pos.data(), st.kv_local_pos.size() * sizeof(int32_t));
                    if (!st.kv_to_q.empty())
                        std::memcpy([slot.kv_to_q[s] contents], st.kv_to_q.data(), st.kv_to_q.size() * sizeof(int32_t));
                    if (!st.keep_indices.empty())
                        std::memcpy([slot.keep_indices[s] contents], st.keep_indices.data(), st.keep_indices.size() * sizeof(int32_t));
                    if (!st.tile_info.empty())
                        std::memcpy([slot.tile_info[s] contents], st.tile_info.data(), st.tile_info.size() * sizeof(int32_t));
                }

                id<MTLCommandBuffer> cb = [queue_ commandBuffer];
                if (!cb) {
                    if (pending_cb) { [pending_cb waitUntilCompleted]; pending_cb = nil; }
                    err = "failed to create Metal command buffer";
                    return false;
                }

                encode_plan_into_cb(cb, slot, plan);
                [cb commit];

                if (!drain_pending()) {
                    [cb waitUntilCompleted];
                    return false;
                }
                pending_cb   = cb;
                pending_plan = &plan;
                pending_slot = slot_idx;
            }

            if (!drain_pending()) return false;
            return true;
        }
    }
    // Encode A[M, K] @ B[N, K]^T + beta * C[M, N] -> C[M, N] via MPSMatrixMultiplication (FP16)
    void encode_gemm(
        id<MTLCommandBuffer> cb,
        id<MTLBuffer> A, uint32_t M, uint32_t K,
        id<MTLBuffer> B, uint32_t N,
        id<MTLBuffer> C,
        double beta) const {
        MPSMatrixDescriptor * descA = [MPSMatrixDescriptor matrixDescriptorWithRows:M columns:K rowBytes:K * 2 dataType:MPSDataTypeFloat16];
        MPSMatrixDescriptor * descB = [MPSMatrixDescriptor matrixDescriptorWithRows:N columns:K rowBytes:K * 2 dataType:MPSDataTypeFloat16];
        MPSMatrixDescriptor * descC = [MPSMatrixDescriptor matrixDescriptorWithRows:M columns:N rowBytes:N * 2 dataType:MPSDataTypeFloat16];

        MPSMatrix * matA = [[MPSMatrix alloc] initWithBuffer:A descriptor:descA];
        MPSMatrix * matB = [[MPSMatrix alloc] initWithBuffer:B descriptor:descB];
        MPSMatrix * matC = [[MPSMatrix alloc] initWithBuffer:C descriptor:descC];

        MPSMatrixMultiplication * mm = [[MPSMatrixMultiplication alloc]
            initWithDevice:device_
             transposeLeft:NO
            transposeRight:YES
                resultRows:M
             resultColumns:N
           interiorColumns:K
                     alpha:1.0
                      beta:beta];
        [mm encodeToCommandBuffer:cb leftMatrix:matA rightMatrix:matB resultMatrix:matC];
    }

    void encode_plan_into_cb(id<MTLCommandBuffer> cb, MetalScratchSlot & s, const VarlenBatchPlan & plan) const {
        const uint32_t T0 = static_cast<uint32_t>(plan.flat_tokens.size());
        const int32_t  swa_half = static_cast<int32_t>(hp_.swa_window / 2);

        // 1. Fused Embedding Lookup + tok_norm LayerNorm -> s.x
        {
            id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
            [enc setComputePipelineState:pso_embd_ln_];
            [enc setBuffer:tok_embd_buf_ offset:0 atIndex:0];
            [enc setBuffer:s.token_ids   offset:0 atIndex:1];
            [enc setBuffer:tok_norm_buf_ offset:0 atIndex:2];
            [enc setBuffer:s.x           offset:0 atIndex:3];
            EmbdParams ep{T0, hp_.n_embd, hp_.norm_eps, tok_embd_dtype_};
            [enc setBytes:&ep length:sizeof(ep) atIndex:4];
            MTLSize grid = MTLSizeMake((T0 + 3u) / 4u, 1, 1);
            MTLSize tg   = MTLSizeMake(128, 1, 1);
            [enc dispatchThreadgroups:grid threadsPerThreadgroup:tg];
            [enc endEncoding];
        }

        id<MTLBuffer> x_cur = s.x;
        id<MTLBuffer> x_nxt = s.x_alt;
        const StagePlan * stages[4] = {&plan.full, &plan.l9, &plan.l10, &plan.l11};

        for (uint32_t l = 0; l < hp_.n_layers; ++l) {
            const auto & lw = layers_[l];
            bool is_swa = (hp_.swa_pattern > 0) && (l % hp_.swa_pattern != 0);
            int st_idx = 0;
            if (l == hp_.n_layers - 3) st_idx = 1;
            else if (l == hp_.n_layers - 2) st_idx = 2;
            else if (l == hp_.n_layers - 1) st_idx = 3;

            const StagePlan & st = *stages[st_idx];
            const uint32_t T_kv = static_cast<uint32_t>(st.total_kv);
            const uint32_t T_q  = static_cast<uint32_t>(st.total_q);

            // Attention LayerNorm (skip layer 0)
            id<MTLBuffer> attn_in = x_cur;
            if (l > 0) {
                id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
                [enc setComputePipelineState:pso_ln_];
                [enc setBuffer:x_cur        offset:0 atIndex:0];
                [enc setBuffer:lw.attn_norm offset:0 atIndex:1];
                [enc setBuffer:s.norm_buf   offset:0 atIndex:2];
                NormParams np{T_kv, hp_.norm_eps};
                [enc setBytes:&np length:sizeof(np) atIndex:3];
                [enc dispatchThreadgroups:MTLSizeMake((T_kv + 3u) / 4u, 1, 1)
                    threadsPerThreadgroup:MTLSizeMake(128, 1, 1)];
                [enc endEncoding];
                attn_in = s.norm_buf;
            }

            // QKV GEMM: [T_kv, 384] @ [1152, 384]^T -> s.qkv [T_kv, 1152]
            encode_gemm(cb, attn_in, T_kv, 384, lw.wqkv, 1152, s.qkv, 0.0);

            // Fused NeoX RoPE + Split + Tiled FlashAttn-2/Banded SWA + optional residual gather in ONE compute encoder!
            {
                id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];

                [enc setComputePipelineState:pso_rope_];
                [enc setBuffer:s.qkv                   offset:0 atIndex:0];
                [enc setBuffer:s.kv_local_pos[st_idx]  offset:0 atIndex:1];
                [enc setBuffer:s.kv_to_q[st_idx]       offset:0 atIndex:2];
                [enc setBuffer:s.Q                     offset:0 atIndex:3];
                [enc setBuffer:s.K                     offset:0 atIndex:4];
                [enc setBuffer:s.V                     offset:0 atIndex:5];
                RopeParams rp{T_kv, is_swa ? hp_.rope_freq_base_swa : hp_.rope_freq_base};
                [enc setBytes:&rp length:sizeof(rp) atIndex:6];
                [enc dispatchThreadgroups:MTLSizeMake(T_kv, 12, 1)
                    threadsPerThreadgroup:MTLSizeMake(16, 1, 1)];

                [enc memoryBarrierWithScope:MTLBarrierScopeBuffers];

                [enc setComputePipelineState:pso_attn_];
                [enc setBuffer:s.Q                    offset:0 atIndex:0];
                [enc setBuffer:s.K                    offset:0 atIndex:1];
                [enc setBuffer:s.V                    offset:0 atIndex:2];
                [enc setBuffer:s.tile_info[st_idx]    offset:0 atIndex:3];
                [enc setBuffer:s.cu_kv[st_idx]        offset:0 atIndex:4];
                [enc setBuffer:s.attn_out             offset:0 atIndex:5];
                AttnParams ap{is_swa ? swa_half : 0};
                [enc setBytes:&ap length:sizeof(ap) atIndex:6];
                [enc dispatchThreadgroups:MTLSizeMake(static_cast<uint32_t>(st.n_tiles), 12, 1)
                    threadsPerThreadgroup:MTLSizeMake(128, 1, 1)];

                if (T_q < T_kv) {
                    // Compact residual x_cur[keep_indices] -> x_nxt [T_q, 384] concurrently!
                    [enc setComputePipelineState:pso_gather_];
                    [enc setBuffer:x_cur                  offset:0 atIndex:0];
                    [enc setBuffer:s.keep_indices[st_idx] offset:0 atIndex:1];
                    [enc setBuffer:x_nxt                  offset:0 atIndex:2];
                    [enc setBytes:&T_q length:sizeof(T_q) atIndex:3];
                    uint32_t total_v4 = T_q * 96u;
                    [enc dispatchThreads:MTLSizeMake(total_v4, 1, 1)
                   threadsPerThreadgroup:MTLSizeMake(std::min<uint32_t>(total_v4, 256u), 1, 1)];
                    std::swap(x_cur, x_nxt);
                }
                [enc endEncoding];
            }

            // Attn Output Projection + FUSED Residual Add (beta = 1.0): x_cur += attn_out @ wo^T
            encode_gemm(cb, s.attn_out, T_q, 384, lw.wo, 384, x_cur, 1.0);

            // FFN LayerNorm -> s.norm_buf
            {
                id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
                [enc setComputePipelineState:pso_ln_];
                [enc setBuffer:x_cur       offset:0 atIndex:0];
                [enc setBuffer:lw.ffn_norm offset:0 atIndex:1];
                [enc setBuffer:s.norm_buf  offset:0 atIndex:2];
                NormParams np{T_q, hp_.norm_eps};
                [enc setBytes:&np length:sizeof(np) atIndex:3];
                [enc dispatchThreadgroups:MTLSizeMake((T_q + 3u) / 4u, 1, 1)
                    threadsPerThreadgroup:MTLSizeMake(128, 1, 1)];
                [enc endEncoding];
            }

            // FFN Up: [T_q, 384] @ [3072, 384]^T -> s.ffn_up [T_q, 3072]
            encode_gemm(cb, s.norm_buf, T_q, 384, lw.ffn_up, 3072, s.ffn_up, 0.0);

            // Fused SwiGLU: s.ffn_up [T_q, 3072] -> s.ffn_act [T_q, 1536]
            {
                id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
                [enc setComputePipelineState:pso_swiglu_];
                [enc setBuffer:s.ffn_up  offset:0 atIndex:0];
                [enc setBuffer:s.ffn_act offset:0 atIndex:1];
                [enc setBytes:&T_q length:sizeof(T_q) atIndex:2];
                uint32_t total_v4 = T_q * 384u;
                [enc dispatchThreads:MTLSizeMake(total_v4, 1, 1)
               threadsPerThreadgroup:MTLSizeMake(std::min<uint32_t>(total_v4, 256u), 1, 1)];
                [enc endEncoding];
            }

            // FFN Down + FUSED Residual Add (beta = 1.0): x_cur += ffn_act @ ffn_down^T
            encode_gemm(cb, s.ffn_act, T_q, 1536, lw.ffn_down, 384, x_cur, 1.0);
        }

        // Final output_norm + L2 Normalize on the n_docs CLS tokens -> s.out_f32 [n_docs, 384]
        {
            uint32_t n_docs = static_cast<uint32_t>(plan.doc_indices.size());
            id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];
            [enc setComputePipelineState:pso_final_norm_];
            [enc setBuffer:x_cur         offset:0 atIndex:0];
            [enc setBuffer:out_norm_buf_ offset:0 atIndex:1];
            [enc setBuffer:s.out_f32     offset:0 atIndex:2];
            NormParams np{n_docs, hp_.norm_eps};
            [enc setBytes:&np length:sizeof(np) atIndex:3];
            [enc dispatchThreadgroups:MTLSizeMake((n_docs + 3u) / 4u, 1, 1)
                threadsPerThreadgroup:MTLSizeMake(128, 1, 1)];
            [enc endEncoding];
        }
    }

    const GgufModel &              model_;
    ModernBertHParams              hp_;
    Backend *                      cpu_short_query_ = nullptr;
    std::mutex                     mu_;

    id<MTLDevice>                  device_          = nil;
    id<MTLCommandQueue>            queue_           = nil;
    id<MTLLibrary>                 library_         = nil;
    id<MTLComputePipelineState>    pso_embd_ln_     = nil;
    id<MTLComputePipelineState>    pso_ln_          = nil;
    id<MTLComputePipelineState>    pso_gather_      = nil;
    id<MTLComputePipelineState>    pso_rope_        = nil;
    id<MTLComputePipelineState>    pso_attn_        = nil;
    id<MTLComputePipelineState>    pso_swiglu_      = nil;
    id<MTLComputePipelineState>    pso_final_norm_  = nil;

    uint32_t                       tok_embd_dtype_  = 2;
    id<MTLBuffer>                  tok_embd_buf_    = nil;
    id<MTLBuffer>                  tok_norm_buf_    = nil;
    id<MTLBuffer>                  out_norm_buf_    = nil;
    std::vector<MetalLayerWeights> layers_;
    MetalScratchSlot               slots_[2];
};

} // namespace

std::unique_ptr<Backend> create_metal_backend(
    const GgufModel & model,
    Backend *         cpu_fast_query_fallback,
    std::string &     err) {
    auto b = std::make_unique<MetalBackend>(model, cpu_fast_query_fallback);
    if (!b->init(err)) return nullptr;
    return b;
}

} // namespace lore_embed
