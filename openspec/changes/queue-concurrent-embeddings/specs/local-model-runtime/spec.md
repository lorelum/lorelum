## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: Idle native memory reclamation

已 ready 的本地模型 runtime SHALL 默认在没有排队或执行中的编码任务且连续空闲 60 秒后释放模型与计算 context 的内存，不要求用户停止 Backend 或执行卸载。下一次编码 SHALL 在同一受控 native 服务中自动重载模型并继续处理。回收 MUST 不截断或拆分单条文本，MUST 保留既有长输入、batch 行关联、向量身份、单请求在途执行与有界并发排队准入语义。阈值 SHALL 允许 native 主循环调度延迟，不承诺精确到秒的释放时间。
