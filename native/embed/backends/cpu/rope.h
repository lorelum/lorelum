#pragma once

#include "../../core/gguf.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <mutex>
#include <vector>

namespace lore_embed::cpu {

// Thread-safe lazily extended NeoX RoPE sin/cos cache for global and SWA attention layers.
class RopeTable {
public:
    explicit RopeTable(const ModernBertHParams & hp) : hp_(hp) {}

    void ensure(int max_pos) {
        std::lock_guard<std::mutex> lk(mu_);
        if (max_pos <= max_pos_) return;
        int new_max = std::max(max_pos, max_pos_ * 2);
        const int half = static_cast<int>(hp_.head_dim / 2);
        cos_global_.resize(static_cast<size_t>(new_max) * half);
        sin_global_.resize(static_cast<size_t>(new_max) * half);
        cos_swa_.resize(static_cast<size_t>(new_max) * half);
        sin_swa_.resize(static_cast<size_t>(new_max) * half);

        for (int pos = max_pos_; pos < new_max; ++pos) {
            for (int i = 0; i < half; ++i) {
                float exp_v = -2.0f * static_cast<float>(i) / static_cast<float>(hp_.head_dim);
                float fg = static_cast<float>(pos) * std::pow(hp_.rope_freq_base, exp_v);
                float fs = static_cast<float>(pos) * std::pow(hp_.rope_freq_base_swa, exp_v);
                cos_global_[static_cast<size_t>(pos) * half + i] = std::cos(fg);
                sin_global_[static_cast<size_t>(pos) * half + i] = std::sin(fg);
                cos_swa_[static_cast<size_t>(pos) * half + i]    = std::cos(fs);
                sin_swa_[static_cast<size_t>(pos) * half + i]    = std::sin(fs);
            }
        }
        max_pos_ = new_max;
    }

    void extract_qkv(
        const float * __restrict qkv,
        int n_q,
        int n_kv,
        bool is_swa,
        float * __restrict Q,
        float * __restrict K,
        float * __restrict V) const {
        const int d_model  = static_cast<int>(hp_.n_embd);
        const int n_heads  = static_cast<int>(hp_.n_heads);
        const int head_dim = static_cast<int>(hp_.head_dim);
        const int half     = head_dim / 2;
        const float * cos_tbl = is_swa ? cos_swa_.data() : cos_global_.data();
        const float * sin_tbl = is_swa ? sin_swa_.data() : sin_global_.data();

        for (int t = 0; t < n_kv; ++t) {
            const float * row = qkv + static_cast<size_t>(t) * (3 * d_model);
            const float * ct  = cos_tbl + static_cast<size_t>(t) * half;
            const float * st  = sin_tbl + static_cast<size_t>(t) * half;
            for (int h = 0; h < n_heads; ++h) {
                if (t < n_q) {
                    const float * qs = row + h * head_dim;
                    float * qd = Q + (static_cast<size_t>(h) * n_q + t) * head_dim;
                    for (int i = 0; i < half; ++i) {
                        float x0 = qs[i];
                        float x1 = qs[i + half];
                        qd[i]        = x0 * ct[i] - x1 * st[i];
                        qd[i + half] = x0 * st[i] + x1 * ct[i];
                    }
                }
                const float * ks = row + d_model + h * head_dim;
                float * kd = K + (static_cast<size_t>(h) * n_kv + t) * head_dim;
                for (int i = 0; i < half; ++i) {
                    float x0 = ks[i];
                    float x1 = ks[i + half];
                    kd[i]        = x0 * ct[i] - x1 * st[i];
                    kd[i + half] = x0 * st[i] + x1 * ct[i];
                }
                std::memcpy(V + (static_cast<size_t>(h) * n_kv + t) * head_dim,
                            row + 2 * d_model + h * head_dim,
                            static_cast<size_t>(head_dim) * sizeof(float));
            }
        }
    }

private:
    ModernBertHParams  hp_;
    std::mutex         mu_;
    int                max_pos_ = 0;
    std::vector<float> cos_global_;
    std::vector<float> sin_global_;
    std::vector<float> cos_swa_;
    std::vector<float> sin_swa_;
};

} // namespace lore_embed::cpu
