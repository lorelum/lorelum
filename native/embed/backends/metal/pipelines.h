#pragma once

#import <Foundation/Foundation.h>
#import <Metal/Metal.h>

#include "metal_kernels_embedded.h"

#include <string>

namespace lore_embed::metal {

struct MetalLayerWeights {
    id<MTLBuffer> attn_norm = nil;
    id<MTLBuffer> ffn_norm  = nil;
    id<MTLBuffer> wqkv      = nil;
    id<MTLBuffer> wo        = nil;
    id<MTLBuffer> ffn_up    = nil;
    id<MTLBuffer> ffn_down  = nil;
};

// Loads the embedded precompiled .metallib (or compiles embedded MSL source with OS shader caching)
// and builds all compute pipeline states required by ModernBERT inference.
struct MetalPipelines {
    id<MTLLibrary>              library    = nil;
    id<MTLComputePipelineState> embd_ln    = nil;
    id<MTLComputePipelineState> ln         = nil;
    id<MTLComputePipelineState> gather     = nil;
    id<MTLComputePipelineState> rope       = nil;
    id<MTLComputePipelineState> attn       = nil;
    id<MTLComputePipelineState> swiglu     = nil;
    id<MTLComputePipelineState> final_norm = nil;

    bool init(id<MTLDevice> dev, std::string & err) {
        NSError * ns_err = nil;
#if LORE_METAL_HAS_METALLIB
        dispatch_data_t lib_data = dispatch_data_create(
            kMetalKernelsMetallib, kMetalKernelsMetallibLen,
            dispatch_get_main_queue(), DISPATCH_DATA_DESTRUCTOR_DEFAULT);
        library = [dev newLibraryWithData:lib_data error:&ns_err];
#else
        NSString * src = [[NSString alloc] initWithBytesNoCopy:(void *)kMetalKernelsSource
                                                        length:kMetalKernelsSourceLen
                                                      encoding:NSUTF8StringEncoding
                                                  freeWhenDone:NO];
        MTLCompileOptions * copts = [[MTLCompileOptions alloc] init];
        copts.languageVersion = MTLLanguageVersion3_0;
        copts.fastMathEnabled = YES;
        library = [dev newLibraryWithSource:src options:copts error:&ns_err];
#endif
        if (!library) {
            err = ns_err ? std::string([[ns_err localizedDescription] UTF8String])
                         : "failed to load Metal shader library";
            return false;
        }

        auto make_pso = [&](NSString * name) -> id<MTLComputePipelineState> {
            id<MTLFunction> fn = [library newFunctionWithName:name];
            if (!fn) return nil;
            NSError * perr = nil;
            id<MTLComputePipelineState> pso = [dev newComputePipelineStateWithFunction:fn error:&perr];
            if (!pso && perr) err = [[perr localizedDescription] UTF8String];
            return pso;
        };

        embd_ln    = make_pso(@"fused_embd_layernorm");
        ln         = make_pso(@"layernorm_f16_384");
        gather     = make_pso(@"gather_rows_f16_384");
        rope       = make_pso(@"varlen_rope_split");
        attn       = make_pso(@"tiled_fa_hd32");
        swiglu     = make_pso(@"fused_swiglu_f16_1536");
        final_norm = make_pso(@"cls_final_norm_l2");
        if (!embd_ln || !ln || !gather || !rope || !attn || !swiglu || !final_norm) {
            if (err.empty()) err = "failed to build Metal compute pipelines";
            return false;
        }
        return true;
    }
};

} // namespace lore_embed::metal
