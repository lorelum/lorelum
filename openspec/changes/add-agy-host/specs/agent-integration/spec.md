## MODIFIED Requirements

### Requirement: Host Hook ABI preserves a shared Catalog boundary

当受支持的宿主提供原生 stdin/stdout SessionStart Hook 时，Lorelum SHALL 为该宿主提供命名为 `lore hook <hostKey>` 的 raw Hook ABI。该 ABI MUST 从 stdin 读取宿主 payload，仅为受支持事件输出该宿主的 Hook envelope；它 MUST 复用同一 Pack Catalog 检索和渲染语义，stdout MUST 只输出协议响应，诊断 MUST 写入 stderr，任何不可恢复的输入、CLI 或 Store 故障 MUST 以不阻塞宿主会话的输出和退出码 0 降级。当前受支持宿主为 `agy`、`claude`、`codex`、`cursor`、`workbuddy` 与 `zcode`。

每个受支持原生 JSON Hook 宿主 SHALL 使用其原生事件名与 envelope：Claude Code、Codex、WorkBuddy 与 ZCode 使用事件名 `SessionStart` 与 `hookSpecificOutput.additionalContext` envelope，并以单行 `{ "continue": true }` 降级；Cursor 使用事件名 `sessionStart`（camelCase）与顶层 `{ "additional_context": ... }` envelope，并同样以单行 `{ "continue": true }` 降级（Cursor 对 `sessionStart` 响应不阻塞会话，该输出为无害 no-op）；Antigravity（`agy`）使用 camelCase 字段 `hookEventName` 与 `conversationId`，在 `SessionStart` 输出 `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` 并以 `{}` 降级，在 `PreToolUse` 输出含 `"decision":"allow"` 的原生响应并在任意无改写或降级路径输出 `{"decision":"allow"}`（不得返回 `{}` 以免宿主拒绝工具调用）。各宿主 envelope MUST 遵循该宿主的原生事件契约；原生事件与 envelope 契约不同的宿主之间 MUST NOT 互用 envelope（Claude Code、Codex、WorkBuddy 与 ZCode 原生契约相同，共享同一形状不在此限）。宿主 envelope 之外 MUST NOT 引入新的本地调用路径。

进程内 extension callback MUST NOT 被当作原生 stdin/stdout Hook。omp 的 extension-to-CLI bridge SHALL 遵循下述独立集成协议，不得声称该协议是宿主原生 Hook envelope；所有数据访问仍 MUST 经已安装的 Lorelum CLI。

#### Scenario: ZCode SessionStart Hook is unavailable or malformed

- **WHEN** `lore hook zcode` 收到畸形 payload、未支持事件、不可用 Store 或无法使用的 CLI
- **THEN** 命令 MUST 在 stdout 输出单行 `{ "continue": true }`、把诊断写入 stderr，并以退出码 0 返回

#### Scenario: ZCode SessionStart Hook returns the Catalog envelope

- **WHEN** `lore hook zcode` 收到支持的 ZCode `SessionStart` payload 且 Pack Catalog 可用
- **THEN** 命令 MUST 在 stdout 输出 ZCode `hookSpecificOutput` envelope，其中包含 `hookEventName: "SessionStart"` 和有界的 Installed Pack Catalog

#### Scenario: Cursor sessionStart Hook returns the Catalog envelope

- **WHEN** `lore hook cursor` 收到 `hook_event_name` 为 `"sessionStart"` 的 payload 且 Pack Catalog 可用
- **THEN** 命令 MUST 在 stdout 输出单行 JSON，其顶层含字符串字段 `additional_context`，值为有界的 Installed Pack Catalog，且 MUST NOT 使用 `hookSpecificOutput` 包装

#### Scenario: Cursor sessionStart Hook is unavailable or malformed

- **WHEN** `lore hook cursor` 收到畸形 payload、未支持事件、不可用 Store 或无法使用的 CLI
- **THEN** 命令 MUST 在 stdout 输出单行 `{ "continue": true }`、把诊断写入 stderr，并以退出码 0 返回

