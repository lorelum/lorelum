## Context

[产品路径与样稿](./product.md)以「最少 token、直接可复制」为目标重构终端 Help，并基于当前主线（`#309`、`#317`、`#318`、`#320`、`#323` 合并后的代码状态）清理沿链路的重复实现。

### 现状调用链（Observed）

核对 `packages/cli/src/` 当前代码，一次普通命令或 Help 调用经过以下链路：

1. `main.ts:run` 先检查 raw Hook（`hook/command.ts:parseHookInvocation`）；非 Hook 调用初始化进程日志 `createProcessLogRuntime`，然后调用 `snapshotCommandDefinitions(options.registry ?? commandRegistry)`（**第 1 次**全量校验并 `structuredClone(resultSchema)` + `deepFreeze`，即便传入的就是已冻结的内建 `commandRegistry`）。
2. `output/format-selection.ts:resolveOutputFormat` 对 `arguments_` 连续扫描 **6 遍**（`findCommandDefinition`、`hasCommandWord`、`findRootResponse`、`hasJsonFlag`、`hasFrameworkFlag`、`hasOnlyCommandWords`），每次各自新建一份 `optionFlags` `Map`，且自行维护了一份与 `registry.ts` 重复的 `commandOptionFlags`。
3. 命中 Help 快捷分支时，`main.ts:127-155` 直接调用 `describeCommand` 物化完整 capability 对象（根调用时物化全部 30+ 命令的完整 schema/errorCodes/exitCodes），交给 `output/presentation.ts:renderHelpText`；后者在标题下把 `Complete command contract:\n${fallback(data)}` 整棵树打出来，然后重复写一遍 `cli.command.completed` 与 `processRuntime?.flush()`。
4. 未命中快捷分支时，`main.ts:156` 调用 `create-program.ts:createProgram`，其内部再次执行 `snapshotCommandDefinitions(registryDefinitions)`（**第 2 次**全量校验与深拷贝）。随后 `main.ts:192-200` 处理 `#309` 新增的 omp `--omp-reminder-stdin` 绑定并执行 `program.parseAsync`。进入 `create-program.ts:executeCommand` 后，带额外参数的 `--help` 和无参数 `lore` 分别再次调用 `describeCommand` + `renderHelpText`。
5. 命令路径拼接（`definition.name.replaceAll(".", " ")`）和 Help 提示（`lore ... --help`）散落在 `registry.ts:762`、`create-program.ts:207/256/307/328` 和 `runtime/errors.ts:84-88`。
6. `registry.ts:213-220` 中 `--store-root` 未声明 `appliesTo`，因此 `commandOptionAppliesTo` 对所有命令都返回 `true`，但实际调用 `resolveInvocationStorageRoot` 的普通命令只有 12 个（`pack.{install,list,outdated,update,remove,migrate}`、`query`、`get`、`index.{status,build,rebuild}`、`context.status`）。
7. `registry.ts:393` 已注册 `#309` 新增的 `reminder.dismiss`，该命令依赖 Oh-My-Pi 运行时环境变量（`LORELUM_REMINDER_RECORD`、`PI_SESSION_ID`、`PI_TOOL_CALL_ID`），普通用户直接执行恒报 `reminder.inactive`。
8. 共享 Skill 模板已在 `#318` 精简为 31 行的 [scripts/skill-guidance/content/skill.md.tmpl](../../../scripts/skill-guidance/content/skill.md.tmpl)，并由 `scripts/skill-guidance/artifacts.test.ts` 在 `bun test` 中自动做零漂移检查（覆盖 portable 与含 Antigravity 在内的全部 7 个宿主）。
9. 站点文档已在 `#320` 重构：双语 [cli.mdx](../../../apps/site/content/docs/cli.mdx)（93 行）、[reference/query.mdx](../../../apps/site/content/docs/reference/query.mdx)（56 行）、[reference/packs.mdx](../../../apps/site/content/docs/reference/packs.mdx)（33 行）已形成自然中英文结构，且 [apps/site/AGENTS.md](../../../apps/site/AGENTS.md) 明确要求两语均为自然可读文档、拒绝规格翻译腔。

## Goals / Non-Goals

