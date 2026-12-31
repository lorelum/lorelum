# Design: x86-64 零外部 DLL 依赖 CUDA 语义索引后端

## Context & Observed Evidence

- **现有 `native/embed` 架构**：
  - [`native/embed/core/backend.h`](../../../native/embed/core/backend.h) 已定义粗粒度硬件抽象 `Backend::encode_batch(kind, tokenized_docs, out_vectors, err)`；
  - macOS 的 [`metal_backend.mm`](../../../native/embed/backends/metal/metal_backend.mm) 已经验证了一套极简且高效的 ModernBERT GPU 架构：仅 7 个自定义 compute kernel（`fused_embd_layernorm`、`layernorm_f16_384`、`gather_rows_f16_384`、`varlen_rope_split`、`tiled_fa_hd32`、`fused_swiglu_f16_1536`、`cls_final_norm_l2`）+ 1 个 FP16 GEMM，配合 `core/plan.cpp` 的 `VarlenBatchPlan`（无 padding 变长打包 + 反向 SWA-CLS 死 token 裁剪）和双缓冲异步流；短单句查询经 `cpu_fast_query_fallback` 路由到 CPU 快速路径；
  - Windows（`win32-x64`）与 Linux（`linux-x64`）目前通过 [`native/embedding/build-config.json`](../../../native/embedding/build-config.json) 分别由固定版本的 MinGW-w64 GCC（`-static`）和系统 `c++` 编译，强约束产物只依赖系统基础库（Windows 系统 DLL / Linux glibc）。
- **本机实测基线（Windows 11 x64，Intel Core i7-13620H AVX2-VNNI + NVIDIA RTX 4060 8GB，无 CUDA Toolkit）**：
  - `C:\Windows\System32\nvcuda.dll`（4.7 MB）由标准 NVIDIA 显示驱动自带，无需安装 CUDA Toolkit；
  - `lore-model.exe` CPU 单句编码 `6.8 ms`，4 分句查询 `14.2 ms`，热态 `lore query` Backend 仅 `32–62 ms`；
  - 11-Pack（229 条 Practice）全量语义索引构建在 CPU 上耗时 **~11.5 s**。

## Goals / Non-Goals

- **Goals**：
  1. 在 `win32-x64` 与 `linux-x64` 上以**零额外分发 DLL、零新增 CI 工具链依赖**的方式支持 NVIDIA Turing+（`sm_75+`）GPU 加速批量文档编码；
  2. 将 11-Pack（229 条 Practice）全量语义索引构建编码耗时相对同机 CPU 显著降低（目标从 ~11.5 s 压至 ~1–2 s 级别，实际结果以本机 RTX 4060 实测验收为准），同时保持与 CPU 参考向量的余弦相似度 `≥ 0.9995` 与 `encodingId` 完全不变；
  3. 保持无卡/不支持显卡机器上的 `< 1 ms` 零侵入降级、既有空闲 60 秒显存自动释放，以及清晰可观测的 `device: "cuda" | "cpu"` 状态。
- **Non-Goals**：
  1. 不引入 `cudart64` / `cublas64` / `nvrtc64` 运行时依赖，不将 CUDA Toolkit 变成用户或 CI 构建前置条件；
  2. 不改变短单句查询的 CPU 快速路径（避免 GPU 反而拖慢 6.8 ms 短查询）；
  3. 不在本次变更中实现 AMD/Intel GPU（Vulkan/DirectML/ROCm）或非 ModernBERT 模型架构。

## Architectural Decisions

### 1. 零外部依赖：运行时动态加载 CUDA Driver API（`cuda_driver.h`）

- 新增轻量级头文件 `native/embed/backends/cuda/cuda_driver.h`，仅声明稳定不变的 CUDA Driver C ABI 子集（约 20 个函数：`cuInit`, `cuDriverGetVersion`, `cuDeviceGetCount`, `cuDeviceGet`, `cuDeviceGetName`, `cuDeviceGetAttribute`, `cuMemGetInfo_v2`, `cuCtxCreate_v2`, `cuCtxDestroy_v2`, `cuCtxPushCurrent_v2`, `cuCtxPopCurrent_v2`, `cuModuleLoadDataEx`, `cuModuleUnload`, `cuModuleGetFunction`, `cuMemAlloc_v2`, `cuMemFree_v2`, `cuMemAllocHost_v2`, `cuMemFreeHost`, `cuMemcpyHtoDAsync_v2`, `cuMemcpyDtoHAsync_v2`, `cuStreamCreate`, `cuStreamSynchronize`, `cuStreamDestroy_v2`, `cuLaunchKernel`）。
- 加载方式：
  - Windows：`LoadLibraryA("nvcuda.dll")` + `GetProcAddress`；
  - Linux：`dlopen("libcuda.so.1", RTLD_NOW | RTLD_LOCAL)` + `dlsym`。
