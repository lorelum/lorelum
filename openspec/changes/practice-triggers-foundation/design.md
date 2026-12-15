## Context

本设计对应 #325 阶段 1（#340），在最新 `main`（`c59cb75`，已合入 #338 `lore hint`、#339 SQLite WAL 单主 LocalStore 与 #344/`c59cb75` 热路径优化）之上建立确定性触发的协议契约、校验护栏、持久化与离线查询底座。动机见 [proposal.md](./proposal.md)，用户可见行为见 [product.md](./product.md)，行为契约见 [practice-triggers spec](./specs/practice-triggers/spec.md) 与 [practice-read spec](./specs/practice-read/spec.md)。

### 现状核查（Observed）

- **Practice 格式与校验**：[packages/format/src/schema/practice.ts](../../../packages/format/src/schema/practice.ts) 当前定义 `id`、`title`、`stage`、`tech_stack`、`applies_when`、`severity`、`body`、`anti_patterns`；[packages/format/src/validate/validate.ts](../../../packages/format/src/validate/validate.ts) 分为 `parsePackInput`（Stage 1 Zod 格式门禁）与 `validateParsedPack`（Stage 2–5 引用、环检测、warnings、infos）；[packages/format/src/localization/formatter.ts](../../../packages/format/src/localization/formatter.ts) 已对 YAML frontmatter 开启 `sortKeys: true`；[packages/format/src/localization/digest.ts](../../../packages/format/src/localization/digest.ts) 对完整规范化 Markdown 计算 SHA-256。
- **配置体系**：用户级 `~/.lorelum/config.yaml` 由各消费者按 section 独立读取（如 [packages/config/src/logging.ts](../../../packages/config/src/logging.ts)）；项目级 `.lorelum/config.yaml` 在 [packages/config/src/project.ts](../../../packages/config/src/project.ts) 的 `parseProjectConfig()` 中以白名单校验顶层键（当前为 `inherit`、`base`、`packs`），并由 [packages/engine/src/project-context/resolver.ts](../../../packages/engine/src/project-context/resolver.ts) 按父到子顺序 fold。
- **LocalStore 持久化与摘要**：[packages/engine/src/local-store/model/canonical-practice.ts](../../../packages/engine/src/local-store/model/canonical-practice.ts) 的 `canonicalizePractice()` 构造固定键序对象并计算 `contentDigest`；[packages/engine/src/persistence/schemas/local-store.ts](../../../packages/engine/src/persistence/schemas/local-store.ts) 的 `effective_practices` 存 canonical 正文与元数据列；Drizzle 迁移位于 `packages/engine/src/persistence/migrations/local-store/`（现有 `0000` 与 `0001`，由 `migrateDatabase()` 自动原地升级）。
- **ProjectContext 叠层**：[packages/engine/src/project-context/resolver.ts](../../../packages/engine/src/project-context/resolver.ts) 在内存 `Layer` 对象中保留每层解析后的目录 `path` 与 `depth`，并在 `ProjectContextSnapshot` 中按 `scope: "project" | "store"`、`priority`、`layerDepth` 选出唯一 active winner（但不向外部协议输出绝对路径）。
- **Point-read 协议**：[packages/cli/src/get/result-schema.ts](../../../packages/cli/src/get/result-schema.ts) 对 `data.practice` 设置 `additionalProperties: false`。

## Goals / Non-Goals

**Goals:**
- 在 `packages/format` 建立跨宿主、宿主无关、向后兼容且空值宽容的 `Practice.triggers` 协议与安全/可配置校验护栏，同时保持 `@lorelum/format` 运行时无关（不依赖 Bun 专属 API）。
- 在 `packages/engine` 实现旧 Pack 零摘要漂移的 `canonicalizePractice()`、SQLite `effective_practices.triggers_json` 原地无损迁移，以及纯离线、不读正文列的只读触发查询接口（融合 Store 与 ProjectContext 叠层并保留来源与路径基准）。
- 在 `packages/config` 与 `packages/cli` 接通 `validate.warnBroadTriggerPaths` 配置项及 `lore get --json` 可选 `triggers` 契约。

**Non-Goals:**
- 不实现阶段 2 的运行时用户策略（`off`/`hint`/`inject`/`gate`、`allow`/`deny`、陌生仓库信任开关、`auto-triggers.jsonl` 去重审计，归 #341）。
- 不改动任何宿主 Plugin `hooks.json` 或 `lore hook <host>` 行为（归 #342、#343）。
- 不修改官方 Pack 内容，不改变 Backend HTTP `PROTOCOL_VERSION`，不引入本地 MCP。

