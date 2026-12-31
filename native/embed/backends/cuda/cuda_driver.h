#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#define LORE_CUDAAPI __stdcall
#else
#include <dlfcn.h>
#define LORE_CUDAAPI
#endif

namespace lore_embed::cuda {

// Minimal stable CUDA Driver C ABI subset loaded dynamically at runtime from
// nvcuda.dll (Windows) or libcuda.so.1 (Linux) with zero link-time CUDA deps.

using CUresult    = int;
using CUdevice    = int;
using CUdeviceptr = uint64_t;

struct CUctx_st;
struct CUmod_st;
struct CUfunc_st;
struct CUstream_st;

using CUcontext  = CUctx_st *;
using CUmodule   = CUmod_st *;
using CUfunction = CUfunc_st *;
using CUstream   = CUstream_st *;

constexpr CUresult     CUDA_SUCCESS           = 0;
constexpr unsigned int CU_CTX_SCHED_AUTO      = 0x00u;
constexpr unsigned int CU_STREAM_NON_BLOCKING = 0x01u;

enum CUdevice_attribute : int {
    CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT     = 16,
    CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR = 75,
    CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR = 76,
};

enum CUjit_option : int {
    CU_JIT_ERROR_LOG_BUFFER            = 5,
    CU_JIT_ERROR_LOG_BUFFER_SIZE_BYTES = 6,
};

// Eligibility thresholds matching embedded PTX 7.8 (sm_75, CUDA 11.8+).
constexpr int    kMinCudaDriverVersion = 11080; // CUDA 11.8+ (R520+)
constexpr int    kMinComputeCapMajor   = 7;
constexpr int    kMinComputeCapMinor   = 5;     // Turing sm_75+
constexpr size_t kMinFreeVramBytes     = 512ull * 1024ull * 1024ull;

inline bool is_compute_capability_supported(int major, int minor) {
    return major > kMinComputeCapMajor ||
           (major == kMinComputeCapMajor && minor >= kMinComputeCapMinor);
}

inline std::string format_driver_version_error(int driver_version) {
    char buf[128];
    std::snprintf(buf, sizeof(buf),
                  "CUDA driver version %d.%d is older than required %d.%d",
                  driver_version / 1000, (driver_version % 1000) / 10,
                  kMinCudaDriverVersion / 1000, (kMinCudaDriverVersion % 1000) / 10);
    return std::string(buf);
}

inline std::string format_compute_cap_error(int cc_major, int cc_minor) {
    char buf[128];
    std::snprintf(buf, sizeof(buf),
                  "CUDA compute capability %d.%d is below required %d.%d (sm_75)",
                  cc_major, cc_minor, kMinComputeCapMajor, kMinComputeCapMinor);
    return std::string(buf);
}

inline std::string format_free_vram_error(size_t free_vram_bytes) {
    char buf[128];
    std::snprintf(buf, sizeof(buf),
                  "CUDA free VRAM (%zu MiB) is below required %zu MiB",
                  free_vram_bytes / (1024ull * 1024ull),
                  kMinFreeVramBytes / (1024ull * 1024ull));
    return std::string(buf);
}

inline bool evaluate_cuda_device_eligibility(
    int           driver_version,
    int           cc_major,
    int           cc_minor,
    size_t        free_vram_bytes,
    std::string & reason) {
    if (driver_version < kMinCudaDriverVersion) {
        reason = format_driver_version_error(driver_version);
        return false;
    }
    if (!is_compute_capability_supported(cc_major, cc_minor)) {
        reason = format_compute_cap_error(cc_major, cc_minor);
        return false;
    }
    if (free_vram_bytes < kMinFreeVramBytes) {
        reason = format_free_vram_error(free_vram_bytes);
        return false;
    }
    reason.clear();
    return true;
}

#define LORE_CUDA_REQUIRED_SYMBOLS(X)                                                                           \
    X(cuInit,               "cuInit",               (unsigned int))                                             \
    X(cuDriverGetVersion,   "cuDriverGetVersion",   (int *))                                                    \
    X(cuDeviceGetCount,     "cuDeviceGetCount",     (int *))                                                    \
    X(cuDeviceGet,          "cuDeviceGet",          (CUdevice *, int))                                          \
    X(cuDeviceGetName,      "cuDeviceGetName",      (char *, int, CUdevice))                                    \
    X(cuDeviceGetAttribute, "cuDeviceGetAttribute", (int *, CUdevice_attribute, CUdevice))                      \
    X(cuMemGetInfo,         "cuMemGetInfo_v2",      (size_t *, size_t *))                                       \
    X(cuCtxCreate,          "cuCtxCreate_v2",       (CUcontext *, unsigned int, CUdevice))                      \
    X(cuCtxDestroy,         "cuCtxDestroy_v2",      (CUcontext))                                                \
    X(cuCtxPushCurrent,     "cuCtxPushCurrent_v2",  (CUcontext))                                                \
    X(cuCtxPopCurrent,      "cuCtxPopCurrent_v2",   (CUcontext *))                                              \
    X(cuModuleLoadDataEx,   "cuModuleLoadDataEx",   (CUmodule *, const void *, unsigned int, CUjit_option *, void **)) \
    X(cuModuleUnload,       "cuModuleUnload",       (CUmodule))                                                 \
    X(cuModuleGetFunction,  "cuModuleGetFunction",  (CUfunction *, CUmodule, const char *))                     \
    X(cuMemAlloc,           "cuMemAlloc_v2",        (CUdeviceptr *, size_t))                                    \
    X(cuMemFree,            "cuMemFree_v2",         (CUdeviceptr))                                              \
    X(cuMemAllocHost,       "cuMemAllocHost_v2",    (void **, size_t))                                          \
    X(cuMemFreeHost,        "cuMemFreeHost",        (void *))                                                   \
    X(cuMemcpyHtoD,         "cuMemcpyHtoD_v2",      (CUdeviceptr, const void *, size_t))                        \
    X(cuMemcpyHtoDAsync,    "cuMemcpyHtoDAsync_v2", (CUdeviceptr, const void *, size_t, CUstream))              \
    X(cuMemcpyDtoHAsync,    "cuMemcpyDtoHAsync_v2", (void *, CUdeviceptr, size_t, CUstream))                    \
    X(cuStreamCreate,       "cuStreamCreate",       (CUstream *, unsigned int))                                 \
    X(cuStreamSynchronize,  "cuStreamSynchronize",  (CUstream))                                                 \
    X(cuStreamDestroy,      "cuStreamDestroy_v2",   (CUstream))                                                 \
    X(cuLaunchKernel,       "cuLaunchKernel",       (CUfunction, unsigned int, unsigned int, unsigned int, unsigned int, unsigned int, unsigned int, unsigned int, CUstream, void **, void **))

#define LORE_CUDA_OPTIONAL_SYMBOLS(X)                                                                           \
    X(cuGetErrorName,   "cuGetErrorName",   (CUresult, const char **))                                          \
    X(cuGetErrorString, "cuGetErrorString", (CUresult, const char **))

struct CudaDriverApi {
#define LORE_CUDA_DECLARE_FIELD(field, sym, params) \
    using Fn_##field = CUresult(LORE_CUDAAPI *) params; \
    Fn_##field field = nullptr;
    LORE_CUDA_REQUIRED_SYMBOLS(LORE_CUDA_DECLARE_FIELD)
    LORE_CUDA_OPTIONAL_SYMBOLS(LORE_CUDA_DECLARE_FIELD)
#undef LORE_CUDA_DECLARE_FIELD

