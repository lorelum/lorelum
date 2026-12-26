# Proposal: 精简 `lore query` 默认文本视图为 L2，并新增 `query.textFormat` 可配置档位

## 变更性质

本变更**引入新的产品行为**：
1. 将 `lore query` ready 结果的默认 Agent 可读文本视图收敛为 L2（`practiceId` + `appliesWhen` + 非默认 `severity`），省略对选型无增益的 `title`、`stage` 与 `techStack`；
2. 在 `~/.lorelum/config.yaml` 的 `query` section 新增可选枚举项 `query.textFormat`（`summary` 默认 | `id-only` | `full`），允许用户按自身模型能力自主选择输出精简度；
3. 同步更新宿主 Skill 指引与 CLI/配置文档。

## 动机与实证依据

在 6 个带 fixture 的官方 Pack 共 **525 条真实正/邻域查询** + **75 条真实 `lore query` 生成的负样本**（25 条超范围 CLI/正则/工具题 + 50 条近域语法陷阱题，共 600 题，覆盖 167 条 Practice）以及 5 款不同能力梯度模型上的严格单题独立对照评测表明：

1. **`title`、`stage`、`techStack` 对选型零增益**：L2（`practiceId + appliesWhen`）在全部参测模型上与完整输出 L3 准确率一致，同时可较 L3 减少约 35% 候选输出体积。
2. **默认不能退化为纯 ID（L0），L2 是唯一兼顾弱模型下限与端到端 Token 的默认档**：
   - 离线 600 题（`deepseek-v4.1-flash`）：L0 为 `85.8%`（正样本 `84.2%`，中文 `60.0%`），L2 提升至 **`93.2%`**（正样本 `92.6%`，中文 `90.0%`，+8.4pp）。
   - 离线 120 题跨模型逐条同口径：`gemini-3.5-flash-lite` 从 L0 `71.7%`（负样本拒答 `73.3%`）跃升至 L2 **`87.5%`**（负样本 `86.7%`）；`Gemini Hydrogen (Low/High)` 从 `90.0%–92.5%` 升至 **`96.7%`**；`Gemini Neon (High)` 从 `93.3%` 升至 **`97.5%`**（sel@2 `98.9%`）。
   - 真实多轮 Agent 任务对照（8 个任务 × 4 模型，实时调用 `lore query` & `lore get`）：L0 在弱/中模型上因看不清候选诱发大量误调 `lore get`（单次正文 ~700–1,000+ tok），造成**端到端总 Token 倒挂**（`deepseek-v4.1-flash` 上 L2 误调从 8 次降至 2 次、总耗反省 **28%**；`Gemini Hydrogen (Low)` 上 L2 误调从 4 次降至 0 次、总耗反省 **13%**）。
3. **但在强模型 + 清晰 ID 场景下，提供可选的 `id-only` 档位具有明确价值**：
   - 在 `issue-pr-etiquette`（100%）和 `backend-engineering`（96.4%）等命名清晰的 Pack 以及旗舰强模型（`Gemini Neon (High)` 多轮 6/6 命中且 0 误调）上，纯 ID 已可获得很高准确率。
   - 因此最佳产品策略是：**默认 `summary`（L2）保下限，同时开放 `query.textFormat`（`summary` / `id-only` / `full`）把极致省字权交给了解自己模型能力的用户**，并配合官方 Pack 侧持续提升 ID 可判别规范（见 lorelum/lorelum-packs#70）。

## 范围

- 更新 `openspec/specs/agent-readable-output/spec.md` 与 `openspec/specs/retrieval-query/spec.md`（配置项校验边界）。
- 更新 `packages/cli/src/query/settings.ts`、`packages/cli/src/query/text.ts`、`packages/cli/src/query/query-command.ts` 及配套单测/集成测试。
- 更新 `scripts/skill-guidance/content/skill.md.tmpl`（指引 Agent 直接阅读 `lore query` 默认输出，不要用 `grep practiceId` 之类管道自行剥离），并重新生成各宿主 `SKILL.md`。
- 同步更新 `docs/cli/query.md`、`docs/configuration/README.md` 与站点参考/配置文档。

## 非目标与留后项

- **不改 `--verbose` 与 `--json`**：保持既有完整字段、`lore describe query --json` schema、envelope 与退出码。
- **不改 `lore pack list` 与 `lore get`**：保持其既有默认文本合同。
- **不做“仅官方 Pack 隐藏字段”或按 Pack 白名单混排**：当前 `QueryHit`（Engine → Backend HTTP → CLI）不包含 Registry/Pack 归属信息，且 `practiceId` 前缀不严格等于 `packName`（如 `react-web-craft` 使用 `react.*`），同时支持本地 `.lorelum/` 覆盖官方同 ID；为该配置扩展 Backend 协议并在单次 top-5 混排不同字段长度，复杂度与注意力偏置风险均高于收益。
- **暂不新增 `--compact` 截断参数或自定义字段白名单**：保持 3 档枚举清晰克制，避免用户配出实测低效组合（如仅 `id + title`）。
- **官方 Pack ID 可读性规范与逐批精修归属 `lorelum/lorelum-packs`（见 lorelum/lorelum-packs#70）**：本 CLI 变更跟踪 Issue 为 lorelum/lorelum#376，不修改任何 Pack 文件。