- **目标**：
  - 让根、分组、叶子 text Help 直接从 `CommandDefinition` 投影，不构造完整 JSON capability 树；根与分组使用 Bun 风格的简洁命令名，叶子只展开本命令与实际生效的上下文选项，通用全局选项单行收尾。
  - 在不改动任何既有 JSON 合同、退出码、Hook ABI、`--omp-reminder-stdin` 路径和 `--store-root` 宽容兼容的前提下，收掉上述已确认的 4 处重复实现。
  - 让官方 Skill 对已写明命令零 Help 预检，仅在缺未记录语法时按需查最窄 Help。
  - 用单点自动生成（集中式命令参数速查页 + `bun test` 漂移检查）保证 CLI 与文档事实同源，同时保持现有双语专题页自然、精炼。
- **非目标**：
  - 不新增 `lore help` 子命令、dotted shell 别名、`--short` 开关、分页器、运行时联网拉文档或本地 MCP。
  - 不修改业务命令路由、Engine/Backend 检索语义、Pack 格式或 Hook 协议。
  - 不收紧 `--store-root` 的运行时参数拒绝（避免破坏外部把 `--store-root` 统一传给任意 `lore` 子命令的既有脚本）。

## Decisions

### 1. 共享路径规则、registry 快照 O(1) 复用与 Help 元数据

#### 1.1 新增无依赖的 `packages/cli/src/command-path.ts`

集中拥有 dotted capability ID 与 shell 路径之间的纯规则，**不依赖 `registry.ts` 或 `runtime/errors.ts`**，供 `registry.ts`、`create-program.ts`、`runtime/errors.ts`、`output/format-selection.ts`、`help/*` 和 `scripts/cli-reference/` 共用：

```ts
export function commandSegments(id: string): readonly string[];
export function commandShellPath(id: string): string; // "pack.list" -> "pack list"; "lore" -> "lore"
export function commandHelpInvocation(target: string | "lore" | "unknown"): string; // "lore --help" | "lore pack list --help"
export function commandUsageLine(id: string, positionals: readonly PositionalLike[]): string; // "pack list [pack]" (供 describe.data.usage，保持原值)
```

- `describe.data.name` 继续保留 dotted ID；`describe.data.usage` 继续保持原有格式（不含 `lore` 前缀与 `[options]`），由终端 Help 与站点生成层统一装饰为 `lore <usage> [options]`。
- 迁移并删除 `registry.ts:commandUsage`、`runtime/errors.ts:helpCommand`、`create-program.ts` 里所有手写 `.replaceAll(".", " ")` 拼接。

#### 1.2 `packages/cli/src/registry.ts`：快照复用与最小展示元数据

- **消除双重快照与深拷贝**：在 `registry.ts` 内维护模块私有 `const validatedRegistrySnapshots = new WeakSet<readonly CommandDefinition[]>()`。`snapshotCommandDefinitions(definitions)` 在返回冻结数组前将其加入 `validatedRegistrySnapshots`（含内建 `commandRegistry`）；再次传入已记录的快照时直接 O(1) 返回。这样：
  - `main.run` 缺省直接复用 `commandRegistry`；传入替换 `options.registry` 时在 `run` 入口验证并冻结一次；
  - `createProgram` 签名和防御边界完全不变：接到 `run` 传来的快照零开销通过，测试若直接传入可变数组仍会被完整验证和冻结，且不会误信外部自行 `Object.freeze` 的未校验数组。
- **导出 `commandOptionFlags(option)`**：供 `output/format-selection.ts` 直接复用，删除其重复实现。
- **最小 Help 元数据（不进入 `describe` JSON）**：

```ts
export interface CommandExample {
  readonly id?: string; // 根页示例按 id 引用，不复制第二份示例文本
  readonly args: readonly string[]; // 不含命令路径前缀，由 formatShellExample 统一拼出与转义
}

export interface CommandHelp {
  readonly argumentNotes?: Readonly<Record<string, string>>;
  readonly notes?: readonly string[];
  readonly examples?: readonly CommandExample[];
}
// CommandDefinition.help?: CommandHelp
// CommandOption.helpHint?: string
```