    int driver_version = 0;

    std::string format_error(const char * op, CUresult res) const {
        const char * name = nullptr;
        const char * desc = nullptr;
        if (cuGetErrorName) cuGetErrorName(res, &name);
        if (cuGetErrorString) cuGetErrorString(res, &desc);
        char buf[256];
        if (name && desc) {
            std::snprintf(buf, sizeof(buf), "%s failed: %s (%s)", op, name, desc);
        } else if (name) {
            std::snprintf(buf, sizeof(buf), "%s failed: %s (%d)", op, name, res);
        } else {
            std::snprintf(buf, sizeof(buf), "%s failed: CUDA error %d", op, res);
        }
        return std::string(buf);
    }

    // Lazily loads the driver library and verifies cuInit + minimum driver version.
    // Transient failures release any uninitialized handle so later reloads can retry.
    static const CudaDriverApi * acquire(std::string & err) {
        static std::mutex mu;
        static CudaDriverApi api;
        static bool ready = false;

        std::lock_guard<std::mutex> lk(mu);
        if (ready) return &api;
        if (!api.try_init_locked(err)) return nullptr;
        ready = true;
        return &api;
    }

private:
    bool try_init_locked(std::string & err) {
#if defined(_WIN32)
        HMODULE lib = LoadLibraryA("nvcuda.dll");
        if (!lib) {
            err = "NVIDIA CUDA driver library (nvcuda.dll) not found";
            return false;
        }
        auto load_sym = [&](const char * name) -> void * {
            return reinterpret_cast<void *>(GetProcAddress(lib, name));
        };
        auto unload_lib = [&]() { FreeLibrary(lib); };
#else
        void * lib = dlopen("libcuda.so.1", RTLD_NOW | RTLD_LOCAL);
        if (!lib) {
            err = "NVIDIA CUDA driver library (libcuda.so.1) not found";
            return false;
        }
        auto load_sym = [&](const char * name) -> void * {
            return dlsym(lib, name);
        };
        auto unload_lib = [&]() { dlclose(lib); };
#endif

        auto clear_syms = [&]() {
#define LORE_CUDA_CLEAR_FIELD(field, sym, sig) field = nullptr;
            LORE_CUDA_REQUIRED_SYMBOLS(LORE_CUDA_CLEAR_FIELD)
            LORE_CUDA_OPTIONAL_SYMBOLS(LORE_CUDA_CLEAR_FIELD)
#undef LORE_CUDA_CLEAR_FIELD
            driver_version = 0;
        };

#define LORE_CUDA_LOAD_OPT(field, sym, params) field = reinterpret_cast<Fn_##field>(load_sym(sym));
        LORE_CUDA_OPTIONAL_SYMBOLS(LORE_CUDA_LOAD_OPT)
#undef LORE_CUDA_LOAD_OPT

#define LORE_CUDA_LOAD_REQ(field, sym, params)                                      \
    do {                                                                            \
        field = reinterpret_cast<Fn_##field>(load_sym(sym));                        \
        if (!field) {                                                               \
            err = std::string("missing CUDA driver symbol: ") + (sym);              \
            clear_syms();                                                           \
            unload_lib();                                                           \
            return false;                                                           \
        }                                                                           \
    } while (0);
        LORE_CUDA_REQUIRED_SYMBOLS(LORE_CUDA_LOAD_REQ)
#undef LORE_CUDA_LOAD_REQ

        CUresult r = cuInit(0);
        if (r != CUDA_SUCCESS) {
            err = format_error("cuInit", r);
            clear_syms();
            unload_lib();
            return false;
        }
        int ver = 0;
        r = cuDriverGetVersion(&ver);
        if (r != CUDA_SUCCESS) {
            err = format_error("cuDriverGetVersion", r);
            clear_syms();
            unload_lib();
            return false;
        }
        if (ver < kMinCudaDriverVersion) {
            err = format_driver_version_error(ver);
            clear_syms();
            unload_lib();
            return false;
        }
        driver_version = ver;
        // Keep library resident after successful cuInit so NVIDIA driver internal threads stay valid.
        return true;
    }
};

// RAII guard binding a CUcontext to the current thread for the duration of a call.
class ScopedCudaContext {
public:
    ScopedCudaContext(const CudaDriverApi & api, CUcontext ctx) : api_(api) {
        if (ctx && api_.cuCtxPushCurrent(ctx) == CUDA_SUCCESS) {
            pushed_ = true;
        }
    }
    ~ScopedCudaContext() {
        if (pushed_) {
            CUcontext popped = nullptr;
            api_.cuCtxPopCurrent(&popped);
        }
    }
    ScopedCudaContext(const ScopedCudaContext &) = delete;
    ScopedCudaContext & operator=(const ScopedCudaContext &) = delete;

