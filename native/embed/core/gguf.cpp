#include "gguf.h"

#include <cstring>
#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#if defined(__APPLE__)
#include <dispatch/dispatch.h>
#endif

namespace lore_embed {

namespace {

class Reader {
public:
    Reader(const uint8_t * base, size_t size) : base_(base), size_(size), pos_(0) {}

    bool can_read(size_t n) const { return n <= size_ && pos_ <= size_ - n; }
    size_t pos() const { return pos_; }

    template <typename T>
    bool read_pod(T & out) {
        if (!can_read(sizeof(T))) return false;
        std::memcpy(&out, base_ + pos_, sizeof(T));
        pos_ += sizeof(T);
        return true;
    }

    bool read_str(std::string & out) {
        uint64_t len = 0;
        if (!read_pod(len) || len > size_ - pos_) return false;
        out.assign(reinterpret_cast<const char *>(base_ + pos_), static_cast<size_t>(len));
        pos_ += static_cast<size_t>(len);
        return true;
    }

    bool skip_val(uint32_t type) {
        switch (type) {
            case 0: case 1: case 7: return advance(1);
            case 2: case 3: return advance(2);
            case 4: case 5: case 6: return advance(4);
            case 10: case 11: case 12: return advance(8);
            case 8: {
                uint64_t len = 0;
                if (!read_pod(len)) return false;
                return advance(static_cast<size_t>(len));
            }
            case 9: {
                uint32_t et = 0;
                uint64_t ln = 0;
                if (!read_pod(et) || !read_pod(ln)) return false;
                for (uint64_t i = 0; i < ln; ++i) {
                    if (!skip_val(et)) return false;
                }
                return true;
            }
            default:
                return false;
        }
    }

private:
    bool advance(size_t n) {
        if (!can_read(n)) return false;
        pos_ += n;
        return true;
    }

