# Design: `liblore_embed` 核心引擎、Mac Metal/CPU 后端与二进制 Pipe 集成（#330）

## 1. 现状、要求与延后边界

- **Observed（已核对代码与实测）**：
  - `packages/backend/src/modules/embedding/service.ts`：串行逐条调用 `handle.encode(text, signal)`，强制每次只编 1 条，单次 `requestTimeoutMs = 5_000`。
  - `packages/backend/src/runtime/embedding-process.ts`：通过 `reservePort()` 分配本地 TCP 端口启动 `llama-server`，每次 `encode()` 前后各做一次 `resources.assertUnchanged()`（每 doc 16 次 `lstat`）。
  - `packages/backend/src/runtime/native/embedding/manifest.ts`：严格校验 `manifest.json`、文件 sha256 及 `NATIVE_SYSTEM_DEPENDENCIES`。
  - `packages/backend/src/modules/embedding/dto.ts` 与 `packages/cli/src/model/commands.ts`：`ModelStatus.device` 当前为 `z.literal("cpu")`。
  - `granite-q4_0.gguf`：`modern-bert` 架构，12 层、`d=384`、12 heads (`head_dim=32`)、`ffn=1536` (SwiGLU)、无 bias、NeoX RoPE（全局 `150000` / SWA `160000`）、层 `il % 3 == 0` 为全局、其余 8 层为对称滑动窗口 `|i - j| <= 64`、CLS pooling (`pos=0`)、L2 normalize、GPT-2 BPE（`vocab=180000`、`merges=413540`、`bos=179934`、`eos=179938`、`pre=granite-embed-multi-97m`）。
- **Required**：
  - `darwin-arm64` 默认走 Metal GPU 追求极限性能（全量 132 篇 `<= 2.0s`、冷启动 `<= 200ms`、短 Query `<= 1.0ms`、产物 `<= 1 MB`），Metal 不可用时自动优雅降级纯 CPU；
  - 保持现有 `granite-q4_0.gguf` 与 `ENCODING_ID` 兼容，与冻结参考向量 `minCos >= 0.9998`，tokenizer 100% 逐 ID 等价；
  - 保留独立子进程崩溃隔离、资源完整性防篡改与 `unload` deadline 强制回收语义；
  - 核心抽为独立静态库 `liblore_embed`（C ABI），为 #331（Win/Linux CPU）和 #332（PaaS 定制后端）提供稳定复用边界。
- **Deferred**：
  - `linux-x64` / `win32-x64` 切换与 `llama.cpp` 彻底移除（#331）；
  - CUDA / Intel AMX / CoreML ANE 与 PaaS 连续批处理服务化（#332）；
  - 原始高精度模型替换或 `ENCODING_ID` 升级（#85 / #280 / #284）。

## 2. 模块边界与目录结构

```text
native/embed/
├── CMakeLists.txt                # 独立构建 liblore_embed + lore-model（预编译 Metal .metallib 嵌入）
├── include/
│   └── lore_embed.h              # 稳定 C ABI（本地 sidecar 与未来 PaaS 唯一公共入口）
├── core/
│   ├── gguf.h / gguf.cpp         # 零依赖 GGUF v3 mmap 解析（同时支持 F32 / F16 / Q8_0 / Q4_0）
│   ├── tokenizer.h / tokenizer.cpp # GPT-2 BPE + granite-embed-multi-97m 预分词（支持多线程批分词）
│   ├── plan.h / plan.cpp         # 无 padding Varlen 打包 + 反向 SWA-CLS 死 token 裁剪元数据
│   ├── backend.h                 # 粗粒度后端接口（仅暴露 device_name() / encode_batch()）
│   └── engine.cpp                # 运行时后端探测、优雅降级、短 Query / 长 Batch 路由
├── backends/
│   ├── cpu_common.h              # 通用 CPU 数学辅助（NEON fast-exp、LayerNorm、RoPE、SwiGLU、Q4_0 GEMV）
│   ├── cpu_accelerate.cpp        # macOS 纯 CPU 后端（Accelerate AMX + 分块带状 SWA + Q4_0 短 Query L2 快路径）
│   └── metal/
│       ├── kernels.metal         # 编译期预编为嵌入字节数组的 Metal shader（Q4 查表、融合 LN、RoPE、simdgroup_half8x8 FA2/SWA、融合 SwiGLU）
│       └── metal_backend.mm      # ObjC++ Metal 执行器（预加载 F16 权重、MPS/Metal GEMM、双缓冲同步）
└── cli/
    └── main.cpp                  # `lore-model` 二进制 stdio pipe 协议服务 + `--version` 自检入口
```