    bool ok() const { return pushed_; }

private:
    const CudaDriverApi & api_;
    bool                  pushed_ = false;
};

struct DeviceAllocPolicy {
    static CUresult alloc(const CudaDriverApi & api, CUdeviceptr * out, size_t n) {
        return api.cuMemAlloc(out, n);
    }
    static void free(const CudaDriverApi & api, CUdeviceptr h) { api.cuMemFree(h); }
    static constexpr const char * op_name = "cuMemAlloc";
};

struct PinnedHostAllocPolicy {
    static CUresult alloc(const CudaDriverApi & api, void ** out, size_t n) {
        return api.cuMemAllocHost(out, n);
    }
    static void free(const CudaDriverApi & api, void * h) { api.cuMemFreeHost(h); }
    static constexpr const char * op_name = "cuMemAllocHost";
};

// Generic RAII owner for CUDA device or page-locked host allocations.
// Must be freed while the owning CUcontext is current (or detached if context was lost).
template <typename Handle, Handle NullVal, typename Policy>
class CudaBuffer {
public:
    CudaBuffer() = default;
    ~CudaBuffer() { reset(); }

    CudaBuffer(const CudaBuffer &) = delete;
    CudaBuffer & operator=(const CudaBuffer &) = delete;

    CudaBuffer(CudaBuffer && o) noexcept
        : api_(o.api_), handle_(o.handle_), bytes_(o.bytes_) {
        o.handle_ = NullVal;
        o.bytes_  = 0;
    }
    CudaBuffer & operator=(CudaBuffer && o) noexcept {
        if (this != &o) {
            reset();
            api_      = o.api_;
            handle_   = o.handle_;
            bytes_    = o.bytes_;
            o.handle_ = NullVal;
            o.bytes_  = 0;
        }
        return *this;
    }