## Decisions

### 1. 协议字段、规范化与空值宽容（`packages/format`）

新增 `packages/format/src/schema/triggers.ts`（并从 `packages/format/src/schema/index.ts` 与 `packages/format/src/index.ts` 导出）：

```ts
export const TRIGGER_EVENTS = ["before_delivery", "before_commit", "before_push"] as const;
export const TriggerEventEnum = z.enum(TRIGGER_EVENTS);
export type TriggerEvent = z.infer<typeof TriggerEventEnum>;

export const TRIGGER_DELIVERY_MODES = ["hint", "inject"] as const;
export const TriggerDeliveryModeEnum = z.enum(TRIGGER_DELIVERY_MODES);
export type TriggerDeliveryMode = z.infer<typeof TriggerDeliveryModeEnum>;

export const MAX_TRIGGER_PATH_LENGTH = 256;
export const MAX_TRIGGER_PATHS_PER_PRACTICE = 20;

export const PracticeTriggersSchema = z
  .object({
    events: z.array(TriggerEventEnum).optional(),
    paths: z.array(TriggerPathGlobSchema).max(MAX_TRIGGER_PATHS_PER_PRACTICE).optional(),
    delivery: TriggerDeliveryModeEnum.optional(),
  })
  .strict();

export type PracticeTriggers = z.infer<typeof PracticeTriggersSchema>;
```