- 准入门禁（`CudaBackend::init` 严格前置校验，任一不满足即返回 `false` 并附清晰诊断原因）：
  1. 动态库加载及全部必需符号解析成功；
  2. `cuInit(0) == CUDA_SUCCESS` 且 `cuDriverGetVersion >= 11080`（CUDA 11.8+ / R520+，完整支持 `sm_75` PTX 7.8 与 `mma.sync.aligned.m16n8k16`）；
  3. 遍历可用 GPU，选择最高可用计算能力且满足 **Compute Capability ≥ 7.5**（`major > 7 || (major == 7 && minor >= 5)`）与 **空闲显存 ≥ 512 MB**（通过 `cuMemGetInfo_v2` 检查）的设备；
  4. 模型超参数满足 ModernBERT `d=384, h=12, hd=32, ff=1536` 且 `token_embd` 为 `Q4_0 / Q8_0 / F16`。
- 任何失败在 `LORE_EMBED_DEVICE_AUTO` 模式下安全释放已申请资源并静默回落 `CpuX64Backend`；在 `LORE_EMBED_DEVICE_CUDA` 模式下向上返回明确错误原因。

### 2. 自包含 CUDA Kernels 与 PTX 嵌入（不依赖 `cuBLAS`）

- **算子清单（`native/embed/backends/cuda/kernels.cu`）**：
  - 1:1 复刻 `backends/metal/kernels.metal` 的 7 个 ModernBERT kernel：
    1. `fused_embd_layernorm`（Q4_0 / Q8_0 / F16 查表 + `tok_norm` LayerNorm → FP16，1 warp/row，纯 `__shfl_xor_sync` 规约）
    2. `layernorm_f16_384`（warp 级 FP16 LayerNorm）
    3. `gather_rows_f16_384`（反向 SWA-CLS 残差压缩）
    4. `varlen_rope_split`（融合 NeoX RoPE + QKV 拆分 + CLS 裁剪过滤）
    5. `tiled_fa_hd32`（`head_dim=32` 32×32 分块 FlashAttention-2 + 带状 SWA，FP32 累加 + online softmax）
    6. `fused_swiglu_f16_1536`（FP16 向量化 SwiGLU）
    7. `cls_final_norm_l2`（输出 LayerNorm + L2 归一化 → FP32）
  - 新增第 8 个 kernel：**`gemm_f16_nt_tc`**（`C[M, N] = A[M, K] @ B[N, K]^T + beta * C[M, N]`，输入/输出 FP16，FP32 累加）：
    - 基于 `sm_75` Tensor Core `mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32`（或 `nvcuda::wmma` 16×16×16）配合共享内存双缓冲分块实现，专为 ModernBERT 全部四个线性层形状优化（`K ∈ {384, 1536}`、`N ∈ {384, 1152, 3072}`，均为 16 的整数倍，`M = T_kv` 任意行尾边界安全处理）；
    - 彻底消除对外部 `cublas64.dll` / `libcublas.so` 的依赖，同时在 RTX 4060 上充分吃满 FP16 Tensor Core 算力。
