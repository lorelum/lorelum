#pragma once
#ifdef LORE_INTEL_NPU
#include "../../core/backend.h"
#include "bridge.h"

namespace lore_embed {
class IntelNpu {
    NpuSession session{};
    void * library = nullptr;
#ifdef _WIN32
    void * search_dir = nullptr;
#endif
public:
    bool ready() const { return session.state != nullptr; }
    ~IntelNpu();
    bool prepare(const GgufModel & model);
    bool encode(Backend & cpu, std::vector<std::vector<int32_t>> & docs, float * out, std::string & error);
};
} // namespace lore_embed
#endif