#### Scenario: WorkBuddy SessionStart Hook is unavailable or malformed

- **WHEN** `lore hook workbuddy` 收到畸形 payload、未支持事件、不可用 Store 或无法使用的 CLI
- **THEN** 命令 MUST 在 stdout 输出单行 `{ "continue": true }`、把诊断写入 stderr，并以退出码 0 返回

#### Scenario: WorkBuddy SessionStart Hook returns the Catalog envelope

- **WHEN** `lore hook workbuddy` 收到支持的 WorkBuddy `SessionStart` payload 且 Pack Catalog 可用
- **THEN** 命令 MUST 在 stdout 输出 WorkBuddy `hookSpecificOutput` envelope，其中包含 `hookEventName: "SessionStart"` 和有界的 Installed Pack Catalog

#### Scenario: Claude Code SessionStart Hook returns the Catalog envelope

- **WHEN** `lore hook claude` 收到 `hook_event_name` 为 `"SessionStart"` 的 Claude Code payload 且 Pack Catalog 可用
- **THEN** 命令 MUST 在 stdout 输出 `hookSpecificOutput` envelope，其中包含 `hookEventName: "SessionStart"` 和有界的 Installed Pack Catalog

#### Scenario: Claude Code SessionStart Hook is unavailable or malformed

- **WHEN** `lore hook claude` 收到畸形 payload、未支持事件、不可用 Store 或无法使用的 CLI
- **THEN** 命令 MUST 在 stdout 输出单行 `{ "continue": true }`、把诊断写入 stderr，并以退出码 0 返回

#### Scenario: Agy SessionStart Hook returns the native injectSteps envelope

- **WHEN** `lore hook agy` 收到主会话的 `hookEventName: "SessionStart"` payload 且 Pack Catalog 可用
- **THEN** 命令 MUST 在 stdout 输出单行 JSON `{"injectSteps":[{"systemMessage":{"systemMessage":"<Catalog>"}}]}`，且 MUST NOT 输出 `hookSpecificOutput` 或 `additional_context`

#### Scenario: Agy SessionStart Hook degrades cleanly on Store failure

- **WHEN** `lore hook agy` 收到主会话的 `hookEventName: "SessionStart"` payload（或无可用候选的子会话）但 Store 不可读或读取失败
- **THEN** 命令 MUST 在 stdout 输出单行 `{}`、把带 `lore hook agy degraded: ` 前缀的诊断写入 stderr，并以退出码 0 返回

#### Scenario: Agy PreToolUse Hook degrades without denying the tool

- **WHEN** `lore hook agy` 收到 `hookEventName: "PreToolUse"` payload 且发生配置损坏或读取故障，或收到未支持事件或无法解析为 JSON 的异常 stdin
- **THEN** 命令 MUST 在 stdout 输出单行 `{"decision":"allow"}`、把诊断写入 stderr，并以退出码 0 返回，而 MUST NOT 输出 `{}`

### Requirement: Host capability comparison exposes actual support

英中功能对比表 SHALL 以 host 为列、功能为行，并定义 `✓` 完整实现、`△` 部分实现、`✗` 无此功能、`-` 未知。完整能力 MUST 不因本次未做实机验收而标成未知；部分实现 MUST 标明差异并链接对应 host 的详细指南。各 host 的英中指南与 README SHALL 清楚说明支持、限制和按需恢复路径。

ZCode、Cursor 与 Antigravity（`agy`）的主 Agent compact 恢复 MUST 标为 `✗`，保留其已有功能，不虚构恢复事件或引入轮询。ZCode 的 SessionStart 只有 startup/resume；Cursor 的 sessionStart 不在 compact 后重跑，旧 context 保留不等于刷新新增候选；Antigravity 的 `hooks.json` 目前不提供 compact 生命周期事件。Antigravity 的子 Agent Pack Catalog MUST 标为 `△`，并在说明中指出其与 omp 共用默认关闭的 `agent.subagentPackCatalog`。

