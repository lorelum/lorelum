#include "spm_tokenizer.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>

namespace lore_embed {

namespace {

inline size_t utf8_step(const uint8_t * s, size_t n, size_t i) {
    if (i >= n) return 0;
    uint8_t b = s[i];
    size_t len = 1;
    if ((b & 0x80u) == 0) len = 1;
    else if ((b & 0xE0u) == 0xC0u) len = 2;
    else if ((b & 0xF0u) == 0xE0u) len = 3;
    else if ((b & 0xF8u) == 0xF0u) len = 4;
    if (i + len > n) return 1;
    for (size_t k = 1; k < len; ++k) {
        if ((s[i + k] & 0xC0u) != 0x80u) return 1;
    }
    return len;
}

inline uint32_t xcda_offset(uint32_t unit) {
    return (unit >> 10) << ((unit & (1u << 9)) >> 6);
}

inline bool xcda_has_leaf(uint32_t unit) {
    return ((unit >> 8) & 1u) != 0;
}

inline uint32_t xcda_label(uint32_t unit) {
    return unit & ((1u << 31) | 0xFFu);
}

inline uint32_t xcda_value(uint32_t unit) {
    return unit & ((1u << 31) - 1u);
}

// Token types from llama.cpp GGUF spec
constexpr int32_t kTokNormal      = 1;
constexpr int32_t kTokUserDefined = 4;

} // namespace

bool SpmTokenizer::init(const GgufModel & model, std::string & err) {
    const auto & hp = model.hparams();
    const auto & tm = model.tokenizer_meta();

    if (tm.tokens.empty()) {
        err = "missing tokenizer.ggml.tokens";
        return false;
    }
    if (!tm.scores.empty() && tm.scores.size() != tm.tokens.size()) {
        err = "tokenizer.ggml.scores size mismatch";
        return false;
    }
    if (!tm.token_types.empty() && tm.token_types.size() != tm.tokens.size()) {
        err = "tokenizer.ggml.token_type size mismatch";
        return false;
    }

    bos_id_ = (hp.cls_token_id >= 0) ? hp.cls_token_id : (hp.bos_token_id >= 0 ? hp.bos_token_id : 0);
    eos_id_ = (hp.eos_token_id >= 0) ? hp.eos_token_id : 2;
    sep_id_ = (hp.sep_token_id >= 0) ? hp.sep_token_id : eos_id_;
    unk_id_ = (hp.unk_token_id >= 0) ? hp.unk_token_id : 3;
    add_space_prefix_ = hp.add_space_prefix;
    remove_extra_whitespaces_ = hp.remove_extra_whitespaces;

    // Parse XCDA precompiled_charsmap if present
    xcda_trie_.clear();
    xcda_normalized_.clear();
    if (tm.precompiled_charsmap.size() >= 4) {
        uint32_t trie_bytes = 0;
        std::memcpy(&trie_bytes, tm.precompiled_charsmap.data(), 4);
        if (trie_bytes % 4 != 0 || 4ull + trie_bytes > tm.precompiled_charsmap.size()) {
            err = "malformed tokenizer.ggml.precompiled_charsmap";
            return false;
        }
        const size_t trie_count = trie_bytes / 4;
        xcda_trie_.resize(trie_count);
        if (trie_bytes > 0) {
            std::memcpy(xcda_trie_.data(), tm.precompiled_charsmap.data() + 4, trie_bytes);
        }
        const size_t norm_bytes = tm.precompiled_charsmap.size() - 4 - trie_bytes;
        xcda_normalized_.resize(norm_bytes + 1, '\0');
        if (norm_bytes > 0) {
            std::memcpy(xcda_normalized_.data(), tm.precompiled_charsmap.data() + 4 + trie_bytes, norm_bytes);
        }
    }

    // Build compact LCRS byte trie for Unigram Viterbi matching
    trie_.clear();
    trie_.reserve(tm.tokens.size() * 2);
    trie_.push_back(TrieNode{}); // index 0 = unused sentinel/root
    for (int i = 0; i < 256; ++i) root_child_[i] = -1;

    float min_score = 0.0f;
    bool have_min = false;
    for (size_t id = 0; id < tm.tokens.size(); ++id) {
        const std::string & tok = tm.tokens[id];
        if (tok.empty()) continue;
        const int32_t ttype = tm.token_types.empty() ? kTokNormal : tm.token_types[id];
        if (ttype != kTokNormal && ttype != kTokUserDefined) continue;
        float sc = 0.0f;
        if (ttype == kTokUserDefined) {
            sc = 0.0f;
        } else if (!tm.scores.empty()) {
            sc = tm.scores[id];
            if (!have_min || sc < min_score) {
                min_score = sc;
                have_min = true;
            }
        }
        insert_piece(tok, static_cast<int32_t>(id), sc);
    }
    unk_score_ = have_min ? (min_score - 10.0f) : -20.0f;
    return true;
}

void SpmTokenizer::insert_piece(std::string_view piece, int32_t token_id, float score) {
    if (piece.empty()) return;
    const uint8_t first = static_cast<uint8_t>(piece[0]);
    int32_t cur = root_child_[first];
    if (cur < 0) {
        cur = static_cast<int32_t>(trie_.size());
        TrieNode node{};
        node.byte = first;
        trie_.push_back(node);
        root_child_[first] = cur;
    }
    for (size_t i = 1; i < piece.size(); ++i) {
        const uint8_t b = static_cast<uint8_t>(piece[i]);
        int32_t child = trie_[static_cast<size_t>(cur)].first_child;
        int32_t found = -1;
        while (child >= 0) {
            if (trie_[static_cast<size_t>(child)].byte == b) {
                found = child;
                break;
            }
            child = trie_[static_cast<size_t>(child)].next_sibling;
        }
        if (found < 0) {
            found = static_cast<int32_t>(trie_.size());
            TrieNode node{};
            node.byte = b;
            node.next_sibling = trie_[static_cast<size_t>(cur)].first_child;
            trie_.push_back(node);
            trie_[static_cast<size_t>(cur)].first_child = found;
        }
        cur = found;
    }
    // Keep highest-scoring ID if duplicate pieces exist
    if (trie_[static_cast<size_t>(cur)].token_id < 0 || score > trie_[static_cast<size_t>(cur)].score) {
        trie_[static_cast<size_t>(cur)].token_id = token_id;
        trie_[static_cast<size_t>(cur)].score = score;
    }
}

bool SpmTokenizer::match_xcda_prefix(
    std::string_view   input,
    size_t             pos,
    size_t &           consumed,
    std::string_view & replacement) const {
    if (xcda_trie_.empty() || pos >= input.size()) return false;
    const size_t trie_sz = xcda_trie_.size();
    const size_t norm_sz = xcda_normalized_.size();
    size_t node_pos = 0;
    uint32_t unit = xcda_trie_[0];
    node_pos ^= xcda_offset(unit);

    size_t best_len = 0;
    uint32_t best_val = 0;
    for (size_t i = pos; i < input.size(); ++i) {
        const uint8_t c = static_cast<uint8_t>(input[i]);
        if (c == 0) break;
        node_pos ^= c;
        if (node_pos >= trie_sz) break;
        unit = xcda_trie_[node_pos];
        if (xcda_label(unit) != c) break;
        node_pos ^= xcda_offset(unit);
        if (xcda_has_leaf(unit) && node_pos < trie_sz) {
            best_len = (i - pos) + 1;
            best_val = xcda_value(xcda_trie_[node_pos]);
        }
    }
    if (best_len == 0 || best_val >= norm_sz) return false;
    const char * s = xcda_normalized_.data() + best_val;
    size_t slen = 0;
    while (best_val + slen < norm_sz && s[slen] != '\0') ++slen;
    consumed = best_len;
    replacement = std::string_view(s, slen);
    return true;
}

std::string SpmTokenizer::normalize(std::string_view text) const {
    if (text.empty()) return {};

    // Pass 1: XCDA normalization (or identity if no charsmap)
    std::string raw;
    raw.reserve(text.size() + 16);
    const uint8_t * bytes = reinterpret_cast<const uint8_t *>(text.data());
    size_t i = 0;
    while (i < text.size()) {
        size_t consumed = 0;
        std::string_view repl;
        if (match_xcda_prefix(text, i, consumed, repl)) {
            raw.append(repl.data(), repl.size());
            i += consumed;
        } else {
            size_t step = utf8_step(bytes, text.size(), i);
            if (step == 1 && (bytes[i] == '\t' || bytes[i] == '\r' || bytes[i] == '\n')) {
                raw.push_back(' ');
            } else {
                raw.append(text.data() + i, step);
            }
            i += step;
        }
    }

    // Pass 2: remove_extra_whitespaces + add_space_prefix + escape ' ' -> U+2581 ('▁')
    static constexpr const char kSpaceMarker[4] = "\xE2\x96\x81";
    std::string out;
    out.reserve(raw.size() + 16);

    size_t start = 0;
    size_t end = raw.size();
    if (remove_extra_whitespaces_) {
        while (start < end && raw[start] == ' ') ++start;
        while (end > start && raw[end - 1] == ' ') --end;
    }
    if (start >= end) return {};

    if (add_space_prefix_) {
        out.append(kSpaceMarker, 3);
    }

    bool prev_space = false;
    for (size_t p = start; p < end; ++p) {
        if (raw[p] == ' ') {
            if (!remove_extra_whitespaces_ || !prev_space) {
                out.append(kSpaceMarker, 3);
            }
            prev_space = true;
        } else {
            out.push_back(raw[p]);
            prev_space = false;
        }
    }
    return out;
}

void SpmTokenizer::encode_raw(std::string_view text, std::vector<int32_t> & out) const {
    out.clear();
    std::string norm = normalize(text);
    if (norm.empty()) return;

    const size_t n = norm.size();
    const uint8_t * s = reinterpret_cast<const uint8_t *>(norm.data());

    struct BestNode {
        float   score    = -std::numeric_limits<float>::infinity();
        int32_t prev     = -1;
        int32_t token_id = -1;
    };

    std::vector<BestNode> best(n + 1);
    best[0].score = 0.0f;

    for (size_t i = 0; i < n; ) {
        const size_t step = utf8_step(s, n, i);
        if (!std::isfinite(best[i].score)) {
            i += step;
            continue;
        }

        const float base_score = best[i].score;
        bool matched_single_char = false;

        // Walk compact byte trie starting from norm[i..]
        int32_t cur = root_child_[s[i]];
        size_t pos = i;
        while (cur >= 0) {
            const TrieNode & node = trie_[static_cast<size_t>(cur)];
            const size_t next_pos = pos + 1;
            if (node.token_id >= 0) {
                if (next_pos == i + step) matched_single_char = true;
                const float cand = base_score + node.score;
                if (cand > best[next_pos].score) {
                    best[next_pos].score = cand;
                    best[next_pos].prev = static_cast<int32_t>(i);
                    best[next_pos].token_id = node.token_id;
                }
            }
            if (next_pos >= n) break;
            const uint8_t nb = s[next_pos];
            int32_t child = node.first_child;
            cur = -1;
            while (child >= 0) {
                if (trie_[static_cast<size_t>(child)].byte == nb) {
                    cur = child;
                    break;
                }
                child = trie_[static_cast<size_t>(child)].next_sibling;
            }
            pos = next_pos;
        }

        // Fallback single-codepoint <unk> transition when no single-codepoint vocab piece exists
        if (!matched_single_char) {
            const size_t next_pos = i + step;
            const float cand = base_score + unk_score_;
            if (cand > best[next_pos].score) {
                best[next_pos].score = cand;
                best[next_pos].prev = static_cast<int32_t>(i);
                best[next_pos].token_id = unk_id_;
            }
        }

        i += step;
    }

    if (!std::isfinite(best[n].score)) {
        out.push_back(unk_id_);
        return;
    }

    std::vector<int32_t> rev;
    rev.reserve(n / 2 + 1);
    for (int32_t p = static_cast<int32_t>(n); p > 0; ) {
        const BestNode & bn = best[static_cast<size_t>(p)];
        if (bn.prev < 0) break;
        rev.push_back(bn.token_id);
        p = bn.prev;
    }

    out.reserve(rev.size());
    for (auto it = rev.rbegin(); it != rev.rend(); ++it) {
        // SentencePiece collapses consecutive <unk> tokens into a single <unk>
        if (*it == unk_id_ && !out.empty() && out.back() == unk_id_) continue;
        out.push_back(*it);
    }
}

void SpmTokenizer::encode_pair(
    std::string_view       query,
    std::string_view       doc,
    uint32_t               max_tokens,
    std::vector<int32_t> & out) const {
    out.clear();
    if (max_tokens < 4) return;

    std::vector<int32_t> q_toks;
    std::vector<int32_t> d_toks;
    encode_raw(query, q_toks);
    encode_raw(doc, d_toks);

    const size_t avail = static_cast<size_t>(max_tokens - 4);
    if (q_toks.size() + d_toks.size() > avail) {
        const size_t half = avail / 2;
        if (q_toks.size() <= half) {
            d_toks.resize(avail - q_toks.size());
        } else if (d_toks.size() <= half) {
            q_toks.resize(avail - d_toks.size());
        } else {
            q_toks.resize(half);
            d_toks.resize(avail - half);
        }
    }

    out.reserve(4 + q_toks.size() + d_toks.size());
    out.push_back(bos_id_);
    out.insert(out.end(), q_toks.begin(), q_toks.end());
    out.push_back(eos_id_);
    out.push_back(sep_id_);
    out.insert(out.end(), d_toks.begin(), d_toks.end());
    out.push_back(eos_id_);
}

} // namespace lore_embed
