# 产品体验：精简 `lore query` 默认决策视图并支持按模型能力配置档位

## 目标与范围

让 `lore query <text>` 默认以高信噪比的 L2 视图（`practiceId + appliesWhen`）兜底弱/中/强全部模型的 `lore get` 选型，避免冗余字段推高上下文成本或诱发 Agent 自行 `grep practiceId`；同时向用户开放清晰的用户级配置项 `query.textFormat`，让使用强模型且信任已安装 Pack ID 可读性的用户按需切换为更轻的 `id-only`（L0）或完整的 `full` 文本视图。

- **本次包含**：
  - 在 `~/.lorelum/config.yaml` 的 `query` section 新增可选枚举配置 `query.textFormat`：
    - `summary`（**默认**，L2）：每条 ready 命中仅显示 `practiceId`、`appliesWhen` 及非默认 `severity`（非 `warn`），省略 `title`、`stage`、`techStack`。
    - `id-only`（L0）：每条 ready 命中仅显示 `practiceId` 及非默认 `severity`，进一步省略 `appliesWhen`，适合强模型用户显式开启。
    - `full`：显示完整 query 结果数据文本，等同于为本次输出启用 `--verbose`。
  - 命令行 `--verbose` 继续单次覆盖配置为完整文本；`--json` 继续输出完整 JSON envelope 与数据，不受 `query.textFormat` 或 `--verbose` 影响。
  - 在宿主 Skill 指引中明确直接阅读 `lore query` 默认输出（不自行通过管道剥离成纯 ID）。
- **本次不包含（非目标）**：
  - 不改变 `lore query --json` 及 `lore describe query --json` 的字段、schema、envelope 或退出码。
  - 不改变 `lore pack list`（含 `--details` / `<name>`）与 `lore get` 的默认文本输出。
  - 不按 Pack 来源/是否官方 Registry 拆分不同的渲染格式（`QueryHit` 不携带 Registry 归属，`practiceId` 前缀也不严格等于 `packName`，且同一次 top-5 混排不同字段长度会制造注意力偏置）。
  - 暂不新增截断型 CLI 参数（如 `--compact`）或细粒度自定义字段白名单。

## 常规路径

### 1. 默认体验（无需配置，`query.textFormat: summary`）

Agent 面对需要指导但尚不知确切 Practice ID 的工程决策，直接执行 `lore query "<问题描述>"`，CLI 默认返回精简的 L2 决策视图：

```yaml
results:
  -
    practiceId: backend-engineering.ingress.design-idempotent-mutations
    appliesWhen: implementing server-side Idempotency-Key replay contracts on retried POST mutations, preventing duplicate charges or database writes, or designing asynchronous 202 job-creation endpoints
  -
    practiceId: backend-engineering.distributed.align-effects-and-acknowledgements
    appliesWhen: ordering database writes, external API calls, message publishing, and queue acknowledgements so crashes or retries do not silently lose or duplicate side effects
```

Agent 不必再阅读重复的 `title`、`stage` 与 `techStack`，直接依据 `practiceId` 与 `appliesWhen` 判断是否需要 `lore get`，并在无关语法/工具类查询上快速拒答。

### 2. 强模型用户显式开启极简模式（`query.textFormat: id-only`）

当用户长期使用强模型且已安装 Pack（特别是遵循 ID 可读性规范的官方 Pack）的 ID 足够清晰时，可在 `~/.lorelum/config.yaml` 中显式配置：

```yaml
query:
  textFormat: id-only
```

此时 ready 命中只显示 `practiceId`（以及非默认 `severity`）：

```yaml
results:
  -
    practiceId: backend-engineering.ingress.design-idempotent-mutations
  -
    practiceId: backend-engineering.distributed.align-effects-and-acknowledgements
```

配置在下一次 `lore query` 调用时立即生效，无需重启 Backend。

### 3. 需要完整元数据时（`query.textFormat: full` 或单次 `--verbose`）

用户希望始终查看 `title`、`stage`、`techStack`、`contentDigest` 等完整字段时，可配置 `query.textFormat: full`；临时查看一次时，无论 `query.textFormat` 配成什么值，传入 `--verbose` 都立即输出完整文本。

## 其他情况与不变项

- **非默认 `severity`**：在 `summary` 与 `id-only` 下，当命中为 `critical` 或 `info`（非默认 `warn`）时继续保留 `severity` 行；默认值 `warn` 继续省略。
- **非就绪、降级与空结果**：无论 `query.textFormat` 为 `summary`、`id-only` 还是 `full`，`mode: keyword`、非默认 `retrievalMethod`、`coverage: partial`（含进度计数）、`context` 降级与 `warnings`、`state: preparing` / `indexing` 与 `empty.message` 均保持完整可见，不得被隐藏。
- **非法配置值**：`query.textFormat` 若配置为非枚举值（例如拼写错误或非字符串），在连接 Backend 前明确返回 `query.config-invalid`，不静默回退；命令行参数本身非法时仍保留既有 `usage.invalid` 优先级。
- **关键词模式与语义模式一致**：`query.textFormat` 同时作用于默认 semantic query 与 `--mode keyword` 的文本渲染，并在单次调用内复用同一份配置快照。
