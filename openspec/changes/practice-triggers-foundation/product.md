# Practice 可选触发声明与校验/查询底座（`triggers`）

本文件定义 `practice-triggers-foundation`（对应 #325 阶段 1 / #340）面向 Pack 作者与普通用户的可见行为、默认预设、失败恢复与非目标。能力契约见 [practice-triggers spec](./specs/practice-triggers/spec.md) 与 [practice-read spec](./specs/practice-read/spec.md)，模块边界与存储架构见 [design.md](./design.md)。

## 用户要得到什么

1. **普通用户升级零感知、零迁移成本**：已安装的所有旧 Pack、本地缓存、语义索引与宿主 Hook 行为完全不变，用户不需要修改任何本地 Practice 或配置。
2. **Pack 作者（官方 Pack 与仓库 `.lorelum/` 私有 Pack）可立即声明并校验确定性触发能力**：
   - 官方/通用 Pack 作者可给少数关键节点红线声明 `triggers.events`（如 `before_commit`、`before_push`、`before_delivery`）；
   - 团队在自己仓库的 `.lorelum/packs/...` 私有 Pack 中可给特定目录/文件声明 `triggers.paths`（始终使用相对路径，自动相对该 `.lorelum/` 所在目录生效）；
   - 作者可选声明 `triggers.delivery`（`hint` | `inject`），表达命中后的建议送达方式：`hint` 表示只轻提示 Agent（附上 ID/标题/适用时机，由 Agent 自行决定是否 `lore get` 读取），`inject` 表示倾向直接注入正文；省略时默认为 `hint`。`delivery` 仅为作者建议，**不允许声明拦截（`gate`）**，最终行为完全受用户配置与优先级覆盖控制；
   - 留空 `triggers: {}` / `events: []` / `paths: []`（或仅填 `delivery` 而未填条件）不会报错卡住作者；明显越界或不安全的路径会明确报错；过宽通配（如 `*.ts`、`**`）默认温和提醒且允许在配置中关闭。
3. **下游离线查询底座就绪**：引擎层提供不启动 Backend 的离线只读触发查询（融合全局 Store 与项目 `.lorelum/` 叠层），为阶段 2–4 的用户策略求值与宿主接入打好唯一数据边界。

## 正常使用路径与可见输出

### 1. 在通用 Pack 中声明动作节点（`events`）与送达偏好（`delivery`）

```markdown
---
id: issue-pr-etiquette.pull-request.keep-secrets-out
title: Keep secrets and private material out of the diff
stage: review
tech_stack: [git]
applies_when: Before staging, committing, or pushing changes to a repository.
severity: error
triggers:
  delivery: inject
  events:
    - before_commit
    - before_push
---

Inspect staged changes before committing...
```

- 短小、高确定性的红线规则可标 `delivery: inject`，建议在用户采用按 Practice 偏好的模式时直接送达要点；
- 篇幅较长或只需按需查阅的规则可写 `delivery: hint` 或直接省略 `delivery`（默认按 `hint` 轻提示处理，让 Agent 自行决定是否 `lore get` 读取）。

### 2. 在仓库项目级 `.lorelum/` Pack 中声明相对路径（`paths`）

假设 monorepo 子目录 `packages/api/.lorelum/packs/api-rules/practices/migrations.md` 声明：

```markdown
---
id: api-rules.db.additive-migrations
title: Keep database migrations backward compatible
stage: persistence
tech_stack: [sql, typescript]
applies_when: When adding or modifying database migration scripts.
severity: warn
triggers:
  delivery: hint
  paths:
    - "migrations/**"
    - "prisma/migrations/*.sql"
---

Ensure schema changes can roll forward without downtime...
```

- 该 `paths` 自动相对 `packages/api`（定义它的 `.lorelum/` 所在目录）解析，即匹配 `packages/api/migrations/**`，不会误匹配其他子包的 `migrations/**`。
- 全局 Store 中安装的 Pack 没有所属项目目录，其 `paths` 相对当前工作区根解析。

### 3. 用户侧覆盖优先级与送达边界（面向 Pack 作者的能力全貌）

为了让 Pack 作者在写 `triggers` 时清楚 Lorelum 后续将如何消费这些字段，运行时策略（阶段 2 #341 实现）按以下优先级从高到低裁决，**用户配置永远高于 Pack 声明**：

