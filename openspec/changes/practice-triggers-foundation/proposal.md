## Why

当前 Lorelum 的 Practice 协议（`packages/format`）仅支持面向语义检索的自然语言字段（`applies_when`、`stage`、`tech_stack`），缺乏可被宿主 Hook 离线消费的确定性触发/复核元数据声明（见 #325 与 #340）。在不改变任何运行时 Hook 行为的前提下，需要先建立向后兼容的协议契约、可配置的校验护栏以及 SQLite WAL LocalStore（#339）离线只读查询底座，为后续阶段 2（用户策略配置与会话去重，#341）、阶段 3（`before_delivery` 与 `before_commit`/`before_push` 宿主接入，#342 / #324）与阶段 4（项目级 `paths` 文件触发，#343）提供统一、无损升级的数据基础。

本变更引入**新的产品能力底座**（Practice 可选 `triggers` 声明、可配置的宽通配校验提醒与离线只读触发查询接口），但**不启用任何运行时自动注入或宿主 Hook 拦截行为**。

## What Changes

- **Practice 协议扩展（`packages/format`）**：
  - 在 `PracticeSchema` 新增完全可选的 `triggers` 对象，包含三个可选字段：
    - `events`：跨宿主高确定性动作节点枚举，阶段 1 收敛为 `before_delivery`、`before_commit`、`before_push`；
    - `paths`：面向仓库相对路径的 POSIX glob 数组（主要服务项目级 `.lorelum/` 私有 Pack，也可用于通用标准文件名）；
    - `delivery`：可选的默认送达偏好（`hint` | `inject`，省略时默认按 `hint` 语义理解；仅表达作者建议，不允许声明 `gate`/拦截，且始终可被用户配置覆盖）。
  - 宽容处理空值：`triggers: {}`、`events: []`、`paths: []` 以及仅写 `delivery` 而无 `events`/`paths` 均视为合法且规范化为“无触发条件”，不报错阻断作者。
  - 校验护栏拆分：在格式阶段硬拦截不安全路径（绝对路径、Windows 盘符、`..` 越界段、反斜杠 `\`、控制字符及长度/数量上限）；对过宽通配（如 `*`、`**`、无目录约束的裸扩展名 `*.ts`/`**/*.tsx`）默认发出非阻断 `warning`，并支持通过配置关闭该提醒。
  - `lore format` 沿用现有 `sortKeys: true` 保证确定键序；与 `anti_patterns[].check`（ADR 0003 §6）保持完全正交。
- **校验提醒配置项（`packages/config` + `packages/cli`）**：
  - 在用户级 `~/.lorelum/config.yaml` 与项目级 `.lorelum/config.yaml` 中支持可选的 `validate.warnBroadTriggerPaths`（布尔，默认 `true`），供确有全目录/通配符需求的团队或个人关闭过宽 glob 警告。
- **LocalStore 持久化与离线只读查询（`packages/engine`）**：
  - `canonicalizePractice()` 仅在 Practice 实际包含非空有效 `triggers` 时写入 `canonicalObject`；未声明 `triggers`（或声明为空）的旧 Pack 其 `canonicalContent` 与 `contentDigest` 逐字节不变，升级零缓存/索引失效。
  - 通过标准 Drizzle 迁移为 SQLite `effective_practices` 增加可空列 `triggers_json`，原地无损升级旧库。
  - 新增离线、不启动 Backend 的只读触发查询接口，融合 LocalStore 与 ProjectContext 叠层优先级，返回每条命中候选的 `packName`、`origin: "store" | "project"` 与路径相对基准目录 `matchBasePath`（项目层为该层 `.lorelum/` 所在目录，Store 层为当前工作区根）。
- **Point-read 契约兼容（`packages/cli`）**：
  - 同步在 `lore get --json` 的严格 `resultSchema` 中补齐可选的 `triggers` 字段；未声明有效 `triggers` 的 Practice 保持原有 JSON 输出不变。

## Capabilities

### New Capabilities

- `practice-triggers`: 定义 Practice 可选确定性触发声明 `triggers`（`events`、`paths` 与 `delivery` 偏好）的 schema、空值宽容、路径安全校验与可配置宽通配提醒、SQLite LocalStore 持久化，以及融合 ProjectContext 叠层的离线只读触发查询合同。

### Modified Capabilities

- `practice-read`: `lore get` 的规范化快照与 `--json` 输出在目标 Practice 声明了有效 `triggers` 时暴露该可选字段，并在未声明时保持原有输出与内容摘要逐字节不变。

## Impact

- **受影响包**：`packages/format`、`packages/config`、`packages/engine`、`packages/cli`（`validate` 与 `get` schema），以及对应用户/维护者文档（`docs/` 与 `apps/site/content/docs/`）。
- **明确非目标**：
  - 不修改任何宿主 Plugin `hooks.json`、不启用自动注入或拦截、不新增阶段 2 的 `agent` 运行时触发策略开关（归 #341 / #342 / #343）；
  - 不在本阶段修改现有官方 Pack 的 Practice 内容；
  - 不改变 Backend HTTP `PROTOCOL_VERSION`、不启动 Backend、不引入本地 MCP。
- **兼容性**：完全向后兼容；旧 Pack、既有 LocalStore 数据库、现有语义/关键词派生缓存与所有宿主 Hook 均零破坏、零用户迁移操作。
