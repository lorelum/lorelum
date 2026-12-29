#pragma once
#if defined(_WIN32) && defined(__x86_64__)
#include "../../core/backend.h"
#include "bridge.h"

namespace lore_embed {
class IntelNpu {
    NpuSession session{};
    void * library = nullptr;
    void * search_dir = nullptr;
public:
    ~IntelNpu();
    bool prepare(const GgufModel & model);
    bool encode(Backend & cpu, std::vector<std::vector<int32_t>> & docs, float * out, std::string & error);
};
} // namespace lore_embed
#endif