### 规则归属与依赖方向
- `Engine`（`@lorelum/engine`）不依赖 `Backend` 或 `native/embed`，仅通过既有 `EmbeddingPort`（放宽 `maxBatchSize`）调用。
- `Backend`（`@lorelum/backend`）按目标平台选择运行时协议：
  - `darwin-arm64`：走新建 `pipe-embedding-client.ts`（二进制 `stdin/stdout` pipe，零 TCP 端口）；
  - `linux-x64` / `win32-x64`：暂保留既有 `llama-client.ts` + `llama-options.ts`，待 #331 全平台切换后删除。
- `liblore_embed` 内部依赖严格单向：`cli -> include/lore_embed.h -> core -> backends`。

## 3. 核心算法与算子设计

1. **反向 SWA-CLS 死 token 裁剪（100% 数学等价，-22% FLOPs）**：
   - 仅取 CLS（pos 0）输出；层 11（SWA `|i-j|<=64`）仅需 `n_q=1, n_kv=min(L,65)`；层 10（SWA）仅需 `n_q=min(L,65), n_kv=min(L,129)`；层 9（Global）需 `n_kv=L`，但 `Q / Attn / Out / FFN` 仅需 `n_q=min(L,129)`。
   - 在 `core/plan.cpp` 统一生成 4 个阶段（`full / l9 / l10 / l11`）的紧凑索引表，Metal 与 CPU 后端共享。
2. **无 Padding Varlen 打包**：
   - 将一批文档按长度排序并按 token 预算（默认 `4096 tokens`，单篇超 4096 单独成包）首尾紧凑拼接为 `[T, 384]`；所有 Linear GEMM / LayerNorm / SwiGLU 零 padding 浪费，Attention 仅在单文档内按 `cu_kv` 边界计算。
3. **Mac Metal 极致后端**：
   - 编译期 `xcrun metal -> xcrun metallib -> xxd/C++ 字节数组` 嵌入二进制，`newLibraryWithData` 加载耗时 `< 5 ms`（彻底消除 `llama.cpp` 14.9s JIT）；
   - 启动时多线程将 12 层 Q4_0（15.9 MB）一次性解压为统一内存 `FP16`（56.6 MB），`token_embd`（38.9 MB）保持 `Q4_0` 在 GPU 端直接查表反量化；
   - Linear GEMM 走 Apple `MPSMatrixMultiplication`（FP16 吃满硬件矩阵单元），Attention 走自定义 `simdgroup_half8x8` `head_dim=32` 分块 FlashAttention-2 + 带状 SWA kernel，外加融合 `Residual+LayerNorm`、`QKV+RoPE`、`FFN_up+SwiGLU` kernel；
   - **短 Query 混合快路径**：同时保留原始 `Q4_0`（15.9 MB，全进 M4 16 MB L2）在 CPU 端执行 `kind=query && total_tokens <= 64`，避开 GPU 调度和 56 MB 权重带宽，压低短查询延迟至 `< 1.0 ms`。
4. **macOS 纯 CPU 优雅降级后端**：
   - Metal 不可用或设置 `LORE_EMBED_DEVICE=cpu` 时启用 `cpu_accelerate`：多文档 LPT 调度 + Accelerate `cblas_sgemm` + NEON fast-exp + 分块带状 SWA + 反向 SWA-CLS 裁剪；短输入同样走 `Q4_0` 快路径。

## 4. 二进制 Stdio Pipe 协议设计（替代本地 HTTP/JSON）

`lore-model` 启动参数：
```text
lore-model --stdio --model <path> --threads <n> [--device auto|metal|cpu]
```
直接调用 `lore-model --version` 时不读 stdin、打印版本信息后以 exit 0 退出（满足 `native-runtime-artifact` 的 direct-invocation 契约）。

