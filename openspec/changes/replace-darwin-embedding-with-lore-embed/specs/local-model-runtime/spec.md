# local-model-runtime Delta Specification

## MODIFIED Requirements

### Requirement: User-level fixed model runtime
模型配置、缓存、下载和 Backend runtime SHALL 属于用户级资源；不同 `--store-root` MUST 共享同一固定模型/runtime，而 Store 内容和 index MUST 保持隔离。`ModelStatus.device` SHALL 如实反映当前运行设备（`"metal"` 或 `"cpu"`）；在支持 Metal 的 macOS 设备上，runtime SHALL 默认优先启用 Metal 加速，并在 Metal 不可用或显式要求 CPU 模式时自动降级至纯 CPU 运行而不报错。semantic query、非空 Store 的 index build/rebuild 与 install-driven index MAY 按需启动 Backend 并开始或加入同一模型准备；keyword query、`lore index status`、`lore model status` 和 `lore backend start` MUST 不触发下载或构建。`lore model load` SHALL 保留显式等待和重试入口。

#### Scenario: Metal acceleration is reported when active on macOS
- **WHEN** 支持 Metal 的 Apple Silicon 主机成功加载固定 embedding 模型
- **THEN** `lore model status` MUST 报告 `state: "ready"` 与 `device: "metal"`，且编码输出保持 384 维与兼容 `encodingId`

#### Scenario: Graceful fallback to CPU when Metal is unavailable or disabled
- **WHEN** Metal 初始化不可用或环境显式要求纯 CPU 模式
- **THEN** runtime MUST 自动回退至纯 CPU 后端完成加载与编码，且 `lore model status` MUST 报告 `device: "cpu"`
