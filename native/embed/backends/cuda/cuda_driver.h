#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <mutex>
#include <string>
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

constexpr CUresult CUDA_SUCCESS = 0;

constexpr unsigned int CU_CTX_SCHED_AUTO      = 0x00u;
constexpr unsigned int CU_STREAM_NON_BLOCKING = 0x01u;

enum CUdevice_attribute : int {
    CU_DEVICE_ATTRIBUTE_MAX_SHARED_MEMORY_PER_BLOCK = 8,
    CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT        = 16,
    CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR    = 75,
    CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR    = 76,
};

enum CUjit_option : int {
    CU_JIT_INFO_LOG_BUFFER             = 3,
    CU_JIT_INFO_LOG_BUFFER_SIZE_BYTES  = 4,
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

inline bool evaluate_cuda_device_eligibility(
    int           driver_version,
    int           cc_major,
    int           cc_minor,
    size_t        free_vram_bytes,
    std::string & reason) {
    if (driver_version < kMinCudaDriverVersion) {
        char buf[128];
        std::snprintf(buf, sizeof(buf),
                      "CUDA driver version %d.%d is older than required %d.%d",
                      driver_version / 1000, (driver_version % 1000) / 10,
                      kMinCudaDriverVersion / 1000, (kMinCudaDriverVersion % 1000) / 10);
        reason = buf;
        return false;
    }
    if (!is_compute_capability_supported(cc_major, cc_minor)) {
        char buf[128];
        std::snprintf(buf, sizeof(buf),
                      "CUDA compute capability %d.%d is below required %d.%d (sm_75)",
                      cc_major, cc_minor, kMinComputeCapMajor, kMinComputeCapMinor);
        reason = buf;
        return false;
    }
    if (free_vram_bytes < kMinFreeVramBytes) {
        char buf[128];
        std::snprintf(buf, sizeof(buf),
                      "CUDA free VRAM (%zu MiB) is below required %zu MiB",
                      free_vram_bytes / (1024ull * 1024ull),
                      kMinFreeVramBytes / (1024ull * 1024ull));
        reason = buf;
        return false;
    }
    reason.clear();
    return true;
}

struct CudaDriverApi {
    using FnCuInit                = CUresult(LORE_CUDAAPI *)(unsigned int);
    using FnCuDriverGetVersion    = CUresult(LORE_CUDAAPI *)(int *);
    using FnCuGetErrorName        = CUresult(LORE_CUDAAPI *)(CUresult, const char **);
    using FnCuGetErrorString      = CUresult(LORE_CUDAAPI *)(CUresult, const char **);
    using FnCuDeviceGetCount      = CUresult(LORE_CUDAAPI *)(int *);
    using FnCuDeviceGet           = CUresult(LORE_CUDAAPI *)(CUdevice *, int);
    using FnCuDeviceGetName       = CUresult(LORE_CUDAAPI *)(char *, int, CUdevice);
    using FnCuDeviceGetAttribute  = CUresult(LORE_CUDAAPI *)(int *, CUdevice_attribute, CUdevice);
    using FnCuMemGetInfo          = CUresult(LORE_CUDAAPI *)(size_t *, size_t *);
    using FnCuCtxCreate           = CUresult(LORE_CUDAAPI *)(CUcontext *, unsigned int, CUdevice);
    using FnCuCtxDestroy          = CUresult(LORE_CUDAAPI *)(CUcontext);
    using FnCuCtxPushCurrent      = CUresult(LORE_CUDAAPI *)(CUcontext);
    using FnCuCtxPopCurrent       = CUresult(LORE_CUDAAPI *)(CUcontext *);
    using FnCuModuleLoadDataEx    = CUresult(LORE_CUDAAPI *)(CUmodule *, const void *, unsigned int, CUjit_option *, void **);
    using FnCuModuleUnload        = CUresult(LORE_CUDAAPI *)(CUmodule);
    using FnCuModuleGetFunction   = CUresult(LORE_CUDAAPI *)(CUfunction *, CUmodule, const char *);
    using FnCuMemAlloc            = CUresult(LORE_CUDAAPI *)(CUdeviceptr *, size_t);
    using FnCuMemFree             = CUresult(LORE_CUDAAPI *)(CUdeviceptr);
    using FnCuMemAllocHost        = CUresult(LORE_CUDAAPI *)(void **, size_t);
    using FnCuMemFreeHost         = CUresult(LORE_CUDAAPI *)(void *);
    using FnCuMemcpyHtoD          = CUresult(LORE_CUDAAPI *)(CUdeviceptr, const void *, size_t);
    using FnCuMemcpyHtoDAsync     = CUresult(LORE_CUDAAPI *)(CUdeviceptr, const void *, size_t, CUstream);
    using FnCuMemcpyDtoHAsync     = CUresult(LORE_CUDAAPI *)(void *, CUdeviceptr, size_t, CUstream);
    using FnCuStreamCreate        = CUresult(LORE_CUDAAPI *)(CUstream *, unsigned int);
    using FnCuStreamSynchronize   = CUresult(LORE_CUDAAPI *)(CUstream);
    using FnCuStreamDestroy       = CUresult(LORE_CUDAAPI *)(CUstream);
    using FnCuLaunchKernel        = CUresult(LORE_CUDAAPI *)(
        CUfunction,
        unsigned int, unsigned int, unsigned int,
        unsigned int, unsigned int, unsigned int,
        unsigned int, CUstream, void **, void **);

