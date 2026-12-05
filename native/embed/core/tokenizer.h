#pragma once

#include "gguf.h"

#include <cstdint>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace lore_embed {

class BpeTokenizer {
public:
    bool init(const GgufModel & model, std::string & err);

    /* Tokenize UTF-8 text into token IDs (matching llama.cpp add_special=true, parse_special=true). */
    void tokenize(std::string_view text, std::vector<int32_t> & out) const;

    /* Parallel batch tokenization. */
    void tokenize_batch(
        const char * const *                texts,
        const size_t *                      lengths,
        size_t                              count,
        std::vector<std::vector<int32_t>> & out) const;

private:
    struct SpecialToken {
        std::string text;
        int32_t     id;
    };

    void tokenize_fragment(std::string_view text, std::vector<int32_t> & out) const;
    void bpe_encode_word(const std::string & word_utf8, std::vector<int32_t> & out) const;

    std::unordered_map<std::string, int32_t>  vocab_;
    std::unordered_map<std::string, uint32_t> merges_; /* "a b" -> rank */
    std::vector<SpecialToken>                 special_tokens_;
    std::string                               byte_to_utf8_[256];

    int32_t bos_id_ = -1;
    int32_t eos_id_ = -1;
    bool    add_bos_ = true;
    bool    add_eos_ = true;
    bool    ignore_merges_ = true;
};

} // namespace lore_embed
