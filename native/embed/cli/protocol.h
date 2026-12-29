#pragma once

#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#if defined(_WIN32)
#include <fcntl.h>
#include <io.h>
#else
#include <unistd.h>
#endif

namespace lore_embed::cli {

constexpr uint8_t kMagic0 = 'L';
constexpr uint8_t kMagic1 = 'E';
constexpr uint32_t kMaxFrameBytes = 64u * 1024u * 1024u;

#if defined(_WIN32)
constexpr int kStdinFd  = 0;
constexpr int kStdoutFd = 1;
#else
constexpr int kStdinFd  = STDIN_FILENO;
constexpr int kStdoutFd = STDOUT_FILENO;
#endif

enum FrameOp : uint8_t {
    OP_READY   = 1,
    OP_ENCODE  = 2,
    OP_VECTORS = 3,
    OP_ERROR   = 4,
    OP_PING    = 5,
    OP_PONG    = 6,
    OP_PREPARE_NPU = 7,
    OP_NPU_READY = 8,
    OP_NPU_UNAVAILABLE = 9,
};

inline void init_binary_stdio() {
#if defined(_WIN32)
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
}

inline bool read_exact(int fd, void * dst, size_t n) {
    uint8_t * p = static_cast<uint8_t *>(dst);
    size_t got = 0;
    while (got < n) {
#if defined(_WIN32)
        unsigned int chunk = static_cast<unsigned int>(std::min<size_t>(n - got, 1u << 24));
        int r = _read(fd, p + got, chunk);
#else
        ssize_t r = ::read(fd, p + got, n - got);
#endif
        if (r == 0) return false;
        if (r < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        got += static_cast<size_t>(r);
    }
    return true;
}

inline bool write_exact(int fd, const void * src, size_t n) {
    const uint8_t * p = static_cast<const uint8_t *>(src);
    size_t sent = 0;
    while (sent < n) {
#if defined(_WIN32)
        unsigned int chunk = static_cast<unsigned int>(std::min<size_t>(n - sent, 1u << 24));
        int w = _write(fd, p + sent, chunk);
#else
        ssize_t w = ::write(fd, p + sent, n - sent);
#endif
        if (w < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        sent += static_cast<size_t>(w);
    }
    return true;
}

inline bool write_frame(uint8_t op, const void * payload, uint32_t len) {
    uint8_t hdr[8];
    hdr[0] = kMagic0;
    hdr[1] = kMagic1;
    hdr[2] = op;
    hdr[3] = 0;
    std::memcpy(hdr + 4, &len, 4);
    if (!write_exact(kStdoutFd, hdr, sizeof(hdr))) return false;
    if (len > 0 && !write_exact(kStdoutFd, payload, len)) return false;
    return true;
}

inline void write_error_frame(uint32_t req_id, uint32_t code, const std::string & msg) {
    uint32_t mlen = static_cast<uint32_t>(std::min<size_t>(msg.size(), 1024));
    std::vector<uint8_t> buf(12 + mlen);
    std::memcpy(buf.data() + 0, &req_id, 4);
    std::memcpy(buf.data() + 4, &code, 4);
    std::memcpy(buf.data() + 8, &mlen, 4);
    if (mlen > 0) std::memcpy(buf.data() + 12, msg.data(), mlen);
    write_frame(OP_ERROR, buf.data(), static_cast<uint32_t>(buf.size()));
}

} // namespace lore_embed::cli