    FnCuInit               cuInit               = nullptr;
    FnCuDriverGetVersion   cuDriverGetVersion   = nullptr;
    FnCuGetErrorName       cuGetErrorName       = nullptr;
    FnCuGetErrorString     cuGetErrorString     = nullptr;
    FnCuDeviceGetCount     cuDeviceGetCount     = nullptr;
    FnCuDeviceGet          cuDeviceGet          = nullptr;
    FnCuDeviceGetName      cuDeviceGetName      = nullptr;
    FnCuDeviceGetAttribute cuDeviceGetAttribute = nullptr;
    FnCuMemGetInfo         cuMemGetInfo         = nullptr;
    FnCuCtxCreate          cuCtxCreate          = nullptr;
    FnCuCtxDestroy         cuCtxDestroy         = nullptr;
    FnCuCtxPushCurrent     cuCtxPushCurrent     = nullptr;
    FnCuCtxPopCurrent      cuCtxPopCurrent      = nullptr;
    FnCuModuleLoadDataEx   cuModuleLoadDataEx   = nullptr;
    FnCuModuleUnload       cuModuleUnload       = nullptr;
    FnCuModuleGetFunction  cuModuleGetFunction  = nullptr;
    FnCuMemAlloc           cuMemAlloc           = nullptr;
    FnCuMemFree            cuMemFree            = nullptr;
    FnCuMemAllocHost       cuMemAllocHost       = nullptr;
    FnCuMemFreeHost        cuMemFreeHost        = nullptr;
    FnCuMemcpyHtoD         cuMemcpyHtoD         = nullptr;
    FnCuMemcpyHtoDAsync    cuMemcpyHtoDAsync    = nullptr;
    FnCuMemcpyDtoHAsync    cuMemcpyDtoHAsync    = nullptr;
    FnCuStreamCreate       cuStreamCreate       = nullptr;
    FnCuStreamSynchronize  cuStreamSynchronize  = nullptr;
    FnCuStreamDestroy      cuStreamDestroy      = nullptr;
    FnCuLaunchKernel       cuLaunchKernel       = nullptr;

    bool        loaded         = false;
    int         driver_version = 0;
    std::string load_error;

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

