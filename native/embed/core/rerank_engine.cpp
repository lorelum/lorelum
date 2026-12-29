#include "../include/lore_embed.h"
#include "backend.h"
#include "gguf.h"
#include "spm_tokenizer.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

struct lore_rerank_engine {
    lore_embed::GgufModel                      model;
    lore_embed::SpmTokenizer                   tokenizer;
    std::unique_ptr<lore_embed::RerankBackend> active_backend;
    uint32_t                                   max_context = 512;
};

namespace {

void copy_err(const std::string & msg, char * buf, size_t buf_size) {
    if (!buf || buf_size == 0) return;
    size_t n = std::min(msg.size(), buf_size - 1);
    std::memcpy(buf, msg.data(), n);
    buf[n] = '\0';
}

lore_embed_device resolve_requested_device(lore_embed_device opt) {
    if (opt != LORE_EMBED_DEVICE_AUTO) return opt;
    const char * env = std::getenv("LORE_EMBED_DEVICE");
    if (env != nullptr) {
        if (std::strcmp(env, "cpu") == 0) return LORE_EMBED_DEVICE_CPU;
        if (std::strcmp(env, "metal") == 0) return LORE_EMBED_DEVICE_METAL;
    }
    return LORE_EMBED_DEVICE_AUTO;
}

} // namespace

extern "C" {

lore_embed_status lore_rerank_open(
    const lore_embed_options * options,
    lore_rerank_engine **      out_engine,
    char *                     err_buf,
    size_t                     err_buf_size) {
    if (!options || !options->model_path || !out_engine) {
        copy_err("invalid arguments", err_buf, err_buf_size);
        return LORE_EMBED_ERR_INVALID_ARG;
    }
    *out_engine = nullptr;

    auto eng = std::make_unique<lore_rerank_engine>();
    std::string err;
    if (!eng->model.load(options->model_path, err)) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_MODEL_FORMAT;
    }
    if (eng->model.arch() != lore_embed::ModelArch::BERT_RERANKER) {
        copy_err("expected BERT/XLM-RoBERTa reranker model", err_buf, err_buf_size);
        return LORE_EMBED_ERR_MODEL_FORMAT;
    }
    if (!eng->tokenizer.init(eng->model, err)) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_MODEL_FORMAT;
    }

    const uint32_t model_ctx = eng->model.hparams().context_length;
    const uint32_t default_ctx = std::min<uint32_t>(model_ctx > 0 ? model_ctx : 512u, 512u);
    if (options->max_context > 0 && static_cast<uint32_t>(options->max_context) <= model_ctx) {
        eng->max_context = static_cast<uint32_t>(options->max_context);
    } else {
        eng->max_context = default_ctx;
    }

    lore_embed_device req = resolve_requested_device(options->device);
#if defined(__APPLE__)
    if (req == LORE_EMBED_DEVICE_METAL) {
        // Explicit Metal reranker backend is not yet wired; fall back only in AUTO mode.
        copy_err("Metal backend is not yet enabled for reranker", err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
    eng->active_backend = lore_embed::create_rerank_cpu_accelerate_backend(eng->model, options->threads, err);
    if (!eng->active_backend) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
#elif defined(__x86_64__) || defined(_M_X64)
    if (req == LORE_EMBED_DEVICE_METAL) {
        copy_err("Metal backend is unavailable on this platform", err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
    eng->active_backend = lore_embed::create_rerank_cpu_x64_backend(eng->model, options->threads, err);
    if (!eng->active_backend) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
#else
    (void)req;
    copy_err("unsupported CPU architecture for lore-rerank", err_buf, err_buf_size);
    return LORE_EMBED_ERR_BACKEND;
#endif

    *out_engine = eng.release();
    return LORE_EMBED_OK;
}

void lore_rerank_close(lore_rerank_engine * engine) {
    delete engine;
}

lore_embed_device lore_rerank_active_device(const lore_rerank_engine * engine) {
    return (engine && engine->active_backend) ? engine->active_backend->device_type() : LORE_EMBED_DEVICE_CPU;
}

const char * lore_rerank_active_device_name(const lore_rerank_engine * engine) {
    return (engine && engine->active_backend) ? engine->active_backend->device_name() : "cpu";
}

uint32_t lore_rerank_max_context(const lore_rerank_engine * engine) {
    return engine ? engine->max_context : 0u;
}

lore_embed_status lore_rerank_score_batch(
    lore_rerank_engine *  engine,
    const char *          query,
    size_t                query_length,
    const char * const *  docs,
    const size_t *        doc_lengths,
    size_t                count,
    float *               out_scores,
    char *                err_buf,
    size_t                err_buf_size) {
    if (!engine || !engine->active_backend || !query || !docs || !doc_lengths || !out_scores || count == 0) {
        copy_err("invalid rerank batch arguments", err_buf, err_buf_size);
        return LORE_EMBED_ERR_INVALID_ARG;
    }

    std::string_view qsv(query, query_length);
    std::vector<std::vector<int32_t>> pairs(count);
    for (size_t i = 0; i < count; ++i) {
        if (!docs[i] && doc_lengths[i] > 0) {
            copy_err("null document pointer in rerank batch", err_buf, err_buf_size);
            return LORE_EMBED_ERR_INVALID_ARG;
        }
        std::string_view dsv(docs[i] ? docs[i] : "", doc_lengths[i]);
        engine->tokenizer.encode_pair(qsv, dsv, engine->max_context, pairs[i]);
        if (pairs[i].empty()) {
            copy_err("empty tokenized rerank pair", err_buf, err_buf_size);
            return LORE_EMBED_ERR_TOKENIZE;
        }
    }

    std::string err;
    if (!engine->active_backend->score_batch(pairs, out_scores, err)) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
    return LORE_EMBED_OK;
}

lore_embed_status lore_rerank_tokenize_pair(
    const lore_rerank_engine * engine,
    const char *               query,
    size_t                     query_length,
    const char *               doc,
    size_t                     doc_length,
    int32_t *                  out_tokens,
    size_t                     out_capacity,
    size_t *                   out_count) {
    if (!engine || !query || !doc || !out_count) return LORE_EMBED_ERR_INVALID_ARG;
    std::vector<int32_t> toks;
    engine->tokenizer.encode_pair(
        std::string_view(query, query_length),
        std::string_view(doc, doc_length),
        engine->max_context,
        toks);
    *out_count = toks.size();
    if (out_tokens && out_capacity >= toks.size()) {
        std::memcpy(out_tokens, toks.data(), toks.size() * sizeof(int32_t));
    }
    return LORE_EMBED_OK;
}

} // extern "C"
