# 并发 embedding 请求的有界优先排队（Issue #355）

## 目标用户与体验预期

当用户在同一台机器上使用支持并行工具调用、多子代理或多会话的宿主同时触发多个 `lore query`（或前台 `lore query` 与后台 `document` 建索引重叠）时，所有正常并发查询都能在同一共享本地 Backend 上顺序完成并返回退出码 `0`，不再在并发度仅为 2 时偶发 `embedding.busy`（exit 2）。

## 正常路径与可见行为

1. **多路并发 `lore query`（索引 `ready`）**：
   - 2–4 路（及默认队列上限 32 内的）并发 `lore query` 同时到达本地 Backend；
   - 第一路立即进入 native 编码，其余请求在服务内按 FIFO 排队并共享默认超时预算（`requestTimeoutMs = 5,000 ms`）；
   - 自研 `liblore_embed` 单条短 query 耗时约 2–7 ms（60 秒空闲休眠冷唤醒约 50–100 ms），并发查询在数十至数百毫秒内全部成功返回，输出格式与单路查询完全一致。
2. **前台 `query` 与后台 `document` 索引重叠**：
   - 若当前有一批 `document` 正在 native 执行，且后面排着后续 `document` 批次与前台 `query`，当前批次完成后优先调度排队中的 `query`（`query` 内部 FIFO，全部 `query` 排空后再调度 `document` 队列）。
3. **单条输入错误不波及队列**：
   - 在途请求触发可恢复输入错误（`embedding.input-invalid` 或 `embedding.input-too-long`）时，仅该请求报错（HTTP 400），模型保持 `ready`，队列中的后续请求继续在健康 runtime 上成功完成。

## 失败边界与恢复语义

| 场景 | 可见结果 | 影响范围 |
| --- | --- | --- |
| 排队数量已达上限（默认 32） | 新请求立即返回 `embedding.busy`（HTTP 503） | 仅拒绝超限请求；已在途与已入队请求继续执行 |
| 请求在排队期间超时或 HTTP 客户端断开 | 该请求被移出队列并返回 `embedding.deadline-exceeded`（HTTP 503） | **不触发 `recover()`**，不重启或标记 native 进程失败 |
| 显式 `unload()`（或 `backend stop` 优雅停机进入 `embedding.unload()` 阶段） | 已入队未执行的请求立即返回 `embedding.busy`；`unload()` 仅等待单个在途请求与进程回收（`backend stop` 保持既有先关 HTTP 准入、等待活跃索引收敛后再卸载的顺序） | 保证有序关停且不挂起等待队列 |
| 在途请求触发致命错误或 native 意外退出 | 模型转为 `failed`，排队中的请求立即返回 `embedding.not-loaded` | 避免死等，后续可通过显式 `load` 恢复 |
| 模型处于 `loading` 或 `unloading` | 维持既有语义（`embedQuery` 在 `loading` 返回 `embedding.not-loaded`，`embed` 返回 `embedding.busy`） | 不破坏 `preparing` 与卸载契约 |

## 默认值与非目标

- 不新增用户配置项或 CLI 参数；内部默认等待队列上限为 32。
- 不跨请求合并 native batch（避免单条非法输入连累同批合法请求）。
- 不修改 C++ `lore-model` 协议或 `@lorelum/engine` 公开接口。
