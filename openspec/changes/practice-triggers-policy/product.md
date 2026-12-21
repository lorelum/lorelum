# 条件触发的用户策略配置、离线求值与排障入口（#341）

本文件定义 `practice-triggers-policy`（对应 #325 阶段 2 / #341）面向普通用户与 Pack 作者的可见行为、显式状态语义、配置样例、默认值、失败恢复与明确非目标。能力契约见 [practice-trigger-policy spec](./specs/practice-trigger-policy/spec.md)，模块边界、显式状态机与并发设计见 [design.md](./design.md)。

## 用户要得到什么

1. **默认完全静默、零意外成本**：只要用户未在 `~/.lorelum/config.yaml` 主动配置非 `off` 的 `triggers` 规则，求值器直接短路返回空结果，不查 SQLite、不扫项目 `.lorelum/`、不创建任何会话目录或锁文件。
2. **直观的分层模式配置，不靠布尔开关迷宫**：
   - `off`：关闭；
   - `hint`：只轻提醒（给 ID、标题、适用时机和命中原因，让 Agent 自行决定是否 `lore get` 读取）；
   - `inject`：直接注入完整规范正文（超预算不截断半句话，整条自动退回 `hint`）；
   - `gate`：温和拦截一次让 Agent 停下来核对（只能由用户配置，Pack 作者无权指定；文件路径 `paths` 不支持 `gate`）；
   - `auto`：听从 Pack 作者写的 `triggers.delivery`（作者未写则默认 `hint`）。
3. **陌生仓库绝对隔离，自己仓库的 Git worktree 免重复配置**：
   - 未加入 `triggers.trustedProjects` 的仓库，其自带 `.lorelum/` 既不能触发自己的规则，也**不能通过 `base: none`、`packs.*.enabled: false` 或同 ID 覆盖去偷关用户全局 Store 里的安全红线**；
   - 只要把主仓库路径加进 `trustedProjects`，该仓库内普通子目录（如 `packages/api/.lorelum/`）以及从它建出来的合法 Git worktree（即使在不同父目录，如 `~/.gemini/antigravity/worktrees/...`）经三重归属核验后自动受信任；嵌套在里面的独立 Git 仓库或第三方 submodule 不会自动继承信任，必须单独授权。
4. **柔和防死循环、适配 AI 连续原子提交与长对话**：
   - 同一上下文记忆阶段内，同一条规范（按 `practiceId + contentDigest`）最多打扰一次：无论是 `hint`、`inject` 还是 `gate`，Agent 核对后重试或连续做第 2、3 次原子 commit 都顺畅放行；
   - 同一动作命中多条 `gate` 时合并为一次拦截；缺少会话身份、审计不可读或写锁失败时自动 fail-open 退回 `hint` 绝不硬拦；
   - Pack 升级导致规范正文变更（`contentDigest` 改变）后，旧版本的已读/已触发记录自动失效，新版本重新具备触发资格；
   - 执行 `lore hint clear`（切新任务）或发生上下文压缩时，追加一条分界线记录，重置其后的阶段去重与阶段字符预算，历史审计记录一条不删。
5. **随时可离线自测的只读排障命令**：通过 `lore trigger explain` 在不写入审计或锁文件的前提下，直接验证配置优先级、仓库信任、组合 `AND` 匹配、已读/drop/已触发去重与预算降级结果。

## 正常使用路径与可见输出

### 1. 在 `~/.lorelum/config.yaml` 配置触发策略

**场景 A（保守开启：只给提交和推送把关，其余全关）**：

```yaml
triggers:
  mode: off
  events:
    before_commit: auto
    before_push: gate
```

**场景 B（按 Pack 建议开启 + 屏蔽吵闹 Pack + 信任主力仓库 + 开启仅已读交付复核）**：

```yaml
triggers:
  mode: auto
  events:
    before_delivery:
      scope: read-only   # read-only（默认，只查本会话已读且未 drop 的交付规范）| all
      mode: hint         # hint（默认）| gate（before_delivery 不做 inject）
  paths: auto
  packs:
    some-noisy-pack: off
  practices:
    issue-pr-etiquette.pull-request.keep-secrets-out: gate
  trustedProjects:
    - /Users/alice/Projects/my-service
  budget:
    maxCharsPerPractice: 1800
    maxCharsPerEvaluation: 2400
    maxCharsPerPhase: 8000
```

