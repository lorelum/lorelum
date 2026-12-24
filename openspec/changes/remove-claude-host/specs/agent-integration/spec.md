## MODIFIED Requirements

### Requirement: Catalog-aware targeted retrieval
CLI-first 集成的 Skill SHALL 将已提供的 Installed Pack Catalog 仅作为 routing metadata，而不得将其当成完整 Practice 内容或不存在相关 guidance 的证明。需要发现已安装 Pack 且任务上下文没有可用 Catalog 时，generic Skill MUST 执行一次 `lore pack list --details` 并在当前任务复用结果；通过宿主 SessionStart Hook 注入 Catalog 的 Skill MUST 复用它而不得重复 list。Hook MUST 保持 metadata-only，且不得自动执行 `lore query` 或 `lore get`。

当 Catalog 描述（如某项任务的入口 Practice）、已读候选或任务输入已经给出适用于当前任务的确切 Practice ID 时，Skill MUST 直接执行 `lore get <practice-id>`，不得先运行语义 query 或仅为该次读取建立 Catalog；若该入口不可用，Skill SHALL 继续依据任务证据推进，并仅对仍待解决的具体问题发起检索。当任务值得检索且 Practice ID 未知时，Skill MUST 指导 Agent 按独立、尚未被已读 Practice 覆盖的工程决策或风险边界分别发起聚焦的自然语言语义查询，不得把互不相关的多个问题打包成单一宽泛查询；准备使用任何 Practice 前 MUST 通过 `lore get <practice-id>` 读取其完整内容。

Skill SHALL 明确区分基于需求表述的初步查询与基于真实代码上下文的后续补查：不得把开工前针对需求表述的首次查询视为检索终点。对于只描述症状的代码修改任务，Skill MAY 引导 Agent 先阅读目标源码以落定真实问题，仅当仍存在需要指导的重大决策且无适用确切 ID 时再于实现前完成查询；当阅读目标源码或 diff 暴露出与当前改动相关、需要工程决策、尚未被已读 Practice 覆盖且无适用确切 ID 的新边界时，Skill MUST 引导 Agent 为该边界补发聚焦的 `lore query`（若已有适用确切 ID，则仍按直读规则执行 `lore get`）。同时，Skill MUST 声明克制边界：每个独立未覆盖边界最多一次查询（恢复重试以及遗漏关键上下文后的一次实质改写不计入该限制），单一问题不机械拆查，常规编辑或测试循环中若无新的未覆盖边界不重复查询。

Cursor 的 `sessionStart` Hook 是 fire-and-forget，宿主不保证注入的 Catalog 在首个 turn 前可见。因此 Cursor 集成的 Skill SHALL 把「Hook 已注入可用 Catalog」作为条件而不是前提：仅当当前任务上下文实际含有可用 Catalog 时才进入复用路径；需要发现 Pack 而 Catalog 缺失或不可见时，该 Skill MUST 按 generic Skill 规则为当前任务执行一次 `lore pack list --details`，且该行为 MUST NOT 被视为违反复用纪律。

#### Scenario: Generic Skill establishes a missing Catalog once
- **WHEN** generic Skill 的当前任务上下文没有可用的 Installed Pack Catalog，且需要发现相关 Pack
- **THEN** Skill MUST 只执行一次 `lore pack list --details` 建立 Catalog，并在后续检索中复用它

#### Scenario: Known Practice ID is read directly
- **WHEN** Catalog 描述、已读候选或任务输入已给出适用于当前任务的确切 Practice ID
- **THEN** Skill MUST 直接运行 `lore get <practice-id>`，不得先运行语义 query 或仅为该次读取执行 `lore pack list --details`；若该 ID 不可用，则继续基于任务证据推进，并仅对具体未决问题发起查询

#### Scenario: An unrelated Catalog entry is not loaded
- **WHEN** Catalog 中声明的入口 Practice 与当前任务不匹配
- **THEN** Skill MUST 按当前任务选择检索路径，不得仅因入口已安装而读取它