    const uint8_t * base_;
    size_t          size_;
    size_t          pos_;
};

size_t tensor_byte_size(GgmlType type, uint64_t n_elems) {
    if (n_elems == 0) return 0;
    auto mul_checked = [](uint64_t a, uint64_t b) -> size_t {
        if (b != 0 && a > static_cast<uint64_t>(SIZE_MAX) / b) return 0;
        return static_cast<size_t>(a * b);
    };
    switch (type) {
        case GgmlType::F32:  return mul_checked(n_elems, 4);
        case GgmlType::F16:  return mul_checked(n_elems, 2);
        case GgmlType::Q4_0: return (n_elems % 32 == 0) ? mul_checked(n_elems / 32, sizeof(BlockQ4_0)) : 0;
        case GgmlType::Q8_0: return (n_elems % 32 == 0) ? mul_checked(n_elems / 32, sizeof(BlockQ8_0)) : 0;
        case GgmlType::Q6_K: return (n_elems % 256 == 0) ? mul_checked(n_elems / 256, sizeof(BlockQ6_K)) : 0;
        default: return 0;
    }
}

void dequant_row_q6_k(const uint8_t * src, size_t cols, float * dst) {
    const BlockQ6_K * blks = reinterpret_cast<const BlockQ6_K *>(src);
    const size_t nb = cols / 256;
    for (size_t i = 0; i < nb; ++i) {
        const float d = fp16_bits_to_f32(blks[i].d);
        const uint8_t * ql = blks[i].ql;
        const uint8_t * qh = blks[i].qh;
        const int8_t *  sc = blks[i].scales;
        float * y = dst + i * 256;
        for (int n = 0; n < 256; n += 128) {
            for (int l = 0; l < 32; ++l) {
                const int is = l / 16;
                const int8_t q1 = static_cast<int8_t>((ql[l +  0] & 0x0Fu) | (((qh[l] >> 0) & 3u) << 4)) - 32;
                const int8_t q2 = static_cast<int8_t>((ql[l + 32] & 0x0Fu) | (((qh[l] >> 2) & 3u) << 4)) - 32;
                const int8_t q3 = static_cast<int8_t>((ql[l +  0] >> 4)    | (((qh[l] >> 4) & 3u) << 4)) - 32;
                const int8_t q4 = static_cast<int8_t>((ql[l + 32] >> 4)    | (((qh[l] >> 6) & 3u) << 4)) - 32;
                y[l +  0] = d * static_cast<float>(sc[is + 0]) * static_cast<float>(q1);
                y[l + 32] = d * static_cast<float>(sc[is + 2]) * static_cast<float>(q2);
                y[l + 64] = d * static_cast<float>(sc[is + 4]) * static_cast<float>(q3);
                y[l + 96] = d * static_cast<float>(sc[is + 6]) * static_cast<float>(q4);
            }
            y  += 128;
            ql += 64;
            qh += 32;
            sc += 8;
        }
    }
}

void dequant_row_impl(GgmlType type, const uint8_t * src, size_t cols, float * dst) {
    if (type == GgmlType::F32) {
        std::memcpy(dst, src, cols * sizeof(float));
    } else if (type == GgmlType::F16) {
        const uint16_t * h = reinterpret_cast<const uint16_t *>(src);
        for (size_t i = 0; i < cols; ++i) dst[i] = fp16_bits_to_f32(h[i]);
    } else if (type == GgmlType::Q4_0) {
        const BlockQ4_0 * blks = reinterpret_cast<const BlockQ4_0 *>(src);
        size_t nb = cols / 32;
        for (size_t b = 0; b < nb; ++b) {
            float d = fp16_bits_to_f32(blks[b].d);
            const uint8_t * qs = blks[b].qs;
            float * out = dst + b * 32;
            for (size_t j = 0; j < 16; ++j) {
                uint8_t v = qs[j];
                out[j]      = static_cast<float>(static_cast<int>(v & 0x0Fu) - 8) * d;
                out[j + 16] = static_cast<float>(static_cast<int>(v >> 4)    - 8) * d;
            }
        }
    } else if (type == GgmlType::Q8_0) {
        const BlockQ8_0 * blks = reinterpret_cast<const BlockQ8_0 *>(src);
        size_t nb = cols / 32;
        for (size_t b = 0; b < nb; ++b) {
            float d = fp16_bits_to_f32(blks[b].d);
            const int8_t * qs = blks[b].qs;
            float * out = dst + b * 32;
            for (size_t j = 0; j < 32; ++j) out[j] = static_cast<float>(qs[j]) * d;
        }
    } else if (type == GgmlType::Q6_K) {
        dequant_row_q6_k(src, cols, dst);
    }
}

void dequant_row_f16_impl(GgmlType type, const uint8_t * src, size_t cols, uint16_t * dst) {
    if (type == GgmlType::F16) {
        std::memcpy(dst, src, cols * sizeof(uint16_t));
    } else if (type == GgmlType::F32) {
        const float * f = reinterpret_cast<const float *>(src);
        for (size_t i = 0; i < cols; ++i) dst[i] = f32_to_fp16_bits(f[i]);
    } else if (type == GgmlType::Q4_0) {
        const BlockQ4_0 * blks = reinterpret_cast<const BlockQ4_0 *>(src);
        size_t nb = cols / 32;
        for (size_t b = 0; b < nb; ++b) {
            float d = fp16_bits_to_f32(blks[b].d);
            const uint8_t * qs = blks[b].qs;
            uint16_t * out = dst + b * 32;
            for (size_t j = 0; j < 16; ++j) {
                uint8_t v = qs[j];
                out[j]      = f32_to_fp16_bits(static_cast<float>(static_cast<int>(v & 0x0Fu) - 8) * d);
                out[j + 16] = f32_to_fp16_bits(static_cast<float>(static_cast<int>(v >> 4)    - 8) * d);
            }
        }
    } else if (type == GgmlType::Q8_0) {
        const BlockQ8_0 * blks = reinterpret_cast<const BlockQ8_0 *>(src);
        size_t nb = cols / 32;
        for (size_t b = 0; b < nb; ++b) {
            float d = fp16_bits_to_f32(blks[b].d);
            const int8_t * qs = blks[b].qs;
            uint16_t * out = dst + b * 32;
            for (size_t j = 0; j < 32; ++j) out[j] = f32_to_fp16_bits(static_cast<float>(qs[j]) * d);
        }
    } else if (type == GgmlType::Q6_K) {
        std::vector<float> tmp(cols);
        dequant_row_q6_k(src, cols, tmp.data());
        for (size_t i = 0; i < cols; ++i) dst[i] = f32_to_fp16_bits(tmp[i]);
    }
}

} // namespace

GgufModel::~GgufModel() {
#if defined(_WIN32)
    if (mapped_ptr_ != nullptr) {
        UnmapViewOfFile(mapped_ptr_);
    }
#else
    if (mapped_ptr_ != nullptr && mapped_ptr_ != MAP_FAILED) {
        munmap(mapped_ptr_, mapped_size_);
    }
#endif
}

bool GgufModel::load(const std::string & path, std::string & err) {
#if defined(_WIN32)
    int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.c_str(), -1, nullptr, 0);
    if (wlen <= 0) {
        err = "invalid UTF-8 model path";
        return false;
    }
    std::wstring wpath(static_cast<size_t>(wlen), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.c_str(), -1, wpath.data(), wlen);
    HANDLE hfile = CreateFileW(
        wpath.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hfile == INVALID_HANDLE_VALUE) {
        err = "cannot open model file";
        return false;
    }
    LARGE_INTEGER fsize{};
    if (!GetFileSizeEx(hfile, &fsize) || fsize.QuadPart < 24) {
        CloseHandle(hfile);
        err = "invalid model file size";
        return false;
    }
    mapped_size_ = static_cast<size_t>(fsize.QuadPart);
    HANDLE hmap = CreateFileMappingW(hfile, nullptr, PAGE_READONLY, 0, 0, nullptr);
    CloseHandle(hfile);
    if (!hmap) {
        err = "CreateFileMapping failed on model file";
        return false;
    }
    mapped_ptr_ = MapViewOfFile(hmap, FILE_MAP_READ, 0, 0, 0);
    CloseHandle(hmap);
    if (mapped_ptr_ == nullptr) {
        err = "MapViewOfFile failed on model file";
        return false;
    }
#else
    int fd = open(path.c_str(), O_RDONLY);
    if (fd < 0) {
        err = "cannot open model file";
        return false;
    }
    struct stat st {};
    if (fstat(fd, &st) != 0 || st.st_size < 24) {
        close(fd);
        err = "invalid model file size";
        return false;
    }
    mapped_size_ = static_cast<size_t>(st.st_size);
    mapped_ptr_ = mmap(nullptr, mapped_size_, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (mapped_ptr_ == MAP_FAILED) {
        mapped_ptr_ = nullptr;
        err = "mmap failed on model file";
        return false;
    }
#endif

    const uint8_t * base = static_cast<const uint8_t *>(mapped_ptr_);
    if (std::memcmp(base, "GGUF", 4) != 0) {
        err = "invalid GGUF magic";
        return false;
    }

    Reader rd(base, mapped_size_);
    uint32_t magic = 0, version = 0;
    uint64_t n_tensors = 0, n_kv = 0;
    if (!rd.read_pod(magic) || !rd.read_pod(version) || !rd.read_pod(n_tensors) || !rd.read_pod(n_kv)) {
        err = "truncated GGUF header";
        return false;
    }
    if (version < 2 || version > 3) {
        err = "unsupported GGUF version";
        return false;
    }

    uint64_t alignment = 32;
    std::string arch;
    for (uint64_t i = 0; i < n_kv; ++i) {
        std::string key;
        uint32_t type = 0;
        if (!rd.read_str(key) || !rd.read_pod(type)) {
            err = "truncated GGUF KV entry";
            return false;
        }
        auto read_u32 = [&](uint32_t & dst) -> bool { return type == 4 && rd.read_pod(dst); };
        auto read_i32_any = [&](int32_t & dst) -> bool {
            if (type != 4 && type != 5) return false;
            uint32_t v = 0;
            if (!rd.read_pod(v)) return false;
            dst = static_cast<int32_t>(v);
            return true;
        };
        auto read_f32 = [&](float & dst) -> bool { return type == 6 && rd.read_pod(dst); };
        auto read_bool = [&](bool & dst) -> bool {
            uint8_t b = 0;
            if (type != 7 || !rd.read_pod(b)) return false;
            dst = (b != 0);
            return true;
        };

        if (key == "general.alignment" && type == 4) {
            uint32_t a = 32;
            if (!rd.read_pod(a) || a == 0 || (a & (a - 1)) != 0) { err = "invalid alignment"; return false; }
            alignment = a;
        } else if (key == "general.architecture" && type == 8) {
            if (!rd.read_str(arch)) { err = "invalid architecture"; return false; }
        } else if (key == "modern-bert.block_count" || key == "bert.block_count") {
            if (!read_u32(hparams_.n_layers)) return false;
        } else if (key == "modern-bert.context_length" || key == "bert.context_length") {
            if (!read_u32(hparams_.context_length)) return false;
        } else if (key == "modern-bert.embedding_length" || key == "bert.embedding_length") {
            if (!read_u32(hparams_.n_embd)) return false;
        } else if (key == "modern-bert.feed_forward_length" || key == "bert.feed_forward_length") {
            if (!read_u32(hparams_.n_ff)) return false;
        } else if (key == "modern-bert.attention.head_count" || key == "bert.attention.head_count") {
            if (!read_u32(hparams_.n_heads)) return false;
        } else if (key == "modern-bert.rope.freq_base") {
            if (!read_f32(hparams_.rope_freq_base)) return false;
        } else if (key == "modern-bert.rope.freq_base_swa") {
            if (!read_f32(hparams_.rope_freq_base_swa)) return false;
        } else if (key == "modern-bert.attention.layer_norm_epsilon" || key == "bert.attention.layer_norm_epsilon") {
            if (!read_f32(hparams_.norm_eps)) return false;
        } else if (key == "modern-bert.pooling_type" || key == "bert.pooling_type") {
            if (!read_u32(hparams_.pooling_type)) return false;
        } else if (key == "bert.attention.causal") {
            if (!read_bool(hparams_.causal)) return false;
        } else if (key == "modern-bert.attention.sliding_window") {
            if (!read_u32(hparams_.swa_window)) return false;
        } else if (key == "modern-bert.attention.sliding_window_pattern") {
            if (!read_u32(hparams_.swa_pattern)) return false;
        } else if (key == "modern-bert.vocab_size" || key == "bert.vocab_size") {
            if (!read_u32(hparams_.n_vocab)) return false;
        } else if (key == "modern-bert.hidden_activation" && type == 8) {
            if (!rd.read_str(hparams_.hidden_activation)) return false;
        } else if (key == "tokenizer.ggml.model" && type == 8) {
            if (!rd.read_str(hparams_.tokenizer_model)) return false;
        } else if (key == "tokenizer.ggml.pre" && type == 8) {
            if (!rd.read_str(hparams_.tokenizer_pre)) return false;
        } else if (key == "tokenizer.ggml.add_bos_token") {
            if (!read_bool(hparams_.add_bos)) return false;
        } else if (key == "tokenizer.ggml.add_eos_token") {
            if (!read_bool(hparams_.add_eos)) return false;
        } else if (key == "tokenizer.ggml.add_space_prefix") {
            if (!read_bool(hparams_.add_space_prefix)) return false;
        } else if (key == "tokenizer.ggml.remove_extra_whitespaces") {
            if (!read_bool(hparams_.remove_extra_whitespaces)) return false;
        } else if (key == "tokenizer.ggml.bos_token_id") {
            if (!read_i32_any(hparams_.bos_token_id)) return false;
        } else if (key == "tokenizer.ggml.eos_token_id") {
            if (!read_i32_any(hparams_.eos_token_id)) return false;
        } else if (key == "tokenizer.ggml.padding_token_id") {
            if (!read_i32_any(hparams_.pad_token_id)) return false;
        } else if (key == "tokenizer.ggml.unknown_token_id") {
            if (!read_i32_any(hparams_.unk_token_id)) return false;
        } else if (key == "tokenizer.ggml.seperator_token_id" || key == "tokenizer.ggml.separator_token_id") {
            if (!read_i32_any(hparams_.sep_token_id)) return false;
        } else if (key == "tokenizer.ggml.cls_token_id") {
            if (!read_i32_any(hparams_.cls_token_id)) return false;
        } else if (key == "tokenizer.ggml.tokens" && type == 9) {
            uint32_t et = 0; uint64_t ln = 0;
            if (!rd.read_pod(et) || !rd.read_pod(ln) || et != 8) { err = "invalid vocab tokens"; return false; }
            tok_meta_.tokens.resize(static_cast<size_t>(ln));
            for (uint64_t j = 0; j < ln; ++j) {
                if (!rd.read_str(tok_meta_.tokens[static_cast<size_t>(j)])) return false;
            }
        } else if (key == "tokenizer.ggml.scores" && type == 9) {
            uint32_t et = 0; uint64_t ln = 0;
            if (!rd.read_pod(et) || !rd.read_pod(ln) || et != 6) { err = "invalid token scores"; return false; }
            tok_meta_.scores.resize(static_cast<size_t>(ln));
            for (uint64_t j = 0; j < ln; ++j) {
                if (!rd.read_pod(tok_meta_.scores[static_cast<size_t>(j)])) return false;
            }
        } else if (key == "tokenizer.ggml.token_type" && type == 9) {
            uint32_t et = 0; uint64_t ln = 0;
            if (!rd.read_pod(et) || !rd.read_pod(ln) || (et != 5 && et != 4)) { err = "invalid token types"; return false; }
            tok_meta_.token_types.resize(static_cast<size_t>(ln));
            for (uint64_t j = 0; j < ln; ++j) {
                int32_t tt = 0;
                if (!rd.read_pod(tt)) return false;
                tok_meta_.token_types[static_cast<size_t>(j)] = tt;
            }
        } else if (key == "tokenizer.ggml.merges" && type == 9) {
            uint32_t et = 0; uint64_t ln = 0;
            if (!rd.read_pod(et) || !rd.read_pod(ln) || et != 8) { err = "invalid merges"; return false; }
            tok_meta_.merges.resize(static_cast<size_t>(ln));
            for (uint64_t j = 0; j < ln; ++j) {
                if (!rd.read_str(tok_meta_.merges[static_cast<size_t>(j)])) return false;
            }
        } else if (key == "tokenizer.ggml.precompiled_charsmap" && type == 9) {
            uint32_t et = 0; uint64_t ln = 0;
            if (!rd.read_pod(et) || !rd.read_pod(ln) || et != 0) { err = "invalid precompiled charsmap"; return false; }
            tok_meta_.precompiled_charsmap.resize(static_cast<size_t>(ln));
            for (uint64_t j = 0; j < ln; ++j) {
                if (!rd.read_pod(tok_meta_.precompiled_charsmap[static_cast<size_t>(j)])) return false;
            }
        } else {
            if (!rd.skip_val(type)) {
                err = "failed skipping GGUF KV: " + key;
                return false;
            }
        }
    }

    if (arch == "modern-bert") {
        arch_ = ModelArch::MODERN_BERT;
    } else if (arch == "bert") {
        arch_ = ModelArch::BERT_RERANKER;
    } else {
        err = "unsupported model architecture: " + arch;
        return false;
    }
    if (hparams_.n_layers == 0 || hparams_.n_embd == 0 || hparams_.n_heads == 0 ||
        hparams_.n_embd % hparams_.n_heads != 0) {
        err = "invalid model hyperparameters";
        return false;
    }
    hparams_.head_dim = hparams_.n_embd / hparams_.n_heads;
    if (hparams_.n_vocab == 0) hparams_.n_vocab = static_cast<uint32_t>(tok_meta_.tokens.size());

    std::vector<GgufTensor> list;
    list.reserve(static_cast<size_t>(n_tensors));
    for (uint64_t i = 0; i < n_tensors; ++i) {
        GgufTensor t;
        uint32_t nd = 0;
        uint32_t tt = 0;
        if (!rd.read_str(t.name) || !rd.read_pod(nd) || nd == 0 || nd > 4) {
            err = "invalid tensor header";
            return false;
        }
        t.dims.resize(nd);
        uint64_t n_elems = 1;
        for (uint32_t d = 0; d < nd; ++d) {
            if (!rd.read_pod(t.dims[d]) || t.dims[d] == 0) { err = "invalid tensor dims"; return false; }
            if (n_elems > UINT64_MAX / t.dims[d]) { err = "tensor element count overflow"; return false; }
            n_elems *= t.dims[d];
        }
        if (!rd.read_pod(tt) || !rd.read_pod(t.offset)) {
            err = "truncated tensor type/offset";
            return false;
        }
        t.type = static_cast<GgmlType>(tt);
        t.nbytes = tensor_byte_size(t.type, n_elems);
        if (t.nbytes == 0) {
            err = "unsupported tensor dtype for " + t.name;
            return false;
        }
        list.push_back(std::move(t));
    }

    size_t data_start = (rd.pos() + static_cast<size_t>(alignment) - 1) & ~(static_cast<size_t>(alignment) - 1);
    if (data_start > mapped_size_) {
        err = "GGUF data offset beyond EOF";
        return false;
    }
    for (auto & t : list) {
        if (t.offset > mapped_size_ - data_start || t.nbytes > mapped_size_ - data_start - t.offset) {
            err = "tensor data out of bounds: " + t.name;
            return false;
        }
        t.data = base + data_start + t.offset;
        tensors_[t.name] = std::move(t);
    }

    auto check_1d = [&](const std::string & name, uint64_t d0) -> bool {
        const auto * t = find_tensor(name);
        if (!t || t->dims.size() != 1 || t->dims[0] != d0) {
            err = "missing or mismatched 1D tensor: " + name;
            return false;
        }
        return true;
    };
    auto check_2d = [&](const std::string & name, uint64_t d0, uint64_t d1) -> bool {
        const auto * t = find_tensor(name);
        if (!t || t->dims.size() != 2 || t->dims[0] != d0 || t->dims[1] != d1) {
            err = "missing or mismatched 2D tensor: " + name;
            return false;
        }
        if ((t->type == GgmlType::Q4_0 || t->type == GgmlType::Q8_0) && (d0 % 32 != 0)) {
            err = "quantized tensor row width not multiple of 32: " + name;
            return false;
        }
        if (t->type == GgmlType::Q6_K && (d0 % 256 != 0)) {
            err = "Q6_K tensor row width not multiple of 256: " + name;
            return false;
        }
        return true;
    };

    if (hparams_.n_vocab == 0 || hparams_.n_ff == 0) {
        err = "invalid vocabulary or FFN dimension";
        return false;
    }

    if (arch_ == ModelArch::MODERN_BERT) {
        if (!check_2d("token_embd.weight", hparams_.n_embd, hparams_.n_vocab) ||
            !check_1d("token_embd_norm.weight", hparams_.n_embd) ||
            !check_1d("output_norm.weight", hparams_.n_embd)) {
            return false;
        }
        for (uint32_t l = 0; l < hparams_.n_layers; ++l) {
            std::string pre = "blk." + std::to_string(l) + ".";
            if (l > 0 && !check_1d(pre + "attn_norm.weight", hparams_.n_embd)) return false;
            if (!check_1d(pre + "ffn_norm.weight", hparams_.n_embd) ||
                !check_2d(pre + "attn_qkv.weight", hparams_.n_embd, 3ull * hparams_.n_embd) ||
                !check_2d(pre + "attn_output.weight", hparams_.n_embd, hparams_.n_embd) ||
                !check_2d(pre + "ffn_up.weight", hparams_.n_embd, 2ull * hparams_.n_ff) ||
                !check_2d(pre + "ffn_down.weight", hparams_.n_ff, hparams_.n_embd)) {
                return false;
            }
        }
        return true;
    }

    // BERT / XLM-RoBERTa sequence classification reranker validation
    if (hparams_.context_length == 0) {
        err = "invalid BERT reranker context_length";
        return false;
    }
    if (!check_2d("token_embd.weight", hparams_.n_embd, hparams_.n_vocab) ||
        !check_2d("position_embd.weight", hparams_.n_embd, hparams_.context_length) ||
        !check_1d("token_embd_norm.weight", hparams_.n_embd) ||
        !check_1d("token_embd_norm.bias", hparams_.n_embd)) {
        return false;
    }
    const auto * tt = find_tensor("token_types.weight");
    if (!tt || tt->dims[0] != hparams_.n_embd || (tt->dims.size() != 1 && tt->dims.size() != 2)) {
        err = "missing or mismatched token_types.weight";
        return false;
    }
    for (uint32_t l = 0; l < hparams_.n_layers; ++l) {
        std::string pre = "blk." + std::to_string(l) + ".";
        if (!check_2d(pre + "attn_q.weight", hparams_.n_embd, hparams_.n_embd) ||
            !check_1d(pre + "attn_q.bias", hparams_.n_embd) ||
            !check_2d(pre + "attn_k.weight", hparams_.n_embd, hparams_.n_embd) ||
            !check_1d(pre + "attn_k.bias", hparams_.n_embd) ||
            !check_2d(pre + "attn_v.weight", hparams_.n_embd, hparams_.n_embd) ||
            !check_1d(pre + "attn_v.bias", hparams_.n_embd) ||
            !check_2d(pre + "attn_output.weight", hparams_.n_embd, hparams_.n_embd) ||
            !check_1d(pre + "attn_output.bias", hparams_.n_embd) ||
            !check_1d(pre + "attn_output_norm.weight", hparams_.n_embd) ||
            !check_1d(pre + "attn_output_norm.bias", hparams_.n_embd) ||
            !check_2d(pre + "ffn_up.weight", hparams_.n_embd, hparams_.n_ff) ||
            !check_1d(pre + "ffn_up.bias", hparams_.n_ff) ||
            !check_2d(pre + "ffn_down.weight", hparams_.n_ff, hparams_.n_embd) ||
            !check_1d(pre + "ffn_down.bias", hparams_.n_embd) ||
            !check_1d(pre + "layer_output_norm.weight", hparams_.n_embd) ||
            !check_1d(pre + "layer_output_norm.bias", hparams_.n_embd)) {
            return false;
        }
    }
    if (!check_2d("cls.weight", hparams_.n_embd, hparams_.n_embd) ||
        !check_1d("cls.bias", hparams_.n_embd) ||
        !check_1d("cls.output.bias", 1)) {
        return false;
    }
    const auto * cls_out = find_tensor("cls.output.weight");
    if (!cls_out ||
        !((cls_out->dims.size() == 1 && cls_out->dims[0] == hparams_.n_embd) ||
          (cls_out->dims.size() == 2 && cls_out->dims[0] == hparams_.n_embd && cls_out->dims[1] == 1))) {
        err = "missing or mismatched cls.output.weight";
        return false;
    }
    return true;
}

const GgufTensor * GgufModel::find_tensor(const std::string & name) const {
    auto it = tensors_.find(name);
    return it == tensors_.end() ? nullptr : &it->second;
}

bool GgufModel::dequantize_to_f32(const GgufTensor & t, std::vector<float> & out, std::string & err) {
    uint64_t cols = t.dims[0];
    uint64_t rows = 1;
    for (size_t i = 1; i < t.dims.size(); ++i) rows *= t.dims[i];
    if ((t.type == GgmlType::Q4_0 || t.type == GgmlType::Q8_0) && (cols % 32 != 0)) {
        err = "quantized tensor row width not multiple of 32: " + t.name;
        return false;
    }
    if (t.type == GgmlType::Q6_K && (cols % 256 != 0)) {
        err = "Q6_K tensor row width not multiple of 256: " + t.name;
        return false;
    }
    out.resize(static_cast<size_t>(rows * cols));
    size_t row_bytes = tensor_byte_size(t.type, cols);
    float * dst_ptr = out.data();
    const uint8_t * src_ptr = t.data;
    GgmlType dtype = t.type;
#if defined(__APPLE__)
    if (rows >= 64) {
        dispatch_apply(static_cast<size_t>(rows), dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t r) {
            dequant_row_impl(dtype, src_ptr + r * row_bytes, static_cast<size_t>(cols), dst_ptr + r * cols);
        });
        return true;
    }
#endif
    for (size_t r = 0; r < static_cast<size_t>(rows); ++r) {
        dequant_row_impl(dtype, src_ptr + r * row_bytes, static_cast<size_t>(cols), dst_ptr + r * cols);
    }
    return true;
}

