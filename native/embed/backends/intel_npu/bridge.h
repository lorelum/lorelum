#pragma once
#include <cstdint>
#include <cstddef>

// POD only: the host owns GGUF storage and all token/output buffers.
struct NpuModel {
    const void * model;
    bool (*weight)(const void *, const char *, uint8_t *, size_t);
    void (*lookup)(const void *, const int32_t *, size_t, float *);
};
struct NpuDocument {
    const int32_t * tokens;
    size_t count;
    float * output;
};
struct NpuSession {
    void * state;
    bool (*encode)(void *, const NpuDocument *, size_t);
    void (*destroy)(void *);
};
#ifdef _WIN32
using NpuPathChar = wchar_t;
#define NPU_EXPORT __declspec(dllexport)
#else
using NpuPathChar = char;
#define NPU_EXPORT __attribute__((visibility("default")))
#endif
constexpr size_t kNpuTokens = 320;
using OpenNpu = NpuSession (*)(NpuModel, const NpuPathChar *, const char *);