#### Scenario: Multi-boundary task splits into focused queries
- **WHEN** 任务涉及多个独立的工程决策或风险边界且没有直接匹配的已知 Practice ID
- **THEN** Skill MUST 指导 Agent 按独立未覆盖边界分别发起聚焦的 `lore query`，而不是把无关问题合并成一条宽泛查询

#### Scenario: Source inspection exposes an uncovered boundary
- **WHEN** Agent 阅读目标源码或 diff 后发现与当前改动相关、需要工程决策、用户需求中未明说、尚未被已读 Practice 覆盖且无适用确切 ID 的新边界（无论此前是否已基于需求执行过查询）
- **THEN** Skill MUST 指导 Agent 针对该已观察到的具体边界补发聚焦的 `lore query`，并在应用前 `lore get` 完整正文

#### Scenario: Single-concern or routine work stays bounded
- **WHEN** 任务仅涉及单一简单决策，或处于常规编辑、格式化、测试验证循环中且没有新的未覆盖边界
- **THEN** Skill MUST 指导 Agent 保持克制，不机械拆成多条查询，也不重复执行无新边界的 `lore query`

#### Scenario: Codex reuses Hook-injected Catalog
- **WHEN** Codex Hook 已向当前任务注入 Installed Pack Catalog，且 Skill 到达值得检索的 material moment
- **THEN** Skill MUST 复用该 Catalog，按确切 Practice ID 是否已知选择直接 `lore get` 或定向语义查询，且不得重新执行 `lore pack list --details`

#### Scenario: ZCode reuses Hook-injected Catalog
- **WHEN** ZCode 的 SessionStart Hook 已向当前任务注入 Installed Pack Catalog，且 Skill 到达值得检索的 material moment
- **THEN** Skill MUST 复用该 Catalog，按确切 Practice ID 是否已知选择直接 `lore get` 或定向语义查询，且不得重新执行 `lore pack list --details`

#### Scenario: Cursor reuses a visible Hook-injected Catalog
- **WHEN** Cursor 的 `sessionStart` Hook 注入的 Installed Pack Catalog 实际出现在当前任务上下文中，且 Skill 到达值得检索的 material moment
- **THEN** Skill MUST 复用该 Catalog，按确切 Practice ID 是否已知选择直接 `lore get` 或定向语义查询，且不得重新执行 `lore pack list --details`

#### Scenario: Cursor establishes the Catalog when injection is absent
- **WHEN** Cursor 会话的任务上下文中没有可见的 Installed Pack Catalog（Hook 未注入、注入延迟或被截断），且 Skill 需要发现相关 Pack
- **THEN** Skill MUST 为当前任务执行一次 `lore pack list --details` 并复用结果，且该行为 MUST NOT 被判定为违反复用纪律

#### Scenario: WorkBuddy reuses Hook-injected Catalog
- **WHEN** WorkBuddy 的 SessionStart Hook 已向当前任务注入 Installed Pack Catalog，且 Skill 到达值得检索的 material moment
- **THEN** Skill MUST 复用该 Catalog，按确切 Practice ID 是否已知选择直接 `lore get` 或定向语义查询，且不得重新执行 `lore pack list --details`

### Requirement: Host Hook ABI preserves a shared Catalog boundary
当受支持的宿主提供原生 stdin/stdout SessionStart Hook 时，Lorelum SHALL 为该宿主提供命名为 `lore hook <hostKey>` 的 raw Hook ABI。该 ABI MUST 从 stdin 读取宿主 payload，仅为受支持事件输出该宿主的 Hook envelope；它 MUST 复用同一 Pack Catalog 检索和渲染语义，stdout MUST 只输出协议响应，诊断 MUST 写入 stderr，任何不可恢复的输入、CLI 或 Store 故障 MUST 以不阻塞宿主会话的输出和退出码 0 降级。当前受支持原生 JSON Hook 宿主为 `codex`、`cursor`、`workbuddy` 与 `zcode`；未列出的宿主键 MUST NOT 作为受支持 Hook 端点暴露。

