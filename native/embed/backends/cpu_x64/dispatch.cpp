#include "dispatch.h"

#include <cstdint>
#include <cstdlib>
#include <cstring>

#if defined(_MSC_VER)
#include <intrin.h>
#elif defined(__x86_64__) || defined(_M_X64)
#include <cpuid.h>
#endif

namespace lore_embed::x64 {

namespace {

void query_cpuid(uint32_t leaf, uint32_t subleaf, uint32_t out[4]) {
#if defined(_MSC_VER)
    int regs[4] = {};
    __cpuidex(regs, static_cast<int>(leaf), static_cast<int>(subleaf));
    for (int i = 0; i < 4; ++i) out[i] = static_cast<uint32_t>(regs[i]);
#elif defined(__x86_64__) || defined(_M_X64)
    __cpuid_count(leaf, subleaf, out[0], out[1], out[2], out[3]);
#else
    out[0] = out[1] = out[2] = out[3] = 0;
#endif
}

uint64_t read_xcr0() {
#if defined(_MSC_VER)
    return _xgetbv(0);
#elif defined(__x86_64__) || defined(_M_X64)
    uint32_t eax = 0, edx = 0;
    __asm__ __volatile__("xgetbv" : "=a"(eax), "=d"(edx) : "c"(0));
    return (static_cast<uint64_t>(edx) << 32) | eax;
#else
    return 0;
#endif
}

CpuIsaLevel best_supported_at_most(const CpuIsaCaps & caps, CpuIsaLevel cap) {
    if (cap >= CpuIsaLevel::AVX512_VNNI && caps.avx512_vnni) return CpuIsaLevel::AVX512_VNNI;
    if (cap >= CpuIsaLevel::AVX512      && caps.avx512)      return CpuIsaLevel::AVX512;
    if (cap >= CpuIsaLevel::AVX2_VNNI   && caps.avx2_vnni)   return CpuIsaLevel::AVX2_VNNI;
    if (cap >= CpuIsaLevel::AVX2        && caps.avx2)        return CpuIsaLevel::AVX2;
    if (cap >= CpuIsaLevel::SSE42       && caps.sse42)       return CpuIsaLevel::SSE42;
    return CpuIsaLevel::SCALAR;
}

} // namespace

CpuIsaCaps detect_host_caps() {
    CpuIsaCaps caps{};
    uint32_t r0[4] = {};
    query_cpuid(0, 0, r0);
    const uint32_t max_leaf = r0[0];
    if (max_leaf < 1) return caps;

    uint32_t r1[4] = {};
    query_cpuid(1, 0, r1);
    const bool has_ssse3   = (r1[2] & (1u << 9))  != 0;
    const bool has_sse41   = (r1[2] & (1u << 19)) != 0;
    const bool has_sse42   = (r1[2] & (1u << 20)) != 0;
    const bool has_osxsave = (r1[2] & (1u << 27)) != 0;
    const bool has_avx     = (r1[2] & (1u << 28)) != 0;
    const bool has_fma     = (r1[2] & (1u << 12)) != 0;
    const bool has_f16c    = (r1[2] & (1u << 29)) != 0;

    caps.sse42 = has_ssse3 && has_sse41 && has_sse42;
    if (!caps.sse42 || !has_osxsave || !has_avx || !has_fma || !has_f16c || max_leaf < 7) {
        return caps;
    }

    const uint64_t xcr0 = read_xcr0();
    const bool os_avx = (xcr0 & 0x6u) == 0x6u; // XMM + YMM state enabled by OS
    if (!os_avx) return caps;

    uint32_t r7_0[4] = {};
    query_cpuid(7, 0, r7_0);
    const bool has_avx2 = (r7_0[1] & (1u << 5)) != 0;
    if (!has_avx2) return caps;
    caps.avx2 = true;

    // Leaf 7 subleaf 1 EAX bit 4 = AVX-VNNI (256-bit vpdpbusd; e.g. Intel 12th+ gen, AMD Zen 5)
    if (r7_0[0] >= 1) {
        uint32_t r7_1[4] = {};
        query_cpuid(7, 1, r7_1);
        caps.avx2_vnni = (r7_1[0] & (1u << 4)) != 0;
    }

    // AVX-512 requires OS saving opmask (bit 5), ZMM_Hi256 (bit 6), Hi16_ZMM (bit 7).
    const bool os_avx512 = (xcr0 & 0xE6u) == 0xE6u;
    const bool has_avx512f    = (r7_0[1] & (1u << 16)) != 0;
    const bool has_avx512dq   = (r7_0[1] & (1u << 17)) != 0;
    const bool has_avx512bw   = (r7_0[1] & (1u << 30)) != 0;
    const bool has_avx512vl   = (r7_0[1] & (1u << 31)) != 0;
    const bool has_avx512vnni = (r7_0[2] & (1u << 11)) != 0;
    if (os_avx512 && has_avx512f && has_avx512dq && has_avx512bw && has_avx512vl) {
        caps.avx512 = true;
        caps.avx512_vnni = has_avx512vnni;
    }
    return caps;
}

bool host_supports(CpuIsaLevel level) {
    const CpuIsaCaps caps = detect_host_caps();
    switch (level) {
        case CpuIsaLevel::SCALAR:      return true;
        case CpuIsaLevel::SSE42:       return caps.sse42;
        case CpuIsaLevel::AVX2:        return caps.avx2;
        case CpuIsaLevel::AVX2_VNNI:   return caps.avx2_vnni;
        case CpuIsaLevel::AVX512:      return caps.avx512;
        case CpuIsaLevel::AVX512_VNNI: return caps.avx512_vnni;
        default:                       return false;
    }
}

CpuIsaLevel detect_host_isa() {
    return best_supported_at_most(detect_host_caps(), CpuIsaLevel::AVX512_VNNI);
}

const CpuX64Kernels & kernels_for_level(CpuIsaLevel level) {
    switch (level) {
        case CpuIsaLevel::AVX512_VNNI: return kernels_avx512_vnni();
        case CpuIsaLevel::AVX512:      return kernels_avx512();
        case CpuIsaLevel::AVX2_VNNI:   return kernels_avx2_vnni();
        case CpuIsaLevel::AVX2:        return kernels_avx2();
        case CpuIsaLevel::SSE42:       return kernels_sse42();
        case CpuIsaLevel::SCALAR:
        default:                       return kernels_scalar();
    }
}

const CpuX64Kernels & select_x64_kernels() {
    const CpuIsaCaps caps = detect_host_caps();
    CpuIsaLevel selected = best_supported_at_most(caps, CpuIsaLevel::AVX512_VNNI);
    if (const char * env = std::getenv("LORE_EMBED_CPU_LEVEL")) {
        if (std::strcmp(env, "scalar") == 0)           selected = CpuIsaLevel::SCALAR;
        else if (std::strcmp(env, "sse42") == 0)       selected = best_supported_at_most(caps, CpuIsaLevel::SSE42);
        else if (std::strcmp(env, "avx2") == 0)        selected = best_supported_at_most(caps, CpuIsaLevel::AVX2);
        else if (std::strcmp(env, "avx2_vnni") == 0)   selected = best_supported_at_most(caps, CpuIsaLevel::AVX2_VNNI);
        else if (std::strcmp(env, "avx512") == 0)      selected = best_supported_at_most(caps, CpuIsaLevel::AVX512);
        else if (std::strcmp(env, "avx512_vnni") == 0) selected = best_supported_at_most(caps, CpuIsaLevel::AVX512_VNNI);
    }
    return kernels_for_level(selected);
}

} // namespace lore_embed::x64
