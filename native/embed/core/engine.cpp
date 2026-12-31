#include "../include/lore_embed.h"
#include "backend.h"
#include "gguf.h"
#include "tokenizer.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

struct lore_embed_engine {
    lore_embed::GgufModel                    model;
    lore_embed::BpeTokenizer                 tokenizer;
    std::unique_ptr<lore_embed::Backend>     cpu_backend;
    std::unique_ptr<lore_embed::Backend>     active_backend;
    uint32_t                                 max_context = 32768;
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
        if (std::strcmp(env, "cuda") == 0) return LORE_EMBED_DEVICE_CUDA;
    }
    return LORE_EMBED_DEVICE_AUTO;
}

} // namespace

extern "C" {

lore_embed_status lore_embed_open(
    const lore_embed_options * options,
    lore_embed_engine **       out_engine,
    char *                     err_buf,
    size_t                     err_buf_size) {
    if (!options || !options->model_path || !out_engine) {
        copy_err("invalid arguments", err_buf, err_buf_size);
        return LORE_EMBED_ERR_INVALID_ARG;
    }
    *out_engine = nullptr;

    auto eng = std::make_unique<lore_embed_engine>();
    std::string err;
    if (!eng->model.load(options->model_path, err)) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_MODEL_FORMAT;
    }
    if (!eng->tokenizer.init(eng->model, err)) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_MODEL_FORMAT;
    }

    uint32_t model_ctx = eng->model.hparams().context_length;
    if (options->max_context > 0 && static_cast<uint32_t>(options->max_context) < model_ctx) {
        eng->max_context = static_cast<uint32_t>(options->max_context);
    } else {
        eng->max_context = model_ctx > 0 ? model_ctx : 32768u;
    }

#if defined(__APPLE__)
    // Always initialize CPU backend (lightweight lazy FP32; gives instant Q4_0 short-query path & fallback!)
    eng->cpu_backend = lore_embed::create_cpu_accelerate_backend(eng->model, options->threads, err);
    if (!eng->cpu_backend) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }

    lore_embed_device req = resolve_requested_device(options->device);
    if (req == LORE_EMBED_DEVICE_CUDA) {
        copy_err("CUDA backend is unavailable on this platform", err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
    if (req == LORE_EMBED_DEVICE_AUTO || req == LORE_EMBED_DEVICE_METAL) {
        std::string metal_err;
        auto metal = lore_embed::create_metal_backend(eng->model, eng->cpu_backend.get(), metal_err);
        if (metal) {
            eng->active_backend = std::move(metal);
        } else if (req == LORE_EMBED_DEVICE_METAL) {
            copy_err(metal_err, err_buf, err_buf_size);
            return LORE_EMBED_ERR_BACKEND;
        }
        // In AUTO mode, silently and gracefully fall back to cpu_backend!
    }
#elif defined(__x86_64__) || defined(_M_X64)
    lore_embed_device req = resolve_requested_device(options->device);
    if (req == LORE_EMBED_DEVICE_METAL) {
        copy_err("Metal backend is unavailable on this platform", err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
    eng->cpu_backend = lore_embed::create_cpu_x64_backend(eng->model, options->threads, err);
    if (!eng->cpu_backend) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
    if (req == LORE_EMBED_DEVICE_AUTO || req == LORE_EMBED_DEVICE_CUDA) {
        std::string cuda_err;
        auto cuda = lore_embed::create_cuda_backend(eng->model, eng->cpu_backend.get(), cuda_err);
        if (cuda) {
            eng->active_backend = std::move(cuda);
        } else if (req == LORE_EMBED_DEVICE_CUDA) {
            copy_err(cuda_err.empty() ? "CUDA backend initialization failed" : cuda_err,
                     err_buf, err_buf_size);
            return LORE_EMBED_ERR_BACKEND;
        }
        // In AUTO mode, silently and gracefully fall back to cpu_backend.
    }
#else
    (void)resolve_requested_device;
    copy_err("unsupported CPU architecture for lore-embed", err_buf, err_buf_size);
    return LORE_EMBED_ERR_BACKEND;
#endif

    if (!eng->active_backend) {
        eng->active_backend = std::move(eng->cpu_backend);
    }

    *out_engine = eng.release();
    return LORE_EMBED_OK;
}

void lore_embed_close(lore_embed_engine * engine) {
    delete engine;
}

lore_embed_device lore_embed_active_device(const lore_embed_engine * engine) {
    return (engine && engine->active_backend) ? engine->active_backend->device_type() : LORE_EMBED_DEVICE_CPU;
}

const char * lore_embed_active_device_name(const lore_embed_engine * engine) {
    return (engine && engine->active_backend) ? engine->active_backend->device_name() : "cpu";
}

uint32_t lore_embed_dimensions(const lore_embed_engine * engine) {
    return engine ? engine->model.hparams().n_embd : 0u;
}

uint32_t lore_embed_max_context(const lore_embed_engine * engine) {
    return engine ? engine->max_context : 0u;
}

lore_embed_status lore_embed_encode_batch(
    lore_embed_engine *   engine,
    lore_embed_input_kind kind,
    const char * const *  texts,
    const size_t *        text_lengths,
    size_t                count,
    float *               out_vectors,
    char *                err_buf,
    size_t                err_buf_size) {
    if (!engine || !engine->active_backend || !texts || !text_lengths || !out_vectors || count == 0) {
        copy_err("invalid batch arguments", err_buf, err_buf_size);
        return LORE_EMBED_ERR_INVALID_ARG;
    }

    std::vector<std::vector<int32_t>> tokenized;
    engine->tokenizer.tokenize_batch(texts, text_lengths, count, tokenized);

    for (size_t i = 0; i < count; ++i) {
        if (tokenized[i].empty()) {
            copy_err("empty tokenized input", err_buf, err_buf_size);
            return LORE_EMBED_ERR_TOKENIZE;
        }
        if (tokenized[i].size() > engine->max_context) {
            if (err_buf && err_buf_size > 0) {
                // CONTEXT carries the actual token count and limit as canonical decimal fields.
                std::snprintf(err_buf, err_buf_size, "%zu %u", tokenized[i].size(),
                              static_cast<unsigned>(engine->max_context));
            }
            return LORE_EMBED_ERR_CONTEXT;
        }
    }

    std::string err;
    if (!engine->active_backend->encode_batch(kind, tokenized, out_vectors, err)) {
        copy_err(err, err_buf, err_buf_size);
        return LORE_EMBED_ERR_BACKEND;
    }
    return LORE_EMBED_OK;
}

lore_embed_status lore_embed_tokenize(
    const lore_embed_engine * engine,
    const char *              text,
    size_t                    text_length,
    int32_t *                 out_tokens,
    size_t                    out_capacity,
    size_t *                  out_count) {
    if (!engine || !text || !out_count) return LORE_EMBED_ERR_INVALID_ARG;
    std::vector<int32_t> toks;
    engine->tokenizer.tokenize(std::string_view(text, text_length), toks);
    *out_count = toks.size();
    if (out_tokens && out_capacity >= toks.size()) {
        std::memcpy(out_tokens, toks.data(), toks.size() * sizeof(int32_t));
    }
    return LORE_EMBED_OK;
}

} // extern "C"