- `snapshotCommandDefinition` 冻结 `help` 与 `helpHint`；`materializeCommandDefinition` 显式忽略它们，确保 `describe --json` schema 和输出结构零变更。
- **动态范围与配置默认值不手抄第二份**：
  - 在 `packages/engine/src/query/request.ts` 导出只读常量 `QUERY_REQUEST_LIMITS`（`defaultLimit: 5`、`maxLimit: 50`、`maxCodePoints: 4_096`，经 `packages/engine/src/index.ts` 重导出），Engine 继续负责请求校验，CLI 不提前填 `defaultValue`；
  - 在 `packages/cli/src/query/settings.ts` 导出 `QUERY_SETTING_RANGES`（`maxWaitMs`、`minCoveragePercent` 的上下界），`query-command.ts` 同时用于 `parseIntegerOption` 与 `helpHint`，明确区分配置键（如 `query.maxWaitMs`）与内置回退值；
  - `pack.list`（`[pack]` 与 `--details` 互斥）、`pack.install` / `pack.update` / `feedback.draft` 等互斥与前置条件，在各自命令定义写一句 `notes`，沿用原有校验，不建互斥 DSL。
- **`--store-root` 在 Help 中的精准呈现**：在 `registry.ts` 中导出 `storeRootHelpCommands: ReadonlySet<string>`（严格对应实际调用 `resolveInvocationStorageRoot` 的 12 个普通命令：`pack.{install,list,outdated,update,remove,migrate}`、`query`、`get`、`index.{status,build,rebuild}`、`context.status`），并配套一个单测防漂移（新增或变更 Store 命令时与实际命令集合核对）。运行时仍保留 `--store-root` 作为全局可接受选项以维持向后兼容，但叶子 Help 只在这 12 个命令下展示 `--store-root`，彻底解决「不读 Store 的命令却展示 `--store-root`」的误导问题。
- **`describe` 选项提示与错误文案**：`--help` 描述改为 `"Show command help (add --json for machine metadata)."`。`describe [command]` 拥有动态全量命令 choices，叶子 Help 不展开整张 choices 表，而是提示示例 `pack.list` 并指向 `lore describe --json`；同步更新 `requireCommandDescription` 与 `create-program.ts:invalidChoiceError` 在 `describe` 上的提示为 `Run lore describe --json to list commands.`（不再指向已不再印全量命令 ID 列表的 `lore describe --help`）。

### 2. 单遍 argv 解析、Help 投影与统一路由收尾

#### 2.1 目标调用链（Proposed）

```text
argv -> main.run
  ├─ parseHookInvocation -> raw Hook（不变）
  └─ resolveInvocationSelection(argv, definitions)        [format-selection.ts，合并 6 遍扫描]
       ├─ 命中可安全短路的 text/JSON Help -> writeHelpResponse [help/render.ts]
       ├─ 分组 + --json（无 version 冲突）-> invalidInvocationError（usage.invalid，exit 2）
       └─ 其余调用 -> createProgram(…, definitions)       [O(1) 复用同一快照]
            ├─ --omp-reminder-stdin 绑定（保留不变）
            └─ program.parseAsync -> executeCommand
                 ├─ helpOption !== undefined -> writeHelpResponse
                 ├─ rootCommand && format === "text" -> writeHelpResponse({ kind: "root" })
                 └─ 正常 handler / root JSON discovery / version（不变）
  └─ 统一成功收尾：cli.command.completed + processRuntime?.flush() + return exitCode
```

#### 2.2 `packages/cli/src/output/format-selection.ts`：单路径解析 + 单遍标志扫描

保留对外行为语义，把 6 遍扫描合并为清晰的两步：

```ts
export type HelpTarget =
  | Readonly<{ kind: "root" }>
  | Readonly<{ kind: "group"; prefix: string }>
  | Readonly<{ kind: "command"; definition: CommandDefinition }>;

export interface OutputFormatSelection {
  readonly commandName: string | "unknown";
  readonly format: OutputFormat;
  readonly helpTarget?: HelpTarget;
  readonly helpRequested: boolean;
  readonly canShortCircuitHelp: boolean;
  readonly groupJsonRequested: boolean;
  readonly definition?: CommandDefinition;
  readonly response?: NonNullable<CommandOption["response"]>;
}
```

1. **阶段一（路径匹配）**：遍历 `--` 之前的 token，使用根选项 flag 表（来自 `registry.ts:commandOptionFlags`）跳过带值根选项的参数，收集位置词并匹配最长的 `CommandDefinition` 或有效非执行分组前缀（存在至少一个以 `${prefix}.` 开头的 `CommandDefinition`，且不包含 raw Hook）。
   - 若出现位置词但既不匹配任何命令也不匹配任何有效分组前缀（例如 `unknown`、`pack.list`、`pack unknown`），`helpTarget` 为 `undefined`，交由 Commander 走原有 `usage.invalid`。