#### 规则裁决表（零歧义）

1. **前置门禁（项目来源专属）**：`origin === "project"` 的 `.lorelum/` 层先过 `trustedProjects`；未受信任的层**完全不参与有效上下文合并**，直接跳过（原因 `untrusted-project`），不会遮蔽用户的 Store 规则。
2. **触发类型层与组合 `AND` 语义**：

| Practice frontmatter 声明 | 传入信号 | 是否命中 | 触发类型层（第 3 层）配置 | 允许 `gate` |
| --- | --- | --- | --- | --- |
| 仅 `events` | `event`（或 `event + files`） | `event` 命中 | `events[event]` | 是 |
| 仅 `paths` | `files`（或 `event + files`） | 至少一个路径命中 | `paths` | 否（若高层配了 `gate`，降级为 `hint`） |
| 同时声明 `events` + `paths` | `event + files` | **两者同时命中（AND）** | `events[event]` | 是 |
| 同时声明 `events` + `paths` | 仅 `event` 或仅 `files` | 不命中 | — | — |

3. **四层模式优先级（从高到低）**：`practices[id]` > `packs[packName]` > 触发类型层（上表第 3 层）> 全局 `mode`。
   - 落到 `auto` 时取 `practice.triggers.delivery ?? "hint"`；
   - `before_delivery` 独立使用资格范围 `scope`（未配置时默认 `read-only`），且最终只允许 `off` / `hint` / `gate`（若高层或 `auto` 解出 `inject`，显式降级为 `hint`，原因 `delivery-no-inject`）；
   - 当一条 Store 候选被受信任之外的未信任项目同 ID 遮蔽时，`hint` 会提示使用 `lore get <id> --no-project` 读取 Store 原版，避免误读到未受信任项目的覆盖内容。

#### 一条 Practice 在会话中的生命周期（一目了然）

- **刚进对话**：未读（`unread`）、本阶段未触发（`fresh`）→ 撞上条件即按配置送达；
- **Agent 主动 `lore get <id>`**：变为活跃已读（`active-read`）→ `before_commit`/`before_push`/`paths` 跳过（`already-read`）；`before_delivery` 的 `read-only` 会盯紧它；
- **执行 `lore hint drop <id>`**：变为已隐藏（`dropped`）→ `hint`/`inject` 和 `before_delivery(read-only)` 跳过（`hint-dropped` / `not-read-in-session`）；用户显式配成 `gate` 的硬把关在非 `read-only` 场景下不被 `drop` 绕过；如果之后又重新 `lore get <id>`，立刻恢复 `active-read`（不再是 `dropped`）；
- **自动送达一次后（含 `gate`）**：本阶段状态变为已触发（`delivered`）→ 本阶段后续重复命中跳过（`already-triggered`），连续多次原子 commit 不反复拦；
- **Pack 升级变更正文**：因按 `contentDigest` 比对，新版本自动回到 `unread + fresh`；
- **执行 `lore hint clear`**：已读工作集清回 `unread`，同时若会话已存在 `auto-triggers.jsonl` 则追加一条 `reset` 分界线，触发状态回到 `fresh`、本阶段字符预算归零。

### 2. 使用 `lore trigger explain` 离线自测配置

```sh
# 模拟提交时改了数据库迁移文件（纯只读，不写审计也不建锁文件）
lore trigger explain --event before_commit migrations/001.sql

# 模拟纯路径变更并结合指定会话状态（查看已读/drop/已触发去重效果）
lore trigger explain --host agy --session conv-123 src/auth/login.ts

# 输出机器可读 JSON（所有路径自动脱敏为相对路径，不泄露宿主机绝对路径）
lore trigger explain --event before_commit migrations/001.sql --json
```

**示例文本输出**：

```text
Trigger explain (read-only, no audit written)
Signal: event=before_commit, paths=[migrations/001.sql]
Session: agy/conv-123 (audit: ready)

Delivered (2):
- [gate] issue-pr-etiquette.pull-request.keep-secrets-out (pack: issue-pr-etiquette, store)
  Matched: event=before_commit
- [hint] api-rules.db.additive-migrations (pack: api-rules, project, downgraded from inject: budget)
  Matched: event=before_commit, paths=[migrations/001.sql]

Skipped (2):
- [already-read] global.review.test-evidence (pack: agentic-coding, store)
- [untrusted-project] other-rules.ops.deploy (pack: other-rules, project)

Budget: evaluation=0/2400 chars, phase=1200/8000 chars (wouldGate=true)
```