`--stdio` 模式帧格式（Little-Endian，所有帧带 8 字节头 `[magic:2='LE', op:1, flags:1, payload_len:4]`）：
- **启动握手（子进程 -> 父进程）**：模型加载并验证就绪后发送 `OP_READY`：`[device_code:1 (0=cpu, 1=metal), dimensions:u32 (384), max_context:u32]`；失败发送 `OP_ERROR` 并退出。
- **编码请求（父进程 -> 子进程）**：`OP_ENCODE`：`[req_id:u32, kind:u8 (0=query, 1=document), count:u32, (byte_len:u32, utf8_bytes)...]`。
- **编码响应（子进程 -> 父进程）**：`OP_VECTORS`：`[req_id:u32, count:u32, dims:u32, float32[count * dims]]`；失败返回 `OP_ERROR`：`[req_id:u32, err_code:u32, msg_len:u32, msg]`。
- **父进程存活与清理**：在 `--stdio` 模式下，后台守护线程或读取循环检测到 stdin EOF（父进程死亡或显式关闭写端）时立即 `_Exit(0)`；`stdout` 专用于二进制帧，诊断信息（若开启）仅写 `stderr`。

## 5. Backend 契约与资源校验适配

1. **`EmbeddingRuntime` 接口升级**（`packages/backend/src/modules/embedding/model.ts`）：
   - `start()` 返回实际生效的 `device: "cpu" | "metal"`；
   - 新增批量方法 `encodeBatch(kind: "query" | "document", inputs: readonly string[], signal: AbortSignal): Promise<number[][]>`（保留兼容，内部整批直达）；
   - `EMBEDDING_MODEL.maxInputs` 从 `8` 提升至 `64`。
2. **`ModelStatus.device`**（`packages/backend/src/modules/embedding/dto.ts` & `packages/cli/src/model/commands.ts`）：
   - `device: z.enum(["cpu", "metal"])`；未加载时默认 `"cpu"`，加载 `ready` 后报告 runtime 实际绑定的 `"metal"` 或 `"cpu"`。
3. **超时与 `assertUnchanged()` 收口**：
   - `encodeBatch` 每批次（而非每文档 2 次）执行资源状态核对，批量文档编码按批次大小给予合理 deadline（避免慢速降级 CPU 上 64 条长文档误触 5s 短超时），单次短 query 仍受 `requestTimeoutMs` 严格约束。
4. **Native Manifest 与构建缓存**（`packages/backend/src/runtime/native/embedding/manifest.ts` & `scripts/native/build-embedding.ts`）：
   - `NATIVE_SYSTEM_DEPENDENCIES["darwin-arm64"]` 放行 Apple 原生系统框架（`Metal`、`Foundation`、`MetalPerformanceShaders`、`libobjc.A.dylib`、`Accelerate`、`libSystem.B.dylib`、`libc++.1.dylib`），禁止任何第三方动态库；
   - `darwin-arm64` 构建直接编译仓库内 `native/embed/`，并将源码树摘要记入 `recipeIdentity` / `source.archiveSha256`（零外网下载源码，复用现有 OS 构建缓存与 `assertSourceNativeArtifactMatch` 校验体系）。

## 6. 维护演练

- **演练 1：后续 #331 新增 Linux/Windows x64 CPU 后端**：只需在 `native/embed/backends/cpu_x64/` 新增 `Backend` 实现并在 `core/engine.cpp` 注册；`cli/main.cpp`、二进制 pipe 协议、`packages/backend` 与 `packages/engine` 无需改逻辑。
- **演练 2：Metal 在某台老旧/无头 macOS 上初始化失败**：`metal_backend.mm` 返回 `nullptr` → `engine.cpp` 自动回落 `cpu_accelerate` → `OP_READY` 上报 `device=0 ("cpu")` → `EmbeddingService.status()` 暴露 `device: "cpu"`，所有索引与检索正常完成。
- **演练 3：编码期间 `lore model unload` 到达**：`EmbeddingService.unload()` 中止信号并调用 `handle.stop(deadline)` → 关闭子进程 stdin pipe 触发立即退出，必要时 `SIGTERM/SIGKILL`，等待退出确认后再置 `unloaded`。
