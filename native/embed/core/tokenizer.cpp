#include "tokenizer.h"
#include "unicode_tables.h"

#include <algorithm>
#include <cstring>
#include <queue>

#if defined(__APPLE__)
#include <dispatch/dispatch.h>
#endif

namespace lore_embed {

namespace {

inline void append_utf8(uint32_t cp, std::string & out) {
    if (cp < 0x80u) {
        out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800u) {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp < 0x10000u) {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else {
        out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
}

inline size_t utf8_char_len(uint8_t lead) {
    if ((lead & 0x80u) == 0) return 1;
    if ((lead & 0xE0u) == 0xC0u) return 2;
    if ((lead & 0xF0u) == 0xE0u) return 3;
    if ((lead & 0xF8u) == 0xF0u) return 4;
    return 1;
}

struct CodePoint {
    uint32_t cp;
    uint32_t byte_offset;
    uint8_t  flags;
};

void decode_utf8(std::string_view text, std::vector<CodePoint> & cpts) {
    cpts.clear();
    cpts.reserve(text.size() + 1);
    const uint8_t * s = reinterpret_cast<const uint8_t *>(text.data());
    size_t n = text.size();
    size_t i = 0;
    while (i < n) {
        uint32_t cp = 0xFFFDu;
        uint32_t off = static_cast<uint32_t>(i);
        uint8_t b0 = s[i];
        if ((b0 & 0x80u) == 0) {
            cp = b0;
            i += 1;
        } else if ((b0 & 0xE0u) == 0xC0u && i + 1 < n && (s[i + 1] & 0xC0u) == 0x80u) {
            cp = ((b0 & 0x1Fu) << 6) | (s[i + 1] & 0x3Fu);
            i += 2;
        } else if ((b0 & 0xF0u) == 0xE0u && i + 2 < n &&
                   (s[i + 1] & 0xC0u) == 0x80u && (s[i + 2] & 0xC0u) == 0x80u) {
            cp = ((b0 & 0x0Fu) << 12) | ((s[i + 1] & 0x3Fu) << 6) | (s[i + 2] & 0x3Fu);
            i += 3;
        } else if ((b0 & 0xF8u) == 0xF0u && i + 3 < n &&
                   (s[i + 1] & 0xC0u) == 0x80u && (s[i + 2] & 0xC0u) == 0x80u && (s[i + 3] & 0xC0u) == 0x80u) {
            cp = ((b0 & 0x07u) << 18) | ((s[i + 1] & 0x3Fu) << 12) | ((s[i + 2] & 0x3Fu) << 6) | (s[i + 3] & 0x3Fu);
            i += 4;
        } else {
            cp = 0xFFFDu;
            i += 1;
        }
        cpts.push_back({cp, off, unicode_category_flags(cp)});
    }
    // Sentinel for byte offset end
    cpts.push_back({0, static_cast<uint32_t>(n), 0});
}

inline bool is_L(const CodePoint & c)  { return (c.flags & UCAT_LETTER) != 0; }
inline bool is_M(const CodePoint & c)  { return (c.flags & UCAT_MARK) != 0; }
inline bool is_LM(const CodePoint & c) { return (c.flags & (UCAT_LETTER | UCAT_MARK)) != 0; }
inline bool is_N(const CodePoint & c)  { return (c.flags & UCAT_NUMBER) != 0; }
inline bool is_S(const CodePoint & c)  { return (c.flags & UCAT_WHITESPACE) != 0; }
inline bool is_non_lower_LM(const CodePoint & c) { return is_LM(c) && !(c.cp >= 'a' && c.cp <= 'z'); }
inline bool is_non_upper_LM(const CodePoint & c) { return is_LM(c) && !(c.cp >= 'A' && c.cp <= 'Z'); }

inline size_t match_contraction(const std::vector<CodePoint> & cpts, size_t pos, size_t n) {
    if (pos + 1 >= n || cpts[pos].cp != '\'') return 0;
    uint32_t c1 = cpts[pos + 1].cp;
    if (c1 >= 'A' && c1 <= 'Z') c1 += 32;
    if (c1 == 's' || c1 == 't' || c1 == 'm' || c1 == 'd') return 2;
    if (pos + 2 < n) {
        uint32_t c2 = cpts[pos + 2].cp;
        if (c2 >= 'A' && c2 <= 'Z') c2 += 32;
        if ((c1 == 'r' && c2 == 'e') || (c1 == 'v' && c2 == 'e') || (c1 == 'l' && c2 == 'l')) return 3;
    }
    return 0;
}

/* Exact linear-time matcher for granite-embed-multi-97m regex:
 *   [^\r\n\p{L}\p{N}]?((?=[\p{L}\p{M}])([^a-z]))*((?=[\p{L}\p{M}])([^A-Z]))+(?:'s|'t|'re|'ve|'m|'ll|'d)?
 * | [^\r\n\p{L}\p{N}]?((?=[\p{L}\p{M}])([^a-z]))+((?=[\p{L}\p{M}])([^A-Z]))*(?:'s|'t|'re|'ve|'m|'ll|'d)?
 * | \p{N}{1,3}
 * |  ?[^\s\p{L}\p{N}]+[\r\n/]*
 * | \s*[\r\n]+
 * | \s+(?!\S)
 * | \s+
 */
void pretokenize_granite(
    const std::vector<CodePoint> & cpts,
    std::vector<std::pair<uint32_t, uint32_t>> & spans) {
    spans.clear();
    const size_t n = cpts.size() - 1; /* excluding sentinel */
    size_t pos = 0;

    auto emit = [&](size_t end_pos) {
        spans.emplace_back(cpts[pos].byte_offset, cpts[end_pos].byte_offset);
        pos = end_pos;
    };

    // Helper for Alt 1: optional prefix [^\r\n\p{L}\p{N}]? + (non_lower_LM)* + (non_upper_LM)+ + contraction?
    auto try_alt1 = [&](size_t start) -> size_t {
        size_t p = start;
        bool has_prefix = false;
        if (p < n && cpts[p].cp != '\r' && cpts[p].cp != '\n' && !is_L(cpts[p]) && !is_N(cpts[p])) {
            has_prefix = true;
        }
        // Try greedy with prefix first, then without prefix if prefix is also non_lower_LM/non_upper_LM (e.g. combining mark!)
        for (int attempt = 0; attempt < (has_prefix ? 2 : 1); ++attempt) {
            size_t cur = (attempt == 0 && has_prefix) ? (start + 1) : start;
            if (cur >= n || !is_LM(cpts[cur])) continue;
            // Maximal run of non_lower_LM
            size_t k1_end = cur;
            while (k1_end < n && is_non_lower_LM(cpts[k1_end])) k1_end++;
            // Must have at least 1 non_upper_LM starting at some split point s in [cur..k1_end] (greedy: largest s first!)
            // If k1_end < n and is_non_upper_LM(cpts[k1_end]), split at s = k1_end!
            // Else backtrack s from k1_end - 1 down to cur until is_non_upper_LM(cpts[s])!
            size_t end_lm = 0;
            if (k1_end < n && is_non_upper_LM(cpts[k1_end])) {
                end_lm = k1_end;
                while (end_lm < n && is_non_upper_LM(cpts[end_lm])) end_lm++;
            } else {
                // Backtrack within [cur .. k1_end-1] to find the rightmost char that satisfies non_upper_LM
                size_t s = k1_end;
                while (s > cur) {
                    if (is_non_upper_LM(cpts[s - 1])) {
                        // Greedy regex: since k1_end was NOT non_upper_LM (or == n),
                        // if cpts[s-1] is non_upper_LM and cpts[s] is NOT, then s is the end of (non_upper_LM)+!
                        end_lm = s;
                        break;
                    }
                    s--;
                }
            }
            if (end_lm > cur) {
                end_lm += match_contraction(cpts, end_lm, n);
                return end_lm;
            }
        }
        return 0;
    };

    // Helper for Alt 2: optional prefix [^\r\n\p{L}\p{N}]? + (non_lower_LM)+ + (non_upper_LM)* + contraction?
    auto try_alt2 = [&](size_t start) -> size_t {
        size_t p = start;
        bool has_prefix = (p < n && cpts[p].cp != '\r' && cpts[p].cp != '\n' && !is_L(cpts[p]) && !is_N(cpts[p]));
        for (int attempt = 0; attempt < (has_prefix ? 2 : 1); ++attempt) {
            size_t cur = (attempt == 0 && has_prefix) ? (start + 1) : start;
            if (cur >= n || !is_non_lower_LM(cpts[cur])) continue;
            size_t end_lm = cur;
            while (end_lm < n && is_non_lower_LM(cpts[end_lm])) end_lm++;
            while (end_lm < n && is_non_upper_LM(cpts[end_lm])) end_lm++;
            end_lm += match_contraction(cpts, end_lm, n);
            return end_lm;
        }
        return 0;
    };

    while (pos < n) {
        // Alt 1
        if (size_t e1 = try_alt1(pos); e1 > pos) {
            emit(e1);
            continue;
        }
        // Alt 2
        if (size_t e2 = try_alt2(pos); e2 > pos) {
            emit(e2);
            continue;
        }
        // Alt 3: \p{N}{1,3}
        if (is_N(cpts[pos])) {
            size_t e = pos + 1;
            while (e < n && e < pos + 3 && is_N(cpts[e])) e++;
            emit(e);
            continue;
        }
        // Alt 4:  ?[^\s\p{L}\p{N}]+[\r\n/]*
        {
            size_t cur = (cpts[pos].cp == ' ') ? (pos + 1) : pos;
            if (cur < n && !is_S(cpts[cur]) && !is_L(cpts[cur]) && !is_N(cpts[cur])) {
                size_t e = cur + 1;
                while (e < n && !is_S(cpts[e]) && !is_L(cpts[e]) && !is_N(cpts[e])) e++;
                while (e < n && (cpts[e].cp == '\r' || cpts[e].cp == '\n' || cpts[e].cp == '/')) e++;
                emit(e);
                continue;
            }
        }
        // Alt 5: \s*[\r\n]+
        if (is_S(cpts[pos])) {
            size_t e = pos;
            size_t last_nl = 0;
            while (e < n && is_S(cpts[e])) {
                if (cpts[e].cp == '\r' || cpts[e].cp == '\n') last_nl = e + 1;
                e++;
            }
            if (last_nl > pos) {
                emit(last_nl);
                continue;
            }
            // Alt 6: \s+(?!\S) -> if there is a non-whitespace at `e` and e - pos > 1, stop at e - 1!
            if (e < n && e > pos + 1) {
                emit(e - 1);
                continue;
            }
            // Alt 7: \s+
            emit(e);
            continue;
        }
        // Fallback single codepoint (should never be reached for valid Unicode)
        emit(pos + 1);
    }
}

struct BpeSymbol {
    int32_t prev;
    int32_t next;
    size_t  offset;
    size_t  len;
};

struct BpeBigram {
    uint32_t rank;
    int32_t  left;
    int32_t  right;
    size_t   size;

    bool operator>(const BpeBigram & o) const {
        if (rank != o.rank) return rank > o.rank;
        return left > o.left;
    }
};

} // namespace

bool BpeTokenizer::init(const GgufModel & model, std::string & err) {
    const auto & hp = model.hparams();
    const auto & tm = model.tokenizer_meta();
    if (tm.tokens.empty()) {
        err = "missing tokenizer vocab in GGUF";
        return false;
    }

    bos_id_ = hp.bos_token_id;
    eos_id_ = hp.eos_token_id;
    add_bos_ = hp.add_bos;
    add_eos_ = hp.add_eos;
    ignore_merges_ = (hp.tokenizer_pre == "granite-embed-multi-97m");

    // Build GPT-2 byte-to-unicode table
    bool direct[256] = {};
    for (int b = 33; b <= 126; ++b) direct[b] = true;
    for (int b = 161; b <= 172; ++b) direct[b] = true;
    for (int b = 174; b <= 255; ++b) direct[b] = true;
    uint32_t extra = 256;
    for (int b = 0; b < 256; ++b) {
        byte_to_utf8_[b].clear();
        if (direct[b]) append_utf8(static_cast<uint32_t>(b), byte_to_utf8_[b]);
        else append_utf8(extra++, byte_to_utf8_[b]);
    }

    vocab_.clear();
    vocab_.reserve(tm.tokens.size() * 2);
    special_tokens_.clear();
    for (size_t i = 0; i < tm.tokens.size(); ++i) {
        const std::string & tok = tm.tokens[i];
        vocab_[tok] = static_cast<int32_t>(i);
        int32_t ttype = (i < tm.token_types.size()) ? tm.token_types[i] : 1;
        // CONTROL (3) or USER_DEFINED (4) tokens are matched verbatim when parse_special=true
        if ((ttype == 3 || ttype == 4) && !tok.empty()) {
            special_tokens_.push_back({tok, static_cast<int32_t>(i)});
        }
    }
    // Sort special tokens longest-first (matching llama.cpp tokenizer_st_partition)
    std::sort(special_tokens_.begin(), special_tokens_.end(), [](const SpecialToken & a, const SpecialToken & b) {
        if (a.text.size() != b.text.size()) return a.text.size() > b.text.size();
        return a.id < b.id;
    });

    merges_.clear();
    merges_.reserve(tm.merges.size() * 2);
    for (size_t i = 0; i < tm.merges.size(); ++i) {
        merges_[tm.merges[i]] = static_cast<uint32_t>(i);
    }
    return true;
}

void BpeTokenizer::bpe_encode_word(const std::string & word, std::vector<int32_t> & out) const {
    if (word.empty()) return;

    if (ignore_merges_) {
        auto it = vocab_.find(word);
        if (it != vocab_.end()) {
            out.push_back(it->second);
            return;
        }
    }

    // Split into UTF-8 characters (each represents 1 encoded byte in GPT-2 byte-level BPE)
    std::vector<BpeSymbol> syms;
    syms.reserve(word.size());
    size_t off = 0;
    int32_t idx = 0;
    while (off < word.size()) {
        size_t clen = std::min(word.size() - off, utf8_char_len(static_cast<uint8_t>(word[off])));
        syms.push_back({idx - 1, -1, off, clen});
        if (idx > 0) syms[static_cast<size_t>(idx - 1)].next = idx;
        off += clen;
        idx++;
    }

    if (syms.size() > 1) {
        std::priority_queue<BpeBigram, std::vector<BpeBigram>, std::greater<BpeBigram>> pq;
        std::string key;

        auto push_pair = [&](int32_t l, int32_t r) {
            if (l < 0 || r < 0) return;
            const auto & sl = syms[static_cast<size_t>(l)];
            const auto & sr = syms[static_cast<size_t>(r)];
            if (sl.len == 0 || sr.len == 0) return;
            key.clear();
            key.reserve(sl.len + 1 + sr.len);
            key.append(word.data() + sl.offset, sl.len);
            key.push_back(' ');
            key.append(word.data() + sr.offset, sr.len);
            auto it = merges_.find(key);
            if (it != merges_.end()) {
                pq.push({it->second, l, r, sl.len + sr.len});
            }
        };

        for (int32_t i = 1; i < static_cast<int32_t>(syms.size()); ++i) {
            push_pair(i - 1, i);
        }

        while (!pq.empty()) {
            BpeBigram bg = pq.top();
            pq.pop();
            auto & sl = syms[static_cast<size_t>(bg.left)];
            auto & sr = syms[static_cast<size_t>(bg.right)];
            if (sl.len == 0 || sr.len == 0 || sl.len + sr.len != bg.size) continue;

            sl.len += sr.len;
            sr.len = 0;
            sl.next = sr.next;
            if (sr.next >= 0) syms[static_cast<size_t>(sr.next)].prev = bg.left;

            push_pair(sl.prev, bg.left);
            push_pair(bg.left, sl.next);
        }
    }

    std::string piece;
    for (int32_t i = 0; i >= 0; i = syms[static_cast<size_t>(i)].next) {
        const auto & s = syms[static_cast<size_t>(i)];
        if (s.len == 0) continue;
        piece.assign(word.data() + s.offset, s.len);
        auto it = vocab_.find(piece);
        if (it != vocab_.end()) {
            out.push_back(it->second);
        }
    }
}

void BpeTokenizer::tokenize_fragment(std::string_view text, std::vector<int32_t> & out) const {
    if (text.empty()) return;

    std::vector<CodePoint> cpts;
    decode_utf8(text, cpts);

    std::vector<std::pair<uint32_t, uint32_t>> spans;
    pretokenize_granite(cpts, spans);

    std::string encoded;
    for (const auto & [b0, b1] : spans) {
        encoded.clear();
        encoded.reserve((b1 - b0) * 2);
        for (uint32_t i = b0; i < b1; ++i) {
            encoded.append(byte_to_utf8_[static_cast<uint8_t>(text[i])]);
        }
        bpe_encode_word(encoded, out);
    }
}

void BpeTokenizer::tokenize(std::string_view text, std::vector<int32_t> & out) const {
    out.clear();
    out.reserve(text.size() / 3 + 4);
    if (add_bos_ && bos_id_ >= 0) out.push_back(bos_id_);

    // Partition around special tokens (parse_special=true, matching llama-server /v1/embeddings)
    // Fast check: only run special-token scan if text contains '<' or '[' (all Granite special tokens start with '<' or '[' or similar; verify dynamically!)
    struct Fragment {
        std::string_view sv;
        int32_t          special_id; /* -1 if raw text */
    };
    std::vector<Fragment> frags;
    frags.push_back({text, -1});

    for (const auto & st : special_tokens_) {
        if (text.find(st.text) == std::string_view::npos) continue;
        std::vector<Fragment> next_frags;
        next_frags.reserve(frags.size() + 2);
        for (const auto & f : frags) {
            if (f.special_id >= 0) {
                next_frags.push_back(f);
                continue;
            }
            size_t pos = 0;
            while (pos < f.sv.size()) {
                size_t found = f.sv.find(st.text, pos);
                if (found == std::string_view::npos) {
                    next_frags.push_back({f.sv.substr(pos), -1});
                    break;
                }
                if (found > pos) next_frags.push_back({f.sv.substr(pos, found - pos), -1});
                next_frags.push_back({f.sv.substr(found, st.text.size()), st.id});
                pos = found + st.text.size();
            }
        }
        frags.swap(next_frags);
    }

    for (const auto & f : frags) {
        if (f.special_id >= 0) out.push_back(f.special_id);
        else tokenize_fragment(f.sv, out);
    }

    if (add_eos_ && eos_id_ >= 0) out.push_back(eos_id_);
}

void BpeTokenizer::tokenize_batch(
    const char * const *                texts,
    const size_t *                      lengths,
    size_t                              count,
    std::vector<std::vector<int32_t>> & out) const {
    out.resize(count);
#if defined(__APPLE__)
    if (count >= 4) {
        auto * out_ptr = out.data();
        const BpeTokenizer * self = this;
        dispatch_apply(count, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t i) {
            self->tokenize(std::string_view(texts[i], lengths[i]), out_ptr[i]);
        });
        return;
    }
#endif
    for (size_t i = 0; i < count; ++i) {
        tokenize(std::string_view(texts[i], lengths[i]), out[i]);
    }
}

} // namespace lore_embed
