# Proposal: 用自研轻量专用 ModernBERT 引擎（liblore_embed）替换 darwin-arm64 的 llama-server（#330）

## 变更类型

本变更**引入新的可观察产品行为与底层运行时替换**：
- 在 `darwin-arm64` 平台将底层 embedding 运行时由通用 `llama-server`（CPU-only、HTTP/JSON）替换为自研专用 C++20/ObjC++ 引擎 `liblore_embed`（编译为同名分布式可执行文件 `lore-model`，走二进制 `stdin/stdout` pipe，默认使用 Apple Metal GPU 并在不可用时自动优雅降级至纯 CPU）；
- 扩展可观察契约 `ModelStatus.device` 为 `"metal" | "cpu"`，真实反映当前活跃执行设备；
- 放宽批量 document 编码单次上限（`maxInputs: 64`）并区分短查询与批量索引超时，消除逐条 HTTP 往返瓶颈；
- **保持现行固定模型 `granite-q4_0.gguf` 与 `ENCODING_ID` 不变**：现有用户的本地模型缓存与已构建 semantic index 无需重新下载或失效重建。

## 动机与证据（Observed）

在 Apple M4（4P+6E CPU、10-core Metal GPU、32 GB 统一内存）上安装全部 9 个官方 Pack（132 条 Practice、107,127 tokens，p50 761 / max 1,862 tokens）执行全量 `index.rebuild`：
- 当前基线耗时 `13.64 – 13.76 s`（embedding 占 99.8%），加载耗时 `769 ms`，短 Query 均值 `1.92 ms`，`lore-model` 体积 `12.6 MB`。
- CPU `sample` 热点显示 Attention 占 43.5%（逐向量点积无 GEMM 分块）、线性层占 43.3%（旧 ARMv8.4 Q4_0_4x4 kernel，未用 AMX/SME/Metal）、线程同步占 8.7%。
- 实测对照：`llama.cpp` 开启 Metal 仍需 `5.78 s` 且内嵌 shader 首次 JIT 耗 `14.9 s`；ONNX Runtime CPU `28.98 s`（慢 2.1x），CoreML EP 动态长度碎片化卡死。
- 自研原型验证：结合 ModernBERT 的**反向 SWA-CLS 死 token 裁剪**（第 9/10/11 层 100% 数学等价砍掉 ~22% 算力）+ 无 padding Varlen 打包 + Metal `simdgroup_half8x8` 分块 FlashAttention-2/带状 SWA，全量实测降至 `2.27 s`（6.04x），与基线冻结向量 `minCos = 0.999812`。

## 预期用户体验与端到端路径

- **普通 Mac 用户**：执行 `lore pack install`、`lore index rebuild` 或 `lore query` 时命令、输出信封和本地模型缓存路径完全不变；`lore model status` 显示 `"device": "metal"`，全量官方 Pack 建索引从 ~13.7 秒缩短至 **2 秒以内**，冷启动从 ~770 ms 缩短至 **200 ms 以内**，短 Query 压至 **1 ms 左右**。
- **无 Metal / 强制 CPU 降级场景**：当 Metal 设备不可用或设置 `LORE_EMBED_DEVICE=cpu` 时，运行时自动回落到 Apple Accelerate AMX + NEON 纯 CPU 路径，不报错、不丢失功能，`lore model status` 如实报告 `"device": "cpu"`。
- **失败与取消**：超时、`lore model unload` 或 daemon 退出时，通过关闭二进制 stdin pipe（触发立即退出）+ `SIGTERM/SIGKILL` 在 deadline 内可靠回收子进程；原有 `embedding.*` 错误码与资源完整性校验保持一致。

## Non-goals（明确不做）

- 本阶段不切换 `linux-x64` 与 `win32-x64`（由 #331 承接），也不删除仍服务于这两个平台的 `llama.cpp` 构建路径；
- 不更换默认模型文件 `granite-q4_0.gguf` 或改动 `ENCODING_ID` / 文档投影规则（见 #85、#280、#284）；
- 不提前引入 PaaS 专用的 CUDA / Intel AMX / 连续批处理服务框架（由 #332 承接）；
- 不引入任何本地 MCP 服务或扩大网络监听面。
