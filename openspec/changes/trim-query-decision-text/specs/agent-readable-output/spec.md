# Spec Delta: agent-readable-output

## MODIFIED Requirements

### Requirement: Query text preserves retrieval decisions and recovery states
`lore query` 的默认文本视图 SHALL 受用户级配置 `query.textFormat` 控制，其允许值为 `summary`（默认）、`id-only` 与 `full`；非法配置值 MUST 在连接 Backend 前返回 `query.config-invalid`，且 MUST 不静默回退。单次调用显式传入 `--verbose` SHALL 覆盖 `query.textFormat` 并输出完整 result data 的 text；`--json` MUST 始终输出完整 JSON envelope 与数据，不受 `query.textFormat` 或 `--verbose` 影响。

在 `query.textFormat: summary`（默认）下，ready query 的 text SHALL 只保留每个命中的 `practiceId` 与 `appliesWhen`（适用时机），并省略 `title`、`stage` 与 `techStack`。在 `query.textFormat: id-only` 下，ready query 的 text SHALL 只保留每个命中的 `practiceId`，并省略 `appliesWhen`、`title`、`stage` 与 `techStack`。在 `summary` 与 `id-only` 下，只有非默认 `severity`（非 `warn`）、`mode: keyword`、非默认 `retrievalMethod`、`coverage: partial`（含进度计数）、非空降级 `context` warning 才显示相应提示，且 MUST 省略 `contentDigest`、`profileId`、已完成覆盖的重复状态、`ranking` 与成功结果的 `operationId`。在 `query.textFormat: full` 下，text SHALL 完整呈现原 result data（与 `--verbose` 等价）。无论 `query.textFormat` 取何值，`preparing`、`indexing`、`degraded`、`empty` 解释与 `error` MUST 可与正常结果区分，并保留可执行的恢复信息。

#### Scenario: Ready query default summary keeps only triage fields
- **WHEN** 用户未配置 `query.textFormat`（或配置为 `summary`），对已就绪语料执行默认 `lore query <text>` 并命中一条或多条 Practice
- **THEN** 输出 text MUST 为每条命中显示 `practiceId` 与 `appliesWhen`，且 MUST 省略 `title`、`stage`、`techStack`、`contentDigest`、`profileId`、`coverage: complete` 与默认 `severity: warn`；当命中的 `severity` 非默认值时 MUST 保留 `severity`

#### Scenario: Configured id-only hides appliesWhen while keeping non-default severity and recovery metadata
- **WHEN** 用户在 `~/.lorelum/config.yaml` 配置 `query.textFormat: id-only`，并执行默认 `lore query <text>`
- **THEN** ready 命中 MUST 仅显示 `practiceId` 与非默认 `severity`，省略 `appliesWhen`、`title`、`stage`、`techStack`；同时 `mode: keyword`、非默认 `retrievalMethod`、`coverage: partial`、`context` warning、`preparing`、`indexing` 与 `empty.message` MUST 保持可见

#### Scenario: Configured full and explicit verbose both render complete text without altering JSON
- **WHEN** 用户配置 `query.textFormat: full`，或配置 `query.textFormat: id-only` 但本次命令传入 `--verbose`，或传入 `--json`
- **THEN** `full` 与 `--verbose` 的 text MUST 完整保留 `title`、`stage`、`techStack`、`severity`、`contentDigest` 及顶层检索元数据；`--json` MUST 保持完整 JSON envelope 与字段且不受 `query.textFormat` 或 `--verbose` 影响

#### Scenario: Invalid query.textFormat fails before Backend work
- **WHEN** `~/.lorelum/config.yaml` 中的 `query.textFormat` 不是 `summary`、`id-only` 或 `full`，且命令行参数本身有效
- **THEN** `lore query`（包括 semantic 与 `--mode keyword`）MUST 返回 `query.config-invalid` 且 MUST 不连接 Backend；若命令行参数本身非法，MUST 仍优先返回 `usage.invalid`

#### Scenario: Partial and degraded results are not mistaken for complete absence
- **WHEN** ready query 为 partial coverage 或 ProjectContext 带有 warning
- **THEN** 默认 text（含 `summary` 与 `id-only`）MUST 标明覆盖或降级，并保留进度与受影响对象，不得呈现为普通完整空结果

#### Scenario: Accepted operation has an actionable state
- **WHEN** query 返回 preparing 或 indexing
- **THEN** 默认 text（含 `summary`、`id-only` 与 `full`）MUST 显示状态、恢复消息和 indexing 进度及可供查询的 operation ID（若存在），不得伪造 ready results
