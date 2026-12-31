# Product Experience: Windows / Linux x64 本地 CUDA 语义索引加速

## 用户起点与日常路径

### 场景 1：配备支持型号 NVIDIA 显卡的 Windows / Linux x64 用户（零配置默认加速）

1. **起始状态**：用户在 Windows 10/11 x64 或 Linux x64 上已安装 Lorelum（带普通 NVIDIA 显卡驱动即可，**无需安装 CUDA Toolkit**），本地安装了 11 个官方 Pack（229 条 Practice）。
2. **用户动作**：执行正常的索引或装包命令，命令参数与日常完全一致：
   ```sh
   lore index rebuild
   lore model status --json
   ```
3. **用户看到的可见结果**：
   - `lore index rebuild` 自动利用 NVIDIA GPU 完成全部 229 条 Practice 的多视图向量编码，耗时从纯 CPU 的约 11.5 秒显著缩短至约 1–2 秒级别（视具体显卡型号而定；首次运行会由 NVIDIA 驱动完成一次约 100–200 ms 的 PTX 编译并写入系统缓存，后续启动直接命中缓存）。
   - `lore model status --json` 如实展示当前活跃执行设备为 `"cuda"`：
     ```json
     {
       "protocolVersion": 2,
       "toolVersion": "0.1.0-beta.1",
       "command": "model.status",
       "ok": true,
       "data": {
         "state": "ready",
         "encodingId": "ed34b3105cb6c3ab217fdb7b7c926c05808bd47474468c2f74a5110a590a42de",
         "device": "cuda",
         "dimensions": 384,
         "threads": 4
       }
     }
     ```
   - 紧接着执行日常 `lore query "..."`：短单句查询继续由 CPU 快速路径在几毫秒内完成编码，与已有检索行为、排序结果和 `encodingId` 完全一致；
   - 连续空闲约 60 秒后，本地模型进程自动销毁 CUDA 上下文并归还全部显存，不占用后台显存，也不需要用户手动卸载或重启 Backend。
4. **保持不变的内容**：CLI 命令、JSON/text 输出字段结构、Store 与已构建语义索引目录、模型文件缓存（仍使用同一 66 MB `granite-q4_0.gguf`）均保持不变。

---

## 支持与不支持清单（明确边界）

### 支持自动 CUDA 加速的范围

| 维度 | 支持条件 | 说明 |
| --- | --- | --- |
| **操作系统与架构** | Windows 10/11 x64（`win32-x64`）、Linux x64（`linux-x64`） | 仅需系统已安装正常 NVIDIA 显卡驱动（提供 `nvcuda.dll` / `libcuda.so.1`），**不需要安装 CUDA Toolkit** |
| **显卡硬件** | NVIDIA GPU，**Compute Capability ≥ 7.5**（Turing 及以上：RTX 20 / GTX 16 / T4、RTX 30 / A 系列、RTX 40 / L4 / L40、H100、RTX 50 等） | 依赖 Turing+ Tensor Core FP16 矩阵指令（`mma.sync`）与 `sm_75` PTX 向前兼容 JIT |
| **驱动与显存** | NVIDIA 驱动支持 CUDA 11.8+（R520+），且空闲显存 **≥ 512 MB** | 12 层 ModernBERT F16 权重 + 双缓冲工作区约占用 150–250 MB 显存，预留安全余量避免挤爆桌面显存 |
| **加速的工作负载** | **批量文档编码**（`lore pack install`、`lore index build`、`lore index rebuild`）以及多输入/长输入查询批次 | 与 macOS Metal 保持一致的异构分工：大吞吐批量任务走 GPU |
| **支持模型** | Lorelum 固定嵌入模型（ModernBERT `d=384, h=12, hd=32, ff=1536`，GGUF `Q4_0 / Q8_0 / F16`） | 输出 384 维单位向量，`encodingId` 不变 |

### 明确不支持的范围（及实际行为）

