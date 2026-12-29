#include "../include/lore_embed.h"
#include "protocol.h"

#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#elif defined(__GLIBC__)
#include <malloc.h>
#endif

#ifndef LORE_EMBED_VERSION
#define LORE_EMBED_VERSION "0.1.0"
#endif
#ifndef LORE_EMBED_BUILD_COMMIT
#define LORE_EMBED_BUILD_COMMIT "dev"
#endif

#if defined(_WIN32) && defined(__x86_64__)
bool prepare_intel_npu(lore_embed_engine *);
#endif

namespace {

using namespace lore_embed::cli;

struct PendingReq {
    uint8_t              op = 0;
    std::vector<uint8_t> payload;
};

bool parse_encode_payload(
    const std::vector<uint8_t> & payload,
    uint32_t &                   req_id,
    uint8_t &                    kind_u8,
    std::vector<const char *> &  ptrs,
    std::vector<size_t> &        lens) {
    if (payload.size() < 9) return false;
    const uint8_t * p = payload.data();
    const uint8_t * end = p + payload.size();
    uint32_t count = 0;
    std::memcpy(&req_id, p, 4); p += 4;
    kind_u8 = *p++;
    std::memcpy(&count, p, 4); p += 4;
#if defined(_WIN32) && defined(__x86_64__)
    if (kind_u8 > LORE_EMBED_KIND_HYBRID_DOCUMENT) return false;
#else
    if (kind_u8 > LORE_EMBED_KIND_DOCUMENT) return false;
#endif
    if (count == 0 || count > 1024) return false;

    ptrs.reserve(count);
    lens.reserve(count);
    for (uint32_t i = 0; i < count; ++i) {
        if (static_cast<size_t>(end - p) < 4) return false;
        uint32_t blen = 0;
        std::memcpy(&blen, p, 4); p += 4;
        if (static_cast<size_t>(end - p) < blen) return false;
        ptrs.push_back(reinterpret_cast<const char *>(p));
        lens.push_back(blen);
        p += blen;
    }
    return p == end;
}

int run_stdio_server(
    const std::string & model_path,
    int32_t             threads,
    lore_embed_device   device,
    int32_t             idle_sleep_s) {
    init_binary_stdio();
    lore_embed_options opts{};
    opts.model_path  = model_path.c_str();
    opts.threads     = threads;
    opts.device      = device;
#if !defined(__APPLE__) && (defined(__x86_64__) || defined(_M_X64))
    // Limit x64 CPU attention workspace, independently of the model's declared context.
    opts.max_context = 4096;
#else
    opts.max_context = 0;
#endif

    // Start parent-death watcher BEFORE loading model so owner death during startup exits immediately.
    // Bounded queue ensures reader thread never blocks on request execution and always observes stdin EOF.
    constexpr size_t kMaxQueuedReqs = 4;
    std::mutex req_mu;
    std::condition_variable req_cv;
    std::deque<PendingReq> req_queue;

    std::thread reader([&]() {
        while (true) {
            uint8_t hdr[8];
            if (!read_exact(kStdinFd, hdr, sizeof(hdr))) _Exit(0);
            if (hdr[0] != kMagic0 || hdr[1] != kMagic1) _Exit(2);
            uint8_t op = hdr[2];
            uint32_t len = 0;
            std::memcpy(&len, hdr + 4, 4);
            if (len > kMaxFrameBytes) _Exit(2);
            std::vector<uint8_t> payload(len);
            if (len > 0 && !read_exact(kStdinFd, payload.data(), len)) _Exit(0);
            {
                std::lock_guard<std::mutex> lk(req_mu);
                if (req_queue.size() >= kMaxQueuedReqs) _Exit(2);
                req_queue.push_back({op, std::move(payload)});
            }
            req_cv.notify_one();
        }
    });
    reader.detach();

    lore_embed_engine * eng = nullptr;
    char err_buf[512] = {};
    lore_embed_status st = lore_embed_open(&opts, &eng, err_buf, sizeof(err_buf));
    if (st != LORE_EMBED_OK || !eng) {
        write_error_frame(0, static_cast<uint32_t>(st), err_buf[0] ? err_buf : "failed to load model");
        _Exit(1);
    }

    const uint32_t dims = lore_embed_dimensions(eng);
    const uint32_t mctx = lore_embed_max_context(eng);
    {
        uint8_t ready_payload[9];
        ready_payload[0] = (lore_embed_active_device(eng) == LORE_EMBED_DEVICE_METAL) ? 1u : 0u;
        std::memcpy(ready_payload + 1, &dims, 4);
        std::memcpy(ready_payload + 5, &mctx, 4);
        if (!write_frame(OP_READY, ready_payload, sizeof(ready_payload))) _Exit(0);
    }

    std::vector<float> vec_buf;
    auto last_work = std::chrono::steady_clock::now();
#if defined(_WIN32) && defined(__x86_64__)
    bool npu_ready = false;
    bool preparing = false;
    std::thread compiler;
#endif

    while (true) {
        PendingReq req;
        {
            std::unique_lock<std::mutex> lk(req_mu);
#if defined(_WIN32) && defined(__x86_64__)
            // The compiler borrows the model. Serve CPU requests while it owns that borrow.
            if (compiler.joinable()) {
                req_cv.wait(lk, [&] { return !preparing || !req_queue.empty(); });
                if (!preparing) {
                    compiler.join();
                    last_work = std::chrono::steady_clock::now();
                    write_frame(npu_ready ? OP_NPU_READY : OP_NPU_UNAVAILABLE, nullptr, 0);
                    continue;
                }
            }
#endif
            if (eng != nullptr && idle_sleep_s > 0) {
                auto wake_deadline = last_work + std::chrono::seconds(idle_sleep_s);
                if (!req_cv.wait_until(lk, wake_deadline, [&]() { return !req_queue.empty(); })) {
                    // Reclaim model/GPU/scratch memory after idle window; next OP_ENCODE wakes transparently.
                    lk.unlock();
                    lore_embed_close(eng);
                    eng = nullptr;
#if defined(_WIN32) && defined(__x86_64__)
                    if (npu_ready) write_frame(OP_NPU_UNAVAILABLE, nullptr, 0);
                    npu_ready = false;
#endif
                    std::vector<float>().swap(vec_buf);
#if defined(__GLIBC__)
                    // Release fragmented glibc heap arenas (e.g. tokenizer buffers) back to the OS.
                    malloc_trim(0);
#endif
                    continue;
                }
            } else {
                req_cv.wait(lk, [&]() { return !req_queue.empty(); });
            }
            req = std::move(req_queue.front());
            req_queue.pop_front();
        }

        if (req.op == OP_PING) {
            if (!write_frame(OP_PONG, req.payload.data(), static_cast<uint32_t>(req.payload.size()))) _Exit(0);
            continue;
        }

#if defined(_WIN32) && defined(__x86_64__)
        if (req.op == OP_PREPARE_NPU) {
            if (compiler.joinable()) continue; // One completion satisfies all waiters.
            if (npu_ready || !eng || !req.payload.empty() || opts.device != LORE_EMBED_DEVICE_AUTO) {
                write_frame(npu_ready ? OP_NPU_READY : OP_NPU_UNAVAILABLE, nullptr, 0);
                continue;
            }
            preparing = true;
            compiler = std::thread([&, eng]() {
                bool ok = false;
                try {
                    ok = prepare_intel_npu(eng);
                } catch (const std::exception & ex) {
                    std::fprintf(stderr, "NPU initialization: %.160s\n", ex.what());
                }
                {
                    std::lock_guard<std::mutex> lock(req_mu);
                    npu_ready = ok;
                    preparing = false;
                }
                req_cv.notify_one();
            });
            continue;
        }
#endif
        if (req.op != OP_ENCODE) {
            write_error_frame(0, LORE_EMBED_ERR_INVALID_ARG, "unknown frame opcode");
            continue;
        }

        uint32_t req_id = 0;
        uint8_t kind_u8 = 0;
        std::vector<const char *> ptrs;
        std::vector<size_t> lens;
        if (!parse_encode_payload(req.payload, req_id, kind_u8, ptrs, lens)) {
            write_error_frame(req_id, LORE_EMBED_ERR_INVALID_ARG, "malformed OP_ENCODE payload");
            continue;
        }

        if (eng == nullptr) {
            err_buf[0] = '\0';
            st = lore_embed_open(&opts, &eng, err_buf, sizeof(err_buf));
            if (st != LORE_EMBED_OK || !eng) {
                write_error_frame(req_id, static_cast<uint32_t>(st),
                                  err_buf[0] ? err_buf : "failed to reload model after idle sleep");
                continue;
            }
        }

#if defined(_WIN32) && defined(__x86_64__)
        if (kind_u8 == LORE_EMBED_KIND_HYBRID_DOCUMENT && (compiler.joinable() || !npu_ready)) {
            write_error_frame(req_id, LORE_EMBED_ERR_BACKEND, "Intel NPU unavailable");
            continue;
        }
#endif
        const uint32_t count = static_cast<uint32_t>(ptrs.size());
        vec_buf.resize(static_cast<size_t>(count) * dims);
        err_buf[0] = '\0';
        lore_embed_status est = lore_embed_encode_batch(
            eng,
            static_cast<lore_embed_input_kind>(kind_u8),
            ptrs.data(), lens.data(), count,
            vec_buf.data(), err_buf, sizeof(err_buf));
        last_work = std::chrono::steady_clock::now();

        if (est != LORE_EMBED_OK) {
#if defined(_WIN32) && defined(__x86_64__)
            if (kind_u8 == LORE_EMBED_KIND_HYBRID_DOCUMENT && est == LORE_EMBED_ERR_BACKEND) {
                npu_ready = false;
                write_frame(OP_NPU_UNAVAILABLE, nullptr, 0);
            }
#endif
            write_error_frame(req_id, static_cast<uint32_t>(est),
                              err_buf[0] ? err_buf : "embedding failed");
            continue;
        }

        uint32_t vbytes = static_cast<uint32_t>(vec_buf.size() * sizeof(float));
        std::vector<uint8_t> resp(12 + vbytes);
        std::memcpy(resp.data() + 0, &req_id, 4);
        std::memcpy(resp.data() + 4, &count, 4);
        std::memcpy(resp.data() + 8, &dims, 4);
        std::memcpy(resp.data() + 12, vec_buf.data(), vbytes);
        if (!write_frame(OP_VECTORS, resp.data(), static_cast<uint32_t>(resp.size()))) _Exit(0);
    }
}

std::vector<std::string> get_utf8_args(int argc, char ** argv) {
#if defined(_WIN32)
    int wargc = 0;
    LPWSTR * wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (wargv) {
        std::vector<std::string> out;
        out.reserve(static_cast<size_t>(wargc));
        for (int i = 0; i < wargc; ++i) {
            int n = WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, nullptr, 0, nullptr, nullptr);
            if (n > 1) {
                std::string s(static_cast<size_t>(n - 1), '\0');
                WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, s.data(), n, nullptr, nullptr);
                out.push_back(std::move(s));
            } else {
                out.emplace_back();
            }
        }
        LocalFree(wargv);
        return out;
    }