2. **阶段二（单遍选项扫描）**：按阶段一确定的选项集合（匹配到叶子时用 `rootCommand.options + definition.options`，否则用 `rootCommand.options`）单遍扫描 `--` 之前的 token，同时算出 `format`（`--json`）、`helpRequested`（`--help`/`-h`）、`versionRequested`（`--version`/`-V`），以及是否存在会阻止短路的异常项（多余位置词、未知 flag、缺值 option、`--version` 冲突、位于 `--` 之后或作为某 option 值的 `--help`/`--json`）。
3. **短路条件**：
   - `canShortCircuitHelp` 仅在 `helpRequested && !hasUnexpectedArgs && helpTarget !== undefined && (helpTarget.kind !== "group" || format === "text")` 时为 `true`。
   - 分组 text Help（如 `lore pack --help`、`lore --debug pack --help`、`lore backend lease --help`）允许携带合法的全局诊断选项（`--debug`、`--log-level <level>`），拒绝未知 flag 或多余参数。
   - `groupJsonRequested` 在 `helpTarget?.kind === "group" && format === "json" && !hasUnexpectedArgs` 时为 `true`：`main.run` 直接抛出 `invalidInvocationError(\`lore \${prefix} is a command group with no JSON contract. Run \${commandHelpInvocation(prefix)} to list subcommands, or lore describe --json for all commands.\`)`，避免落入无 action 的 Commander 父节点而触发不稳定内部错误。
   - 诊断日志的 `command` 字段：命中叶子时记录 `definition.name`；命中分组 Help 时记录 `"describe"`（属于 `KnownCommand`，与 Help/discovery 语义一致）；命中根 Help 时保持现有约定。

#### 2.3 `packages/cli/src/help/`（3 个单职责模块）

- **`help/navigation.ts`**：定义根页四组任务导航（`Start here`、`Knowledge`、`Diagnose`、`Advanced`）、精选直达叶子（`pack.install`、`pack.list`）、单子命令自动直展规则（某顶级前缀在非隐藏命令中恰好只有一个叶子时，在根页直接展示该叶子路径，如 `context status`、`feedback draft`、`i18n sync`）、根页 3 条示例的引用 ID，以及显式不列在根页的宿主内部命令集合（当前仅 `reminder.dismiss`）。**兜底不漏命令**：任何未在导航表显式分组且未标记隐藏的新增普通命令，自动按顶级前缀归入 `Advanced`。
- **`help/catalog.ts`**：纯投影函数 `buildHelpCatalog(definitions)`、`rootHelpView(definitions)`、`groupHelpView(prefix, definitions)`、`commandHelpView(definition, definitions)` 和共用 shell 示例格式化器 `formatShellExample(commandId, args)`。
  - 叶子选项分为三类：
    1. `commandOptions`：命令自身选项；
    2. `contextOptions`：仅包含该命令实际适用的上下文全局选项（`storeRootHelpCommands.has(def.name)` 时的 `--store-root`，以及 `commandOptionAppliesTo` 为真的 `--project-root`/`--no-project`/`--cache-root`）；
    3. `globalSummary`：其余通用全局选项（`--json`、`--debug`、`--log-level <level>`、`-h/--help`），在终端渲染时收成底部单行。
  - 不接收 `CommandInvocation`、不读配置/Store/网络。同时被 `help/render.ts` 与 `scripts/cli-reference/` 复用，不互相解析文本或 MDX。
- **`help/render.ts`**：导出纯函数 `renderHelpText(target, definitions): string` 和统一输出边界 `writeHelpResponse(out, format, target, definitions, traceId): void`：
  - `format === "text"`：调用 `renderHelpText` 并复用 `output/render.ts` 的换行写出约定（不再经 `describeCommand` 构造 JSON 协议树）；根页末尾文档链接直指纯 Markdown 端点 `https://lorelum.com/en/docs/cli.md`（由站点 `apps/site/src/routes/$lang/docs/{$}[.]md.ts` 提供 `Content-Type: text/markdown`，绕开 `start.ts` 仅对 `/docs` 前缀做 `Accept` 协商的限制，便于 Agent 直接读取无 HTML 噪音的文档；叶子页不重复附文档 URL，优先引导离线本机 Help 与 `describe`）；
  - `format === "json"`（仅 `root` 与 `command` 目标）：调用 `renderResult(out, "json", { kind: "success", command: discoveryCommandName, data: requireCommandDescription(…), diagnostics: { traceId } })`，与现有 `describe --json` 返回同一份 `data`。

