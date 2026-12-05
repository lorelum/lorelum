#include "../include/lore_embed.h"

#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <mutex>
#include <string>
#include <thread>
#include <unistd.h>
#include <vector>

#ifndef LORE_EMBED_VERSION
#define LORE_EMBED_VERSION "0.1.0"
#endif
#ifndef LORE_EMBED_BUILD_COMMIT
#define LORE_EMBED_BUILD_COMMIT "dev"
#endif

namespace {

constexpr uint8_t kMagic0 = 'L';
constexpr uint8_t kMagic1 = 'E';

enum FrameOp : uint8_t {
    OP_READY   = 1,
    OP_ENCODE  = 2,
    OP_VECTORS = 3,
    OP_ERROR   = 4,
    OP_PING    = 5,
    OP_PONG    = 6,
};

constexpr uint32_t kMaxFrameBytes = 64u * 1024u * 1024u; // 64 MiB hard cap

bool read_exact(int fd, void * dst, size_t n) {
    uint8_t * p = static_cast<uint8_t *>(dst);
    size_t got = 0;
    while (got < n) {
        ssize_t r = ::read(fd, p + got, n - got);
        if (r == 0) return false; // EOF -> parent closed stdin!
        if (r < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        got += static_cast<size_t>(r);
    }
    return true;
}

bool write_exact(int fd, const void * src, size_t n) {
    const uint8_t * p = static_cast<const uint8_t *>(src);
    size_t sent = 0;
    while (sent < n) {
        ssize_t w = ::write(fd, p + sent, n - sent);
        if (w < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        sent += static_cast<size_t>(w);
    }
    return true;
}

bool write_frame(uint8_t op, const void * payload, uint32_t len) {
    uint8_t hdr[8];
    hdr[0] = kMagic0;
    hdr[1] = kMagic1;
    hdr[2] = op;
    hdr[3] = 0;
    std::memcpy(hdr + 4, &len, 4);
    if (!write_exact(STDOUT_FILENO, hdr, sizeof(hdr))) return false;
    if (len > 0 && !write_exact(STDOUT_FILENO, payload, len)) return false;
    return true;
}

void write_error_frame(uint32_t req_id, uint32_t code, const std::string & msg) {
    uint32_t mlen = static_cast<uint32_t>(std::min<size_t>(msg.size(), 1024));
    std::vector<uint8_t> buf(12 + mlen);
    std::memcpy(buf.data() + 0, &req_id, 4);
    std::memcpy(buf.data() + 4, &code, 4);
    std::memcpy(buf.data() + 8, &mlen, 4);
    if (mlen > 0) std::memcpy(buf.data() + 12, msg.data(), mlen);
    write_frame(OP_ERROR, buf.data(), static_cast<uint32_t>(buf.size()));
}

int run_stdio_server(const std::string & model_path, int32_t threads, lore_embed_device device) {
    // Dedicated reader thread handles stdin EOF immediately (even while GPU/CPU is mid-batch!)
    // Wait: single-threaded framing is safe AND if stdin EOF arrives during compute we want _Exit(0) immediately!
    // Solution: reader thread owns STDIN_FILENO; main thread executes requests off a 1-slot handoff,
    // so if parent dies mid-batch, reader thread sees EOF immediately and calls _Exit(0)!
    lore_embed_options opts{};
    opts.model_path  = model_path.c_str();
    opts.threads     = threads;
    opts.device      = device;
    opts.max_context = 0;

    // Start parent-death watcher BEFORE loading model so owner death during startup exits immediately!
    // Reader thread NEVER blocks on request execution; bounded queue ensures stdin EOF is detected immediately.
    struct PendingReq {
        uint8_t              op = 0;
        std::vector<uint8_t> payload;
    };
    constexpr size_t kMaxQueuedReqs = 4;
    std::mutex req_mu;
    std::condition_variable req_cv;
    std::deque<PendingReq> req_queue;

    std::thread reader([&]() {
        while (true) {
            uint8_t hdr[8];
            if (!read_exact(STDIN_FILENO, hdr, sizeof(hdr))) {
                // Parent closed stdin pipe -> terminate immediately without hanging on GPU/CPU cleanup!
                _Exit(0);
            }
            if (hdr[0] != kMagic0 || hdr[1] != kMagic1) {
                _Exit(2);
            }
            uint8_t op = hdr[2];
            uint32_t len = 0;
            std::memcpy(&len, hdr + 4, 4);
            if (len > kMaxFrameBytes) {
                _Exit(2);
            }
            std::vector<uint8_t> payload(len);
            if (len > 0 && !read_exact(STDIN_FILENO, payload.data(), len)) {
                _Exit(0);
            }
            {
                std::lock_guard<std::mutex> lk(req_mu);
                if (req_queue.size() >= kMaxQueuedReqs) {
                    _Exit(2);
                }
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

    // Send OP_READY: [device_code:u8 (0=cpu, 1=metal), dims:u32, max_ctx:u32]
    {
        uint8_t ready_payload[9];
        ready_payload[0] = (lore_embed_active_device(eng) == LORE_EMBED_DEVICE_METAL) ? 1u : 0u;
        uint32_t dims = lore_embed_dimensions(eng);
        uint32_t mctx = lore_embed_max_context(eng);
        std::memcpy(ready_payload + 1, &dims, 4);
        std::memcpy(ready_payload + 5, &mctx, 4);
        if (!write_frame(OP_READY, ready_payload, sizeof(ready_payload))) _Exit(0);
    }

    const uint32_t dims = lore_embed_dimensions(eng);
    std::vector<float> vec_buf;

    while (true) {
        PendingReq req;
        {
            std::unique_lock<std::mutex> lk(req_mu);
            req_cv.wait(lk, [&]() { return !req_queue.empty(); });
            req = std::move(req_queue.front());
            req_queue.pop_front();
        }

        if (req.op == OP_PING) {
            if (!write_frame(OP_PONG, req.payload.data(), static_cast<uint32_t>(req.payload.size()))) _Exit(0);
        } else if (req.op == OP_ENCODE) {
            if (req.payload.size() < 9) {
                write_error_frame(0, LORE_EMBED_ERR_INVALID_ARG, "truncated OP_ENCODE frame");
            } else {
                const uint8_t * p = req.payload.data();
                const uint8_t * end = p + req.payload.size();
                uint32_t req_id = 0, count = 0;
                std::memcpy(&req_id, p, 4); p += 4;
                uint8_t kind_u8 = *p++;
                std::memcpy(&count, p, 4); p += 4;

                bool parse_ok = (count > 0 && count <= 1024 && (kind_u8 == 0 || kind_u8 == 1));
                std::vector<const char *> ptrs;
                std::vector<size_t> lens;
                if (parse_ok) {
                    ptrs.reserve(count);
                    lens.reserve(count);
                    for (uint32_t i = 0; i < count; ++i) {
                        if (static_cast<size_t>(end - p) < 4) { parse_ok = false; break; }
                        uint32_t blen = 0;
                        std::memcpy(&blen, p, 4); p += 4;
                        if (static_cast<size_t>(end - p) < blen) { parse_ok = false; break; }
                        ptrs.push_back(reinterpret_cast<const char *>(p));
                        lens.push_back(blen);
                        p += blen;
                    }
                    if (p != end) parse_ok = false;
                }

                if (!parse_ok) {
                    write_error_frame(req_id, LORE_EMBED_ERR_INVALID_ARG, "malformed OP_ENCODE payload");
                } else {
                    vec_buf.resize(static_cast<size_t>(count) * dims);
                    err_buf[0] = '\0';
                    lore_embed_status est = lore_embed_encode_batch(
                        eng,
                        kind_u8 == 0 ? LORE_EMBED_KIND_QUERY : LORE_EMBED_KIND_DOCUMENT,
                        ptrs.data(), lens.data(), count,
                        vec_buf.data(), err_buf, sizeof(err_buf));
                    if (est != LORE_EMBED_OK) {
                        write_error_frame(req_id, static_cast<uint32_t>(est),
                                          err_buf[0] ? err_buf : "embedding failed");
                    } else {
                        // OP_VECTORS: [req_id:u32, count:u32, dims:u32, float32[count*dims]]
                        uint32_t vbytes = static_cast<uint32_t>(vec_buf.size() * sizeof(float));
                        std::vector<uint8_t> resp(12 + vbytes);
                        std::memcpy(resp.data() + 0, &req_id, 4);
                        std::memcpy(resp.data() + 4, &count, 4);
                        std::memcpy(resp.data() + 8, &dims, 4);
                        std::memcpy(resp.data() + 12, vec_buf.data(), vbytes);
                        if (!write_frame(OP_VECTORS, resp.data(), static_cast<uint32_t>(resp.size()))) _Exit(0);
                    }
                }
            }
        } else {
            write_error_frame(0, LORE_EMBED_ERR_INVALID_ARG, "unknown frame opcode");
        }
    }
}

} // namespace

int main(int argc, char ** argv) {
    bool stdio_mode = false;
    bool version_mode = false;
    std::string model_path;
    int32_t threads = 4;
    lore_embed_device device = LORE_EMBED_DEVICE_AUTO;

    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--version" || arg == "-v") {
            version_mode = true;
        } else if (arg == "--stdio") {
            stdio_mode = true;
        } else if ((arg == "--model" || arg == "-m") && i + 1 < argc) {
            model_path = argv[++i];
        } else if ((arg == "--threads" || arg == "-t") && i + 1 < argc) {
            threads = std::atoi(argv[++i]);
        } else if (arg == "--device" && i + 1 < argc) {
            std::string dv = argv[++i];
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
        std::fprintf(stderr, "usage: lore-model --stdio --model <path> [--threads N] [--device auto|metal|cpu]\n");
        return 2;
    }

    return run_stdio_server(model_path, threads, device);
}