#endif
    std::vector<std::string> out;
    out.reserve(static_cast<size_t>(argc));
    for (int i = 0; i < argc; ++i) out.emplace_back(argv[i]);
    return out;
}

} // namespace

int main(int argc, char ** argv) {
    const std::vector<std::string> args = get_utf8_args(argc, argv);
    bool stdio_mode = false;
    bool version_mode = false;
    std::string model_path;
    int32_t threads = 4;
    int32_t idle_sleep_s = 60;
    lore_embed_device device = LORE_EMBED_DEVICE_AUTO;

    for (size_t i = 1; i < args.size(); ++i) {
        const std::string & arg = args[i];
        if (arg == "--version" || arg == "-v") {
            version_mode = true;
        } else if (arg == "--stdio") {
            stdio_mode = true;
        } else if ((arg == "--model" || arg == "-m") && i + 1 < args.size()) {
            model_path = args[++i];
        } else if ((arg == "--threads" || arg == "-t") && i + 1 < args.size()) {
            threads = std::atoi(args[++i].c_str());
        } else if (arg == "--idle-sleep-s" && i + 1 < args.size()) {
            idle_sleep_s = std::atoi(args[++i].c_str());
        } else if (arg == "--device" && i + 1 < args.size()) {
            const std::string & dv = args[++i];
            if (dv == "cpu") device = LORE_EMBED_DEVICE_CPU;
            else if (dv == "metal") device = LORE_EMBED_DEVICE_METAL;
            else if (dv == "auto") device = LORE_EMBED_DEVICE_AUTO;
            else {
                std::fprintf(stderr, "invalid --device: %s\n", dv.c_str());
                return 2;
            }
        } else {
            std::fprintf(stderr, "unknown argument: %s\n", arg.c_str());
            return 2;
        }
    }

    if (version_mode) {
        std::printf("lore-model %s (%s)\n", LORE_EMBED_VERSION, LORE_EMBED_BUILD_COMMIT);
        return 0;
    }

    if (!stdio_mode || model_path.empty()) {
        std::fprintf(stderr, "usage: lore-model --stdio --model <path> [--threads N] [--device auto|metal|cpu] [--idle-sleep-s S]\n");
        return 2;
    }

    return run_stdio_server(model_path, threads, device, idle_sleep_s);
}