#### Scenario: User compares hosts

- **WHEN** 用户查看功能对比表与某个 host 指南
- **THEN** 表格 MUST 可逐功能比较七个 host（包含 `agy`），详细指南 MUST 解释部分能力和缺失能力，不以笼统的 Plugin 支持替代差异

#### Scenario: A host has no compact recovery entry

- **WHEN** ZCode、Cursor 或 Antigravity compact 后继续任务
- **THEN** Lorelum MUST 不宣称自动刷新已读候选，用户仍能沿既有 Skill query/get 路径工作

## ADDED Requirements

### Requirement: Agy SessionStart delivers Main Catalog and originating-Main subagent hints

`lore hook agy` SHALL 根据 `SessionStart` payload 中的 `conversationId` 与 `rootConversationId` 区分主会话与子 Agent 会话。当 `rootConversationId` 缺失、为空或等于 `conversationId` 时，命令 MUST 视其为主会话，返回包含有界 Pack Catalog（最多 4000 字符）及可选异步更新提示的 `injectSteps`。

当 `rootConversationId` 为非空字符串且不等于 `conversationId` 时，命令 MUST 视其为子 Agent 会话，并使用 `rootConversationId` 作为源头主会话身份读取已读 Practice 候选摘要（复用共享候选服务与最多 1800 字符的 renderer，不启动 Backend，也不触发自动更新检查）。子 Agent 默认 MUST NOT 收到 Pack Catalog；仅当 `~/.lorelum/config.yaml` 显式设置 `agent.subagentPackCatalog: true` 时，命令 SHALL 额外提供有界 Pack Catalog 路由元数据（不超过 4000 字符），且 MUST NOT 注入完整 Pack 或 Practice 正文。当子 Agent 既无可用候选又未开启子 Agent Pack Catalog 时，命令 MUST 输出单行 `{}`。

子 Agent 的 Skill 指导 MUST 明确：主会话获得 Pack Catalog，子 Agent 默认只接收源头主会话已读候选元数据；子 Agent MUST NOT 仅因默认缺少 Pack Catalog 就自动运行 `lore pack list --details` 初始化目录，但当前子任务决策确需独立发现未知指导时 MAY 按需列一次 Pack 并复用；子 Agent 使用任意候选前仍 MUST 完整 `lore get`。

#### Scenario: Agy Main session receives Catalog and optional update notice

- **WHEN** `lore hook agy` 收到 `hookEventName: "SessionStart"` 且 `rootConversationId` 等于 `conversationId`（或省略）
- **THEN** 命令 MUST 输出 `injectSteps`（`systemMessage`），包含有界 Pack Catalog 与符合条件时的异步更新提示

#### Scenario: Agy subagent receives originating-Main read hints without Catalog by default

- **WHEN** `lore hook agy` 收到 `hookEventName: "SessionStart"`，`rootConversationId` 有效且不等于 `conversationId`，`agent.subagentPackCatalog` 未设置或为 `false`，且源头主会话在 Backend 中存在已读候选
- **THEN** 命令 MUST 输出仅含该源头主会话有界已读候选的 `injectSteps`，MUST NOT 读取 Store 或注入 Pack Catalog，且 MUST NOT 触发自动更新检查

#### Scenario: Agy nested subagent preserves originating-Main identity

- **WHEN** 嵌套子 Agent 启动并传入指向顶层主会话的 `rootConversationId`
- **THEN** `lore hook agy` SHALL 读取该 `rootConversationId` 对应的主会话候选，而子 Agent 自身后续的 `lore get` 仍记录在子 Agent 自己的 `conversationId` 会话下，MUST NOT 自动并入主会话候选

#### Scenario: Agy subagent with opt-in Catalog receives both metadata blocks

