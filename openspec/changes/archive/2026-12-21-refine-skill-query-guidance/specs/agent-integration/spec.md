## MODIFIED Requirements

### Requirement: Catalog-aware targeted retrieval

CLI-first 集成的 Skill SHALL 将已提供的 Installed Pack Catalog 仅作为 routing metadata，而不得将其当成完整 Practice 内容或不存在相关 guidance 的证明。需要发现已安装 Pack 且任务上下文没有可用 Catalog 时，generic Skill MUST 执行一次 `lore pack list --details` 并在当前任务复用结果；通过宿主 SessionStart Hook 注入 Catalog 的 Skill MUST 复用它而不得重复 list。Hook MUST 保持 metadata-only，且不得自动执行 `lore query` 或 `lore get`。

当 Catalog 描述（如某项任务的入口 Practice）、已读候选或任务输入已经给出适用于当前任务的确切 Practice ID 时，Skill MUST 直接执行 `lore get <practice-id>`，不得先运行语义 query 或仅为该次读取建立 Catalog；若该入口不可用，Skill SHALL 继续依据任务证据推进，并仅对仍待解决的具体问题发起检索。当任务值得检索且 Practice ID 未知时，Skill MUST 指导 Agent 按独立、尚未被已读 Practice 覆盖的高风险工程边界分别发起聚焦的自然语言语义查询，不得把互不相关的多个机制打包成单一宽泛查询；准备使用任何 Practice 前 MUST 通过 `lore get <practice-id>` 读取其完整内容。

Skill SHALL 明确区分基于用户需求表述的初步查询与基于真实代码上下文的后续补查：不得把开工前针对需求表述的首次查询视为检索终点。对于只描述症状的代码修改任务，Skill MAY 引导 Agent 先阅读目标源码以落定真实问题，仅当仍存在需要指导的重大决策且无适用确切 ID 时再于实现前完成查询；当阅读目标源码或 diff 暴露出与当前改动相关、需要工程决策、尚未被已读 Practice 覆盖且无适用确切 ID 的具体风险边界时，Skill MUST 引导 Agent 为该边界补发聚焦的 `lore query`（若已有适用确切 ID，则仍按直读规则执行 `lore get`）。拆分为多条独立查询时，Skill SHALL 引导 Agent 串行执行各条 `lore query`。同时，Skill MUST 声明克制边界：每个独立未覆盖风险边界最多一次查询（恢复重试以及遗漏关键上下文后的一次实质改写不计入该限制），单一简单问题不机械拆查，常规编辑或测试循环不重复查询。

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

- **WHEN** 任务涉及多个独立的高风险工程机制或边界且没有直接匹配的已知 Practice ID
- **THEN** Skill MUST 指导 Agent 按独立未覆盖风险边界分别发起聚焦的 `lore query`，而不是把无关机制合并成一条宽泛查询

#### Scenario: Source inspection exposes an uncovered risk boundary

- **WHEN** Agent 阅读目标源码或 diff 后发现与当前改动相关、需要工程决策、用户需求中未明说、尚未被已读 Practice 覆盖且无适用确切 ID 的具体风险边界（无论此前是否已基于需求执行过查询）
- **THEN** Skill MUST 指导 Agent 针对该已观察到的具体边界补发聚焦的 `lore query`，并在应用前 `lore get` 完整正文

#### Scenario: Single-concern or routine work stays bounded

- **WHEN** 任务仅涉及单一简单决策，或处于常规编辑、格式化、测试验证循环中且没有新的未覆盖风险边界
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

#### Scenario: Claude Code reuses Hook-injected Catalog

- **WHEN** Claude Code 的 SessionStart Hook 已向当前任务注入 Installed Pack Catalog，且 Skill 到达值得检索的 material moment
- **THEN** Skill MUST 复用该 Catalog，按确切 Practice ID 是否已知选择直接 `lore get` 或定向语义查询，且不得重新执行 `lore pack list --details`
