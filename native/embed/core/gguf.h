#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <unordered_map>
#include <vector>

namespace lore_embed {

enum class ModelArch : uint32_t {
    MODERN_BERT   = 0,
    BERT_RERANKER = 1,
};

enum class GgmlType : uint32_t {
    F32  = 0,
    F16  = 1,
    Q4_0 = 2,
    Q8_0 = 8,
    Q6_K = 14,
};

struct __attribute__((packed)) BlockQ4_0 {
    uint16_t d;
    uint8_t  qs[16];
};
static_assert(sizeof(BlockQ4_0) == 18, "BlockQ4_0 must be 18 bytes");

struct __attribute__((packed)) BlockQ8_0 {
    uint16_t d;
    int8_t   qs[32];
};
static_assert(sizeof(BlockQ8_0) == 34, "BlockQ8_0 must be 34 bytes");

struct __attribute__((packed)) BlockQ6_K {
    uint8_t  ql[128];
    uint8_t  qh[64];
    int8_t   scales[16];
    uint16_t d;
};
static_assert(sizeof(BlockQ6_K) == 210, "BlockQ6_K must be 210 bytes");

struct GgufTensor {
    std::string           name;
    std::vector<uint64_t> dims;
    GgmlType              type = GgmlType::F32;
    uint64_t              offset = 0;
    const uint8_t *       data = nullptr;
    size_t                nbytes = 0;
};

struct ModernBertHParams {
    uint32_t n_layers = 0;
    uint32_t n_embd = 0;
    uint32_t n_heads = 0;
    uint32_t head_dim = 0;
    uint32_t n_ff = 0;
    uint32_t n_vocab = 0;
    uint32_t context_length = 0;
    uint32_t swa_window = 0;
    uint32_t swa_pattern = 3;
    float    rope_freq_base = 150000.0f;
    float    rope_freq_base_swa = 160000.0f;
    float    norm_eps = 1e-5f;
    uint32_t pooling_type = 2; /* 2 = CLS */
    bool     causal = false;
    int32_t  bos_token_id = -1;
    int32_t  eos_token_id = -1;
    int32_t  pad_token_id = -1;
    int32_t  unk_token_id = -1;
    int32_t  sep_token_id = -1;
    int32_t  cls_token_id = -1;
    bool     add_bos = true;
    bool     add_eos = true;
    bool     add_space_prefix = true;
    bool     remove_extra_whitespaces = true;
    std::string hidden_activation;
    std::string tokenizer_model;
    std::string tokenizer_pre;
};

struct TokenizerMetadata {
    std::vector<std::string> tokens;
    std::vector<float>       scores;
    std::vector<int32_t>     token_types;
    std::vector<std::string> merges;
    std::vector<uint8_t>     precompiled_charsmap;
};

class GgufModel {
public:
    GgufModel() = default;
    ~GgufModel();

    GgufModel(const GgufModel &) = delete;
    GgufModel & operator=(const GgufModel &) = delete;

    bool load(const std::string & path, std::string & err);

    ModelArch                 arch() const { return arch_; }
    const ModernBertHParams & hparams() const { return hparams_; }
    const TokenizerMetadata & tokenizer_meta() const { return tok_meta_; }
    const GgufTensor *        find_tensor(const std::string & name) const;

    /* Dequantize a 1D or 2D tensor (F32 / F16 / Q8_0 / Q4_0 / Q6_K) into row-major float32 [rows, cols]. */
    static bool dequantize_to_f32(const GgufTensor & t, std::vector<float> & out, std::string & err);
    /* Dequantize a 2D tensor into row-major fp16 [rows, cols] (stored as uint16_t IEEE-754 half). */
    static bool dequantize_to_f16(const GgufTensor & t, std::vector<uint16_t> & out, std::string & err);
    /* Dequantize a single row (e.g. token embedding lookup) into float32[cols]. */
    static void dequantize_row_f32(const GgufTensor & t, size_t row_idx, float * dst);

private:
    void * mapped_ptr_ = nullptr;
    size_t mapped_size_ = 0;
    ModelArch         arch_ = ModelArch::MODERN_BERT;
    ModernBertHParams hparams_;
    TokenizerMetadata tok_meta_;
    std::unordered_map<std::string, GgufTensor> tensors_;
};

inline float fp16_bits_to_f32(uint16_t h) {
#if defined(__aarch64__)
    __fp16 f;
    __builtin_memcpy(&f, &h, 2);
    return static_cast<float>(f);
#elif defined(__FLT16_MANT_DIG__)
    _Float16 f;
    __builtin_memcpy(&f, &h, 2);
    return static_cast<float>(f);
#else
    uint32_t sign = (uint32_t(h) & 0x8000u) << 16;
    uint32_t exp  = (h >> 10) & 0x1Fu;
    uint32_t mant = h & 0x03FFu;
    uint32_t bits;
    if (exp == 0) {
        if (mant == 0) bits = sign;
        else {
            exp = 1;
            while ((mant & 0x0400u) == 0) { mant <<= 1; exp--; }
            mant &= 0x03FFu;
            bits = sign | ((exp + 112u) << 23) | (mant << 13);
        }
    } else if (exp == 31) {
        bits = sign | 0x7F800000u | (mant << 13);
    } else {
        bits = sign | ((exp + 112u) << 23) | (mant << 13);
    }
    float out;
    __builtin_memcpy(&out, &bits, 4);
    return out;
#endif
}

inline uint16_t f32_to_fp16_bits(float v) {
#if defined(__aarch64__)
    __fp16 f = static_cast<__fp16>(v);
    uint16_t h;
    __builtin_memcpy(&h, &f, 2);
    return h;
#elif defined(__FLT16_MANT_DIG__)
    _Float16 f = static_cast<_Float16>(v);
    uint16_t h;
    __builtin_memcpy(&h, &f, 2);
    return h;
#else
    uint32_t bits;
    __builtin_memcpy(&bits, &v, 4);
    uint16_t sign = static_cast<uint16_t>((bits >> 16) & 0x8000u);
    int32_t  exp  = static_cast<int32_t>((bits >> 23) & 0xFFu) - 127 + 15;
    uint32_t mant = bits & 0x007FFFFFu;
    if (exp <= 0) return sign;
    if (exp >= 31) return static_cast<uint16_t>(sign | 0x7C00u);
    return static_cast<uint16_t>(sign | (uint32_t(exp) << 10) | ((mant + 0x1000u) >> 13));
#endif
}

} // namespace lore_embed
