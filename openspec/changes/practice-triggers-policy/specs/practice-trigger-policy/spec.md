## Purpose

定义 Lorelum 确定性触发的用户级策略配置与规范裁决矩阵、前置项目信任门禁与 Git worktree 三重归属验证、`events` 与 `paths` 的组合 `AND` 匹配语义、显式状态机驱动的离线求值与跨进程会话协调、快照一致的惰性正文预算降级、`auto-triggers.jsonl` 审计与分界线重置，以及脱敏只读 CLI 排障命令 `lore trigger explain`。

## ADDED Requirements

### Requirement: User-owned trigger policy configuration with default-off safety and deterministic precedence

用户级 `~/.lorelum/config.yaml` SHALL 支持独立顶层 `triggers` section，且所有运行时自动触发能力默认关闭（`mode: "off"`）。仓库级 `.lorelum/config.yaml` MUST NOT 允许声明运行时触发开关、送达模式或受信任项目白名单。

`triggers` section MUST 仅接受以下已知键（未知键或类型/枚举/范围错误 MUST 抛出 `ConfigError`）：
- `mode`：全局默认模式，枚举 `"off" | "hint" | "inject" | "auto"`（默认 `"off"`，MUST 拒绝 `"gate"`）；
- `events`：对象，允许键 `before_commit`、`before_push`（枚举 `"off" | "hint" | "inject" | "gate" | "auto"`）以及 `before_delivery`（`"off"` 或 `{ scope: "read-only" | "all", mode?: "hint" | "gate" }`，省略 `mode` 时默认 `"hint"`）；
- `paths`：文件路径触发模式，枚举 `"off" | "hint" | "inject" | "auto"`（MUST 拒绝 `"gate"`）；
- `packs`：对象映射，键 MUST 满足 `PACK_NAME_REGEX`（兼容历史 Pack 名），值为 `"off" | "hint" | "inject" | "gate" | "auto"`；
- `practices`：对象映射，键 MUST 满足 `ID_REGEX`，值为 `"off" | "hint" | "inject" | "gate" | "auto"`；
- `trustedProjects`：字符串数组（默认 `[]`），元素 MUST 为非空绝对路径，且 MUST 拒绝文件系统根目录（如 `/` 或盘符根 `C:\`）与当前用户主目录本身（`$HOME`）；
- `budget`：对象，允许键 `maxCharsPerPractice`（默认 `1800`）、`maxCharsPerEvaluation`（默认 `2400`）、`maxCharsPerPhase`（默认 `8000`），每项 MUST 为 `[1, 100_000]` 范围内的正安全整数。

策略裁决 MUST 严格遵守以下规范性规则：
- **四层优先级（从高到低）**：`practices[id]` > `packs[packName]` > 触发类型层（第 3 层）> 全局 `mode`。当裁决结果为 `"auto"` 时，回落到 `practice.triggers.delivery ?? "hint"`。
- **多 Store Pack 同 ID 裁决**：若同一有效 Store Practice 由多个启用的 Pack 提供，且未被 `practices[id]` 覆盖，则检查所有启用 Pack 在 `packs` 中的显式覆盖：若存在至少一个非 `"off"` 覆盖，按固定严格顺序 `gate > inject > hint > auto` 选取最高项（同级按 Pack 名词典序首位并记录 `resolvedByPack`）；若存在显式覆盖且全部为 `"off"`，则裁决为 `"off"`；若均未出现在 `packs` 中，则回落到第 3 层。
- **混合信号第 3 层矩阵**：
  - 仅声明 `events` 的候选：第 3 层取 `events[event]`，允许 `"gate"`；
  - 仅声明 `paths` 的候选（无论输入为仅路径或 `event + filePaths`）：第 3 层取 `paths`，MUST NOT 允许 `"gate"`（若更高层配了 `"gate"`，降级为 `"hint"`，原因 `"paths-no-gate"`）；
  - 同时声明 `events` 与 `paths` 且满足 `AND` 的候选：第 3 层取 `events[event]`，允许 `"gate"`。
- **`before_delivery` 资格与模式解耦**：
  - 资格范围 `scope` 独立于四层模式覆盖，未显式配置时默认 `"read-only"`；`events.before_delivery: "off"` 属于第 3 层显式关闭，可被更具体的 `packs`/`practices` 覆盖重新开启，但仍遵守交付 `scope`；
  - `before_delivery` 最终有效模式仅允许 `"off" | "hint" | "gate"`；若高层配置或 `"auto"` 解出 `"inject"`，MUST 显式降级为 `"hint"`（`downgradedFrom: "inject"`, `downgradedReason: "delivery-no-inject"`）。
- **全关短路规则**：空信号（无 `event` 且无有效 `filePaths`）MUST 直接短路返回空结果；非空信号仅在 `mode === "off"`、本信号可能命中的第 3 层均为 `"off"`/未开启、且 `packs` 与 `practices` 中不存在任何非 `"off"` 覆盖时才允许跳过 LocalStore 与项目上下文查询直接返回空结果。

#### Scenario: Missing triggers section defaults completely off

- **WHEN** `~/.lorelum/config.yaml` 不存在或未包含 `triggers` section
- **THEN** 配置加载 MUST 返回默认全关策略（`mode: "off"`、`trustedProjects: []`），离线求值对任意信号均 MUST 短路返回空结果且不访问 LocalStore、不创建任何会话文件或锁文件

#### Scenario: Global off with single Practice override is not short-circuited

- **WHEN** 用户配置 `mode: "off"` 且 `practices["issue-pr-etiquette.pull-request.keep-secrets-out"]: "gate"`
- **THEN** `before_commit` 求值 MUST NOT 被全关短路跳过，且该 Practice MUST 裁决为 `"gate"`

#### Scenario: Path-only candidate matched during commit uses paths tier and cannot gate

- **WHEN** 用户配置 `mode: "off"`、`events.before_commit: "gate"`、`paths: "off"`，并传入 `event: "before_commit"` 与 `filePaths: ["migrations/001.sql"]`，目标 Practice 仅声明 `triggers: { paths: ["migrations/**"] }`
- **THEN** 第 3 层策略 MUST 取 `paths`（即 `"off"`），该候选 MUST 按策略关闭跳过而不提升为 `"gate"`

#### Scenario: before_delivery decouples read-only scope from overrides and downgrades inject

- **WHEN** 用户配置 `events.before_delivery: { scope: "read-only", mode: "hint" }` 与 `packs["review"]: "inject"`
- **THEN** `review` Pack 中未在当前会话活跃已读的交付候选 MUST 因 `"not-read-in-session"` 跳过；已读候选的 `"inject"` MUST 显式降级为 `"hint"`（`downgradedReason: "delivery-no-inject"`）

#### Scenario: Invalid config keys, gate on paths, out-of-range budget, or broad trusted root fail validation

- **WHEN** 用户在 `~/.lorelum/config.yaml` 中设置 `triggers.paths: "gate"`、未知键、`budget.maxCharsPerPractice: 200000`，或将 `/` / 用户主目录写入 `triggers.trustedProjects`
- **THEN** 配置加载 MUST 抛出明确字段路径的 `ConfigError`，拒绝接受该配置

### Requirement: Combined events and paths matching semantics (AND) and single ProjectContext scope

离线确定性触发查询 SHALL 按以下组合语义判定候选是否命中：
- 仅声明 `triggers.events`（无 `paths`）：当且仅当输入包含匹配 `event` 时命中；
- 仅声明 `triggers.paths`（无 `events`）：当且仅当输入包含 `filePaths` 且至少一个路径匹配 `triggers.paths` 时命中（无论调用来自文件编辑信号，还是来自提交/交付节点传入的改动文件清单）；
- 同时声明 `triggers.events` 与 `triggers.paths`：MUST 按 **且（AND）** 语义判定——仅当输入同时包含匹配 `event` 且 `filePaths` 中至少一个路径匹配 `triggers.paths` 时才命中；
- 底层只读查询在调用方显式省略 `event` 与 `filePaths` 时保留全量枚举能力，但策略求值入口遇到空信号 MUST 直接返回空结果，禁止退化为全量枚举。

阶段 2 保持与既有 `ProjectContext` 一致的**单一上下文向上发现语义**（以 `workspaceRoot` / `projectRoot` 为起点向上发现 `.lorelum/`）；在 monorepo 根目录执行时不向下自动扫描子包目录内的 `.lorelum/`。

#### Scenario: Practice declaring both events and paths requires both to match

- **WHEN** 一条 Practice 声明 `triggers: { events: ["before_commit"], paths: ["migrations/**"] }`
- **THEN** 仅传入 `event: "before_commit"` 与 `filePaths: ["README.md"]` 时 MUST NOT 命中；仅传入 `filePaths: ["migrations/001.sql"]` 而无 `event` 时 MUST NOT 命中；同时传入 `event: "before_commit"` 与 `filePaths: ["migrations/001.sql"]` 时 MUST 命中

#### Scenario: Path-only Practice matches changed files passed at commit or delivery checkpoints

- **WHEN** 一条 Practice 仅声明 `triggers: { paths: ["migrations/**"] }`，调用方在 `before_commit` 时传入 `filePaths: ["migrations/001.sql"]`
- **THEN** 该 Practice MUST 命中并标注 `matchedPaths: ["migrations/001.sql"]`

### Requirement: Pre-merge project trust boundary with verified Git worktree ownership and submodule isolation

触发求值专用的 ProjectContext 解析 MUST 在合并 `inherit`、`base`、`packs.<name>.enabled` 与 Practice 遮蔽**之前**校验每个 `.lorelum/` layer 的信任状态：
- 未受信任的 `.lorelum/` layer MUST NOT 参与生效上下文合并（防止未受信任仓库通过 `base: none`、禁用 Store Pack 或同 ID 无触发覆盖静默消除用户的全局 Store 触发规则）；
- 未受信任层的候选可单独收集为跳过诊断（原因 `"untrusted-project"`），供 `explain` 展示；
- 若某条有效 Store 候选同时被未受信任项目层同 ID 遮蔽，输出元数据 MUST 标记 `storeReadRequiresNoProject: true` 以便提示使用 `lore get <id> --no-project` 读取原版；
- 普通 `lore query`、`lore get`、`lore index` 的既有 ProjectContext 行为保持不变。

一个 `.lorelum/` layer 所在目录 `matchBasePath` 仅在满足以下规范边界时视为受信任：
1. **同源 Git 仓库或其普通子目录**：`matchBasePath` 最近的 Git 根属于受信任仓库本身（同一共享主 `.git` 目录），包括主仓库根目录及仓内 monorepo 子目录（如 `packages/api/.lorelum/`）；
2. **三重归属验证的合法 Git worktree**：若 `matchBasePath` 位于 Git worktree 内（向上最近 `.git` 为普通文件），必须同时满足：
   - 解析该 `.git` 文件得到的 `resolvedGitDir`（经 `realpath`）物理位于某个受信任仓库主 `.git` 目录的 `worktrees/` 子目录内；
   - `<resolvedGitDir>/commondir` 规范化后严格等于该受信任仓库主 `.git` 目录；
   - `<resolvedGitDir>/gitdir` 规范化后严格等于当前 worktree `.git` 文件的规范路径；
   - `bare` 仓库与兄弟 worktree 使用同一主 `.git` 归属标准；
3. **显式受信任的非 Git 目录及其非 Git 子目录**：若受信任目录本身不在 Git 仓库内，且 `matchBasePath` 位于其下且中间未跨越独立 Git 仓库根。

位于受信任仓库目录树内的**独立嵌套 Git 仓库或第三方 Git submodule**（拥有独立 Git 根或 `.git/modules/`）、伪造 `.git` 文件、或无法确认归属/元数据异常的 worktree，MUST NOT 自动继承信任，必须单独授权。

#### Scenario: Untrusted project cannot suppress or disable user Store triggers

- **WHEN** 未受信任仓库的 `.lorelum/config.yaml` 设置 `base: none` 或 `packs.global-pack.enabled: false`，或用无 triggers 的同 ID Practice 覆盖 Store 条目
- **THEN** 触发求值 MUST 排除该未受信任层，用户全局 Store 中原本命中的触发规则 MUST 正常生效，同时未受信任项目候选记为 `"untrusted-project"`

#### Scenario: Worktree registered under trusted repo passes three-way ownership verification

- **WHEN** 用户将主仓库 `/repos/app` 加入 `triggers.trustedProjects`，并在 `/worktrees/app-feat` 创建合法 Git worktree（其管理记录位于 `/repos/app/.git/worktrees/app-feat` 且 `commondir` 与 `gitdir` 双向一致）
- **THEN** 在 `/worktrees/app-feat` 求值时，该 worktree 内的 `.lorelum/` MUST 自动通过信任校验

#### Scenario: Forged self-consistent dot-git directory outside trusted repo and nested submodule are rejected

- **WHEN** 攻击者在 `/tmp/evil-gitdir` 伪造互相指回且 `commondir` 指向 `/repos/app/.git` 的目录，或在受信任仓库 `/repos/app/vendor/sub` 内存在第三方 submodule
- **THEN** 两者均 MUST 被拒绝信任并记为 `"untrusted-project"`

### Requirement: Explicit-state offline evaluation, cross-process session coordination, and snapshot-consistent budget downgrade

Engine SHALL 以显式有限状态轴驱动纯离线（不启动 Backend）策略求值，复用 `~/.lorelum/sessions/<hostKey>/<sessionId>/` 下的 `practice-reads.jsonl`、`hint-state.json`（由 `@lorelum/engine` 提供无 Backend 依赖的会话验证与只读工作集解析，与 Backend 共享同一实现）与独立只追加审计日志 `auto-triggers.jsonl`（权限 `0600`）：

- **显式会话状态轴**：
  - **已读工作集状态**（按 `(practiceId, contentDigest)` 精确比对）：
    - `"active-read"`：当前活跃已读工作集包含该 ID 且最新有效读取的 `digest === candidate.contentDigest`；
    - `"dropped"`：该 ID 存在于归一化后的 `droppedBeforeLine` 且不在当前活跃已读工作集中（`drop` 后重新 `lore get` 必须恢复为 `"active-read"` 而非 `"dropped"`）；
    - `"unread"`：其余情况（含已读旧版本但 Pack 已升级为新 `contentDigest`、或已 `lore hint clear`）。
  - **当前阶段自动触发状态**（仅统计 `auto-triggers.jsonl` 最后一条有效 `type: "reset"` 之后的同会话有效记录）：
    - `"delivered"`：本阶段内已记录同 `(practiceId, contentDigest)` 的送达记录；
    - `"fresh"`：本阶段内尚未送达过该版本。
  - **会话审计可用性状态**：`"absent"`（未提供有效会话身份）| `"ready"`（目录安全校验通过且已有审计可读或尚未创建）| `"unreadable"`（目录安全校验失败或已有审计不可读）| `"write-failed"`（`recordAudit: true` 加锁或写入失败）。
- **确定性过滤与去重迁移**：
  - 非 `before_delivery` 信号：`"active-read"` → 跳过 `"already-read"`；`"dropped"` 且模式非 `"gate"` → 跳过 `"hint-dropped"`（显式 `"gate"` 不受 `drop` 绕过）；`"delivered"` → 跳过 `"already-triggered"`；
  - `before_delivery` 信号：若 `isTurnRetry === true` → 跳过 `"turn-retry"`；当 `scope: "read-only"` 时，非 `"active-read"` 一律跳过 `"not-read-in-session"`（先于 `gate` 生效）；当 `scope: "all"` 时，`"dropped"` 且非 `"gate"` 跳过 `"hint-dropped"`；随后若本阶段状态为 `"delivered"` 则跳过 `"already-triggered"`。
- **跨进程会话协调与 `auto-triggers.jsonl` 完整性**：
  - 仅在写入路径（`recordAudit: true` 存在待送达记录时，以及 `appendTriggerResetIfExists`）按 `(hostKey, sessionId)` 获取会话目录内短边界锁文件串行化“重读最新阶段状态 → 最终去重/预算/gate 裁决 → 尾字节补换行检查 → 单次追加完整记录”；候选查询与正文读取 MUST 在锁外执行；只读 `recordAudit: false` MUST NOT 创建会话目录或锁文件；
  - 读取 `auto-triggers.jsonl` MUST 跳过损坏行及 `schemaVersion`/`hostKey`/`sessionId` 不匹配或字段非法的记录，无效 `reset` 不得清空阶段；写入前 MUST 检查非空文件末尾字节，若缺少 `\n` 先补齐换行再写入。
- **Fail-open 与 `wouldGate` / `shouldGate` 契约**：
  - 当会话审计状态为 `"absent"`、`"unreadable"` 或 `"write-failed"` 时，所有 `"gate"` 候选 MUST 降级为 `"hint"`（`downgradedReason: "gate-fail-open"`），且 `wouldGate: false`、`shouldGate: false`；当状态为 `"unreadable"` 时，所有 `"inject"` 候选也 MUST 降级为 `"hint"`（`downgradedReason: "audit-unreadable"`）以防无账本超用预算；
  - 当状态为 `"ready"` 且存在最终存活的 `"gate"` 候选（多条合并为同一次拦截）：`recordAudit: false` 预览返回 `wouldGate: true, shouldGate: false`；`recordAudit: true` 且审计追加成功后返回 `wouldGate: true, shouldGate: true`。
- **快照一致的惰性正文读取与整条预算降级**：
  - 触发元数据查询 MUST 携带同一 SQLite 事务的 `StoreSnapshotIdentity`；对最终存活为 `"inject"` 的 Store 候选 MUST 通过 `LocalStore.readEffectivePracticesAtSnapshot()` 批量读取正文（项目候选复用内存 `ProjectContextSnapshot`）；若期间快照变化，最多重算一次，仍变化则将受影响 `"inject"` 安全降级为 `"hint"`（`downgradedReason: "snapshot-changed"`），绝不混用旧 digest 与新正文；
  - 单条正文超过 `maxCharsPerPractice`、或累计超过 `maxCharsPerEvaluation` / 本阶段 `maxCharsPerPhase` 时，MUST NOT 截断正文，整条降级为 `"hint"`（`downgradedFrom: "inject"`, `downgradedReason: "budget"`, `charsInjected: 0`）。
- **`reset` 分界线与 `lore hint clear` 联动**：
  - Engine 暴露统一接口 `appendTriggerResetIfExists(sessionsDir, session, reason)`（`reason: "hint-clear" | "compact"`），仅在 `auto-triggers.jsonl` 已存在时加同锁追加完整分界线记录；
  - `lore hint clear` 在 `clearHintWorkingSet()` 成功后（即使 `clearedCount === 0`），MUST 调用 `appendTriggerResetIfExists(..., "hint-clear")`；若后者失败，CLI MUST 如实报告“已读工作集已清空、但自动触发阶段重置失败”的部分成功诊断，不得误报“未做任何修改”。

#### Scenario: Concurrent processes competing for the same gate or phase budget serialize cleanly

- **WHEN** 两个并发进程针对同一 `(hostKey, sessionId)` 同时触发同一 `gate` 规范，或同时竞争阶段剩余的最后 1500 字符预算
- **THEN** 会话锁串行化后 MUST 仅有其中一个进程返回 `shouldGate: true`（另一进程按 `"already-triggered"` 跳过），且阶段累计 `charsInjected` MUST NOT 超过 `maxCharsPerPhase`

#### Scenario: Pack upgrade invalidates old active-read and trigger records by contentDigest

- **WHEN** 会话已 `lore get` 读过 `review.check` v1（digest `d1`），随后 Pack 升级至 v2（digest `d2`）
- **THEN** 求值器对 v2 MUST 判定为 `"unread"` 与 `"fresh"`（不按 `"already-read"` 跳过，也不被 `before_delivery` `read-only` 误认为已读 v2）

#### Scenario: Drop followed by re-get restores active-read and clears effective drop

- **WHEN** 会话内对 `rule.a` 依次执行 `lore get`、`lore hint drop rule.a`、再次 `lore get`
- **THEN** 工作集快照 MUST 将 `rule.a` 判定为 `"active-read"` 且不再属于 `"dropped"`

#### Scenario: Truncated JSONL tail line does not swallow subsequent gate or reset

- **WHEN** `auto-triggers.jsonl` 末尾存在一条缺少换行符的残缺 JSON 行，随后系统追加一条有效 `gate` 或 `reset` 记录
- **THEN** 写入前补齐换行符后，后续读取 MUST 跳过残缺行并完整恢复新追加的 `gate` / `reset` 记录

### Requirement: Offline read-only and redacted CLI diagnostic command `lore trigger explain`

CLI SHALL 提供离线只读排障命令 `lore trigger explain [--event <event>] [--host <host-key> --session <session-id>] [--workspace <dir>] [paths...]`：
- 命令声明 `usesStoreRoot: true`，接入全局 `--project-root` 与 `--no-project`（不修改 `--store-root` 全局注册语义），声明完整错误码集合 `[...frameworkErrorCodes, "trigger.config-invalid", cliErrorCodes.storeBusy, cliErrorCodes.storeRecoveryRequired]`（退出码 `0` / `2`），并将 `InvalidProjectRootError` 映射为 `usage.invalid`；
- 复用 `invocation.readConfig`、纯离线执行（不启动 Backend），强制 `recordAudit: false`（绝不创建会话目录、锁文件或写入 `auto-triggers.jsonl`）；
- 至少需要提供 `--event` 或一个路径参数，`--host` 与 `--session` 若传则必须成对提供（均违反时返回 `usage.invalid`）；未显式传入且宿主环境具备有效 `LORELUM_HOST_KEY`/`LORELUM_HOST_SESSION_ID` 时自动以只读方式复用该会话，无会话时正常执行而不抛 `hint.session-required`；
- 输出 MUST 通过独立逐字段构造的脱敏 DTO 生成：信号路径归一为相对工作区 POSIX 路径（工作区外路径以 `outsideWorkspaceCount` 计数而不回显绝对路径），项目命中路径保持 layer-relative 与安全 `layerDepth`，禁止输出 `matchBasePath`/`projectRootPath`/`layerRootPaths`；`trigger.config-invalid` 必须基于结构化 `ConfigFailure` 构造公开消息，禁止泄露宿主机配置文件路径或原始非法配置值。

#### Scenario: Explain command redacts absolute paths and writes zero session artifacts

- **WHEN** 用户运行 `lore trigger explain --event before_commit /outside/secret.txt migrations/001.sql --json` 或配置文件中 `trustedProjects` 含非法路径
- **THEN** 正常路径返回符合脱敏 DTO schema 的 JSON（含 `outsideWorkspaceCount: 1`、相对路径、`delivered`、`skipped`、`budget`、`wouldGate`）且不创建任何会话或锁文件；非法配置返回 `trigger.config-invalid` 且 text 与 JSON 输出均不含配置文件绝对路径或原始非法路径值