    static const CudaDriverApi & instance() {
        static CudaDriverApi api;
        static std::once_flag once;
        std::call_once(once, [&]() { api.init_once(); });
        return api;
    }

private:
    void init_once() {
#if defined(_WIN32)
        HMODULE lib = LoadLibraryA("nvcuda.dll");
        if (!lib) {
            load_error = "NVIDIA CUDA driver library (nvcuda.dll) not found";
            return;
        }
        auto load_sym = [&](const char * name) -> void * {
            return reinterpret_cast<void *>(GetProcAddress(lib, name));
        };
#else
        void * lib = dlopen("libcuda.so.1", RTLD_NOW | RTLD_LOCAL);
        if (!lib) {
            load_error = "NVIDIA CUDA driver library (libcuda.so.1) not found";
            return;
        }
        auto load_sym = [&](const char * name) -> void * {
            return dlsym(lib, name);
        };
#endif

#define LORE_LOAD_REQUIRED(field, sym)                                           \
    do {                                                                         \
        field = reinterpret_cast<decltype(field)>(load_sym(sym));                \
        if (!field) {                                                            \
            load_error = std::string("missing CUDA driver symbol: ") + (sym);    \
            return;                                                              \
        }                                                                        \
    } while (0)

        LORE_LOAD_REQUIRED(cuInit,               "cuInit");
        LORE_LOAD_REQUIRED(cuDriverGetVersion,   "cuDriverGetVersion");
        cuGetErrorName   = reinterpret_cast<FnCuGetErrorName>(load_sym("cuGetErrorName"));
        cuGetErrorString = reinterpret_cast<FnCuGetErrorString>(load_sym("cuGetErrorString"));
        LORE_LOAD_REQUIRED(cuDeviceGetCount,     "cuDeviceGetCount");
        LORE_LOAD_REQUIRED(cuDeviceGet,          "cuDeviceGet");
        LORE_LOAD_REQUIRED(cuDeviceGetName,      "cuDeviceGetName");
        LORE_LOAD_REQUIRED(cuDeviceGetAttribute, "cuDeviceGetAttribute");
        LORE_LOAD_REQUIRED(cuMemGetInfo,         "cuMemGetInfo_v2");
        LORE_LOAD_REQUIRED(cuCtxCreate,          "cuCtxCreate_v2");
        LORE_LOAD_REQUIRED(cuCtxDestroy,         "cuCtxDestroy_v2");
        LORE_LOAD_REQUIRED(cuCtxPushCurrent,     "cuCtxPushCurrent_v2");
        LORE_LOAD_REQUIRED(cuCtxPopCurrent,      "cuCtxPopCurrent_v2");
        LORE_LOAD_REQUIRED(cuModuleLoadDataEx,   "cuModuleLoadDataEx");
        LORE_LOAD_REQUIRED(cuModuleUnload,       "cuModuleUnload");
        LORE_LOAD_REQUIRED(cuModuleGetFunction,  "cuModuleGetFunction");
        LORE_LOAD_REQUIRED(cuMemAlloc,           "cuMemAlloc_v2");
        LORE_LOAD_REQUIRED(cuMemFree,            "cuMemFree_v2");
        LORE_LOAD_REQUIRED(cuMemAllocHost,       "cuMemAllocHost_v2");
        LORE_LOAD_REQUIRED(cuMemFreeHost,        "cuMemFreeHost");
        LORE_LOAD_REQUIRED(cuMemcpyHtoD,         "cuMemcpyHtoD_v2");
        LORE_LOAD_REQUIRED(cuMemcpyHtoDAsync,    "cuMemcpyHtoDAsync_v2");
        LORE_LOAD_REQUIRED(cuMemcpyDtoHAsync,    "cuMemcpyDtoHAsync_v2");
        LORE_LOAD_REQUIRED(cuStreamCreate,       "cuStreamCreate");
        LORE_LOAD_REQUIRED(cuStreamSynchronize,  "cuStreamSynchronize");
        LORE_LOAD_REQUIRED(cuStreamDestroy,      "cuStreamDestroy_v2");
        LORE_LOAD_REQUIRED(cuLaunchKernel,       "cuLaunchKernel");

#undef LORE_LOAD_REQUIRED

        CUresult r = cuInit(0);
        if (r != CUDA_SUCCESS) {
            load_error = format_error("cuInit", r);
            return;
        }
        r = cuDriverGetVersion(&driver_version);
        if (r != CUDA_SUCCESS) {
            load_error = format_error("cuDriverGetVersion", r);
            return;
        }
        if (driver_version < kMinCudaDriverVersion) {
            std::string reason;
            evaluate_cuda_device_eligibility(driver_version, kMinComputeCapMajor, kMinComputeCapMinor,
                                             kMinFreeVramBytes, reason);
            load_error = reason;
            return;
        }
        loaded = true;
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

// RAII owner for device memory (must be freed while owning context is current).
class DeviceBuffer {
public:
    DeviceBuffer() = default;
    DeviceBuffer(const CudaDriverApi * api, CUdeviceptr ptr, size_t bytes)
        : api_(api), ptr_(ptr), bytes_(bytes) {}
    ~DeviceBuffer() { reset(); }

    DeviceBuffer(const DeviceBuffer &) = delete;
    DeviceBuffer & operator=(const DeviceBuffer &) = delete;

    DeviceBuffer(DeviceBuffer && o) noexcept
        : api_(o.api_), ptr_(o.ptr_), bytes_(o.bytes_) {
        o.ptr_ = 0;
        o.bytes_ = 0;
    }
    DeviceBuffer & operator=(DeviceBuffer && o) noexcept {
        if (this != &o) {
            reset();
            api_ = o.api_;
            ptr_ = o.ptr_;
            bytes_ = o.bytes_;
            o.ptr_ = 0;
            o.bytes_ = 0;
        }
        return *this;
    }

    bool alloc(const CudaDriverApi & api, size_t bytes, std::string & err) {
        reset();
        const size_t n = std::max<size_t>(bytes, 64);
        CUdeviceptr p = 0;
        CUresult r = api.cuMemAlloc(&p, n);
        if (r != CUDA_SUCCESS) {
            err = api.format_error("cuMemAlloc", r);
            return false;
        }
        api_ = &api;
        ptr_ = p;
        bytes_ = n;
        return true;
    }

    void reset() {
        if (ptr_ != 0 && api_ != nullptr) {
            api_->cuMemFree(ptr_);
        }
        ptr_ = 0;
        bytes_ = 0;
    }

    CUdeviceptr ptr() const { return ptr_; }
    size_t      bytes() const { return bytes_; }
    explicit operator bool() const { return ptr_ != 0; }

private:
    const CudaDriverApi * api_   = nullptr;
    CUdeviceptr           ptr_   = 0;
    size_t                bytes_ = 0;
};

// RAII owner for page-locked host memory (must be freed while owning context is current).
class PinnedHostBuffer {
public:
    PinnedHostBuffer() = default;
    ~PinnedHostBuffer() { reset(); }

    PinnedHostBuffer(const PinnedHostBuffer &) = delete;
    PinnedHostBuffer & operator=(const PinnedHostBuffer &) = delete;

    PinnedHostBuffer(PinnedHostBuffer && o) noexcept
        : api_(o.api_), ptr_(o.ptr_), bytes_(o.bytes_) {
        o.ptr_ = nullptr;
        o.bytes_ = 0;
    }
    PinnedHostBuffer & operator=(PinnedHostBuffer && o) noexcept {
        if (this != &o) {
            reset();
            api_ = o.api_;
            ptr_ = o.ptr_;
            bytes_ = o.bytes_;
            o.ptr_ = nullptr;
            o.bytes_ = 0;
        }
        return *this;
    }

    bool alloc(const CudaDriverApi & api, size_t bytes, std::string & err) {
        reset();
        const size_t n = std::max<size_t>(bytes, 64);
        void * p = nullptr;
        CUresult r = api.cuMemAllocHost(&p, n);
        if (r != CUDA_SUCCESS) {
            err = api.format_error("cuMemAllocHost", r);
            return false;
        }
        api_ = &api;
        ptr_ = p;
        bytes_ = n;
        return true;
    }

    void reset() {
        if (ptr_ != nullptr && api_ != nullptr) {
            api_->cuMemFreeHost(ptr_);
        }
        ptr_ = nullptr;
        bytes_ = 0;
    }

    void * data() const { return ptr_; }
    size_t bytes() const { return bytes_; }
    explicit operator bool() const { return ptr_ != nullptr; }

private:
    const CudaDriverApi * api_   = nullptr;
    void *                ptr_   = nullptr;
    size_t                bytes_ = 0;
};

struct SelectedCudaDevice {
    CUdevice    device          = 0;
    CUcontext   context         = nullptr; // Created and popped off calling thread.
    int         cc_major        = 0;
    int         cc_minor        = 0;
    size_t      free_vram_bytes = 0;
    size_t      total_vram_bytes = 0;
    std::string name;
};

inline bool select_and_create_cuda_context(
    const CudaDriverApi & api,
    SelectedCudaDevice &  out,
    std::string &         err) {
    if (!api.loaded) {
        err = api.load_error.empty() ? "CUDA driver unavailable" : api.load_error;
        return false;
    }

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
            evaluate_cuda_device_eligibility(api.driver_version, major, minor,
                                             kMinFreeVramBytes, last_reject_reason);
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
