#include "bridge.h"
#include <openvino/c/openvino.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <memory>
#include <stdexcept>
#include <vector>

namespace {
using std::filesystem::path;
void check(ov_status_e status) {
    if (status != OK) throw std::runtime_error(ov_get_error_info(status));
}

template<class T, auto release> struct Handle {
    T * ptr = nullptr;
    Handle() = default;
    Handle(const Handle &) = delete;
    ~Handle() { if (ptr) release(ptr); }
};

// The shipped IR has no model weights. Only the verified GGUF supplies them.
void compile(ov_core_t * core, NpuModel model, const path & dir, int n, const char * cache,
             ov_compiled_model_t ** compiled) {
    const auto stem = std::to_string(n);
    std::ifstream layout(dir / (stem + ".map"));
    std::ifstream bin(dir / (stem + ".bin"), std::ios::binary);
    std::ifstream xml(dir / (stem + ".xml"), std::ios::binary);
    bin.exceptions(std::ios::failbit | std::ios::badbit);
    std::string ir(std::istreambuf_iterator<char>(xml), {});
    size_t total, pos = 0, offset, bytes;
    std::string name;
    if (!(layout >> total)) throw std::runtime_error("missing graph layout");
    std::vector<uint8_t> data(total);
    while (layout >> offset >> bytes >> name) {
        if (offset < pos || offset > total || bytes > total - offset ||
            !model.weight(model.model, name.c_str(), data.data() + offset, bytes))
            throw std::runtime_error("incompatible GGUF tensor");
        bin.read(reinterpret_cast<char *>(data.data() + pos), offset - pos);
        pos = offset + bytes;
    }
    bin.read(reinterpret_cast<char *>(data.data() + pos), total - pos);
    int64_t length = static_cast<int64_t>(total);
    Handle<ov_tensor_t, ov_tensor_free> weights;
    Handle<ov_model_t, ov_model_free> graph;
    check(ov_tensor_create_from_host_ptr(U8, {1, &length}, data.data(), &weights.ptr));
    check(ov_core_read_model_from_memory_buffer(core, ir.data(), ir.size(), weights.ptr, &graph.ptr));
    check(ov_core_compile_model(core, graph.ptr, "NPU", 2, compiled, "CACHE_DIR", cache));
}

struct Request {
    Handle<ov_infer_request_t, ov_infer_request_free> request;
    float * output = nullptr;

    // Never copy a failed batch's results into host memory, even during teardown.
    void discard() noexcept {
        if (!output) return;
        output = nullptr;
        ov_infer_request_cancel(request.ptr);
        ov_infer_request_wait(request.ptr);
    }

    void finish() {
        if (!output) return;
        check(ov_infer_request_wait(request.ptr));
        Handle<ov_tensor_t, ov_tensor_free> tensor;
        check(ov_infer_request_get_output_tensor(request.ptr, &tensor.ptr));
        void * data;
        check(ov_tensor_data(tensor.ptr, &data));
        auto cls = static_cast<const float *>(data);
        float norm = 0;
        for (int i = 0; i < 384; ++i) norm += cls[i] * cls[i];
        if (!(norm > 0) || !std::isfinite(norm)) throw std::runtime_error("invalid NPU output");
        const float scale = 1.0f / std::sqrt(norm);
        for (int i = 0; i < 384; ++i) output[i] = cls[i] * scale;
        output = nullptr;
    }

    void start(NpuModel model, const NpuDocument & doc, size_t n) {
        finish();
        for (int index = 0; index < 2; ++index) {
            Handle<ov_tensor_t, ov_tensor_free> tensor;
            check(ov_infer_request_get_input_tensor_by_index(request.ptr, index, &tensor.ptr));
            void * raw;
            check(ov_tensor_data(tensor.ptr, &raw));
            auto data = static_cast<float *>(raw);
            if (index == 0) {
                model.lookup(model.model, doc.tokens, doc.count, data);
                std::fill(data + doc.count * 384, data + n * 384, 0.f);
            } else {
                std::fill_n(data, doc.count, 0.f);
                std::fill(data + doc.count, data + n, -10000.f);
            }
        }
        check(ov_infer_request_start_async(request.ptr));
        output = doc.output;
    }
};

struct Bucket {
    Handle<ov_compiled_model_t, ov_compiled_model_free> compiled;
    std::array<Request, 4> requests;
};
struct Session {
    NpuModel model;
    Handle<ov_core_t, ov_core_free> core;
    std::array<Bucket, 3> buckets;
};
bool encode(void * state, const NpuDocument * docs, size_t count) {
    auto & session = *static_cast<Session *>(state);
    try {
        size_t next[3] = {};
        for (size_t i = 0; i < count; ++i) {
            size_t b = (docs[i].count - 129) / 64;
            auto & queue = session.buckets.at(b).requests;
            queue[next[b]++ % queue.size()].start(session.model, docs[i], 192 + 64 * b);
        }
        for (auto & bucket : session.buckets) for (auto & r : bucket.requests) r.finish();
        return true;
    } catch (const std::exception & error) {
        for (auto & bucket : session.buckets) for (auto & r : bucket.requests) r.discard();
        std::fprintf(stderr, "Intel NPU inference: %.160s\n", error.what());
        return false;
    }
}
} // namespace

extern "C" __declspec(dllexport) NpuSession open_npu(NpuModel model, const wchar_t * dir, const char * cache) {
    try {
        auto s = std::make_unique<Session>();
        s->model = model;
        check(ov_core_create(&s->core.ptr));
        ov_available_devices_t devices{};
        check(ov_core_get_available_devices(s->core.ptr, &devices));
        bool found = false;
        for (size_t i = 0; i < devices.size; ++i) found |= std::string_view(devices.devices[i]) == "NPU";
        ov_available_devices_free(&devices);
        if (!found) return {};
        int n = 192;
        for (auto & b : s->buckets) {
            compile(s->core.ptr, model, dir, n, cache, &b.compiled.ptr);
            for (auto & r : b.requests) check(ov_compiled_model_create_infer_request(b.compiled.ptr, &r.request.ptr));
            n += 64;
        }
        return {s.release(), encode, [](void * p) { delete static_cast<Session *>(p); }};
    } catch (const std::exception & error) {
        std::fprintf(stderr, "Intel NPU preparation: %.160s\n", error.what());
        return {};
    }
}
