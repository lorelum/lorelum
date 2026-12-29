# local-model-runtime Specification

## Purpose

为 semantic retrieval 提供一个用户级、固定身份且可观察的本地模型 runtime，使模型下载、验证、加载和取消不会与 Store 数据边界混淆，也不会泄露 Practice 或 query 内容。

## Requirements

### Requirement: User-level fixed model runtime

模型配置、缓存、下载和 Backend runtime SHALL 属于用户级资源；不同 `--store-root` MUST 共享同一固定模型/runtime，而 Store 内容和 index MUST 保持隔离。semantic query、非空 Store 的 index build/rebuild 与 install-driven index MAY 按需启动 Backend 并开始或加入同一模型准备；keyword query、`lore index status`、`lore model status` 和 `lore backend start` MUST 不触发下载或构建。`lore model load` SHALL 保留显式等待和重试入口。

#### Scenario: Store override does not select a model

- **WHEN** 调用方使用两个不同的 `--store-root` 执行需要 embedding 的操作
- **THEN** 操作 MUST 使用同一用户级固定模型配置和 runtime，而每个 Store 的 index 仍独立

#### Scenario: Status is read-only

- **WHEN** 调用方执行 `lore model status`
- **THEN** 命令 SHALL 返回当前模型状态，且 MUST 不自行开始下载、加载或编码

### Requirement: Shared preparation and bounded observation

Backend MUST 合并同一 daemon 中并发的模型准备请求，并持有准备任务直到成功、失败或显式取消。query、index 或 install 的前台调用只可短暂观察该任务；调用方停止观察或断开 MUST 不取消已接受的共享准备。准备尚未完成时，调用方 MUST 获得可机读 pending/preparing 状态，而不得把模型报告为 ready。

#### Scenario: Concurrent callers share preparation

- **WHEN** 多个 semantic 操作在模型缺失时同时请求准备
- **THEN** Backend MUST 只执行一个共享准备任务，并向每个调用方返回该任务的可观察状态

#### Scenario: Observer cancellation leaves preparation alive

- **WHEN** CLI 在模型准备期间超时、取消或退出
- **THEN** 已接受的准备任务 MUST 继续由 daemon 持有，直到它完成、失败或收到显式 unload/stop

### Requirement: Fixed artifact integrity and explicit configuration

系统 MUST 只使用固定模型身份对应的本地 artifact。配置了绝对 modelPath 时，系统 MUST 验证该文件，且不得偷偷选择替代文件或下载。每次模型准备 SHALL 对所选缓存/显式模型执行一次预期大小和完整 digest 验证；下载 MUST 使用私有临时文件、支持保留中断的 partial 数据，并仅在验证通过后原子提升为 active artifact。加载 SHALL 消费本次已验证准备结果，不因原子改名重复扫描模型。禁用下载或没有配置下载来源时，模型准备 MUST 明确失败且不得创建无效缓存或发起网络传输。

#### Scenario: Interrupted download resumes safely

- **WHEN** 固定 artifact 的 partial 文件在上次传输后仍保留
- **THEN** 后续准备 SHALL 继续符合传输合同的 partial 数据，并 MUST 在 digest 验证成功后才将其提升为可用模型

#### Scenario: Disabled download is explicit

- **WHEN** 固定模型不在有效 modelPath 或有效缓存中，且 download 被禁用
- **THEN** 模型准备 MUST 返回配置错误，且 MUST 不访问网络

#### Scenario: Verified download proceeds directly to load

- **WHEN** partial 已通过固定大小和 digest 校验，并已原子提升为正式模型
- **THEN** 本次加载 MUST 使用该准备结果，MUST 不因路径改变执行第二次完整模型 digest 扫描

#### Scenario: Readable local model uses a link

- **WHEN** 显式模型或缓存模型通过正常 symlink/hardlink 提供，且可读普通文件内容符合固定模型大小和 digest
- **THEN** 准备 SHALL 接受该模型，不把公开模型按 runtime credential 的私有 mode、owner 或单 hardlink 限制拒绝

### Requirement: Preparation owns resource verification

模型准备 SHALL 在进程启动前完成必要 native/model 验证，并把同一次准备结果交给 runtime。模型 ready 后的正常业务编码 MUST 不巡检 executable、模型、许可证或 notices 的磁盘文件属性。系统 SHALL 通过真实 readiness、受控端点和进程生命周期观察模型是否可用；不承诺在每次编码时发现绕过产品修改本地文件的行为。

