#include "hybrid.h"
#include <algorithm>
#include <future>
#include <cstring>
#include <cstdlib>
#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif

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
#ifdef _WIN32
    if (library) FreeLibrary(static_cast<HMODULE>(library));
    if (search_dir) RemoveDllDirectory(search_dir);
#else
    if (library) dlclose(library);
#endif
}

bool IntelNpu::prepare(const GgufModel & model) {
    if (library) return ready();
#ifdef _WIN32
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
    auto open = reinterpret_cast<OpenNpu>(reinterpret_cast<void *>(GetProcAddress(mod, "open_npu")));
    int length = WideCharToMultiByte(CP_UTF8, 0, cache, -1, nullptr, 0, nullptr, nullptr);
    if (!open || !length) return false;
    std::string dir(length, '\0');
    if (!WideCharToMultiByte(CP_UTF8, 0, cache, -1, dir.data(), length, nullptr, nullptr)) return false;
    session = open({&model, weight, lookup}, root, dir.c_str());
#else
    const auto * root = std::getenv("LORE_INTEL_NPU_ROOT");
    const auto * cache = std::getenv("LORE_INTEL_NPU_CACHE");
    if (!root || *root != '/' || !cache) return false;
    library = dlopen((std::string(root) + "/liblore-npu.so").c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!library) return false;
    auto open = reinterpret_cast<OpenNpu>(dlsym(library, "open_npu"));
    if (!open) return false;
    session = open({&model, weight, lookup}, root, cache);
#endif
    return ready();
}

bool IntelNpu::encode(Backend & cpu, std::vector<std::vector<int32_t>> & docs, float * out, std::string & error) {
    // Charge the padded shape, not the shorter input. Leave at least half of
    // each batch's token work on CPU even when every document fits the graph.
    size_t tokens = 0;
    for (const auto & doc : docs) tokens += doc.size();
    const size_t limit = tokens / (2 * kNpuTokens);
    std::vector<NpuDocument> device;
    for (size_t i = 0; i < docs.size() && device.size() < limit; ++i) {
        const auto n = docs[i].size();
        if (n > 128 && n <= kNpuTokens) device.push_back({docs[i].data(), n, out + 384 * i});
    }
    if (device.empty()) return cpu.encode_batch(LORE_EMBED_KIND_DOCUMENT, docs, out, error);

    // Keep selected token buffers in docs until all requests have finished.
    std::vector<std::vector<int32_t>> host;
    host.reserve(docs.size() - device.size());
    for (size_t i = 0, next = 0; i < docs.size(); ++i) {
        if (next < device.size() && device[next].output == out + 384 * i) ++next;
        else host.push_back(std::move(docs[i]));
    }
    std::vector<float> result(host.size() * 384);
    auto pending = std::async(std::launch::async, [&] {
        return session.encode(session.state, device.data(), device.size());
    });
    const bool cpu_ok = cpu.encode_batch(LORE_EMBED_KIND_DOCUMENT, host, result.data(), error);
    const bool device_ok = pending.get();
    if (!device_ok) {
        session.destroy(session.state);
        session = {};
    }
    if (!cpu_ok) return false;
    host.clear();
    for (size_t i = 0, j = 0, next = 0; i < docs.size(); ++i) {
        if (next < device.size() && device[next].output == out + 384 * i) {
            ++next;
            if (!device_ok) host.push_back(std::move(docs[i]));
        } else {
            std::copy_n(result.data() + 384 * j++, 384, out + 384 * i);
        }
    }
    if (device_ok) return true;
    result.resize(device.size() * 384);
    if (!cpu.encode_batch(LORE_EMBED_KIND_DOCUMENT, host, result.data(), error)) return false;
    for (size_t i = 0; i < device.size(); ++i)
        std::copy_n(result.data() + 384 * i, 384, device[i].output);
    return true;
}
} // namespace lore_embed