bool GgufModel::dequantize_to_f16(const GgufTensor & t, std::vector<uint16_t> & out, std::string & err) {
    uint64_t cols = t.dims[0];
    uint64_t rows = 1;
    for (size_t i = 1; i < t.dims.size(); ++i) rows *= t.dims[i];
    if ((t.type == GgmlType::Q4_0 || t.type == GgmlType::Q8_0) && (cols % 32 != 0)) {
        err = "quantized tensor row width not multiple of 32: " + t.name;
        return false;
    }
    if (t.type == GgmlType::Q6_K && (cols % 256 != 0)) {
        err = "Q6_K tensor row width not multiple of 256: " + t.name;
        return false;
    }
    out.resize(static_cast<size_t>(rows * cols));
    size_t row_bytes = tensor_byte_size(t.type, cols);
    uint16_t * dst_ptr = out.data();
    const uint8_t * src_ptr = t.data;
    GgmlType dtype = t.type;
#if defined(__APPLE__)
    if (rows >= 64) {
        dispatch_apply(static_cast<size_t>(rows), dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^(size_t r) {
            dequant_row_f16_impl(dtype, src_ptr + r * row_bytes, static_cast<size_t>(cols), dst_ptr + r * cols);
        });
        return true;
    }
#endif
    for (size_t r = 0; r < static_cast<size_t>(rows); ++r) {
        dequant_row_f16_impl(dtype, src_ptr + r * row_bytes, static_cast<size_t>(cols), dst_ptr + r * cols);
    }
    return true;
}

void GgufModel::dequantize_row_f32(const GgufTensor & t, size_t row_idx, float * dst) {
    size_t cols = static_cast<size_t>(t.dims[0]);
    size_t row_bytes = tensor_byte_size(t.type, cols);
    dequant_row_impl(t.type, t.data + row_idx * row_bytes, cols, dst);
}

} // namespace lore_embed
