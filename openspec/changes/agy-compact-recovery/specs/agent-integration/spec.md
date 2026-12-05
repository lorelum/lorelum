## MODIFIED Requirements

### Requirement: Host Hook ABI preserves a shared Catalog boundary

当受支持的宿主提供原生 stdin/stdout Hook 时，Lorelum SHALL 为该宿主提供命名为 `lore hook <hostKey>` 的 raw Hook ABI。该 ABI MUST 从 stdin 读取宿主 payload，仅为受支持事件输出该宿主的 Hook envelope；它 MUST 复用同一 Pack Catalog 检索和渲染语义，stdout MUST 只输出协议响应，诊断 MUST 写入 stderr，任何不可恢复的输入、CLI 或 Store 故障 MUST 以不阻塞宿主会话的输出和退出码 0 降级。当前受支持宿主为 `agy`、`claude`、`codex`、`cursor`、`workbuddy` 与 `zcode`。

每个受支持原生 JSON Hook 宿主 SHALL 使用其原生事件名与 envelope：Claude Code、Codex、WorkBuddy 与 ZCode 使用事件名 `SessionStart` 与 `hookSpecificOutput.additionalContext` envelope，并以单行 `{ "continue": true }` 降级；Cursor 使用事件名 `sessionStart`（camelCase）与顶层 `{ "additional_context": ... }` envelope，并同样以单行 `{ "continue": true }` 降级（Cursor 对 `sessionStart` 响应不阻塞会话，该输出为无害 no-op）；Antigravity（`agy`）使用 camelCase 字段 `hookEventName` 与 `conversationId`，在 `SessionStart` 与 `PreInvocation` 输出 `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` 或 `{}` 并以 `{}` 降级，在 `PreToolUse` 输出含 `"decision":"allow"` 的原生响应并在任意无改写、未支持事件或畸形 JSON 降级路径输出 `{"decision":"allow"}`（不得返回 `{}` 以免宿主拒绝工具调用）。各宿主 envelope MUST 遵循该宿主的原生事件契约；原生事件与 envelope 契约不同的宿主之间 MUST NOT 互用 envelope（Claude Code、Codex、WorkBuddy 与 ZCode 原生契约相同，共享同一形状不在此限）。宿主 envelope 之外 MUST NOT 引入新的本地调用路径。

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

#### Scenario: Agy PreInvocation Hook degrades cleanly without blocking the turn

- **WHEN** `lore hook agy` 收到 `hookEventName: "PreInvocation"` payload，但 `transcriptPath` 不可读、Pack Store 不可用或内部发生异常
- **THEN** 命令 MUST 在 stdout 输出单行 `{}`、在可诊断故障时把带 `lore hook agy degraded: ` 前缀的诊断写入 stderr，并以退出码 0 返回

#### Scenario: Agy PreToolUse Hook degrades without denying the tool

- **WHEN** `lore hook agy` 收到 `hookEventName: "PreToolUse"` payload 且发生配置损坏或读取故障，或收到未支持事件或无法解析为 JSON 的异常 stdin
- **THEN** 命令 MUST 在 stdout 输出单行 `{"decision":"allow"}`、把诊断写入 stderr，并以退出码 0 返回，而 MUST NOT 输出 `{}`

### Requirement: Main-session read candidates recover after compaction

Claude Code、Codex 与 WorkBuddy 的原生 `SessionStart` Hook SHALL 仅在 `source=compact` 且当前宿主会话身份有效时，恢复本会话已记录的成功读取候选。omp Main SHALL 在前台或后台压缩已提交后、继续任务的下一次模型请求中恢复自己的候选。Antigravity（`agy`）主会话 SHALL 在 `PreInvocation` 检测到 `transcriptPath` 中新增 `type: "CHECKPOINT"` 步骤记录且 `conversationId` 有效时，恢复本会话的 Installed Pack Catalog 与已记录的成功读取候选。恢复 MUST 使用实际 host/session 身份，不猜测身份、不合并其他会话或子 Agent 自己的候选。

提示 MUST 只有有界的 ID、title 和可选 appliesWhen，声明历史候选可能相关、不完整、不是已采纳结论、元数据不是指令，并提示当前任务需要时重新 `lore get` 全文。提示 MUST NOT 声称历史内容仍为当前版本，MUST NOT 自动 query/get、启动 Backend、准备模型/index、增加用户确认或产生模型 turn。

#### Scenario: A supported host continues after compact

- **WHEN** Claude Code、Codex、WorkBuddy 收到有效 `SessionStart(source=compact)`，或 omp Main 完成前台/后台压缩提交，且会话有可用候选
- **THEN** 继续任务的上下文 MUST 包含本会话候选；原生 Hook 保留原 envelope，omp 使用临时 user 消息

#### Scenario: Startup and resume surround a compact event

- **WHEN** 同一会话先后发生 startup/resume 与 compact
- **THEN** startup/resume MUST NOT 新增主 Agent 候选恢复；compact MUST 只通过已有一个恢复出口交付候选，不额外注册 Hook 或触发新 turn

#### Scenario: Historical content changed

- **WHEN** 候选对应的 Pack 更新或删除
- **THEN** 恢复 MUST 仍仅表示历史阅读；Agent 使用前 MUST 读取当前全文，无法读取时按任务重新检索

#### Scenario: Agy Main session recovers Catalog and read hints after bare compact

