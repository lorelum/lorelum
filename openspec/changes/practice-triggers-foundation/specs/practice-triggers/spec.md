## ADDED Requirements

### Requirement: Practice frontmatter optional deterministic triggers schema

Practice frontmatter SHALL 支持完全可选的 `triggers` 对象，用于声明跨宿主、宿主无关的确定性触发资格及可选的默认送达偏好；Pack 作者 MUST NOT 通过该字段声明强制执行策略（例如拦截 `gate` 或强制启用），所有运行时是否启用及送达方式始终受用户侧配置与优先级覆盖控制。

`triggers` 对象 MUST 仅允许以下三个可选字段（未知键返回格式错误）：
- `events`：字符串数组，元素 MUST 属于受支持的确定性动作节点枚举：`before_delivery`、`before_commit`、`before_push`；
- `paths`：字符串数组，元素 MUST 为非空的相对 POSIX glob 路径，MUST NOT 包含绝对路径前导 `/`、Windows 盘符前缀（如 `C:`）、反斜杠 `\`、路径穿越段 `..` 或控制字符，且单条模式长度与单条 Practice 的模式数量 MUST 遵守格式上限（单条最多 256 字符、单条 Practice 最多 20 条）；
- `delivery`：可选字符串枚举，仅允许 `hint`（仅提示 Agent 按需读取）或 `inject`（倾向自动注入正文）；MUST NOT 允许 `gate` 或其他拦截模式。

协议 SHALL 对空触发声明保持宽容：`triggers: {}`、`events: []`、`paths: []` 以及仅声明 `delivery` 而未提供非空 `events`/`paths` 均 MUST 通过格式校验，并在规范化与运行时查询中等价于“无有效触发条件”。未声明 `triggers` 的现有 Practice MUST 保持 100% 向后兼容。`triggers` 与 `anti_patterns[].check` 职责正交，MUST NOT 复用或改动 `anti_patterns[].check`。

#### Scenario: Practice declares supported events, relative paths, and delivery preference

- **WHEN** 一条 Practice 的 frontmatter 声明 `triggers: { delivery: "inject", events: ["before_commit", "before_delivery"], paths: ["migrations/**", "prisma/migrations/*.sql"] }`
- **THEN** 格式解析与 `lore validate` MUST 接受该声明，且 `lore format` MUST 以稳定键序输出规范化 YAML

#### Scenario: Empty triggers declarations are accepted cleanly

- **WHEN** 一条 Practice 声明 `triggers: {}`、`triggers: { events: [] }`、`triggers: { paths: [] }` 或仅声明 `triggers: { delivery: "inject" }`
- **THEN** 格式解析与 `lore validate` MUST 视为合法且不报错，规范化与触发查询 MUST 将其视为无有效触发条件

#### Scenario: Unsafe path, unknown event, or unsupported delivery fails format validation

- **WHEN** 一条 Practice 声明未知事件名（如 `before_merge`）、不受支持的送达模式（如 `delivery: "gate"`）或不安全路径（如 `/etc/passwd`、`../secret/**`、`src\auth\**`、`C:/app/**`）
- **THEN** 格式校验与 `lore validate` MUST 返回明确的 `format` error 并拒绝安装该 Pack

### Requirement: Configurable broad trigger path validation warning

`lore validate` SHALL 对过于宽泛的 `triggers.paths` 模式（如 `*`、`**`、`**/*`，或不含目录与文件名前缀的裸扩展名通配如 `*.ts`、`**/*.tsx`）默认发出非阻断 `warning`（code 为 `broad-trigger-path`），提醒作者广谱语言规则通常更适合通过 `applies_when` 走语义检索。该警告 MUST NOT 导致合法 Pack 的 `lore validate` 以失败状态退出。

用户与项目 SHALL 可通过配置项 `validate.warnBroadTriggerPaths`（布尔值，默认 `true`）关闭该警告：
- 用户级 `~/.lorelum/config.yaml` 支持可选的 `validate.warnBroadTriggerPaths`；
- 项目级 `.lorelum/config.yaml` 支持可选的 `validate.warnBroadTriggerPaths`（按 ProjectContext 父到子继承覆盖，且优先于用户级配置）；
- 当有效配置为 `false` 时，`lore validate` MUST 不再输出 `broad-trigger-path` 警告；当配置值类型非布尔时，系统 MUST 返回明确的校验配置错误。

#### Scenario: Broad trigger path warns by default without failing validation

- **WHEN** 一条 Practice 声明 `triggers: { paths: ["**/*.ts"] }` 且未关闭 `validate.warnBroadTriggerPaths`
- **THEN** `lore validate` MUST 输出 `level: "warning"`、`code: "broad-trigger-path"` 的诊断，并保持 Pack 校验有效（退出码 `0`）