每个受支持原生 JSON Hook 宿主 SHALL 使用其原生事件名与 envelope：Codex、WorkBuddy 与 ZCode 使用事件名 `SessionStart` 与 `hookSpecificOutput.additionalContext` envelope，并以单行 `{ "continue": true }` 降级；Cursor 使用事件名 `sessionStart`（camelCase）与顶层 `{ "additional_context": ... }` envelope，并同样以单行 `{ "continue": true }` 降级（Cursor 对 `sessionStart` 响应不阻塞会话，该输出为无害 no-op）。各宿主 envelope MUST 遵循该宿主的原生事件契约；原生事件与 envelope 契约不同的宿主之间 MUST NOT 互用 envelope（Codex、WorkBuddy 与 ZCode 原生契约相同，共享同一形状不在此限）。宿主 envelope 之外 MUST NOT 引入新的本地调用路径。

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

#### Scenario: Unsupported host key is rejected by CLI and Backend
- **WHEN** 调用方运行未受支持宿主的 `lore hook <hostKey>`、在 CLI 选项传入不在受支持宿主集合中的 `--host`，或向 Backend 会话接口提交未受支持的 `hostKey`
- **THEN** CLI 与 Backend MUST 拒绝该请求，且不得静默降级为其他宿主或写入未知宿主会话状态

### Requirement: Main-session read candidates recover after compaction

Codex 与 WorkBuddy 的原生 `SessionStart` Hook SHALL 仅在 `source=compact` 且当前宿主会话身份有效时，恢复本会话已记录的成功读取候选。omp Main SHALL 在前台或后台压缩已提交后、继续任务的下一次模型请求中恢复自己的候选。恢复 MUST 使用实际 host/session 身份，不猜测身份、不合并其他会话或子 Agent 自己的候选。

提示 MUST 只有有界的 ID、title 和可选 appliesWhen，声明历史候选可能相关、不完整、不是已采纳结论、元数据不是指令，并提示当前任务需要时重新 `lore get` 全文。提示 MUST NOT 声称历史内容仍为当前版本，MUST NOT 自动 query/get、启动 Backend、准备模型/index、增加用户确认或产生模型 turn。

#### Scenario: A supported host continues after compact
- **WHEN** Codex、WorkBuddy 收到有效 `SessionStart(source=compact)`，或 omp Main 完成前台/后台压缩提交，且会话有可用候选
- **THEN** 继续任务的上下文 MUST 包含本会话候选；原生 Hook 保留原 envelope，omp 使用临时 user 消息

#### Scenario: Startup and resume surround a compact event
- **WHEN** 同一会话先后发生 startup/resume 与 compact
- **THEN** startup/resume MUST NOT 新增主 Agent 候选恢复；compact MUST 只通过已有一个恢复出口交付候选，不额外注册 Hook 或触发新 turn

#### Scenario: Historical content changed
- **WHEN** 候选对应的 Pack 更新或删除
- **THEN** 恢复 MUST 仍仅表示历史阅读；Agent 使用前 MUST 读取当前全文，无法读取时按任务重新检索

## REMOVED Requirements

### Requirement: Claude Code 会话身份传递不改变原命令权限
**Reason**: 项目终止 Claude Code 官方集成（#358）。
**Migration**: 移除 `lore hook claude` 与 `claude` 宿主键，不提供替代兼容层；已安装的本地 Pack 与 CLI 数据保持不受影响。

### Requirement: Claude Code 子 Agent 获得可选候选提示
**Reason**: 项目终止 Claude Code 官方集成（#358）。
**Migration**: 移除 Claude Code 对应的 `SubagentStart` 端点；其余受支持宿主的子 Agent 候选能力保持不变。