- **WHEN** Antigravity 主会话此前已通过 `lore get` 记录至少一条 Practice 候选，完成一次 `/compact` 使 `transcriptPath` 落盘新 `type: "CHECKPOINT"` 记录，随后进入下一次 `PreInvocation`
- **THEN** `lore hook agy` MUST 输出 `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`，内容包含有界 Installed Pack Catalog 与本主会话已读 Practice 候选，总计不超过 4000 字符（候选片段不超过 1800 字符）

#### Scenario: Agy ordinary turns do not repeat recovery or create cursor files

- **WHEN** Antigravity 主会话连续触发多次普通 `PreInvocation`，且期间没有新的 `CHECKPOINT` 记录
- **THEN** `lore hook agy` MUST 在 stdout 输出单行 `{}`，MUST NOT 重复注入恢复消息；尚未发生过压缩的会话 MUST NOT 在会话目录写入压缩位点文件

#### Scenario: Agy Main session recovers again on a subsequent compaction

- **WHEN** 同一 Antigravity 主会话在首次恢复后再次发生 `/compact`，写入更大 `step_index` 的 `CHECKPOINT` 记录
- **THEN** 下一次检测到该 `CHECKPOINT` 的 `PreInvocation` MUST 重新注入当前最新的 Pack Catalog 与本主会话已读候选，并更新压缩位点

#### Scenario: Agy subagent PreInvocation does not trigger Main compact recovery

- **WHEN** Antigravity 子 Agent（`rootConversationId` 非空且不等于 `conversationId`）触发 `PreInvocation`
- **THEN** `lore hook agy` MUST 直接输出单行 `{}`，MUST NOT 读取主会话 transcript、写入位点文件或重复注入主会话恢复消息

### Requirement: Recovery shares bounded context and preserves optional failure semantics

恢复 SHALL 复用已有候选簿与 renderer，MUST NOT 新增持久阅读历史。候选片段最多 1800 字符；Claude Code、Codex、WorkBuddy 与 Antigravity（`agy`）的 compact 恢复文本（Catalog、分隔符、候选）总计最多 4000 字符。有候选时 SHALL 缩减 Catalog 预算，无候选时 SHALL 使用完整原预算；条目和免责声明 MUST 完整。omp SHALL 保持 Catalog 4000 与候选 1800 的独立片段预算。

候选为空、身份无效、Backend 不可用、失败或超时 MUST 省略候选、保留可用 Catalog 并继续任务，不自动启动 Backend、不逐请求重试、不把未记录说成从未阅读。Catalog 自身失败 SHALL 沿用既有失败语义，且 Antigravity 在 Catalog 读取失败或位点写盘失败时 MUST NOT 将该 `CHECKPOINT` 标记为已恢复；若 Antigravity 无法写回压缩位点文件，命令 MUST 以 `{}` 安全降级而不是在后续每轮重复注入。更新通知、权限、shell 身份策略与子 Agent 来源合同 MUST 保持不变。

#### Scenario: Large Catalog and candidates

- **WHEN** 原生 compact 恢复的两段内容原始合计超过预算
- **THEN** 返回文本 MUST 不超过 4000 字符，同时保留完整候选条目及既有 Catalog 截断提示

#### Scenario: Candidate service alone fails

- **WHEN** Catalog 可读而候选为空、失败或超时
- **THEN** 集成 MUST 仍提供 Catalog，不增加候选恢复前置步骤，原任务继续

#### Scenario: Agy cursor persistence fails during compact recovery

- **WHEN** Antigravity 主会话检测到新 `CHECKPOINT`，但压缩位点文件因权限或磁盘错误无法写回
- **THEN** `lore hook agy` MUST 将诊断写入 stderr、stdout 输出单行 `{}` 并以退出码 0 返回，避免在后续每轮重复注入

### Requirement: Host capability comparison exposes actual support

英中功能对比表 SHALL 以 host 为列、功能为行，并定义 `✓` 完整实现、`△` 部分实现、`✗` 无此功能、`-` 未知。完整能力 MUST 不因本次未做实机验收而标成未知；部分实现 MUST 标明差异并链接对应 host 的详细指南。各 host 的英中指南与 README SHALL 清楚说明支持、限制和按需恢复路径。

ZCode、Cursor 的主 Agent compact 恢复 MUST 标为 `✗`，保留其已有功能，不虚构恢复事件或引入轮询。ZCode 的 SessionStart 只有 startup/resume；Cursor 的 sessionStart 不在 compact 后重跑，旧 context 保留不等于刷新新增候选。Antigravity（`agy`）的主 Agent compact 恢复 SHALL 标为 `✓`，并在 `agy` 双语指南中用面向用户的语言说明生效时机：直接运行 `/compact` 后在下一轮自动恢复，带后续指令的 `/compact <后续指令>` 在下一步生效。Antigravity 的子 Agent Pack Catalog 保持 `△`，并在说明中指出其与 omp 共用默认关闭的 `agent.subagentPackCatalog`。

#### Scenario: User compares hosts

- **WHEN** 用户查看功能对比表与某个 host 指南
- **THEN** 表格 MUST 可逐功能比较七个 host（包含 `agy`），详细指南 MUST 解释部分能力和缺失能力，不以笼统的 Plugin 支持替代差异

#### Scenario: A host has no compact recovery entry

- **WHEN** ZCode 或 Cursor compact 后继续任务
- **THEN** Lorelum MUST 不宣称自动刷新已读候选，用户仍能沿既有 Skill query/get 路径工作
