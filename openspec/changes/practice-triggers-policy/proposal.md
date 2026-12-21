## Why

阶段 1（#340 / PR #348）已在 Practice 协议、SQLite WAL LocalStore 与离线查询层建立了确定性 `triggers` 声明底座，但目前尚无用户侧策略配置、项目仓库信任边界、离线策略求值器、会话去重/字符预算、独立审计记录以及用户可自测的只读排障入口（见 #325 与 #341）。在阶段 3/4 接入具体宿主 Hook 之前，必须先建立默认全关、用户独控、显式状态流转且防死循环的离线决策与状态层，避免不同宿主各自复制策略与去重逻辑。

本变更引入**新的产品能力**（用户级 `triggers` 策略配置、含 Git worktree 归属验证与嵌套仓库隔离的项目信任门禁、条件组合 `AND` 匹配语义、显式状态机驱动的离线求值与跨进程会话协调、`auto-triggers.jsonl` 审计与分界线重置，以及离线只读 `lore trigger explain` 排障命令），**不修改任何宿主 Plugin 的 `hooks.json` 或线上自动注入/拦截行为**。

## What Changes

- **用户级触发策略配置（`packages/config`）**：
  - 在 `~/.lorelum/config.yaml` 新增独立顶层 `triggers` section（默认全部 `off`），采用统一的“全局默认 + 分层模式覆盖”模型：
    - `mode`：`off`（默认）| `hint` | `inject` | `auto`（尊重 Practice 的 `triggers.delivery` 偏好，省略则默认 `hint`）；
    - `events`：`before_commit` / `before_push`（`off` | `hint` | `inject` | `gate` | `auto`），以及 `before_delivery`（`off` 或 `{ scope: "read-only" | "all", mode?: "hint" | "gate" }`，省略 `mode` 时默认 `"hint"`）；
    - `paths`：`off` | `hint` | `inject` | `auto`（文件路径触发不支持 `gate`）；
    - `packs`：按 Pack 名（匹配 `PACK_NAME_REGEX`，兼容历史 Pack 名）覆盖送达模式；
    - `practices`：按精确 Practice ID 覆盖送达模式（最高规则优先级）；
    - `trustedProjects`：允许触发项目级 `.lorelum/` 的仓库根目录白名单（默认空数组，拒绝非绝对路径、根目录与 `$HOME`）；
    - `budget`：`inject` 字符预算，正安全整数且上限 `100_000`：`maxCharsPerPractice`（默认 `1800`）、`maxCharsPerEvaluation`（默认 `2400`）、`maxCharsPerPhase`（默认 `8000`）。
  - 项目级 `.lorelum/config.yaml` 保持不允许配置任何运行时触发开关或信任项。
- **组合匹配语义修正与前置信任门禁（`packages/engine`）**：
  - 修正 `queryDeterministicTriggers()` 对同时声明 `events` 与 `paths` 的 Practice 为 **`AND`（且）** 语义；仅声明 `paths` 的条目在 `before_commit`/`before_delivery` 传入调用方提供的改动文件清单时同样可兜底命中（覆盖 Python / code mode / 代码生成器改文件场景）；保留阶段 1 的单一 ProjectContext 向上发现语义（不从 monorepo 根目录向下自动扫描子包）。
  - 在触发求值专用的 ProjectContext 解析中，**在合并 `inherit`/`base`/`packs` 与 Practice 遮蔽之前**先按 layer 过滤项目信任状态，防止未受信任仓库的 `.lorelum/` 提前遮蔽或禁用用户全局 Store 规则；同时保留未受信任来源的独立诊断供 `explain` 展示。
  - 实现纯离线项目信任判定与 Git worktree 三重归属验证（`resolvedGitDir` 必须物理位于受信任仓库 `<commonGitDir>/worktrees/` 下 + `commondir` 一致 + `gitdir` 反向指回当前 worktree `.git`），并按最近 Git 边界隔离嵌套独立仓库与第三方 submodule。
