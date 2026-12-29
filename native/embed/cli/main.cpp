#include "../include/lore_embed.h"
#include "protocol.h"

#include <chrono>
#include <cmath>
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
    if (count == 0 || count > 1024 || (kind_u8 != 0 && kind_u8 != 1)) return false;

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

bool parse_rerank_payload(
    const std::vector<uint8_t> & payload,
    uint32_t &                   req_id,
    const char * &               query_ptr,
    size_t &                     query_len,
    std::vector<const char *> &  doc_ptrs,
    std::vector<size_t> &        doc_lens) {
    if (payload.size() < 12) return false;
    const uint8_t * p = payload.data();
    const uint8_t * end = p + payload.size();
    uint32_t qlen = 0;
    std::memcpy(&req_id, p, 4); p += 4;
    std::memcpy(&qlen, p, 4); p += 4;
    if (static_cast<size_t>(end - p) < qlen + 4) return false;
    query_ptr = reinterpret_cast<const char *>(p);
    query_len = qlen;
    p += qlen;

    uint32_t count = 0;
    std::memcpy(&count, p, 4); p += 4;
    if (count == 0 || count > 64) return false;

    doc_ptrs.reserve(count);
    doc_lens.reserve(count);
    for (uint32_t i = 0; i < count; ++i) {
        if (static_cast<size_t>(end - p) < 4) return false;
        uint32_t dlen = 0;
        std::memcpy(&dlen, p, 4); p += 4;
        if (static_cast<size_t>(end - p) < dlen) return false;
        doc_ptrs.push_back(reinterpret_cast<const char *>(p));
        doc_lens.push_back(dlen);
        p += dlen;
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

    while (true) {
        PendingReq req;
        {
            std::unique_lock<std::mutex> lk(req_mu);
            if (eng != nullptr && idle_sleep_s > 0) {
                auto wake_deadline = last_work + std::chrono::seconds(idle_sleep_s);
                if (!req_cv.wait_until(lk, wake_deadline, [&]() { return !req_queue.empty(); })) {
                    // Reclaim model/GPU/scratch memory after idle window; next OP_ENCODE wakes transparently.
                    lk.unlock();
                    lore_embed_close(eng);
                    eng = nullptr;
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

        const uint32_t count = static_cast<uint32_t>(ptrs.size());
        vec_buf.resize(static_cast<size_t>(count) * dims);
        err_buf[0] = '\0';
        lore_embed_status est = lore_embed_encode_batch(
            eng,
            kind_u8 == 0 ? LORE_EMBED_KIND_QUERY : LORE_EMBED_KIND_DOCUMENT,
            ptrs.data(), lens.data(), count,
            vec_buf.data(), err_buf, sizeof(err_buf));
        last_work = std::chrono::steady_clock::now();

        if (est != LORE_EMBED_OK) {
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

int run_rerank_stdio_server(
    const std::string & model_path,
    int32_t             threads,
    lore_embed_device   device,
    int32_t             idle_sleep_s) {
    init_binary_stdio();
    lore_embed_options opts{};
    opts.model_path  = model_path.c_str();
    opts.threads     = threads;
    opts.device      = device;
    opts.max_context = 512;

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

    lore_rerank_engine * eng = nullptr;
    char err_buf[512] = {};
    lore_embed_status st = lore_rerank_open(&opts, &eng, err_buf, sizeof(err_buf));
    if (st != LORE_EMBED_OK || !eng) {
        write_error_frame(0, static_cast<uint32_t>(st), err_buf[0] ? err_buf : "failed to load reranker model");
        _Exit(1);
    }

    const uint32_t dims = 1u;
    const uint32_t mctx = lore_rerank_max_context(eng);
    {
        uint8_t ready_payload[9];
        ready_payload[0] = (lore_rerank_active_device(eng) == LORE_EMBED_DEVICE_METAL) ? 1u : 0u;
        std::memcpy(ready_payload + 1, &dims, 4);
        std::memcpy(ready_payload + 5, &mctx, 4);
        if (!write_frame(OP_READY, ready_payload, sizeof(ready_payload))) _Exit(0);
    }

    std::vector<float> score_buf;
    auto last_work = std::chrono::steady_clock::now();

    while (true) {
        PendingReq req;
        {
            std::unique_lock<std::mutex> lk(req_mu);
            if (eng != nullptr && idle_sleep_s > 0) {
                auto wake_deadline = last_work + std::chrono::seconds(idle_sleep_s);
                if (!req_cv.wait_until(lk, wake_deadline, [&]() { return !req_queue.empty(); })) {
                    lk.unlock();
                    lore_rerank_close(eng);
                    eng = nullptr;
                    std::vector<float>().swap(score_buf);
#if defined(__GLIBC__)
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

        if (req.op != OP_RERANK) {
            write_error_frame(0, LORE_EMBED_ERR_INVALID_ARG, "unknown frame opcode for rerank mode");
            continue;
        }

        uint32_t req_id = 0;
        const char * q_ptr = nullptr;
        size_t q_len = 0;
        std::vector<const char *> doc_ptrs;
        std::vector<size_t> doc_lens;
        if (!parse_rerank_payload(req.payload, req_id, q_ptr, q_len, doc_ptrs, doc_lens)) {
            write_error_frame(req_id, LORE_EMBED_ERR_INVALID_ARG, "malformed OP_RERANK payload");
            continue;
        }

        if (eng == nullptr) {
            err_buf[0] = '\0';
            st = lore_rerank_open(&opts, &eng, err_buf, sizeof(err_buf));
            if (st != LORE_EMBED_OK || !eng) {
                write_error_frame(req_id, static_cast<uint32_t>(st),
                                  err_buf[0] ? err_buf : "failed to reload reranker after idle sleep");
                continue;
            }
        }

        const uint32_t count = static_cast<uint32_t>(doc_ptrs.size());
        score_buf.resize(count);
        err_buf[0] = '\0';
        lore_embed_status rst = lore_rerank_score_batch(
            eng,
            q_ptr, q_len,
            doc_ptrs.data(), doc_lens.data(), count,
            score_buf.data(), err_buf, sizeof(err_buf));
        last_work = std::chrono::steady_clock::now();

        if (rst != LORE_EMBED_OK) {
            write_error_frame(req_id, static_cast<uint32_t>(rst),
                              err_buf[0] ? err_buf : "reranking failed");
            continue;
        }

        bool finite_ok = true;
        for (uint32_t i = 0; i < count; ++i) {
            if (!std::isfinite(score_buf[i])) {
                finite_ok = false;
                break;
            }
        }
        if (!finite_ok) {
            write_error_frame(req_id, LORE_EMBED_ERR_BACKEND, "non-finite rerank score");
            continue;
        }

        const uint32_t sbytes = static_cast<uint32_t>(count * sizeof(float));
        std::vector<uint8_t> resp(8 + sbytes);
        std::memcpy(resp.data() + 0, &req_id, 4);
        std::memcpy(resp.data() + 4, &count, 4);
        std::memcpy(resp.data() + 8, score_buf.data(), sbytes);
        if (!write_frame(OP_SCORES, resp.data(), static_cast<uint32_t>(resp.size()))) _Exit(0);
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
    std::string mode = "embed";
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
        } else if (arg == "--mode" && i + 1 < args.size()) {
            mode = args[++i];
            if (mode != "embed" && mode != "rerank") {
                std::fprintf(stderr, "invalid --mode: %s\n", mode.c_str());
                return 2;
            }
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
        std::fprintf(stderr, "usage: lore-model --stdio [--mode embed|rerank] --model <path> [--threads N] [--device auto|metal|cpu] [--idle-sleep-s S]\n");
        return 2;
    }

    if (mode == "rerank") {
        return run_rerank_stdio_server(model_path, threads, device, idle_sleep_s);
    }
    return run_stdio_server(model_path, threads, device, idle_sleep_s);
}
