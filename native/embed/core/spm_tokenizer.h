#pragma once

#include "gguf.h"

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace lore_embed {

/* SentencePiece Unigram tokenizer (GGUF tokenizer.ggml.model == "t5" / "spm")
 * with XCDA precompiled_charsmap normalization and XLM-RoBERTa pair formatting.
 */
class SpmTokenizer {
public:
    bool init(const GgufModel & model, std::string & err);

    /* Normalize UTF-8 text via XCDA charsmap + whitespace rules (exposed for unit tests). */
    std::string normalize(std::string_view text) const;

    /* Encode one normalized piece sequence without BOS/EOS/SEP special tokens. */
    void encode_raw(std::string_view text, std::vector<int32_t> & out) const;

    /* Encode an XLM-RoBERTa (query, document) pair into:
     *   [bos] + query_tokens + [eos, sep] + doc_tokens + [eos]
     * truncated safely to at most max_tokens while preserving the query.
     */
    void encode_pair(
        std::string_view       query,
        std::string_view       doc,
        uint32_t               max_tokens,
        std::vector<int32_t> & out) const;

private:
    struct TrieNode {
        uint8_t byte         = 0;
        int32_t token_id     = -1;
        float   score        = 0.0f;
        int32_t first_child  = -1;
        int32_t next_sibling = -1;
    };

    void insert_piece(std::string_view piece, int32_t token_id, float score);
    bool match_xcda_prefix(std::string_view input, size_t pos, size_t & consumed, std::string_view & replacement) const;

    std::vector<TrieNode> trie_;
    int32_t               root_child_[256];

    // XCDA precompiled_charsmap views into copied storage
    std::vector<uint32_t> xcda_trie_;
    std::vector<char>     xcda_normalized_;

    int32_t bos_id_ = 0;
    int32_t eos_id_ = 2;
    int32_t sep_id_ = 2;
    int32_t unk_id_ = 3;
    float   unk_score_ = -20.0f;
    bool    add_space_prefix_ = true;
    bool    remove_extra_whitespaces_ = true;
};

} // namespace lore_embed
