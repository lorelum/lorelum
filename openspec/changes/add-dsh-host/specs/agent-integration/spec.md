## ADDED Requirements

### Requirement: Dsh extension bridge

Lorelum SHALL 提供 `lore hook dsh` 供原生 dsh 插件调用。它 MUST 接受与 omp extension bridge 相同的 stdin 请求形状：`{"event":"catalog","agentKind":"main"|"sub","sessionId":"<dsh session ID>","checkUpdates":true}`（`agentKind` 省略按 main 读取 Catalog，`sessionId` 与 `checkUpdates` 可选）和 `{"event":"read-hints","sessionId":"<dsh session ID>"}`，并 MUST 以 hostKey `dsh` 读取候选与更新资格。Catalog 与候选 MUST 复用共享 renderer 与独立 UTF-8 字节预算；sub Catalog MUST 由 CLI 读取 `agent.subagentPackCatalog`（默认 false），false 时在读取 Store 前正常返回 `{}`。`updateNotice` MUST 只在显式 `agentKind: "main"`、有效 `sessionId` 与 `checkUpdates: true` 同时满足时返回（与 omp bridge 一致）。

该 bridge MUST NOT 接受 `shell` 事件或返回命令改写。畸形输入、未支持事件、Store 或候选读取失败 MUST 输出单行 `{}`（或仅省略失败部分），诊断以 `lore hook dsh degraded: ` 前缀写入 stderr，并以退出码 0 返回；非法 argv SHALL 保持普通 CLI 用法错误。bridge MUST NOT 自动 query/get、启动 Backend 或准备模型/index。

#### Scenario: Main catalog request

- **WHEN** dsh 插件发送 main `catalog` 请求且 Store 可读
- **THEN** CLI SHALL 输出单行 `{"additionalContext":"<有界 Catalog>"}`，与其他宿主的 Catalog 语义一致

#### Scenario: Shell rewrite is not offered

- **WHEN** `lore hook dsh` 收到 `{"event":"shell",...}`
- **THEN** CLI MUST 视为未支持事件，输出 `{}` 与 stderr 诊断并以退出码 0 返回

#### Scenario: Sub catalog disabled by default

- **WHEN** 请求标为 sub 且 `agent.subagentPackCatalog` 缺省或为 false
- **THEN** CLI MUST 在不读取 Store 的情况下返回 `{}`，且 MUST NOT 写降级诊断

### Requirement: Dsh session-scoped context lifecycle

dsh 插件 SHALL 在每个会话第一次 prompt assembly（dsh 的 `system-prompt/assemble` waterfall，宿主会等待它完成）时为该会话调用 `lore hook dsh`，按会话缓存结果，并通过 `ctx.systemPrompt.context` 的同步回调只读取缓存提供 Lorelum 上下文；主会话的 compaction 成功提交（`compaction/end` 无 error）后，下一次 assembly 或紧随其后的 `agent/request`（覆盖在 `system-prompt/assemble` 之后发生的自动压缩与溢出重试压缩，在宿主同步 `refreshContext()` 之前）SHALL 刷新一次。上下文 MUST 作为宿主管理的会话快照提供：内容不变时 MUST NOT 每个 step 重复记录，compact 移除后 MUST 由宿主重新记录，MUST NOT 写成用户消息或产生模型 turn。插件 MUST 为每次 CLI 调用设置有限期限，失败、超时或 CLI 缺失 MUST 省略 Lorelum 上下文、记录一条可操作诊断并让会话正常继续，MUST NOT 逐 step 重试或沿用其他会话的结果；compaction 后刷新失败时 SHALL 保留该会话已有的 Catalog。

主会话（会话 header 的 `origin` 不是 `subagent`）SHALL 始终请求 main Catalog；会话第一次 assembly SHALL 携带实际会话 ID 与 `checkUpdates: true`；compact 后刷新 SHALL 同时请求本会话 `read-hints`。子 Agent 会话 SHALL 使用宿主子 Agent 树的根 Agent（`ctx.subagents.rootOf`）作为源头主会话，请求该主会话的 `read-hints` 与 sub Catalog；无法可靠解析源头时 MUST NOT 猜测候选。子 Agent 自己 `lore get` 的记录 MUST 属于子会话，MUST NOT 并入主会话候选。

#### Scenario: Main session starts

