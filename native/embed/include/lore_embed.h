#pragma once

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct lore_embed_engine  lore_embed_engine;
typedef struct lore_rerank_engine lore_rerank_engine;

typedef enum lore_embed_device {
    LORE_EMBED_DEVICE_AUTO  = 0,
    LORE_EMBED_DEVICE_CPU   = 1,
    LORE_EMBED_DEVICE_METAL = 2,
} lore_embed_device;

typedef enum lore_embed_input_kind {
    LORE_EMBED_KIND_QUERY    = 0,
    LORE_EMBED_KIND_DOCUMENT = 1,
} lore_embed_input_kind;

typedef enum lore_embed_status {
    LORE_EMBED_OK               = 0,
    LORE_EMBED_ERR_INVALID_ARG  = 1,
    LORE_EMBED_ERR_IO           = 2,
    LORE_EMBED_ERR_MODEL_FORMAT = 3,
    LORE_EMBED_ERR_BACKEND      = 4,
    LORE_EMBED_ERR_TOKENIZE     = 5,
    LORE_EMBED_ERR_CONTEXT      = 6,
} lore_embed_status;

typedef struct lore_embed_options {
    const char *      model_path;
    int32_t           threads;        /* <= 0 means auto */
    lore_embed_device device;         /* AUTO prefers Metal on macOS with graceful CPU fallback */
    int32_t           max_context;    /* <= 0 means model default (32768 embed / 512 rerank) */
} lore_embed_options;

lore_embed_status lore_embed_open(
    const lore_embed_options * options,
    lore_embed_engine **       out_engine,
    char *                     err_buf,
    size_t                     err_buf_size);

void lore_embed_close(lore_embed_engine * engine);

lore_embed_device lore_embed_active_device(const lore_embed_engine * engine);
const char *      lore_embed_active_device_name(const lore_embed_engine * engine);
uint32_t          lore_embed_dimensions(const lore_embed_engine * engine);
uint32_t          lore_embed_max_context(const lore_embed_engine * engine);

/* Encode a batch of UTF-8 texts into L2-normalized float32 embeddings [count * dimensions]. */
lore_embed_status lore_embed_encode_batch(
    lore_embed_engine *   engine,
    lore_embed_input_kind kind,
    const char * const *  texts,
    const size_t *        text_lengths,
    size_t                count,
    float *               out_vectors,
    char *                err_buf,
    size_t                err_buf_size);

/* Diagnostic / parity test helper: tokenize one UTF-8 string into token IDs (including BOS/EOS). */
lore_embed_status lore_embed_tokenize(
    const lore_embed_engine * engine,
    const char *              text,
    size_t                    text_length,
    int32_t *                 out_tokens,
    size_t                    out_capacity,
    size_t *                  out_count);

/* Cross-encoder reranker lifecycle and scoring API (XLM-RoBERTa / BERT sequence classification). */
lore_embed_status lore_rerank_open(
    const lore_embed_options * options,
    lore_rerank_engine **      out_engine,
    char *                     err_buf,
    size_t                     err_buf_size);

void lore_rerank_close(lore_rerank_engine * engine);

lore_embed_device lore_rerank_active_device(const lore_rerank_engine * engine);
const char *      lore_rerank_active_device_name(const lore_rerank_engine * engine);
uint32_t          lore_rerank_max_context(const lore_rerank_engine * engine);

/* Score a batch of (query, doc[i]) pairs into raw float32 relevance logits [count]. */
lore_embed_status lore_rerank_score_batch(
    lore_rerank_engine *  engine,
    const char *          query,
    size_t                query_length,
    const char * const *  docs,
    const size_t *        doc_lengths,
    size_t                count,
    float *               out_scores,
    char *                err_buf,
    size_t                err_buf_size);

/* Diagnostic / parity test helper: tokenize one (query, doc) pair into XLM-RoBERTa token IDs. */
lore_embed_status lore_rerank_tokenize_pair(
    const lore_rerank_engine * engine,
    const char *               query,
    size_t                     query_length,
    const char *               doc,
    size_t                     doc_length,
    int32_t *                  out_tokens,
    size_t                     out_capacity,
    size_t *                   out_count);

#ifdef __cplusplus
}
#endif