- **路径安全校验（`TriggerPathGlobSchema`，Hard Error）**：仅允许非空字符串、长度 `<= 256`、不含控制字符/NUL、不含反斜杠 `\`、不以 `/` 开头、不含 Windows 盘符前缀（`/^[A-Za-z]:/`）、按 `/` 分段后不含 `..` 段（允许 `.` 开头的文件名如 `.github/**` 或 `.env*`，拒绝裸 `.` 段与空段如 `a//b`）。
- **可选送达偏好（`delivery?: "hint" | "inject"`）**：与 `TRIGGER_EVENTS` 一样将零依赖常量 `TRIGGER_DELIVERY_MODES` 放在 `packages/format/src/primitives.ts`，避免 CLI 启动路径拉入 Zod。`delivery` 只表达 Pack 作者的默认偏好（不允许 `gate`），且因 `effective_practices.triggers_json` 存储规范化 JSON，无需额外 SQLite 迁移即可随 `triggers` 持久化与查询。
- **空值宽容与统一规范化函数 `normalizePracticeTriggers(triggers)`**（唯一所有者放在 `packages/format`）：
  - 对 `events` 与 `paths` 按作者顺序去重；
  - 若去重后某数组为空则省略该键；若 `events` 与 `paths` 均为空（即使填写了 `delivery`）则返回 `undefined`；否则保留 `delivery`（若有）及非空的 `events`/`paths`。
  - 这样 `triggers: {}`、`events: []`、`paths: []` 以及仅写 `delivery` 在 schema 校验时合法通过，在 `canonicalizePractice()`、SQLite 持久化与查询侧统一收敛为 `undefined`（无触发条件），避免“空壳 triggers 污染摘要或触发索引”。
- **为什么不选在 Zod 中要求 `min(1)` 报错**：作者使用脚手架/模板或临时移除规则时，空数组/空对象报错体验差且无正确性收益；通过 `normalizePracticeTriggers` 收敛为 `undefined` 既宽容又不留脏状态。
- **为什么暂不纳入 `before_pr`**：PR 创建高度依赖平台工具与 UI（`gh`/`glab`/网页/IDE），跨宿主确定性远弱于 `git commit`/`git push` 与回合交付；后续若需新增枚举值属于严格向后兼容演进。

### 2. 过宽通配警告判定与可配置开关（`packages/format` + `packages/config` + `packages/cli`）

- **宽通配判定函数 `isBroadTriggerPath(pattern: string): boolean`**（唯一所有者放在 `packages/format/src/validate/triggers.ts`）：
  - 先剥离可能的前导 `./`；
  - 以下模式判为过宽（发出非阻断 `warning`，code `"broad-trigger-path"`）：
    1. 全匹配：`*`、`**`、`**/*`、`**/**`；
    2. 无目录前缀且无具体文件名前缀的裸扩展名匹配：形如 `*.<ext>` 或 `**/*.<ext>`（例如 `*.ts`、`**/*.tsx`、`**/*.py`，含简单花括号扩展名如 `**/*.{ts,tsx}`）；
  - 带有明确目录段（如 `src/auth/**`、`migrations/*.sql`、`**/migrations/**/*.sql`）或明确文件名特征（如 `**/Dockerfile*`、`**/hooks.json`、`package.json`）的模式**不报**警告。
- **校验选项接口**：`validateParsedPack(input, options?: ValidatePackOptions)` 与 `validatePack(input, options?: ValidatePackOptions)` 新增可选参数 `{ readonly warnBroadTriggerPaths?: boolean }`（默认 `true`），保持原有单参数调用完全兼容。
- **配置归属**：
  - 用户级 `~/.lorelum/config.yaml`：在 `packages/config/src/validate.ts` 新增独立 section 解析器 `loadValidateSettings(options, readConfig)`（复用 `ConfigError` 诊断体系），读取可选 `validate.warnBroadTriggerPaths`（默认 `true`）；
  - 项目级 `.lorelum/config.yaml`：在 `packages/config/src/project.ts` 的 `ProjectConfig` 新增可选 `validate?: { readonly warnBroadTriggerPaths?: boolean }`，并在 `resolver.ts` 的 `mergeConfig()` 中按父到子顺序 fold（子层覆盖父层）；
  - `lore validate`（`packages/cli/src/localization/validate-command.ts`）：校验单个 Pack 目录时读取用户级 `loadValidateSettings`；校验 ProjectContext 根目录时按“项目 effective `validate.warnBroadTriggerPaths` ?? 用户级 `validate.warnBroadTriggerPaths` ?? `true`”解析并传入校验函数。
  - **为什么做成配置项而非硬编码警告**：不同团队对全局通配（如子包内 `**/*.sql` 或特定代码规范）接受度不同；可配置关闭让告警既能帮普通 Pack 作者防退化，又不干扰有意使用通配的团队 CI。

### 3. `canonicalizePractice()` 与 `effective_practices.triggers_json` 零回归持久化（`packages/engine`）

- **摘要零漂移**：在 [packages/engine/src/local-store/model/canonical-practice.ts](../../../packages/engine/src/local-store/model/canonical-practice.ts) 中先调用 `const triggers = normalizePracticeTriggers(practice.triggers)`，仅在 `triggers !== undefined` 时向 `canonicalObject` 附加 `triggers` 属性。
  - **保证**：所有未声明 `triggers`（或仅声明空值）的已有 Practice，其 `canonicalContent` 与 `contentDigest` **逐字节不变**，不会触发任何已安装 Store 的语义/关键词索引重建。
- **SQLite 表结构扩展**：
  - 在 [packages/engine/src/persistence/schemas/local-store.ts](../../../packages/engine/src/persistence/schemas/local-store.ts) 的 `effectivePractices` 增加可空列 `triggersJson: text("triggers_json")`；
  - 通过 `bun run db:generate` 生成标准 Drizzle 迁移（`0002_*.sql`：`ALTER TABLE effective_practices ADD triggers_json text;`），并同步增加部分索引或条件查询 `WHERE triggers_json IS NOT NULL`；
  - `LOCAL_STORE_SCHEMA_VERSION` 保持 `1`（沿用 `0001` 新增可空列的既有原地升级惯例），旧库首次打开时由 `migrateDatabase()` 自动无损完成 `ALTER TABLE`，既有行 `triggers_json` 为 `NULL`。
  - [state-writer.ts](../../../packages/engine/src/local-store/storage/sqlite/state-writer.ts) 写入行时令 `triggersJson = practice.triggers === undefined ? null : JSON.stringify(practice.triggers)`（注意同步更新批量插入列数注释：10 cols × 500 = 5,000，远低于 SQLite 32,766 变量上限）。
  - **为什么不建独立的 `practice_trigger_events` / `practice_trigger_paths` 关联表**：典型用户环境中带 `triggers` 的 Practice 仅 5–30 条，SQLite 原生无法索引 glob；单列可空 `triggers_json` + `WHERE triggers_json IS NOT NULL` 已完全跳过 `canonical_content` 大正文列，读耗时亚毫秒级，且避免额外外键表与增量同步复杂度。

### 4. 离线只读触发查询与 ProjectContext 相对路径基准（`packages/engine`）

#### 数据流与调用链

```text
Offline caller (Stage 2 policy evaluator / tests / future CLI diagnostic)
  │
  ▼
queryDeterministicTriggers(options: QueryTriggersOptions)
  ├── 1. 若未传 noProject，调用 resolveProjectContext(...) 解析活跃项目层
  │      （若无 .lorelum/，回退为 Store-only，不扫描项目目录）
  ├── 2. 若需 Store 基准（无项目或 effectiveConfig.base === "user"）：
  │      调用 localStore.readTriggeredPractices(storageRoot)
  │      └─ Drizzle 查询 effective_practices JOIN practice_sources
  │         WHERE effective_practices.triggers_json IS NOT NULL
  │         （仅选轻量元数据列，不读 canonical_content）
  ├── 3. 合并 ProjectContext winner 与 Store 条目：
  │      - 若项目层覆盖了同 ID Practice，以项目层 winner 为准（即使项目层未声明 triggers，
  │        也正确遮蔽 Store 旧条目的 triggers！）
  │      - 若项目配置 packs.<name>.enabled === false，排除对应 Store Pack 条目
  │      - 每条候选携带：packName、origin ("store" | "project")、matchBasePath
  └── 4. 按查询过滤条件筛选（纯内存）：
         - event 过滤：item.triggers.events?.includes(event)
         - filePath 过滤：将绝对/相对 filePath 相对 item.matchBasePath 转为 POSIX 相对路径；
           若落在 matchBasePath 之外（相对路径以 ".." 开头或绝对路径）则直接不命中；
           否则使用 glob 匹配器检查 item.triggers.paths
```

#### 核心模块与关键类型

1. **`packages/engine/src/local-store/storage/sqlite/snapshot-reader.ts`** 新增：
   ```ts
   export interface StoredTriggeredPractice {
     readonly practiceId: string;
     readonly contentDigest: string;
     readonly title: string;
     readonly appliesWhen: string;
     readonly severity: Practice["severity"] & string;
     readonly triggers: PracticeTriggers;
     readonly packNames: readonly string[];
   }
   ```
   由 `readTriggeredPractices(database, metadata)` 通过 Drizzle 查询 `effective_practices` + `practice_sources`（`where(isNotNull(effectivePractices.triggersJson))`）产出，并在 `LocalStore` 接口暴露 `readTriggeredPractices(root: StorageRoot): Promise<readonly StoredTriggeredPractice[]>`。

2. **`packages/engine/src/project-context/types.ts` & `resolver.ts`**：
   - 在 `ProjectContextSnapshot` 增加仅驻留内存的 `readonly layerRootPaths: Readonly<Record<number, string>>`（明确注释：与 `projectRootPath` 一样，绝不序列化到 cache 或外部协议输出，守住 `project-context` spec 的不泄漏绝对路径约束）；
   - 同时保留每个 active winner 的 `origin`（`"project"` | `"store"`）、`packName` 与 `layerDepth`（已存在于 `sources: ContextSourceStatus[]`，可直接索引对应 active winner 的来源与 `layerRootPaths[layerDepth]`）。

3. **新增 `packages/engine/src/triggers/query.ts`**（规则唯一所有者，不放在 `shared`）：
   ```ts
   export interface TriggeredPracticeMatch {
     readonly practiceId: string;
     readonly contentDigest: string;
     readonly title: string;
     readonly appliesWhen: string;
     readonly severity: string;
     readonly triggers: PracticeTriggers;
     readonly packName: string;
     readonly origin: "store" | "project";
     /** 仅在内存使用；project 来源为定义该 Practice 的 .lorelum 所在目录，store 来源为 workspaceRoot。 */
     readonly matchBasePath?: string;
     readonly matchedEvent?: TriggerEvent;
     readonly matchedPaths?: readonly string[];
   }

   export interface QueryDeterministicTriggersOptions {
     readonly store: Pick<LocalStore, "readTriggeredPractices" | "readEffectivePracticeSnapshot">;
     readonly storageRoot: StorageRoot;
     readonly workspaceRoot?: string;
     readonly projectRoot?: string;
     readonly noProject?: boolean;
     readonly event?: TriggerEvent;
     readonly filePaths?: readonly string[];
   }
   ```
   - **重要不变量（遮蔽一致性与零 Store 正文读取）**：存在活跃 ProjectContext 时，仅解析项目层（传入空 Store snapshot，不物化任何 Store 正文），再在 `effectiveConfig.base === "user"` 时通过 `localStore.readTriggeredPractices()` 仅读取 `WHERE triggers_json IS NOT NULL` 的 Store 元数据，同时剔除被项目层同 ID 遮蔽（即使项目层去掉了 `triggers`）或被 `packs.<name>.enabled: false` 禁用的 Store 条目。相对 `filePaths` 统一按单一 `workspaceRoot ?? projectRootPath` 解析并通过最近存在祖先 `realpath` 校验符号链接边界。
   - **Glob 匹配实现**：优先使用 Bun 内置 `new Bun.Glob(pattern).match(relativePosixPath)`，并在单测中显式验证 `**`（零层/多层目录）、点文件（`.github/workflows/ci.yml`）、子目录隔离（`migrations/**` 不越出 `matchBasePath`）与 Windows 风格分隔符归一化；若 `Bun.Glob` 在点文件或 `**` 边界存在不符合 POSIX 预期的行为，在 `packages/engine/src/triggers/glob.ts` 单点封装或切换至轻量纯 JS matcher，调用方零感知。

### 5. `lore get --json` 契约扩展（`packages/cli`）

- 在 [packages/cli/src/get/result-schema.ts](../../../packages/cli/src/get/result-schema.ts) 的 `practice.properties` 增加可选 `triggers` schema（`additionalProperties: false`，`delivery`、`events` 与 `paths` 均为可选字段，未声明时不出现在 `required`）。
- 这样带 `triggers` 的 Practice 执行 `lore get <id> --json` 时校验通过并输出 `triggers`，不带 `triggers` 的 Practice 输出完全不变。

### 维护演练

- **场景 A：未来阶段新增一个事件枚举（例如 `before_pr`）**：只需在 `packages/format/src/schema/triggers.ts` 的 `TRIGGER_EVENTS` 增加一项，Zod、formatter、validator、Engine 类型和 `lore get` schema 自动同步生效，无需数据库迁移。
- **场景 B：阶段 2 接入用户策略（`allow`/`deny` + 陌生仓库信任开关）**：直接调用 `queryDeterministicTriggers()`，利用返回的 `packName`、`origin: "store" | "project"` 与 `triggers` 做策略过滤与去重，无需接触 SQLite 或重复解析 `.lorelum/`。

## Risks / Trade-offs

- **[Risk] `ProjectContext` 活跃时仍需扫描项目本地 Pack 文件** → **Mitigation**：仅在目录树确实存在 `.lorelum/` 时才走 `resolveProjectContext`，普通无 `.lorelum/` 仓库直接走 `localStore.readTriggeredPractices()` 亚毫秒 SQLite 轻查询；且项目 Pack 数量和体积天然极小。
- **[Risk] 已有翻译 Pack 补加 `triggers` 后 `source_digest` 变化** → **Mitigation**：与 `stage`/`severity` 保持一致规则，不引入特殊例外；旧 Pack 不改写 frontmatter 时零变化；在维护文档中说明补加 `triggers` 后正常走 `lore i18n sync`。
- **[Risk] `Bun.Glob` 跨平台或点文件匹配细节差异** → **Mitigation**：路径匹配集中在 `packages/engine/src/triggers/glob.ts` 单一模块，并在实现任务中用边界测试（零层 `**`、点目录 `.github/`、Windows 分隔符）实测校验。

## Migration Plan

- **LocalStore 数据库**：随包发布 Drizzle 迁移 `0002_*.sql`（`ALTER TABLE effective_practices ADD triggers_json text;`），旧库首次打开自动原地升级，零停机、零人工步骤。
- **配置**：`validate.warnBroadTriggerPaths` 为可选配置项（默认 `true`），老配置文件无需改动。
- **回滚**：阶段 1 不启用任何运行时 Hook 逻辑；但 Drizzle 迁移 `0002` 会将 SQLite `user_version` 推进至 3，旧版 CLI 拒绝打开更新版本的 `store.sqlite`。如需降级回旧版 CLI，只需由旧版执行 `lore reindex`（或移除 `store.sqlite` 后重开）从无损的 Pack artifact 重建旧版 SQLite projection。

## Deferred Work

- 运行时用户触发策略配置（`off`/`hint`/`inject`/`gate`/`auto`、按全局/Pack/触发类型/单条 Practice 分层覆盖、`allowProjectTriggers`）与会话级去重/预算降级/审计文件 `auto-triggers.jsonl`：归 **阶段 2（#341）**。
- 首批宿主接入 `before_delivery`（含 #324 Antigravity `Stop`）与 `before_commit`/`before_push`，以及官方 Pack 首批 `triggers.events` 标注：归 **阶段 3（#342）**。
- 各宿主文件编辑事件适配与 `paths` 实机接入：归 **阶段 4（#343）**。