- **WHEN** `agent.subagentPackCatalog` 显式为 `true`，且子 Agent `SessionStart` 触发
- **THEN** 命令 SHALL 通过 `injectSteps` 提供有界 Pack Catalog 路由元数据，并在源头主会话存在可用候选时同时提供有界已读候选；候选缺失或 Backend 不可用时 MUST 保留可用 Catalog 并继续，Store 不可读且已取得有效候选时 MUST 保留该候选而不将其丢弃

#### Scenario: Agy subagent has no hints and opt-in Catalog is disabled

- **WHEN** 子 Agent `SessionStart` 触发，`agent.subagentPackCatalog` 为 `false`，且无可用候选或 Backend 未运行
- **THEN** 命令 MUST 在 stdout 输出单行 `{}` 并以退出码 0 返回，不自动启动 Backend

### Requirement: Agy PreToolUse associates run_command sessions without altering approval

`lore hook agy` SHALL 仅对 `hookEventName: "PreToolUse"` 且 `toolCall.name === "run_command"` 的调用执行会话身份关联，并读取 `toolCall.args.CommandLine` 与 `conversationId`。命令 MUST 复用共享 `agent.shellSessionInjection` 策略：默认 `lore-only` 仅在外层命令文本包含独立 `lore` 字样时改写，`all-shell` 对每次受支持平台的有效 `run_command` 改写；配置读取失败或无效时 MUST 跳过改写并返回 `{"decision":"allow"}`。

在 macOS 与 Linux（POSIX shell）上命中改写条件时，命令 MUST 返回：

```json
{
  "decision": "allow",
  "overwrite": {
    "CommandLine": "export LORELUM_HOST_KEY='agy'\nexport LORELUM_HOST_SESSION_ID='<conversationId>'\n<original CommandLine>"
  }
}
```

命令 MUST 使用 `"decision":"allow"` 将审批交还给 Antigravity 默认权限策略，MUST NOT 返回 `"auto_approve"` 或修改其他参数字段。Backend 的 `hostKeySchema` SHALL 接受 `"agy"`，使成功 `lore get` 可记录到当前 `conversationId` 对应会话。对于未验证 shell 语法的平台（例如当前 v1 的 Windows）、非 `run_command` 工具、缺失有效 `conversationId` 或未命中注入策略的命令，命令 MUST 返回 `{"decision":"allow"}` 而不附带 `overwrite`。

#### Scenario: Agy run_command containing lore gets session identity on macOS/Linux

- **WHEN** macOS 或 Linux 上 `lore hook agy` 收到 `PreToolUse`（`toolCall.name: "run_command"`），带有有效 `conversationId`，且默认 `lore-only` 模式下 `CommandLine` 含独立 `lore` 字样
- **THEN** 命令 MUST 返回 `{"decision":"allow","overwrite":{"CommandLine":...}}`，以 POSIX `export` 注入 `LORELUM_HOST_KEY='agy'` 与 `LORELUM_HOST_SESSION_ID` 并保留原命令

#### Scenario: Agy run_command without lore passes through silently by default

- **WHEN** 默认 `lore-only` 模式下 `CommandLine` 不含独立 `lore` 字样
- **THEN** 命令 MUST 返回 `{"decision":"allow"}` 且 MUST NOT 包含 `overwrite` 字段

#### Scenario: Agy all-shell mode associates every supported run_command

- **WHEN** `agent.shellSessionInjection` 为 `all-shell` 且 macOS/Linux 上收到有效 `run_command` `PreToolUse`
- **THEN** 命令 MUST 注入会话身份，不论原命令是否包含 `lore`；非 `run_command` 工具 MUST 仅返回 `{"decision":"allow"}`

#### Scenario: Agy Windows run_command skips rewrite conservatively in v1

- **WHEN** Windows 平台上 `lore hook agy` 收到 `run_command` `PreToolUse`
- **THEN** 命令 MUST 返回 `{"decision":"allow"}` 且 MUST NOT 注入未验证语法的命令前缀