- **WHEN** 已安装插件的 profile 中新建主会话，且 CLI 与 Store 可用
- **THEN** 第一次模型请求的上下文 SHALL 含一份有界 Installed Pack Catalog；后续普通请求 MUST NOT 再调用 CLI 或追加 Catalog 副本

#### Scenario: Main session continues after compaction

- **WHEN** 同一宿主进程内（桌面版、`dsh web` 或运行中 `dsh headless` 任务内）主会话 compact 后继续原任务
- **THEN** 下一次模型请求 SHALL 含刷新后的 Catalog 与本会话已读候选，transcript MUST NOT 累积旧 Catalog 副本（把 `/compact` 作为独立 `dsh headless` 进程执行后再另起进程恢复不在此列，新进程按会话开始提供 Catalog）

#### Scenario: Subagent receives originating Main hints

- **WHEN** 主会话或其嵌套子 Agent 通过 dsh `subagent` 或 `subagent_fork` 派发子 Agent，且主会话有已读候选
- **THEN** 子 Agent 上下文 SHALL 含源头主会话的有界候选；默认 MUST NOT 含 Catalog，`agent.subagentPackCatalog: true` 时 SHALL 额外含 Catalog

#### Scenario: CLI unavailable

- **WHEN** `lore` 不可执行、版本缺少 `lore hook dsh` 或调用超时
- **THEN** 会话 MUST 正常继续且没有 Lorelum 上下文；插件 SHALL 记录一条诊断，Skill SHALL 按缺少 Catalog 的路径工作

### Requirement: Dsh shell session association from host environment

CLI 解析宿主会话身份时 SHALL 优先使用有效的 `LORELUM_HOST_KEY` 与 `LORELUM_HOST_SESSION_ID`。二者未提供有效身份时，若环境同时含 `DSH_SHELL=1` 与通过既有 session ID 校验的 `DSH_SESSION_ID`，CLI SHALL 使用 `{ hostKey: "dsh", sessionId: DSH_SESSION_ID }`。该身份 SHALL 用于成功 `get` 的读取报告与其他已按会话身份工作的 CLI 行为，失败读取 MUST NOT 被报告。Backend SHALL 接受 hostKey `dsh`。

dsh 插件 MUST NOT 改写 shell 工具输入，也 MUST NOT 修改宿主权限、沙箱或审批；`agent.shellSessionInjection` MUST NOT 改变 dsh 的关联行为。缺失或无效的 `DSH_SESSION_ID` MUST 使 CLI 照常执行而不关联，MUST NOT 改变命令输出或退出码。

#### Scenario: Lore get inside a dsh shell tool

- **WHEN** dsh 的 shell 工具（Windows 上为 pwsh，其他平台为 bash）在会话中成功执行 `lore get <id>`，且 Backend 正在运行
- **THEN** 读取 SHALL 记录在该工具调用所属的 dsh 会话下；子 Agent 的调用 SHALL 记录在子会话下

#### Scenario: Explicit Lorelum identity wins

- **WHEN** 环境同时含有效 `LORELUM_HOST_KEY`/`LORELUM_HOST_SESSION_ID` 与 `DSH_SESSION_ID`
- **THEN** CLI MUST 使用显式 Lorelum 身份

#### Scenario: Non-dsh environment is unaffected

- **WHEN** 环境没有 `DSH_SHELL=1`，或 `DSH_SESSION_ID` 缺失或无效
- **THEN** CLI MUST NOT 推导 dsh 身份，行为与此前一致

### Requirement: Dsh support boundaries remain explicit

dsh 集成 SHALL 提供 Skill、主会话 Catalog、成功读取会话关联、子 Agent 源头主会话候选和主会话 compact 恢复，并以 dsh 桌面版 `desktop` profile 为首要验收入口，同时覆盖 `web` 与 `headless` profile 的安装方式。集成 MUST 只通过已安装的 `lore` CLI 访问数据，MUST NOT 引入本地 MCP、依赖 Engine/Store、使用上游实验性 hooks 兼容桥或修改 dsh 权限。英中宿主功能对比表 SHALL 增加 dsh 列，并按实测如实标注各能力；未经真实宿主验证的平台或版本 MUST NOT 标为已验证。

#### Scenario: User compares dsh with other hosts

- **WHEN** 用户查看宿主功能对比表与 dsh 指南
- **THEN** 表格 SHALL 显示 dsh 每项能力的实际支持状态，指南 SHALL 说明会话关联对所有 shell 命令生效、`agent.shellSessionInjection` 不适用以及按 profile 安装