> **Monorepo 说明**：阶段 2 保持与 `lore query` / `lore get` 一致的单一 ProjectContext 向上发现规则（以 `--workspace` / `--project-root` 为起点向上发现 `.lorelum/`）；在仓库根目录运行时不会向下自动扫描各个子包里的 `.lorelum/`，要检查子包规则时请在该子包目录下运行或显式传入 `--workspace` / `--project-root`。

### 3. 长对话切阶段：`lore hint clear` 联动重置

- 用户运行 `lore hint clear` 时，先按原有契约隐藏已读工作集；随后只要该会话目录下已存在 `auto-triggers.jsonl`（哪怕 `clearedCount === 0`），就追加一条完整分界线记录：
  ```json
  {"schemaVersion":1,"type":"reset","at":"2026-12-16T12:00:00.000Z","hostKey":"agy","sessionId":"conv-123","reason":"hint-clear"}
  ```
- 若该会话不存在 `auto-triggers.jsonl`，`lore hint clear` **不额外创建自动触发审计文件或锁文件**。

## 失败与恢复边界

| 场景 | 可见结果 | 恢复方式 |
| --- | --- | --- |
| `~/.lorelum/config.yaml` 中 `triggers` 字段拼错、枚举非法、`paths: "gate"`、`budget` 超出 `[1, 100000]` 或把 `/` / `$HOME` 写进 `trustedProjects` | `lore trigger explain` 返回脱敏后的 `trigger.config-invalid`（退出码 `2`，只保留字段路径、允许值与必要 YAML 行列，不泄露文件绝对路径或原始配置值）；真实 Hook 边界安全降级为 no-op 并记日志 | 修正 `~/.lorelum/config.yaml` 中的对应项 |
| 项目 `.lorelum/config.yaml` 尝试写入 `triggers` 字段 | 项目配置白名单直接拒绝并报错 | 从仓库 `.lorelum/config.yaml` 移除，仅在用户 `~/.lorelum/config.yaml` 配置 |
| `lore trigger explain` 既未传 `--event` 也未传任何路径，或只传了 `--host` / `--session` 之一 | 返回 `usage.invalid`（退出码 `2`） | 补充 `--event` 或路径参数；`--host` 与 `--session` 须成对传入 |
| `auto-triggers.jsonl` 部分行损坏或尾行缺少换行符 | 读时跳过无效/跨会话行、保留有效记录；写前检测尾字节并自动补换行，不吞掉新记录 | 无需手工修复；必要时可删除该会话的 `auto-triggers.jsonl` |
| 真实执行时缺少会话身份、审计不可读、或加锁/写入 `auto-triggers.jsonl` 失败 | `gate` 全部 fail-open 降级为 `hint`（`gate-fail-open`），`shouldGate: false`；审计不可读时 `inject` 一并降级为 `hint`（`audit-unreadable`），记非致命日志 | 检查会话环境变量与 `~/.lorelum/sessions` 权限（`0700`） |
| `lore hint clear` 清空已读工作集成功，但追加 `auto-triggers.jsonl` reset 失败 | 明确提示“已读工作集已清空，但自动触发阶段重置失败”，绝不误报“未做任何修改” | 重试 `lore hint clear` 或检查会话目录权限 |

## 默认值与明确非目标

- **默认值**：
  - `triggers.mode`: `"off"`；`triggers.trustedProjects`: `[]`；`events.before_delivery` 资格范围缺省为 `"read-only"`、模式缺省为 `"hint"`；
  - `triggers.budget`: `{ maxCharsPerPractice: 1800, maxCharsPerEvaluation: 2400, maxCharsPerPhase: 8000 }`（起步实验值，上限 `100_000`，后续依据 `auto-triggers.jsonl` 实测数据校准）。
- **明确非目标**：
  - 不修改任何宿主 Plugin `hooks.json` 或 `lore hook <host>` 线上响应（归阶段 3 #342、阶段 4 #343）；
  - 不在根目录提交时向下自动扫描多个子包 `.lorelum/`；
  - 不在本阶段实现自定义 TS/JS 规则引擎或可编程生命周期 Hook（仅保持清晰的 `Match → Evaluate → Dispatch` 边界供未来扩展）；
  - 不交付桌面端 UI，不改 Backend HTTP 协议，不引入本地 MCP。
