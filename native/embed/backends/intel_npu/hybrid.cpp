#include "hybrid.h"
#include <algorithm>
#include <future>
#include <cstring>
#include <windows.h>

namespace lore_embed {
namespace {
bool weight(const void * model, const char * name, uint8_t * dest, size_t bytes) {
    auto tensor = static_cast<const GgufModel *>(model)->find_tensor(name);
    std::vector<uint16_t> fp16;
    std::string error;
    if (!tensor || !GgufModel::dequantize_to_f16(*tensor, fp16, error) || bytes != fp16.size() * 2) return false;
    std::memcpy(dest, fp16.data(), bytes);
    return true;
}
void lookup(const void * model, const int32_t * tokens, size_t count, float * out) {
    auto tensor = static_cast<const GgufModel *>(model)->find_tensor("token_embd.weight");
    for (size_t i = 0; i < count; ++i)
        GgufModel::dequantize_row_f32(*tensor, tokens[i], out + 384 * i);
}
} // namespace

IntelNpu::~IntelNpu() {
    if (session.state) session.destroy(session.state);
    if (library) FreeLibrary(static_cast<HMODULE>(library));
    if (search_dir) RemoveDllDirectory(search_dir);
}

bool IntelNpu::prepare(const GgufModel & model) {
    if (library || search_dir) return session.state != nullptr;
    const auto * root = _wgetenv(L"LORE_INTEL_NPU_ROOT");
    const auto * cache = _wgetenv(L"LORE_INTEL_NPU_CACHE");
    if (!root || !cache || !SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_USER_DIRS))
        return false;
    search_dir = AddDllDirectory(root);
    if (!search_dir) return false;
    const auto dll = std::wstring(root) + L"\\lore-npu.dll";
    auto mod = LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!mod) return false;
    library = mod;
    auto open = reinterpret_cast<OpenNpu>(GetProcAddress(mod, "open_npu"));
    int length = WideCharToMultiByte(CP_UTF8, 0, cache, -1, nullptr, 0, nullptr, nullptr);
    if (!open || !length) return false;
    std::string dir(length, '\0');
    if (!WideCharToMultiByte(CP_UTF8, 0, cache, -1, dir.data(), length, nullptr, nullptr)) return false;
    session = open({&model, weight, lookup}, root, dir.c_str());
    return session.state != nullptr;
}

bool IntelNpu::encode(Backend & cpu, std::vector<std::vector<int32_t>> & docs, float * out, std::string & error) {
    if (!session.state) { error = "Intel NPU unavailable"; return false; }
    std::vector<NpuDocument> device;
    std::vector<size_t> host;
    std::vector<std::vector<int32_t>> batch;
    for (size_t i = 0; i < docs.size(); ++i) {
        const auto n = docs[i].size();
        if (n > 128 && n <= 320) device.push_back({docs[i].data(), n, out + 384 * i});
        else { host.push_back(i); batch.push_back(std::move(docs[i])); }
    }
    if (device.empty()) return cpu.encode_batch(LORE_EMBED_KIND_DOCUMENT, batch, out, error);
    auto run = [&] { return session.encode(session.state, device.data(), device.size()); };
    std::vector<float> result(host.size() * 384);
    bool success;
    if (host.empty()) {
        success = run();
    } else {
        auto pending = std::async(std::launch::async, run);
        bool cpu_ok = cpu.encode_batch(LORE_EMBED_KIND_DOCUMENT, batch, result.data(), error);
        success = pending.get() && cpu_ok;
    }
    if (!success) {
        session.destroy(session.state);
        session = {};
        if (error.empty()) error = "Intel NPU inference failed";
        return false;
    }
    for (size_t i = 0; i < host.size(); ++i) std::copy_n(result.data() + 384 * i, 384, out + 384 * host[i]);
    return true;
}
} // namespace lore_embed
