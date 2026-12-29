# local-model-runtime Delta Specification

## ADDED Requirements

### Requirement: Optional local reranker runtime shares integrity and privacy guarantees with isolated failure domain

本地 Cross-Encoder Reranker runtime SHALL 属于用户级固定身份资源，复用与 Embedding 一致的固定大小与 SHA-256 完整校验、私有 `.part` 断点续传下载、本地数据隐私约束（绝不向远端发送 query 或 Practice 内容）与 60 秒空闲内存回收语义，并由独立的受控 `lore-model --stdio --mode rerank` 子进程托管。

Reranker 的模型准备、超时或进程故障 MUST 与 Embedding runtime 和索引构建隔离：Reranker 异常不得回收健康的 Embedding 进程或中断进行中的语义索引任务。默认启用时，完整 `rrf60` 语义查询 MAY 触发一次非阻塞后台准备并在就绪前无损退回 Stage-1；`lore pack install`、`lore index build/rebuild`、`--mode keyword`、`lore index status`、`lore model status` 与 `lore backend start` MUST 不触发 Reranker 下载或加载。用户 SHALL 可通过 `reranker.enabled: false` 完全禁用 Reranker，或通过 `reranker.modelPath` 与 `reranker.download.enabled: false` 在离线环境显式指定本地固定 artifact。`lore model status` SHALL 如实报告 Reranker 的启用状态、准备/就绪/失败状态及受限资源信息；`lore model load` SHALL 在 Reranker 启用时一并等待其准备完成（或恢复先前失败）；`lore model unload` 与 Backend stop SHALL 同时回收 Embedding 与 Reranker 子进程。

#### Scenario: Reranker failure does not disturb healthy embedding or active indexing

- **WHEN** Reranker 子进程在精排期间超时或意外退出，同时 Embedding 进程处于 `ready` 或后台存在正在执行的索引操作
- **THEN** 本次精排请求 SHALL 无损退回 Stage-1，Backend SHALL 仅回收 Reranker 子进程，Embedding 进程与索引任务 MUST 保持正常运行

#### Scenario: Disabled reranker never downloads or spawns a process

- **WHEN** 用户配置 `reranker.enabled: false` 并执行语义查询或 `lore model load`
- **THEN** 系统 MUST 不下载 Reranker artifact、不启动 `--mode rerank` 子进程，`lore model status` SHALL 报告 `reranker.enabled: false` 与 `reranker.state: "disabled"`

#### Scenario: Explicit unload reclaims both embedding and reranker runtimes

- **WHEN** Embedding 与 Reranker 均处于 `ready` 或空闲休眠状态，用户执行 `lore model unload`
- **THEN** 操作 MUST 等待两个受控 native 子进程均确认退出后才报告卸载完成

#### Scenario: Reranker idle memory reclamation releases weights and wakes transparently

- **WHEN** 已 `ready` 的 Reranker 子进程连续空闲超过 60 秒后再次收到精排请求
- **THEN** 子进程 SHALL 在空闲期释放内部模型与计算工作区内存，并在后续精排请求到达时自动重载恢复，不要求用户重启 Backend