#### Scenario: Resident model encodes several texts

- **WHEN** 已 ready 的模型连续编码多个 query 或 document 文本
- **THEN** 编码 MUST 不对 native/model 文件执行前后完整性巡检，且 MUST 保持现有维度、错误、超时、取消和进程退出语义

#### Scenario: Preparation fails before runtime creation

- **WHEN** 模型准备被取消或固定大小/digest 校验失败
- **THEN** 系统 MUST 不启动依赖该失败结果的模型进程，且 MUST 保留既有进度、模型专用错误和 partial 保留规则

### Requirement: Cancellation and local-data privacy

`lore model unload` 和 Backend stop MUST 取消尚未完成的文件准备或 native startup，并在成功报告 unloaded 前等待已拥有的 runtime 和 in-flight encoding 实际退出；如果无法在 deadline 前回收资源，操作 MUST 失败而不得虚报 unloaded。模型下载 MUST 只请求固定 artifact；系统 MUST 不向远端发送 Practice 正文、query 文本、Store 数据或 index 内容。

#### Scenario: Unload races with an encoding request

- **WHEN** unload 在 native encoding 尚未结束时到达
- **THEN** unload MUST 等待请求和 runtime 回收；若超过回收 deadline，MUST 返回失败而不得报告 unloaded

#### Scenario: Semantic operation prepares locally

- **WHEN** semantic operation 因缺少固定模型而触发准备
- **THEN** 远端请求 MUST 仅包含固定 artifact 的下载数据，不得包含该 operation 的 Practice 或 query 内容

### Requirement: Resource verification failures remain distinguishable across clients

模型文件大小或 digest 校验失败 SHALL 继续返回 `embedding.resource-invalid`，native 安装资源失败 SHALL 返回 `embedding.native-resource-invalid`。Backend 的 failed 状态、显式 `model load`、语义 query 及其 CLI 错误 SHALL 保留同一受限资源信息（资源类型、逻辑文件名、检查项，适用时的预期/实际值）及相应的实际恢复动作；该信息 MUST 不含绝对路径、下载 URL、凭据或私有端口。模型文件与 native 的完整性检查 MUST 保持有效；本要求 MUST 不引入自动删除或重新下载模型缓存。

#### Scenario: Fixed model file digest mismatch

- **WHEN** 固定缓存文件或显式 `modelPath` 文件的 digest 不符合固定模型身份
- **THEN** 状态与 CLI 错误 SHALL 指明模型来源、逻辑文件、期望与实际 digest，并要求修正对应模型来源而非重装 native

#### Scenario: Native failure reaches semantic query

- **WHEN** 语义 query 因 native 安装资源缺失而无法加载模型
- **THEN** CLI 错误 SHALL 保留 native 专用 code、失败资源信息和重新安装完整构建的指引，MUST 不表现为模型缓存损坏或静默 keyword 结果

### Requirement: Idle native memory reclamation

已 ready 的本地模型 runtime SHALL 默认在没有排队或执行中的编码任务且连续空闲 60 秒后释放模型与计算 context 的内存，不要求用户停止 Backend 或执行卸载。下一次编码 SHALL 在同一受控 native 服务中自动重载模型并继续处理。回收 MUST 不截断或拆分单条文本，MUST 保留既有长输入、batch 行关联、向量身份、单请求在途执行与有界并发排队准入语义。阈值 SHALL 允许 native 主循环调度延迟，不承诺精确到秒的释放时间。

#### Scenario: Long input followed by idle

- **WHEN** 一次可支持的长输入完成编码，后续短输入完成且连续空闲超过回收阈值
- **THEN** runtime SHALL 归还长请求保留的高水位计算内存，Backend 与受控 native 服务进程 SHALL 继续可用

#### Scenario: Batch request wakes an idle runtime

- **WHEN** 已释放内部模型/context 的 ready runtime 接收新的多输入编码请求
- **THEN** runtime SHALL 重载模型并返回与输入顺序关联的完整向量，MUST 保持既有维度、有限性、归一化及同形 batch 数值容差

#### Scenario: Work remains active

- **WHEN** 编码请求仍在排队或执行，即使请求执行时间超过空闲阈值
- **THEN** 空闲回收 MUST 不取消、截断或终止该请求

### Requirement: Ready runtime does not promise residency