    bool alloc(const CudaDriverApi & api, size_t bytes, std::string & err) {
        reset();
        const size_t n = std::max<size_t>(bytes, 64u);
        Handle h = NullVal;
        CUresult r = Policy::alloc(api, &h, n);
        if (r != CUDA_SUCCESS) {
            err = api.format_error(Policy::op_name, r);
            return false;
        }
        api_    = &api;
        handle_ = h;
        bytes_  = n;
        return true;
    }

    void reset() {
        if (handle_ != NullVal && api_ != nullptr) {
            Policy::free(*api_, handle_);
        }
        handle_ = NullVal;
        bytes_  = 0;
    }

    // Drop ownership without invoking CUDA free (used when the owning context cannot be bound).
    void detach() noexcept {
        handle_ = NullVal;
        bytes_  = 0;
    }

    Handle   handle() const { return handle_; }
    Handle   ptr() const { return handle_; }
    Handle   data() const { return handle_; }
    size_t   bytes() const { return bytes_; }
    explicit operator bool() const { return handle_ != NullVal; }

private:
    const CudaDriverApi * api_    = nullptr;
    Handle                handle_ = NullVal;
    size_t                bytes_  = 0;
};

using DeviceBuffer     = CudaBuffer<CUdeviceptr, 0, DeviceAllocPolicy>;
using PinnedHostBuffer = CudaBuffer<void *, nullptr, PinnedHostAllocPolicy>;

struct SelectedCudaDevice {
    CUdevice    device           = 0;
    CUcontext   context          = nullptr; // Created and popped off calling thread.
    int         cc_major         = 0;
    int         cc_minor         = 0;
    size_t      free_vram_bytes  = 0;
    size_t      total_vram_bytes = 0;
    std::string name;
};

inline bool select_and_create_cuda_context(
    const CudaDriverApi & api,
    SelectedCudaDevice &  out,
    std::string &         err) {
    int count = 0;
    CUresult r = api.cuDeviceGetCount(&count);
    if (r != CUDA_SUCCESS) {
        err = api.format_error("cuDeviceGetCount", r);
        return false;
    }
    if (count <= 0) {
        err = "no NVIDIA CUDA GPU detected";
        return false;
    }

    struct Candidate {
        CUdevice    dev;
        int         major;
        int         minor;
        int         sm_count;
        std::string name;
    };
    std::vector<Candidate> eligible_arch;
    std::string last_reject_reason;

    for (int i = 0; i < count; ++i) {
        CUdevice dev = 0;
        if (api.cuDeviceGet(&dev, i) != CUDA_SUCCESS) continue;
        int major = 0, minor = 0, sm_count = 0;
        if (api.cuDeviceGetAttribute(&major, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR, dev) != CUDA_SUCCESS ||
            api.cuDeviceGetAttribute(&minor, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR, dev) != CUDA_SUCCESS) {
            continue;
        }
        api.cuDeviceGetAttribute(&sm_count, CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT, dev);
        char name_buf[128] = {};
        api.cuDeviceGetName(name_buf, sizeof(name_buf), dev);

        if (!is_compute_capability_supported(major, minor)) {
            last_reject_reason = format_compute_cap_error(major, minor);
            continue;
        }
        eligible_arch.push_back({dev, major, minor, sm_count, std::string(name_buf)});
    }

    if (eligible_arch.empty()) {
        err = last_reject_reason.empty()
                  ? "no NVIDIA GPU with compute capability >= 7.5 (sm_75) found"
                  : last_reject_reason;
        return false;
    }

    // Prefer highest compute capability, then highest multiprocessor count.
    std::sort(eligible_arch.begin(), eligible_arch.end(), [](const Candidate & a, const Candidate & b) {
        if (a.major != b.major) return a.major > b.major;
        if (a.minor != b.minor) return a.minor > b.minor;
        return a.sm_count > b.sm_count;
    });

    for (const auto & cand : eligible_arch) {
        CUcontext ctx = nullptr;
        r = api.cuCtxCreate(&ctx, CU_CTX_SCHED_AUTO, cand.dev);
        if (r != CUDA_SUCCESS || !ctx) {
            last_reject_reason = api.format_error("cuCtxCreate", r);
            continue;
        }

        size_t free_bytes = 0, total_bytes = 0;
        r = api.cuMemGetInfo(&free_bytes, &total_bytes);
        CUcontext popped = nullptr;
        api.cuCtxPopCurrent(&popped);

        if (r != CUDA_SUCCESS) {
            api.cuCtxDestroy(ctx);
            last_reject_reason = api.format_error("cuMemGetInfo", r);
            continue;
        }

        std::string reason;
        if (!evaluate_cuda_device_eligibility(api.driver_version, cand.major, cand.minor,
                                              free_bytes, reason)) {
            api.cuCtxDestroy(ctx);
            last_reject_reason = cand.name + ": " + reason;
            continue;
        }

        out.device           = cand.dev;
        out.context          = ctx;
        out.cc_major         = cand.major;
        out.cc_minor         = cand.minor;
        out.free_vram_bytes  = free_bytes;
        out.total_vram_bytes = total_bytes;
        out.name             = cand.name;
        return true;
    }

    err = last_reject_reason.empty() ? "no eligible CUDA device available" : last_reject_reason;
    return false;
}

} // namespace lore_embed::cuda