#### 2.4 清理旧路径与合并收尾

- 删除 `packages/cli/src/output/presentation.ts` 中的 `renderHelpText` 与不再使用的 `arrayField`，保留 `renderVersionText`；删除 `registry.ts:rootCommand` 上的 `textRenderer: renderHelpText` 绑定。
- 合并 `main.ts` 中 Help 快捷路径与 Commander 执行路径之后重复的 `cli.command.completed` + `processRuntime?.flush()` 为同一成功收尾块，不新增额外生命周期封装类；保留 raw Hook 与 catch 错误边界原样，保留 `--omp-reminder-stdin` 绑定原样。

### 3. Skill 零 Help 预检规则（基于 `#318` 新版模板）

在精简后的 [scripts/skill-guidance/content/skill.md.tmpl](../../../scripts/skill-guidance/content/skill.md.tmpl) 的 `## Find and read guidance` 末尾（`- **Read before applying:**` 之后、`{{todo}}` 之前）新增一条紧凑 bullet：

```markdown
- **Command syntax:** Run documented commands (`lore query`, `lore get`, `lore pack list`) directly without checking `--help` first. Only when a task needs an undocumented command or flag, run the narrowest `lore <command> --help` (use `lore --help` only if the command or group is unknown).
```

- 沿用现有 `bun run skills:generate` 与 `bun run skills:check` 更新 portable 与全部 7 个宿主产物（`agy`、`claude`、`codex`、`cursor`、`omp`、`workbuddy`、`zcode`）。
- 不修改 `profiles.ts`、`recovery.md`、Hook 或 Catalog 注入；旧版 CLI 即使无分组 Help，叶子 `lore <command> --help` 仍可直接工作。

### 4. 单点生成的双语 CLI 参考（替代逐页标记注入）

鉴于 `#320` 已把 `cli{,.zh}.mdx` 与 7 个专题参考页（`query`、`get`、`packs`、`indexing`、`model`、`backend`、`authoring`）整理为简洁的自然中英文，且 `apps/site/AGENTS.md` 明确要求避免中英混杂的规格腔，本方案采用**单点自动生成 + 专题页自然精简**：

- **新建集中式生成速查页**：新增 `scripts/cli-reference/generate.ts`（及 `scripts/cli-reference/generate.test.ts`，模式完全对齐 `scripts/skill-guidance/`，在 `package.json` 增加 `cli-reference:generate` 和 `cli-reference:check`），直接调用 `buildHelpCatalog(commandRegistry)` 生成：
  - `apps/site/content/docs/reference/commands.mdx`
  - `apps/site/content/docs/reference/commands.zh.mdx`
  并将其注册到 `apps/site/content/docs/reference/meta.json` 与 `meta.zh.json` 首位。
  - 英文页包含完整的任务分组索引、全局选项表及每个普通公开命令的语法、位置参数、选项（含默认值/枚举/范围约束）、上下文选项与示例；
  - 中文页用自然中文撰写导语、分组标题与本机核对指引，命令语法与 CLI 原文选项块集中呈现在这一份速查页中，**不污染其他 14 个双语专题页的中文阅读体验**。
  - `scripts/cli-reference/generate.test.ts` 包含与 `scripts/skill-guidance/artifacts.test.ts` 一致的只读零漂移断言，因此现有 CI 的 `bun test` 自动校验文档与代码同步，无需新增 CI job；站点构建继续保持纯静态 MDX，零依赖 `@lorelum/cli` 或 `@lorelum/engine`，Fumadocs 搜索与 Markdown 导出开箱即用。
  - `reminder.dismiss` 属于内部宿主命令，不在面向普通用户的根任务分组中突出展示，可在速查页末尾「Host-internal commands / 宿主内部命令」简短列出或注明仅限 Oh-My-Pi 提醒作用域，避免校验遗漏。
