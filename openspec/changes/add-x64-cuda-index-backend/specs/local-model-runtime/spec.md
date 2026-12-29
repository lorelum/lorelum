# local-model-runtime Delta Specification

## MODIFIED Requirements

### Requirement: User-level fixed model runtime
模型配置、缓存、下载和 Backend runtime SHALL 属于用户级资源；不同 `--store-root` MUST 共享同一固定模型/runtime，而 Store 内容和 index MUST 保持隔离。`ModelStatus.device` SHALL 如实反映当前活跃执行设备（`"cpu"`、`"metal"` 或 `"cuda"`）；在支持的平台上，默认 `auto` 模式 SHALL 优先启用可用硬件加速（macOS 上为 Metal，Windows/Linux x86-64 上为满足最低算力与显存要求的 NVIDIA CUDA），并在硬件/驱动不可用、显卡型号不受支持、显存不足或显式要求 `cpu` 时自动无损回落至 CPU 后端而不报错。semantic query、非空 Store 的 index build/rebuild 与 install-driven index MAY 按需启动 Backend 并开始或加入同一模型准备；keyword query、`lore index status`、`lore model status` 和 `lore backend start` MUST 不触发下载或构建。`lore model load` SHALL 保留显式等待和重试入口。

#### Scenario: Store override does not select a model
- **WHEN** 调用方使用两个不同的 `--store-root` 执行需要 embedding 的操作
- **THEN** 操作 MUST 使用同一用户级固定模型配置和 runtime，而每个 Store 的 index 仍独立

#### Scenario: Status is read-only
- **WHEN** 调用方执行 `lore model status`
- **THEN** 命令 SHALL 返回当前模型状态（包含实际活跃 `device`），且 MUST 不自行开始下载、加载或编码

#### Scenario: Supported NVIDIA GPU accelerates x64 document indexing automatically
- **WHEN** Windows x64 或 Linux x64 宿主安装了 NVIDIA 显示驱动、存在 Compute Capability `>= 7.5` 且空闲显存满足门槛的 NVIDIA GPU，且未显式禁用 CUDA（默认 `auto`）
- **THEN** 本地模型 runtime SHALL 在加载就绪后通过 `lore model status` 报告 `state: "ready"` 与 `device: "cuda"`，对批量文档编码使用 CUDA 加速，同时保持 384 维输出、既有 `encodingId` 及与 CPU 参考向量的一致性（余弦相似度 `>= 0.9995`）

#### Scenario: Unsupported GPU or missing NVIDIA driver falls back to CPU without error
- **WHEN** Windows x64 或 Linux x64 宿主无 NVIDIA 显卡（例如 AMD / Intel 显卡或纯 CPU 环境）、NVIDIA 显卡 Compute Capability `< 7.5`、缺少驱动或可用显存不足，且运行于默认 `auto` 模式
- **THEN** 本地模型 runtime SHALL 自动无损回落至 x86-64 CPU 后端，不抛出缺失 DLL 或初始化错误，`lore model status` MUST 如实报告 `device: "cpu"`，索引构建与语义检索正常完成

#### Scenario: Explicit CUDA request fails loudly when unavailable
- **WHEN** 调用方显式设置 `LORE_EMBED_DEVICE=cuda`（或 `--device cuda`），而当前宿主不支持 CUDA（无 NVIDIA 驱动、平台不支持、显卡 `< sm_75` 或显存不足）
- **THEN** 模型加载 MUST 返回明确的失败错误，MUST NOT 静默降级至 CPU 后报告成功

#### Scenario: Explicit CPU override disables CUDA on NVIDIA hosts
- **WHEN** 宿主具备支持的 NVIDIA GPU，但调用方显式设置 `LORE_EMBED_DEVICE=cpu`
- **THEN** 本地模型 runtime MUST 使用 CPU 后端且不初始化 CUDA 设备上下文，`lore model status` MUST 报告 `device: "cpu"`

#### Scenario: Idle reclamation releases CUDA context and wakes cleanly
- **WHEN** 以 `device: "cuda"` 就绪的 runtime 连续空闲超过回收阈值（默认 60 秒）后再次收到批量编码请求
- **THEN** 空闲回收 SHALL 销毁内部 CUDA 上下文并释放显存；后续编码请求 SHALL 在同一受控 native 进程内重新初始化并正常返回有效向量