- **PTX 生成、嵌入与同步校验（最优雅的零 CI 工具链方案）**：
  - `kernels.cu` 为唯一可读源码真相；
  - 使用独立维护脚本 `scripts/native/compile-cuda-ptx.ts`（调用锁版本的 CUDA 11.8 `nvcc --ptx -arch=compute_75 -O3`，支持本机或 WSL 轻量 `uv` 环境）将 `kernels.cu` 编译为确定性纯文本 PTX 7.8：`native/embed/backends/cuda/kernels_sm75.ptx`，并在文件首行注释写入 `kernels.cu` 的 SHA-256；
  - `native/embed/CMakeLists.txt` 在 x86-64（Windows & Linux）下直接通过既有 `cmake/embed_bytes.cmake` 将 `kernels_sm75.ptx` 嵌入为 `cuda_kernels_embedded.h` 字节数组——**不改动 Windows MinGW-w64 与 Linux GCC 构建链路，CI 零新增工具链**；
  - 在 `scripts/native/build-config.test.ts`（或 `lore_embed_tests`）中校验 `kernels_sm75.ptx` 首行记录的 SHA-256 与当前 `kernels.cu` 严格一致，杜绝改了 `.cu` 忘了重编 `.ptx` 的静默漂移；
  - 运行时 `cuModuleLoadDataEx` 将内嵌 PTX 交给 NVIDIA 驱动 JIT 为目标显卡（sm_75 / sm_80 / sm_86 / sm_89 / sm_90 / sm_120）的本地 SASS 并自动落盘至驱动 ComputeCache。

### 3. 显存布局、异步流与空闲回收

- **权重常驻策略**：
  - `token_embd.weight` 保持原始 GGUF 字节上传至显存（Q4_0 仅 ~25 MB），避免反量化浪费显存；
  - 12 层线性权重与 LayerNorm 权重在 `CudaBackend::init` 一次性反量化为 FP16 上传至显存（约 12 × 3.54M × 2B ≈ 85 MB）；
  - 双缓冲 `CudaScratchSlot slots_[2]`（每槽默认预配 4096 tokens / 64 docs，按需增长，支持 pinned host 缓冲 `cuMemAllocHost` 加速异步 H2D/D2H），配合 2 个 `CUstream` 流水线隐藏主机打包/拷贝延迟。
- **总显存占用**：初始化后常驻约 150–250 MB（远低于 512 MB 准入门槛与 RTX 4060 8 GB 上限）。
- **空闲回收**：沿用 `cli/main.cpp` 既有的 60 秒空闲回收机制——空闲超时调用 `lore_embed_close` → `~CudaBackend()` 释放全部 `CUdeviceptr`、卸载 `CUmodule`、销毁 `CUstream` 与 `CUcontext`，显存归零；下次请求自动重新打开并命中驱动 ComputeCache 快速恢复。
- **工作负载路由**：
  - `kind == LORE_EMBED_KIND_QUERY && tokenized_docs.size() == 1 && tokenized_docs[0].size() <= 64` → 直接委托 `cpu_short_query_`（~6.8 ms L2 常驻 Q4_0 快速路径）；
  - 其余全部（特别是 `LORE_EMBED_KIND_DOCUMENT` 全量建索引批次、以及多子句/长查询）→ `CudaBackend` 经 `build_varlen_plans(tokenized_docs, 4096, swa_half, 32)` 分批执行。
  - **上下文线程安全**：因为 `lore_embed_open` 与 `encode_batch` 可能在不同线程调用（或供嵌入式库调用方跨线程调用），所有 CUDA Driver 调用均在 `mu_` 锁内使用 RAII `cuCtxPushCurrent` / `cuCtxPopCurrent` 绑定当前线程上下文。

### 4. C ABI / Stdio 协议 / Backend / CLI 最小变更

- `native/embed/include/lore_embed.h`：
  ```c
  typedef enum lore_embed_device {
      LORE_EMBED_DEVICE_AUTO  = 0,
      LORE_EMBED_DEVICE_CPU   = 1,
      LORE_EMBED_DEVICE_METAL = 2,
      LORE_EMBED_DEVICE_CUDA  = 3,
  } lore_embed_device;
  ```
- `native/embed/core/engine.cpp`：
  - `resolve_requested_device` 识别 `LORE_EMBED_DEVICE=cuda`；
  - x86-64 分支先初始化 `cpu_backend = create_cpu_x64_backend(...)`（作为短查询快路径与回落基线）；当 `req == AUTO || req == CUDA` 时尝试 `create_cuda_backend(model, cpu_backend.get(), cuda_err)`；成功则设为 `active_backend`，失败时 `AUTO` 静默回落 CPU，`CUDA` 返回错误。
- `native/embed/cli/main.cpp`：
  - `--device` 接受 `cuda`；
  - `OP_READY` payload 首字节编码设备：`0 = cpu`, `1 = metal`, `2 = cuda`（保持 9 字节帧长不变，向后兼容）。
  - 注意：`opts.max_context` 在 x86-64 上仍保持 `4096`（与既有 x64 行为一致，后续若需长文档扩展另行评估）。