模型 `ready` SHALL 表示 runtime 可接受编码，不承诺模型权重或计算工作区持续驻留。只读状态查询和 ready 时重复显式 load MUST 不强制唤醒或阻止空闲回收；显式 unload SHALL 继续等待在途请求与受控进程回收后才报告 unloaded。唤醒耗时 SHALL 计入现有编码 deadline，失败、超时和取消 MUST 保持既有错误及回收语义，不得静默返回空结果或部分向量。

#### Scenario: Status observes an idle ready runtime

- **WHEN** 用户在内部模型已释放后读取模型状态或对 ready runtime 重复执行 load
- **THEN** 操作 SHALL 返回 ready，MUST 不为该操作重载模型或要求用户手动恢复

#### Scenario: Explicit unload after idle

- **WHEN** 用户对已休眠的 ready runtime 执行 unload
- **THEN** 操作 SHALL 停止其受控 native 进程，并仅在确认回收成功后报告 unloaded

#### Scenario: Wake request fails

- **WHEN** 首个唤醒编码请求无法在既有 deadline 内完成，或模型重载失败
- **THEN** 请求 MUST 返回既有模型失败或超时错误，并沿既有 owned-runtime 回收路径处理，MUST 不自动删除或重新下载模型缓存

### Requirement: Bounded concurrent embedding admission

已 `ready` 的本地模型 runtime SHALL 通过服务内有界等待队列串行调度并发编码请求，同时保持底层 native 管道单请求在途执行，不得在仅有少量并发请求重叠时直接返回 `embedding.busy`。

队列调度 MUST 优先放行排队中的前台 `query` 请求（高于后台 `document` 批次），同一类别内按 FIFO 顺序执行。排队等待耗时 MUST 计入该请求的既有总超时预算（从准入开始计算）；仅当等待队列已满，或模型处于 `loading` / `unloading` 状态时，才返回 `embedding.busy`（`embedQuery` 在 `loading` 状态下仍保持 `embedding.not-loaded` 以触发上层 `preparing`）。

请求在尚未进入 native 执行前的排队阶段超时或调用方取消时，系统 MUST 将其移出队列并返回 `embedding.deadline-exceeded`，且 MUST NOT 触发 owned-runtime 回收或将健康模型标记为 `failed`。显式 `unload`、native 意外退出或致命失败回收 MUST 立即清空并拒绝所有尚未执行的排队请求，不得挂起或将排队请求发送到已停机/已失效的 runtime。在途请求触发可恢复输入错误（`embedding.input-invalid`、`embedding.input-too-long`）时，模型 MUST 保持 `ready` 并继续调度后续排队请求。

#### Scenario: Concurrent queries queue and succeed on a ready runtime

- **WHEN** 模型处于 `ready` 状态，多个 `query` 编码请求在未达队列上限且未超时的情况下并发到达
- **THEN** 请求 MUST 顺序完成编码并返回各自对应的有效向量，不得因仅有 1 个在途请求而返回 `embedding.busy`

#### Scenario: Foreground queries preempt queued document batches

- **WHEN** 一个 `document` 批次正在 native 执行，队列中依次到达后续 `document` 批次与前台 `query` 请求
- **THEN** 当前在途批次结束后，系统 MUST 先调度排队中的 `query` 请求（同为 `query` 时按 FIFO），再继续调度排队的 `document` 批次

#### Scenario: Queue overflow rejects excess admission without disrupting active work

- **WHEN** 等待队列已达到有界上限，又有新的编码请求到达
- **THEN** 超限请求 MUST 立即返回 `embedding.busy`，且已在途与已入队的请求 MUST 正常完成

#### Scenario: Queue wait timeout or caller cancellation leaves runtime healthy

- **WHEN** 已入队尚未派发给 native 的请求在排队期间超过总预算或调用方取消信号触发
- **THEN** 该请求 MUST 立即移出队列并返回 `embedding.deadline-exceeded`，模型 MUST 保持 `ready` 且不回收 native 进程，其余在途与排队请求 MUST 不受影响

#### Scenario: Unload or runtime failure drains queued waiters

- **WHEN** `unload` 开始、native 进程意外退出或在途请求触发致命回收时队列中仍有等待请求
- **THEN** 所有未执行的排队请求 MUST 立即以 `embedding.busy`（卸载时）或 `embedding.not-loaded`（故障/退出时）失败退出，不得启动新的 native 编码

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