- **显式状态机驱动的离线求值、跨进程会话协调与快照一致正文读取（`packages/engine` + `packages/backend` 共享会话底座）**：
  - 将无 Backend 依赖的会话路径验证、私有文件安全读与 `practice-reads.jsonl` + `hint-state.json` 只读工作集解析下沉至 `@lorelum/engine/src/sessions/`，Backend 仅保留 `BackendError` 转换与写操作；工作集按 `(practiceId, contentDigest)` 精确暴露 `activeReadDigests` 与有效 `droppedIds`（排除重新 `lore get` 后的旧 drop 水位）。
  - 显式建模三条有限状态轴与确定性状态迁移表：**已读工作集状态**（`unread` | `active-read` | `dropped`）、**当前阶段自动触发状态**（`fresh` | `delivered`）、**会话审计可用性状态**（`absent` | `ready` | `unreadable` | `write-failed`），以及单候选求值终态联合类型，消除隐式布尔组合与歧义角落。
  - 写入路径（`recordAudit: true` 与 `appendTriggerResetIfExists`）按 `(hostKey, sessionId)` 加会话级短锁串行化“重读最新阶段状态 → 最终去重/预算裁决 → 尾换行检查与追加写入”，防止多进程并发重复 `gate` 或超用阶段预算；只读 `explain` 绝不建锁或创建会话目录；不可确认状态或写锁失败时 `gate` 明确 fail-open。
  - 触发元数据查询附带同一 SQLite 事务的 `StoreSnapshotIdentity`，对最终存活的 Store `inject` 候选通过 `LocalStore.readEffectivePracticesAtSnapshot()` 批量读取正文；超预算时**整条降级为 `hint`**（绝不截断）。
  - `lore hint clear` 在 `auto-triggers.jsonl` 已存在时调用 `appendTriggerResetIfExists(..., "hint-clear")`（即使 `clearedCount === 0` 也执行），并明确区分 clear 失败与 clear 成功但 reset 失败的部分成功语义。
- **只读排障命令（`packages/cli`）**：
  - 新增离线只读命令 `lore trigger explain [--event <event>] [--host <host-key> --session <session-id>] [--workspace <dir>] [paths...]`（`usesStoreRoot: true`，支持 `--project-root`、`--no-project`、`--json`），强制 `recordAudit: false`，通过独立脱敏 DTO 输出，绝不泄露宿主机绝对路径或原始配置值。

## Capabilities

### New Capabilities

- `practice-trigger-policy`: 定义用户级 `~/.lorelum/config.yaml` 的 `triggers` 策略 schema 与分层裁决矩阵、前置项目信任门禁与 Git worktree 三重归属验证、`events`+`paths` 的 `AND` 条件匹配语义、显式状态机驱动的离线求值与跨进程会话协调、快照一致的惰性正文预算降级、`auto-triggers.jsonl` 审计与分界线重置，以及只读脱敏 CLI 排障命令 `lore trigger explain`。

### Modified Capabilities

（无既有 `openspec/specs/` 顶层合同需修改；阶段 1 变更 `practice-triggers-foundation` 尚未归档至 `openspec/specs/`，本变更通过 `practice-trigger-policy` 明确收敛触发查询的组合 `AND` 语义与前置信任隔离范围，供后续归档统一对齐。）

## Impact

- **受影响包**：`packages/config`（新增 `@lorelum/format` workspace 依赖并仅引 `/primitives`）、`packages/engine`、`packages/backend`（复用 `@lorelum/engine` 的会话路径验证与只读工作集解析，对外 HTTP 协议与行为不变）、`packages/cli`（新增 `lore trigger explain` 与 `lore hint clear` 分界线联动），以及对应文档（`apps/site/content/docs/` 与 `docs/`）。
- **明确非目标**：
  - 不修改任何宿主 Plugin `hooks.json` 或 `lore hook <host>` 的线上响应（归阶段 3 #342 与阶段 4 #343）；
  - 不在本阶段实现各宿主的压缩检测自动写入 `compact` 分界线（仅提供 `appendTriggerResetIfExists` 接口，由阶段 3/4 各宿主 compact recovery 调用）；
  - 不在本阶段从 monorepo 根目录向下自动扫描子包 `.lorelum/`（保持单一 ProjectContext 向上发现语义）；
  - 不在本阶段构建自定义 TS/JS 规则引擎或可编程生命周期 Hook 加载器（保留 `Match → Evaluate → Dispatch` 三段清晰边界供未来独立提案扩展）；
  - 不修改 `practice-reads.jsonl` 或 `hint-state.json` 文件格式，不升级 Backend HTTP `PROTOCOL_VERSION`，不引入本地 MCP，不交付桌面端 UI。
