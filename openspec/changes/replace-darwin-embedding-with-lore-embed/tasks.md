# Tasks: Replace darwin-arm64 Embedding Runtime with `liblore_embed` (#330)

## 1. 核心引擎 `native/embed`（C++20 / C ABI）
- [x] 实现 `include/lore_embed.h` C ABI 与 `core/gguf.{h,cpp}`（零依赖 GGUF v3 mmap 解析，支持 `F32` / `F16` / `Q8_0` / `Q4_0`）
- [x] 实现 `core/tokenizer.{h,cpp}`（GPT-2 BPE + `granite-embed-multi-97m` 预分词），并在 132 篇官方 Pack + 边界用例上验证与现行 `llama.cpp` 100% 逐 token ID 一致
- [x] 实现 `core/plan.{h,cpp}`（无 padding Varlen 打包 + 反向 SWA-CLS 死 token 裁剪元数据）与 `core/engine.cpp`（硬件探测、降级路由与短 Query 分流）

## 2. macOS 极致 Metal 后端与纯 CPU 降级后端
- [x] 实现 `backends/cpu_accelerate.cpp`（Accelerate AMX + NEON fast-exp + 分块带状 SWA + Q4_0 短 Query L2 快路径）
- [x] 实现 `backends/metal/kernels.metal`（编译期预编译嵌入 `.metallib` 或内置 MSL 源码缓存编译：Q4 查表、融合 Residual+LN、融合 QKV+RoPE、`simdgroup_half8x8` 分块 FlashAttention-2/带状 SWA、融合 SwiGLU）与 `backends/metal/metal_backend.mm`
- [x] 实现 `cli/main.cpp`（`--stdio` 二进制帧协议 + stdin EOF 立即退出 + `--version` 直接调用）及 `CMakeLists.txt`

## 3. Native 构建脚本、Manifest 与 Backend 接入
- [x] 更新 `packages/backend/src/runtime/native/embedding/manifest.ts`（`darwin-arm64` 放行 Apple Metal/MPS/Foundation/objc 系统框架）与 `scripts/native/build-embedding.ts`（`darwin-arm64` 编译 `native/embed`）
- [x] 实现 `packages/backend/src/runtime/pipe-embedding-client.ts` 并在 `embedding-process.ts` / `embedding/service.ts` / `embedding/model.ts` / `embedding/dto.ts` / `cli/src/model/commands.ts` 接入批量编码、可观测 `device: "metal" | "cpu"` 与按批次资源校验
- [x] 运行 `bun run build:native` 刷新 `packages/backend/src/runtime/native/embedding/darwin-arm64.json` 与 `native/embedding/README.md`

## 4. 验收与回归
- [x] 验证 132 篇官方 Pack 逐 token 100% 一致与输出向量 `minCos >= 0.9998`（Metal 与强制纯 CPU 降级模式分别校验）
- [x] 实测 Apple M4 全量 9 官方 Pack 基准：全量 `index.rebuild` ~2.0s（standalone 1.77s）、冷启动 ~110–122ms、短 Query ~1.6ms（min 0.93ms）、二进制 263 KB
- [x] 跑通 `bun test`、`bun run typecheck`、`bun run lint`、`embedding.integration.ts`、`daemon-embedding.integration.ts`、`project-context-native-smoke.integration.ts` 及 parent-liveness 验证
- [x] 通过外部 CR（Codex）审阅改动并修复所有真实缺陷
