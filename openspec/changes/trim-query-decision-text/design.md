# Design: 精简 `lore query` 默认决策视图并新增 `query.textFormat` 配置项

## 1. 现状与代码锚点

- `packages/cli/src/query/settings.ts` 的 `loadQuerySettings` 在 `query-command.ts` 中由单次调用的共享配置快照 `invocation.readConfig` 读取 semantic `query` section（原包含 `maxWaitMs`、`minCoveragePercent`），错误统一映射为 `query.config-invalid`；修改前 `--mode keyword` 跳过 `loadSettings` 以避免被 semantic 专属配置阻断。
- `packages/cli/src/query/text.ts` 的 `renderQueryDecisionText` 负责默认 text 渲染，原每条命中输出 `practiceId`、`title`、`stage`、`techStack`、`appliesWhen` 与非默认 `severity`；`renderQueryVerboseText` 负责 `--verbose` 完整文本渲染。
- `packages/cli/src/query/query-command.ts` 先完成命令行参数校验（确保非法参数优先返回 `usage.invalid`），再加载配置，最终在返回值中选择 `textRenderer`。

## 2. 目标实现（最小改动）

1. **配置定义与校验（`packages/cli/src/query/settings.ts`）**
   - 定义导出常量与类型：
     ```ts
     export const QUERY_TEXT_FORMATS = Object.freeze(["summary", "id-only", "full"] as const);
     export type QueryTextFormat = (typeof QUERY_TEXT_FORMATS)[number];
     ```
   - 在 `QueryTextSettings` / `QuerySettings` 与对应 defaults 增加 `textFormat: QueryTextFormat`（默认 `"summary"`）。
   - 在 `loadQuerySettings`（semantic 消费方，校验 `maxWaitMs`、`minCoveragePercent`、`textFormat`）与 `loadQueryTextSettings`（keyword 消费方，仅校验 `textFormat`、忽略 semantic 专属的 `maxWaitMs`/`minCoveragePercent`/`retrievalMethod`）中共用 `enum` 规则校验 `document.query.textFormat`：省略时默认 `"summary"`，非法类型或非枚举值抛出 `query.config-invalid`。
   - 两者均在 `parseQueryRequest` 之后、Backend 连接 / keyword 查询之前执行，天然满足：
     - 命令行参数非法优先返回 `usage.invalid`；
     - 配置非法不连接 Backend 或执行 keyword 查询；
     - keyword 路径继续忽略未使用的 semantic 专属配置错误；
     - 单次调用内与 `maxWaitMs` / `minCoveragePercent` / `retrievalMethod` 共享同一配置快照，修改后下一次调用生效、无需重启 Backend。

2. **文本渲染（`packages/cli/src/query/text.ts` 与 `query-command.ts`）**
   - `renderQueryDecisionText(data: JsonValue, format: Exclude<QueryTextFormat, "full"> = "summary")`：
     - `summary`（默认，L2）：
       ```ts
       results: result.results?.map((hit) => ({
         practiceId: hit.practiceId,
         appliesWhen: hit.appliesWhen,
         ...(hit.severity === "warn" ? {} : { severity: hit.severity }),
       })),
       ```
     - `id-only`（L0）：
       ```ts
       results: result.results?.map((hit) => ({
         practiceId: hit.practiceId,
         ...(hit.severity === "warn" ? {} : { severity: hit.severity }),
       })),
       ```
   - 保持 `mode`、`retrievalMethod`、`coverage` / `indexedPracticeCount` / `totalPracticeCount`、`state: "preparing" | "indexing"`、`context` 与 `empty.message` 分支在两种格式下完全不变。
   - 在 `query-command.ts` 中：
     ```ts
     textRenderer:
       invocation.options.verbose === true || settings.textFormat === "full"
         ? renderQueryVerboseText
         : (payload) => renderQueryDecisionText(payload, settings.textFormat),
     ```
   - `--json` 仍直接序列化完整 `data` 与 envelope，完全不受 `settings.textFormat` 或 `--verbose` 影响。

3. **Skill 指引与文档**
   - `scripts/skill-guidance/content/skill.md.tmpl`：在 “Read default text directly, use `--verbose` for all result fields as text, and use `--json` when a program needs to parse the result.” 处补充指引——直接依据默认输出选择 `lore get`，不要通过管道（如 `grep practiceId`）自行剥离字段（需要纯 ID 视图由用户通过 `query.textFormat` 配置决定）；运行 `bun run skills:generate` 与 `bun run skills:check`。
   - 同步更新 `docs/cli/query.md`、`docs/configuration/README.md`、`apps/site/content/docs/reference/query*.mdx` 与 `apps/site/content/docs/configuration*.mdx`。

## 3. 架构取舍说明

- **为何不做“仅官方 Pack 隐藏字段”或按 Pack 白名单隐藏**：
  1. `QueryHit`（`packages/engine/src/query/result.ts` 与 Backend HTTP 协议）不含 Pack 来源或 Registry provenance；
  2. `practiceId` 前缀不保证等于 `packName`（如 `react-web-craft` 的 Practice ID 为 `react.*`），且 ProjectContext 本地层可用同 ID 覆盖官方 Practice；
  3. 单次 top-5 命中内混排纯 ID 与带长段 `appliesWhen` 的条目，会在实测中引发模型的长度/注意力偏置。全局 3 档枚举把判断维度收敛回最核心变量——“用户当前使用的模型能力”，实现干净且零协议变更。
- **为何用 3 档命名枚举而非自由字段数组**：避免用户误配出经实测低效甚至倒退的字段组合（例如仅 `practiceId + title`），同时保持校验与文档极简。
- **为何不修改 `config/initialize.ts` 自动写入默认值**：沿用现有 `query` section 惯例（`maxWaitMs`、`minCoveragePercent`、`retrievalMethod` 均不写入首次初始化文件，未配置即走默认值）。

## 4. 留后项与跨仓关联

- 若未来在极窄上下文场景下确实需要截断型触发词（如 75 字符 L1.5a），可在同一 `query.textFormat` 枚举下按需新增值，无需破坏现有 schema。
- 官方 Pack 的 Practice ID 命名底线规范与高晦涩 ID 逐批回归精修由 lorelum/lorelum-packs#70 独立推进；本 CLI 变更对应 Issue 为 lorelum/lorelum#376。