1. **总开关与仓库信任边界（一票否决）**：用户默认关闭自动触发；来自未显式信任仓库 `.lorelum/` 的触发默认不生效。
2. **单条 Practice 精确覆盖**：用户可针对具体 Practice ID 指定 `off` / `hint` / `inject` / `gate`。
3. **按 Pack 或触发类型覆盖**：用户可对整个 Pack，或分别对 `events` / `paths` 指定送达模式。
4. **用户全局默认模式 + Practice `delivery` 偏好**：用户可在 `off`（全关）、`hint`（全部强制仅提示）、`inject`（全部尝试自动注入）、`auto`（尊重每条 Practice 自己的 `triggers.delivery`，未声明则默认 `hint`）之间选择。单轮超过上下文预算时，`inject` 自动降级为 `hint` 而不挤占上下文；Pack 本身永远不能声明 `gate`（阻断/拦截）。

> 阶段 1（本变更）提供完整的 `triggers` 格式协议、校验、持久化与离线查询底座；上述运行期开关与宿主 Hook 触发将在阶段 2–4（#341–#343）逐步接通。

### 4. 运行 `lore validate` 与 `lore format`

- `lore format <pack-root>`：保留原有格式化行为，自动按稳定键序输出 `triggers`（`delivery`、`events`、`paths`），空触发声明不破坏格式。
- `lore validate <pack-root>` 或 `lore validate <project-root>`：
  - 合法的 `triggers`（含空 `triggers: {}` / `events: []` / `paths: []` 或仅写 `delivery`）通过校验（退出码 `0`）；
  - 非法 `delivery` 值（如 `gate`）或不安全路径（如 `/etc/passwd`、`../outside/**`、`src\auth\**`）返回明确 `error`（退出码 `1`）；
  - 过宽通配（如 `**`、`*.ts`、`**/*.tsx`）默认返回非阻断 `warning`（`code: "broad-trigger-path"`，不导致退出码变 `1`）；若团队或个人确有该需求，可在用户 `~/.lorelum/config.yaml` 或项目 `.lorelum/config.yaml` 中关闭：
    ```yaml
    validate:
      warnBroadTriggerPaths: false
    ```
    关闭后 `lore validate` 不再输出该 warning。

### 5. 运行 `lore get <practice-id> --json`

- 若目标 Practice 声明了有效 `triggers`，返回对象的 `data.practice` 包含 `triggers` 字段（只含非空子键，例如 `{"delivery":"inject","events":["before_commit"]}`）。
- 若目标 Practice 未声明 `triggers` 或仅声明了空对象/空数组（含仅声明 `delivery` 而无 `events`/`paths`），`data.practice` **不包含** `triggers` 键，与现有输出完全一致。

## 失败与恢复边界

| 场景 | 可见结果 | 恢复方式 |
| --- | --- | --- |
| `triggers.events` 含未知事件名（如 `before_merge`）或 `triggers.delivery` 含非法值（如 `gate`） | `lore validate` 报 `format` error（退出码 `1`），列出合法值 | 改为受支持的枚举值（`delivery` 仅允许 `hint` / `inject`）或移除该项 |
| `triggers.paths` 含绝对路径、`..` 穿越、反斜杠 `\`、空字符串或超限 | `lore validate` 报 `format` error（退出码 `1`），指出具体路径索引与原因 | 改为合法的相对 POSIX glob |
| `triggers` 为 `{}`、`events: []` / `paths: []` 或仅含 `delivery` 而无条件 | 校验通过（退出码 `0`），引擎视为无触发条件且不改变内容摘要 | 无需处理，后续按需填写即可 |
| 配置文件中 `validate.warnBroadTriggerPaths` 类型非法（如填字符串 `"no"`） | 按现有配置诊断语义返回明确配置项错误（`validate.warnBroadTriggerPaths` 须为布尔值） | 修正为 `true`/`false` 或移除该项 |
| 升级打开旧版 LocalStore SQLite 数据库 | 自动原地执行 Drizzle 迁移新增可空列 `triggers_json`，旧行保持 `NULL`，零数据丢失 | 无需人工迁移 |

## 默认值与明确非目标

- **默认值**：`validate.warnBroadTriggerPaths` 默认 `true`（仅非阻断 warning）。
- **零运行时行为变更**：阶段 1 不在任何宿主 Hook 中自动注入、提示或拦截，也不引入运行期开关或会话审计文件（这些归 #341 / #342 / #343）。
- **不改官方 Pack 内容、不升 Backend `PROTOCOL_VERSION`、不引入本地 MCP**。