- **精简并更新现有参考页**：
  - `apps/site/content/docs/cli{,.zh}.mdx`：开头新增「先在本机查 Help（根 → 分组 → 叶子），脚本用 `describe --json`」的短指引，并标注面向 Agent 直读的纯 Markdown 地址（`./cli.md`、`./reference/commands.md`）；命令一览表按四组对齐并补齐 `update`、`cache` 及 `./reference/commands` 入口；保留全局选项、JSON envelope、退出码、日志与 feedback 的现有锚点与精炼内容。
  - `apps/site/content/docs/agents{,.zh}.mdx`：面向 Agent 的结尾指引同步说明缺未记录参数时优先查本机 `lore <command> --help`，并把站点参考链接更新为纯 Markdown 端点（`./cli.md` 与 `./reference/commands.md`），与该页已有的 `./agents.md` 约定一致。
  - 现有专题页（重点 `reference/query{,.zh}.mdx`、`reference/packs{,.zh}.mdx` 等）：删去容易漂移的整行全量 flag 拼接和次要数值范围重复，保留自然中英文的「何时用、代表性示例、结果状态、错误码与恢复」，并在页尾同时指向本机 `lore <command> --help`、`./commands` 与 `lore describe <id> --json`。
  - 维护者文档 `docs/cli/README.md` 与 `docs/cli/query.md` 同步说明紧凑 text Help 与 `describe --json` 分工，保留内部 ABI/协议/lifecycle 细节并链接到站点参考。

#### 放弃的替代方案

- **在近 20 个 EN/ZH 专题 MDX 页里插标记区逐页生成**：每次微调 CLI 选项描述都会扩散出 20 个文件的站点 diff，还会让全部中文专题页的参数表变成中英混排，违背 `#320` 的站点写作规范；相比之下，单点生成速查页同样保证 100% 事实同源与 CI 防漂移，维护面缩小一个数量级。
- **在根/分组 Help 每行写 `lore <cmd> --help`**：每行重复命令前缀与 `--help`，根页多出 ~230 字节噪音且不利于直接复制命令名；改为 Bun 风格命令名 + 单行底部提示，token 更省、扫描更快。

### 5. 维护演练

- **修改 `query --top-k` 上限**：只改 `packages/engine/src/query/request.ts` 的 `QUERY_REQUEST_LIMITS` 与对应测试；`lore query --help` 自动反映新范围，运行 `bun run cli-reference:generate` 更新 `reference/commands{,.zh}.mdx`（未更新时 `bun test` 的漂移测试直接拦截）。
- **新增一个 `pack` 子命令（如 `pack.verify`）**：在命令定义中声明 `name: "pack.verify"`、参数、选项、`help`（若读 Store 则加入 `storeRootHelpCommands`）并注册到 `commandRegistry`；无需改动 Commander 树构建、分组 Help 路由或根导航，`lore pack --help` 自动列出 `verify`，运行 `bun run cli-reference:generate` 自动同步速查页。

## Risks / Trade-offs

- **输出体积回归风险**：为根、`pack`、`query` 设 **≤ 2 KiB UTF-8 且 ≤ 45 行** 的回归测试上限（通过结构化精简达成，不做运行时截断）。实施时记录同一构建边界下旧/新 Help 的实际 stdout 字节与行数对比，不把字节数冒充 tokenizer 实测 token。
- **`--store-root` 展示与运行时宽容度差异**：运行时仍接受任意命令传入 `--store-root` 以防破坏既有脚本，但叶子 Help 只在真正使用 Store 的 12 个命令上展示它。代价是两者不是 100% 同一布尔条件，缓解方式是用 `storeRootHelpCommands` 集中声明并配单测校验，确保与实际调用 `resolveInvocationStorageRoot` 的命令一致。
- **旧 `general-cli-text-rendering` 未归档 delta 的重叠条款**：[openspec/changes/general-cli-text-rendering/specs/cli-output-presentation/spec.md](../../general-cli-text-rendering/specs/cli-output-presentation/spec.md) 仍要求 Help text 保留完整 capability 树（它尚未同步进 `openspec/specs/`）。同步或归档时需协调顺序：仅替换其中关于 Help text 全量展开的条款，保留普通命令 text/JSON 渲染约定，不留下两套矛盾要求。
