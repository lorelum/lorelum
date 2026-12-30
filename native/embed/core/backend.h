#pragma once

#include "../include/lore_embed.h"
#include "gguf.h"

#include <memory>
#include <string>
#include <vector>

namespace lore_embed {

/* Coarse-grained execution backend boundary: each hardware backend owns its full fusion & memory layout. */
class Backend {
public:
    virtual ~Backend() = default;

    virtual lore_embed_device device_type() const = 0;
    virtual const char *      device_name() const = 0;

    /* Encode tokenized documents into L2-normalized float32 embeddings [docs.size() * n_embd]. */
    virtual bool encode_batch(
        lore_embed_input_kind                     kind,
        const std::vector<std::vector<int32_t>> & tokenized_docs,
        float *                                   out_vectors,
        std::string &                             err) = 0;
};

/* Cross-encoder sequence-classification reranking backend boundary. */
class RerankBackend {
public:
    virtual ~RerankBackend() = default;

    virtual lore_embed_device device_type() const = 0;
    virtual const char *      device_name() const = 0;

    /* Score tokenized (query, document) pairs into raw float32 relevance logits [pairs.size()]. */
    virtual bool score_batch(
        const std::vector<std::vector<int32_t>> & tokenized_pairs,
        float *                                   out_scores,
        std::string &                             err) = 0;
};

/* Platform backend factories */
#if defined(__APPLE__)
std::unique_ptr<Backend> create_cpu_accelerate_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err);

std::unique_ptr<Backend> create_metal_backend(
    const GgufModel & model,
    Backend *         cpu_fast_query_fallback,
    std::string &     err);

std::unique_ptr<RerankBackend> create_rerank_cpu_accelerate_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err);
#elif defined(__x86_64__) || defined(_M_X64)
std::unique_ptr<Backend> create_cpu_x64_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err);

std::unique_ptr<RerankBackend> create_rerank_cpu_x64_backend(
    const GgufModel & model,
    int32_t           threads,
    std::string &     err);
#endif

} // namespace lore_embed
