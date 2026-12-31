# Proposal: 为 x86-64（Windows / Linux）新增零外部 DLL 依赖的 CUDA 语义索引加速后端

## Change Type

引入新的本地硬件执行后端与可观测设备状态（扩展 `native/embed` 在 `win32-x64` / `linux-x64` 上通过系统 NVIDIA 驱动动态启用 CUDA 加速，`ModelStatus.device` 新增 `"cuda"`，`LORE_EMBED_DEVICE` 支持 `"cuda"`），聚焦加速**多 Pack 全量语义索引构建/重建**（如 11-Pack / 229 条 Practice）。

## Why

在当前 `win32-x64` / `linux-x64` 上，`native/embed`（`lore-model`）仅内置纯 CPU 多指令集后端：

- 实测本机（i7-13620H AVX2-VNNI + RTX 4060 8GB）单次热态检索的 CPU 向量编码仅需 **6.8–14.2 ms**，端到端热查询仅 **0.2–0.3 s**，本身不是瓶颈；
- 但在**安装/更新多个官方 Pack、首次启用语义检索或 Profile 升级触发全量语义索引重建**时（11 个官方 Pack、229 条 Practice、千余个多视图 chunk），纯 CPU 编码需要 **~11.5 s**，且随 Pack 数量线性增长；
- 与 macOS 已通过 Apple Metal 将全量建索引压到 **2 秒以内**（同时把短单句查询保留在 CPU 快速路径）相比，拥有 NVIDIA 独立显卡的 Windows / Linux 用户目前完全无法利用 GPU 加速批量文档编码。

与此同时，主 CLI 分发坚持**单文件静态二进制、零外部 CUDA Toolkit / DLL 运行时依赖、无 NVIDIA 卡机器零感知回落 CPU**的产品原则，不能为了 CUDA 引入上百 MB 的 `cudart` / `cublas` 分发负担或破坏无卡机器启动。

## What Changes

1. **零外部 DLL 依赖的 CUDA 执行后端（`native/embed/backends/cuda/`）**：
   - 在 `win32-x64` 与 `linux-x64` 上通过系统显示驱动动态加载 `nvcuda.dll`（Windows）/ `libcuda.so.1`（Linux），不静态或动态链接 `cudart` / `cublas` / `nvrtc`；
   - 以可读 CUDA C++ 源码 `kernels.cu` 实现与 `metal` 对齐的 ModernBERT 核心算子及基于 Tensor Core（`mma.sync.aligned.m16n8k16`）的 FP16 GEMM，编译为可移植 `sm_75` PTX 并通过既有 `embed_bytes.cmake` 嵌入二进制，运行时由 NVIDIA 驱动 JIT 并持久化到系统 ComputeCache；
   - 沿用 Apple Metal 的异构路由边界：**文档批次编码（索引构建/重建）及多输入/长输入走 CUDA GPU**（`VarlenBatchPlan` 无 padding + 反向 SWA-CLS 裁剪 + 双缓冲异步流）；**短单句查询（`QUERY`、1 条、≤ 64 tokens）继续直走 ~6.8 ms L2 常驻 CPU 快速路径**，避免 GPU launch 与拷贝开销。
2. **明确的支持与不支持边界 + 优雅降级**：
   - 自动模式（`auto`，默认）下：仅当检测到支持 **Compute Capability ≥ 7.5（Turing 及以上）**、可用显存充足（≥ 512 MB）、驱动可用且模型满足 ModernBERT `d=384` 规格时启用 CUDA；其他所有情况（无 NVIDIA 卡、AMD/Intel 显卡、老旧 NVIDIA 卡 `< sm_75`、驱动缺失、显存不足、无头 VM）均在 `< 1 ms` 内静默无损回落至既有 x86-64 多指令集 CPU 后端，不报错、不崩溃；
   - 显式 `LORE_EMBED_DEVICE=cuda` 时若环境不支持则明确失败（绝不静默假装跑在 CUDA 上），显式 `LORE_EMBED_DEVICE=cpu` 时强制走 CPU；
   - 空闲 60 秒后沿用既有 `lore_embed_close` 自动销毁 CUDA context 并释放全部显存。
3. **最小化协议、Backend 与可观测性接入**：
   - `lore_embed.h` 新增 `LORE_EMBED_DEVICE_CUDA = 3`，`lore-model` 支持 `--device cuda` 并在 `OP_READY` 中上报 `device_code = 2`；
   - `packages/backend` 扩展 `modelDevices = ["cpu", "metal", "cuda"]`、`pipe-embedding-client.ts` 解码与 `LORE_EMBED_DEVICE=cuda` 透传；`lore model status`（text / JSON）自动如实报告 `"device": "cuda"` 或 `"device": "cpu"`；
   - 实现并验证完成后，同步更新中英文用户文档（`apps/site/content/docs/reference/model.mdx` / `model.zh.mdx`）与维护文档（`native/embedding/README.md`），清晰标明支持与不支持范围。

## Non-Goals

- **不改变 `encodingId`、384 维输出格式、Store 布局或已建语义索引兼容性**（CUDA 与 CPU 输出保持余弦相似度 ≥ `0.9995`）。
- **不以本变更解决 Windows 冷启动进程创建/安全软件扫描耗时**（`CreateProcess` 首次扫描阻塞 ~3.5s × 2 与算力无关，单独排查处理）。
- **不覆盖 AMD（ROCm / Vulkan）、Intel（oneAPI / DirectML）、Apple Silicon（沿用 Metal）或 Compute Capability `< 7.5` 的老旧 NVIDIA 显卡**（全部自动走 CPU 后端并明确文档说明）。
- **不引入 CUDA Toolkit / `cudart` / `cublas` 运行时 DLL 分发，也不改变 CI 的 MinGW-w64 / GCC 编译链路**。
- **不包含 PaaS 服务端连续批处理（见 Issue #332）或 Phase 2 的 XLM-RoBERTa Reranker**（但本变更沉淀的零依赖 CUDA Driver 封装与异步流基础设施可供后续复用）。