#### Scenario: Narrow standard filename pattern does not trigger broad warning

- **WHEN** 一条 Practice 声明 `triggers: { paths: ["**/Dockerfile*", "**/migrations/**/*.sql", "src/auth/**"] }`
- **THEN** `lore validate` MUST NOT 发出 `broad-trigger-path` 警告

#### Scenario: Disabling broad trigger path warning in config silences the warning

- **WHEN** 用户配置或项目 `.lorelum/config.yaml` 设置 `validate.warnBroadTriggerPaths: false` 后运行 `lore validate`
- **THEN** 声明 `triggers: { paths: ["**/*.ts"] }` 的 Practice MUST 不输出 `broad-trigger-path` 警告

### Requirement: Lossless LocalStore persistence and offline read-only trigger index

LocalStore SHALL 在持久化层为每个有效 Practice 保存规范化的确定性触发元数据，同时 MUST 保证：
- 未声明 `triggers` 或仅声明空 `triggers` 的 Practice，其 `canonicalContent` 与 `contentDigest` MUST 与本能力引入前逐字节一致，升级后 MUST NOT 触发既有 LocalStore 语义索引或派生缓存失效；
- 打开旧版 SQLite LocalStore 时，schema 迁移 MUST 原地无损升级，既有 Practice 行自动视为无触发声明。

Engine SHALL 提供纯离线、只读的确定性触发查询入口（不启动 Backend、不读取或修改宿主 Hook 状态），支持按动作节点 `event` 或目标文件路径匹配当前有效上下文中的 Practice：
- 查询 MUST 跳过无触发声明的 Practice 正文读取，仅扫描带有效触发元数据的条目；
- 当存在活跃 ProjectContext 时，查询 MUST 遵循既有 ProjectContext 优先级与覆盖语义（含 `base: none` 与 `packs.<name>.enabled: false`）；
- 返回结果 MUST 为每条命中项提供稳定来源标识：`practiceId`、`title`、`appliesWhen`、`severity`、`triggers`、`packName`、`origin`（`"store"` 或 `"project"`），以及用于路径匹配的相对基准目录语义；
- 路径匹配 MUST 严格遵守相对路径语义：来自项目级 `.lorelum/` 的 Practice，其 `paths` MUST 相对定义该 Practice 的那一层 `.lorelum/` 所在目录匹配；来自用户全局 LocalStore 的 Practice，其 `paths` MUST 相对调用方提供的工作区根目录匹配。

#### Scenario: Legacy Practice keeps identical contentDigest after upgrade

- **WHEN** 一个不含 `triggers`（或仅含空 `triggers: {}`）的 Pack 安装到升级后的 LocalStore
- **THEN** 该 Practice 的 `canonicalContent` 与 `contentDigest` MUST 与升级前完全一致，且不会出现在触发索引查询结果中

#### Scenario: Offline event lookup merges Store and ProjectContext precedence without Backend

- **WHEN** 用户全局 Store 与项目 `.lorelum/` 均存在声明 `triggers.events: ["before_commit"]` 的 Practice，且项目层覆盖了同 ID 条目或禁用了某个 Store Pack，调用方在 Backend 未运行时执行离线事件查询
- **THEN** 查询 MUST 离线成功返回最终生效的命中列表，正确反映覆盖与禁用结果，并准确标注每条记录的 `packName` 与 `origin`（`"store"` 或 `"project"`）

#### Scenario: Monorepo nested project layer resolves paths relative to its own directory

- **WHEN** `packages/api/.lorelum/` 中的私有 Practice 声明 `triggers.paths: ["migrations/**"]`，而 `packages/web/` 下存在 `migrations/001.sql`
- **THEN** 针对 `packages/api/migrations/001.sql` 的路径查询 MUST 命中该 Practice（`origin: "project"`），而针对 `packages/web/migrations/001.sql` 的查询 MUST NOT 命中该 Practice