| 类别 | 不支持对象 | 实际行为与说明 |
| --- | --- | --- |
| **其他厂商显卡** | AMD Radeon、Intel Arc / UHD / Iris Xe 核显 | 自动无损回落至 x86-64 多指令集 CPU 后端（`device: "cpu"`），不报错；本变更不包含 Vulkan / DirectML / ROCm |
| **Apple Silicon / macOS** | `darwin-arm64` | macOS 继续使用原生 Apple Metal 后端（`device: "metal"`），不适用 CUDA |
| **老旧 NVIDIA 显卡** | Compute Capability `< 7.5`（Kepler / Maxwell GTX 9xx / Pascal GTX 10xx / Volta sm_70） | 自动无损回落至 CPU 后端（`device: "cpu"`），不报错 |
| **非 x86-64 平台** | `win32-arm64`、`linux-arm64` | 不支持 CUDA 后端 |
| **无驱动 / 无头容器 / 低显存环境** | 未装 NVIDIA 驱动、WSL/容器未透传 GPU、或可用显存 `< 512 MB` | 默认 `auto` 模式下自动回落至 CPU 后端（`device: "cpu"`），不中断工作 |
| **短单句交互查询** | 单条 ≤ 64 tokens 的 `lore query` | **刻意保留在 CPU 快速路径**（实测仅 ~6.8 ms），避免 GPU 启动和主机—显存传输开销导致短查询变慢；此时 `lore model status` 仍报告 `device: "cuda"`（表示批量后端已绑定 CUDA） |
| **非计算类启动延迟** | Windows 进程冷启动 / 安全软件首次扫描 `lore.exe` 与 `lore-model.exe` 的耗时 | CUDA 仅加速向量计算本身，无法消除系统级进程启动扫描阻塞 |
| **其他模型架构** | 非 384 维或非 ModernBERT 架构模型（例如后续 Phase 2 的 XLM-RoBERTa Reranker） | 不在本变更范围内，待后续专项提案适配 |

---

## 典型边缘场景与失败恢复

1. **普通无 NVIDIA 卡 / 老显卡 / 显存紧张设备（默认 `LORE_EMBED_DEVICE=auto`）**：
   - **可见结果**：所有命令正常完成，无任何报错或缺失 DLL 弹窗；`lore model status` 显示 `"device": "cpu"`。
   - **数据与安装状态**：完全不受影响，无需任何手动操作。
2. **用户显式强制 CPU 模式（`LORE_EMBED_DEVICE=cpu`）**：
   - **可见结果**：即使本机装有 RTX 4060，也不初始化 CUDA 上下文、不占用显存，`lore model status` 显示 `"device": "cpu"`。
   - **恢复方式**：取消该环境变量或设为 `auto` 后重载模型即可恢复 GPU 加速。
3. **用户显式强制 CUDA（`LORE_EMBED_DEVICE=cuda`）但环境不支持（无卡 / `< sm_75` / 驱动过旧 / 显存不足）**：
   - **可见结果**：模型加载明确返回失败错误（`embedding.failed`），日志记录具体原因（如未检测到 `nvcuda.dll`、设备算力低于 `sm_75` 或可用显存不足），**绝不静默降级为 CPU 却让用户误以为已跑在 GPU 上**。
   - **已有数据**：Store、已发布索引与模型缓存完好无损。
   - **下一步恢复动作**：移除 `LORE_EMBED_DEVICE=cuda`（或设为 `auto` / `cpu`），再重试命令。
4. **索引构建途中发生 GPU 运行时错误（如外部游戏/训练抢占导致显存不足或驱动 TDR 重置）**：
   - **可见结果**：当前索引批次按既有错误链路失败退出，不写入半截索引，也不破坏已发布的旧索引或 canonical Pack。
   - **下一步恢复动作**：关闭高显存占用程序后重试，或临时使用 `LORE_EMBED_DEVICE=cpu` 完成重建。