- `packages/backend`：
  - `modules/embedding/model.ts`：`export const modelDevices = ["cpu", "metal", "cuda"] as const;`
  - `runtime/pipe-embedding-client.ts`：解析 `deviceCode === 2` → `"cuda"`；
  - `config/launch.ts` 与 `runtime/embedding-process.ts`：允许 `LORE_EMBED_DEVICE=cuda` 透传；
  - `packages/cli/src/model/commands.ts` 已自动引用 `modelStatusSchema.shape.device.options`，无需重复硬编码。
- **Trust anchor 与动态库检查**：
  - 因为 `cuda_driver.h` 通过 `LoadLibraryA` / `dlopen` 动态加载，产物静态链接表不新增任何 `nvcuda.dll` / `libcuda.so` 条目，`build-embedding.ts` 的 `dynamicDependencies` 检查天然通过；
  - 变更 `native/embed/` 后按 `native/embedding/README.md` 两阶段流程刷新 `packages/backend/src/runtime/native/embedding/*/manifest.json`。

## Verification Plan & Gates

1. **数值一致性门禁（本机 RTX 4060 真机）**：
   - 使用固定 `granite-q4_0.gguf`，对比 `LORE_EMBED_DEVICE=cuda` 与 `LORE_EMBED_DEVICE=cpu` 在英文、中文、短/中/长文本（含触发 SWA 与反向 CLS 裁剪的 >256 token 文本）及多文档变长 batch 下的输出向量：要求每条向量有限、单位 L2 范数（`|norm - 1| < 0.001`），且与 CPU 参考向量余弦相似度 `≥ 0.9995`。
2. **核心收益验收（11-Pack / 229 条 Practice 全量索引重建）**：
   - 在本机 RTX 4060 上对比 `LORE_EMBED_DEVICE=cpu` 与 `LORE_EMBED_DEVICE=cuda` 全量重建 11-Pack（229 条 Practice）的纯编码耗时与端到端重建耗时，确认显著加速且检索 Top-5 结果一致。
3. **回落与边界验收**：
   - `LORE_EMBED_DEVICE=cpu` 强制走 CPU（`device: "cpu"`）；
   - `LORE_EMBED_DEVICE=auto` 在支持设备上上报 `device: "cuda"`；在无驱动/模拟不支持环境（单元测试 + 无卡 CI）下无错回落 `device: "cpu"`；
   - `LORE_EMBED_DEVICE=cuda` 在无 GPU / 不支持环境明确报错退出而非静默回落；
   - 60 秒空闲回收（`idle-memory.integration.ts` 或专项验证）确认显存归还且下次编码自动恢复。
4. **工程质量与文档验收**：
   - `kernels.cu` ↔ `kernels_sm75.ptx` SHA-256 同步校验通过；
   - `bun run build:native`、`scripts/native/test-parent-liveness.ts`、`bun test`、`bun run typecheck`、`bun run lint` 全部通过；
   - 同步更新 `apps/site/content/docs/reference/model.mdx`、`model.zh.mdx` 与 `native/embedding/README.md`，完整写明支持与不支持范围。

## Risks / Trade-offs

- **自研 FP16 Tensor Core GEMM 精度与边界**：手写 `mma.sync` 需仔细覆盖 `M` 非 16 倍数（尤其是 `T_q = n_docs` 或小 batch）以及 `beta = 0` / `beta = 1` 残差累加，须通过随机/真实形状单测与全模型 CPU 向量逐条余弦对拍把关。
- **PTX 文件与 `.cu` 源码同步**：采用“`.cu` 为源码真相 + 确定性 `kernels_sm75.ptx` 随仓入库 + SHA-256 自动测试校验”来换取 CI 与用户端零 CUDA Toolkit 依赖；任何修改 `kernels.cu` 的开发者需跑一次 `compile-cuda-ptx.ts` 重新生成 PTX。
- **首次 JIT 延迟**：新驱动或首次运行会在 `cuModuleLoadDataEx` 触发约 100–200 ms 的 PTX→SASS 编译，之后由 NVIDIA 驱动磁盘缓存消除；属于一次性开销，且仍在既有模型加载预算内。
