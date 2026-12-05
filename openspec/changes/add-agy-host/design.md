## Context

Motivation and product scope see [proposal.md](./proposal.md) and [product.md](./product.md).

当前代码库在 `origin/main` 已具备清晰的多宿主 Hook 隔离架构：

- `packages/backend/src/modules/sessions/model.ts` 定义 `hostKeySchema` 与 `sessionRefSchema`；
- `packages/cli/src/hook/runner.ts`、`types.ts`、`command.ts` 把 transport、共享服务（`CatalogReader`、`AutoUpdatePoller`、`ShellAssociator`、`ReadHintReader`、`isSubagentCatalogEnabled`）与各宿主原生协议适配（`hosts/*.ts`）完全分离；
- `scripts/skill-guidance/` 单源生成 `skills/lorelum/` 与所有 `plugins/<hostKey>/lorelum/skills/lorelum/`；
- `scripts/release/versions.ts` 独立管理 CLI 与各宿主 Plugin 版本；
- `plugins/scripts/plugin-layout.test.ts` 统一守护宿主目录布局与产品 ID。

### 实机探针证据（Observed，2026-12-04，macOS arm64，`agy 1.5.23`）

在隔离目录 `/tmp/agy-hook-probe` 与隔离 `HOME` 中完成以下实机验证，全部基于真实运行时 JSONL 落盘与命令行输出：

1. **`SessionStart` 会对主会话与子 Agent 分别触发，且原生携带 `rootConversationId`**（未写入 Antigravity 公开文档表格，但在实机 payload 中稳定存在）：
   - 主会话：`conversationId: "a4eb0636-..."`，`rootConversationId: "a4eb0636-..."`（二者相等）。
   - `invoke_subagent` 派发的子 Agent：`conversationId: "04ae7b95-..."`，`rootConversationId: "a4eb0636-..."`（指向顶层主会话 ID）。
   - 返回 `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` 时，主会话与子 Agent 均能直接看到注入内容；返回 `{}` 时静默放行，无报错或多余提示。
2. **`PreToolUse` 的 fail-open 协议约束（极其关键）**：
   - 当 `PreToolUse` 返回 `{}`（缺少 `decision`）时，AGY **直接拒绝工具调用**（`Encountered error in tool execution: tool call denied by pre-tool hook:`）。
   - **当 `PreToolUse` 进程以非零码退出（例如旧版 `lore <= 0.1.0-alpha.7` 返回 `exit 2`，或 `PATH` 中缺失 `lore` 返回 `exit 127`）时，尽管官方 `build-plugins.md` 声称 fail-open，实机 `agy 1.5.24` 实际 fail-closed 拦截命令**（`JSON hook "..." failed: command failed: exit status 2/127`）。
   - 返回 `{"decision":"allow"}`（不带 `overwrite`）时，工具正常执行，且工具结果前**无任何 hook 提示或报错**。
   - 返回 `{"decision":"allow","overwrite":{"CommandLine":"export LORELUM_HOST_KEY='agy'\nexport LORELUM_HOST_SESSION_ID='...'\n..."}}` 时，子进程成功读到两个环境变量，工具结果前仅出现一行原生透明提示：`A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.`。
3. **`invoke_subagent` 实机参数与文档差异**：
   - Antigravity 线上文档写的是 `args.Subagents` 数组，但实机 `agy 1.5.23` 发送的是扁平 `args: { Model, Prompt, Role, TypeName }`。由于已发现更优的 `SessionStart` + `rootConversationId` 路径，v1 不必耦合 `invoke_subagent` 参数结构。
4. **插件分发与严格校验**：
   - `agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/<host>/lorelum` 原生支持克隆仓库并定位子目录。
   - 重复执行 `agy plugin install <target>` 会就地替换既有安装并更新版本号（`Installed to ... (replaced existing installation)`），无需先 `uninstall`。
   - 原生插件必须在根目录放置 `plugin.json` 与 `hooks.json`；包含 `skills/lorelum/`、`assets/lorelum-icon.svg`、`README.md` 及 `scripts/hooks-config.test.ts` 的原型目录通过 `agy plugin validate --strict --json`（退出码 `0`，`findings: []`，`components: { hooks: 1, skills: 1, mcpServers: 0 }`）。
5. **`/swarm` 实机边界（`agy 1.5.23`）**：
   - `/swarm` coordinator 运行在主会话中，正常触发 `SessionStart`（Pack Catalog）、加载 `lorelum` Skill，并触发 `PreToolUse(run_command)` 会话关联。
   - `swarm(action="add", ...)` 派发的 swarm worker 运行在独立对话中，但实机验证确认 `agy 1.5.23` **不会**对 swarm worker 触发插件 Hook（`SessionStart`、`PreInvocation`、`PreToolUse` 均未触发），也不会向其加载用户插件 Skill（`lorelum`）；worker 仍可直接通过 `run_command` 运行 `lore` CLI，或由 coordinator 通过 `brief` / `fork: "coordinator"` 传递上下文。

## Goals / Non-Goals

**Goals:**

- 为 `agy` 提供与 Codex、omp 同级别的一等日常体验：主会话 Pack Catalog + 异步更新提示、`run_command` 会话身份绑定、子 Agent（`invoke_subagent` 等触发 `SessionStart` 的子会话，含嵌套）源头主会话已读候选注入、可选 `agent.subagentPackCatalog`。
- 100% 复用 `packages/cli/src/hook/services/*` 与 `packages/backend` 现有会话/候选模块，不新增私有存储或第二条运行时路径。
- 保证 `PreToolUse` 在任何非改写或故障路径绝对不拒绝用户命令。

**Non-Goals:**

- 不在 v1 通过 `PreInvocation` 轮询私有 `transcript.jsonl` 伪造 compact 恢复。
- 不实现 `omp` 式 `practice-todo` 提醒。
- 不引入本地 MCP server（`mcp_config.json`）或仓库根 AGY marketplace registration。
- 不在未做 Windows 实机验证前对 `win32` 猜测并注入 `run_command` shell 前缀。

## Decisions

### Decision 1: 用 `SessionStart` + `rootConversationId` 替代原假设的 `PreToolUse(invoke_subagent)` 方案

- **选择**：仅在 `hooks.json` 注册 `SessionStart` 与 `PreToolUse`（`matcher: "run_command"`）；在 `SessionStart` 中通过 `rootConversationId` 分流主会话与子 Agent。
- **依据（来自实机探针）**：
  1. 覆盖全部触发 `SessionStart` 的子会话类型（`invoke_subagent`、嵌套子 Agent、自定义 subagent 等），而不局限于单层 `invoke_subagent`（实机验证表明 `/swarm` worker 当前不触发插件 Hook，属于宿主运行时边界，见探针 #5）。
  2. 消除每次派发子 Agent 时在父对话产生的 `Changed: Prompt.` 工具改写噪音，也避免耦合 `invoke_subagent` 文档与实机不一致的 `Prompt` vs `Subagents[]` 参数结构。
  3. 同步解决“子 Agent 也会触发 `SessionStart`”的真实问题：若不通过 `rootConversationId` 识别子会话，每个子 Agent 都会被无条件塞入完整 Pack Catalog；识别后即可直接复用 `agent.subagentPackCatalog`（默认 `false`），与 `omp` 语义完全一致。
  4. **防御性兜底**：当 `rootConversationId` 缺失、为空或等于 `conversationId` 时，按主会话处理（兼容旧版或未传该字段的 Antigravity 表面，不会崩溃）。
- **放弃的替代方案**：在 `PreToolUse(invoke_subagent)` 改写 `Prompt`。它无法抑制子会话自己的 `SessionStart`、无法覆盖嵌套源头继承，还会产生额外 `Prompt` 改写提示与参数形态耦合。

### Decision 2: `PreToolUse` 与畸形输入的 fail-open 响应边界

- **选择**：
  - `SessionStart` 正常无内容或降级时返回 `{}`。
  - `PreToolUse` 正常不改写或降级时必须返回 `{"decision":"allow"}`。
  - 当 stdin 无法解析为 JSON（`payload === undefined`）时，`agyEndpoint.fallback(undefined)` 返回 `{"decision":"allow"}`（而非 `{}`）：实机证明 `PreToolUse` 收到 `{}` 会直接拒绝工具调用，而 `SessionStart` 收到非预期字段或空 `injectSteps` 时 fail-open，因此选择对 `PreToolUse` 最安全的默认降级值。
- **依据**：实机探针 #3 证明 AGY `PreToolUse` 把缺少 `decision` 的 `{}` 视为拒绝。

### Decision 3: `hooks.json` 跨平台 fail-open 兜底命令与 Windows shell 改写保守边界

- **选择**：
  - `plugins/agy/lorelum/hooks.json` 不写 `commandWindows`（AGY schema 无此字段；Unix 走 `sh -c`，Windows 走 `cmd /c`），但不能直接裸写 `"lore hook agy"`——实机证明 `PreToolUse` 在非零退出（旧版 CLI `exit 2` 或缺失二进制 `exit 127`）时会 fail-closed 拦截用户命令。因此采用零外部依赖的跨 shell `||` 兜底：
    - `SessionStart`：`lore hook agy || (command printf '%s\n' '{}' 2>/dev/null || powershell -NoProfile -Command "Write-Output '{}'")`
    - `PreToolUse`：`lore hook agy || (command printf '%s\n' '{"decision":"allow"}' 2>/dev/null || powershell -NoProfile -Command "Write-Output ('{' + [char]34 + 'decision' + [char]34 + ':' + [char]34 + 'allow' + [char]34 + '}')")`
    正常安装新版 `lore` 时 `||` 短路，零额外子进程；缺失或旧版 `lore` 时 Unix 走内置 `command printf`（避免误调用 Windows PATH 上可能存在的 `printf.exe`）、Windows 走 `powershell` 输出合法 JSON 并以 `0` 退出。
  - `PreToolUse(run_command)` 在 `platform === "darwin" || platform === "linux"` 时使用 `syntax: "posix"` 调用共享 `services.associateShell`；在 `platform === "win32"` 时 v1 保守返回 `{"decision":"allow"}`（不改写命令）。
- **放弃的替代方案**：裸写 `lore hook agy` 依赖宿主 fail-open（已被实机探针证伪）；盲猜 Windows `run_command` 默认是 PowerShell 还是 `cmd`（保留平台判定分支，待 Windows 实机验证后单点放开）。

### Decision 4: 子 Agent 注入块预算与 `injectSteps` 组织

- **选择**：
  - 主会话 `SessionStart`：复用 `readCatalogWithUpdateNotice(services, mainSession.success)`，单条 `systemMessage`（Catalog 预算 4000 字符，可选附带更新提示）。
  - 子 Agent `SessionStart`：
    - 默认（`isSubagentCatalogEnabled() === false`）：只调用 `services.readHintContext({ hostKey: "agy", sessionId: rootConversationId })`（上限 1800 字符）；有结果则返回单条 `systemMessage`，无结果或失败返回 `{}`（不读取 Store）。
    - 显式开启（`isSubagentCatalogEnabled() === true`）：复用 `readCatalogWithReadHints` 还是分两条 `systemMessage`？选择**独立预算（Catalog 4000 + 候选 1800，复用 `omp` 契约，分别作为 `injectSteps` 中的 1–2 条 `systemMessage`）**，避免子 Agent 开启 Catalog 后互相挤压预算，同时当候选为空/Backend 不可用时仍保留完整 Catalog。
- **依据**：`injectSteps` 本身是步骤数组，无需把两段独立元数据硬塞进单个 4000 字符字符串；与 `omp` 独立片段预算（Catalog 4000 + 候选 1800）完全对齐。

### Decision 5: `agy` Skill profile 与 `hostKey` / 版本注册

- **选择**：
  - 在 `scripts/skill-guidance/profiles.ts` 新增 `agy` profile，其 `catalog` 与 `readHints` 明确说明：主会话接收 Pack Catalog，子 Agent 默认只接收源头主会话已读候选（`agent.subagentPackCatalog: false`），不因缺少 Catalog 自动跑 `lore pack list --details`，开启 `agent.subagentPackCatalog: true` 仅增加目录元数据（复用 `omp` 的语义口径，去掉 `omp` 专属 `task/eval` 与 `todo` 字段）。
  - `scripts/release/versions.ts` 注册 `agy: { manifestPath: "plugins/agy/lorelum/plugin.json" }`（与 `codex` 同构，无 marketplace mirror），选项为 `--agy`。

---

## Code-Level Architecture

### 现状与目标调用链

- **现状（以 Codex/omp 为参照）**： `packages/cli/src/main.ts` → `parseHookInvocation` (`packages/cli/src/hook/command.ts`) → `createHookEndpoint(host, ...)` → `runHook(endpoint, io)` (`packages/cli/src/hook/runner.ts`) → `hosts/<host>.ts` → 共享服务 (`services/catalog.ts`、`services/shell-association.ts`、`services/read-hints.ts`) → `@lorelum/backend/client` (`sessionRefSchema`、`createOptionalPracticeHints`) / `@lorelum/engine` (`createListService`)。
- **目标（新增 `agy` 后，复用全部共享链路）**：
  1. `SessionStart`（主会话）：AGY → `sh -c "lore hook agy"` → `parseHookInvocation(["hook", "agy"])` → `createHookEndpoint("agy")` → `runHook` → `createAgyEndpoint.handle` → 判定 `isSubagent === false` → `readCatalogWithUpdateNotice(services, mainSession.success)` → stdout `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`。失败时 `runHook` catch → `stderr` 写 `lore hook agy degraded: ...` → `agyEndpoint.fallback(payload)` 输出 `{}` → exit `0`。
  2. `SessionStart`（子 Agent）：AGY（携带 `conversationId` 与 `rootConversationId !== conversationId`）→ `createAgyEndpoint.handle` → 判定 `isSubagent === true` → 校验 `rootSession = sessionRefSchema.safeParse({ hostKey: "agy", sessionId: rootConversationId })` → 并行/顺序检查 `isSubagentCatalogEnabled()` 与 `readHintContext(rootSession.data)`（候选读取单独 try/catch 保持可选失败语义）→ 按结果组装 0–2 条 `systemMessage`（为空则输出 `{}`）。
  3. `PreToolUse`（`run_command`）：AGY → `createAgyEndpoint.handle` → 校验 `toolCall.name === "run_command"`、`typeof args.CommandLine === "string"`、`sessionRefSchema`、`platform === "darwin" || platform === "linux"` → `services.associateShell({ session, command: args.CommandLine, syntax: "posix" })` → 命中返回 `{"decision":"allow","overwrite":{"CommandLine": rewritten}}`，未命中或配置无效返回 `{"decision":"allow"}`。失败时 `agyEndpoint.fallback(payload)` 输出 `{"decision":"allow"}` → exit `0`。
  4. `lore get` 读取上报：子进程继承 `LORELUM_HOST_KEY=agy` 与 `LORELUM_HOST_SESSION_ID=<conversationId>` → `packages/cli/src/get/get-command.ts`（完全复用，不改动）→ Backend `hostKeySchema` 校验 `"agy"` 通过 → 写入 `~/.lorelum/sessions/agy/<conversationId>/practice-reads.jsonl`。

### 拟议模块与关键接口

| 文件 | 变更类型 | 职责与不负责的内容 |
| --- | --- | --- |
| `packages/backend/src/modules/sessions/model.ts` | 修改 | `hostKeySchema` 增加 `"agy"`；不改会话路径或候选存储格式。 |
| `packages/cli/src/hook/types.ts` | 修改 | `HookHost` 联合类型增加 `"agy"`。 |
| `packages/cli/src/hook/command.ts` | 修改 | `endpointFactories` 注册 `agy: createAgyEndpoint`，`hookStartEvents` 注册 `agy: "SessionStart"`；保持依赖组装唯一归属此文件。 |
| `packages/cli/src/hook/hosts/agy.ts` | 新增 | 唯一拥有 AGY camelCase payload 校验、主/子会话分流、AGY envelope 渲染与 AGY fail-open fallback 规则；不直接读文件系统或 config。 |
| `packages/cli/src/hook/hosts/agy.test.ts` | 新增 | 覆盖主会话 Catalog/更新提示、子会话默认仅候选 / 开启 `subagentPackCatalog` / 无候选 `{}` / Backend 失败保留 Catalog、`PreToolUse` 改写 / 透传 / `win32` 保守放行 / 畸形 JSON 返回 `{"decision":"allow"}`。 |
| `packages/cli/integration/scenarios/hook-agy.ts` & `process.integration.ts` | 新增/修改 | 真实进程级验证 `lore hook agy` stdin/stdout/stderr 与退出码。 |
| `plugins/agy/lorelum/*` | 新增 | `plugin.json`、`hooks.json`、`README.md`、`assets/lorelum-icon.svg`、`scripts/hooks-config.test.ts`、生成的 `skills/lorelum/`。 |
| `scripts/skill-guidance/profiles.ts` | 新增 profile | 定义 `agy` 的 `description`、`catalog`、`readHints`；由 `bun run skills:generate` 与 `skills:check` 驱动生成和漂移检测。 |
| `scripts/release/versions.ts` & `versions.test.ts` | 修改 | 增加 `agy` artifact 定义与 `--agy` CLI 选项。 |
| `plugins/scripts/plugin-layout.test.ts` | 修改 | 校验 `plugins/agy/lorelum/plugin.json` 的产品 ID `lorelum`、`hooks.json` 位于根目录、无跨宿主 marketplace 条目。 |

`packages/cli/src/hook/hosts/agy.ts` 最小导出签名与组装方式：

```ts
export function createAgyEndpoint(
  services: CatalogReader & { readonly autoUpdate: AutoUpdatePoller } & ShellAssociator &
    ReadHintReader & { readonly isSubagentCatalogEnabled: () => Promise<boolean> },
  platform: NodeJS.Platform,
  log?: Logger,
): HookEndpoint;
```

### 共同约束与变化边界

- **必须跨宿主一致的规则（由共享服务拥有）**：Pack Catalog 4000 字符渲染、已读候选 1800 字符渲染、`agent.shellSessionInjection` 策略、`agent.subagentPackCatalog` 开关语义、异步更新提示节流、Backend 会话文件布局与 `lore get` 上报契约。
- **属于 `agy` 独立变化的边界（由 `hosts/agy.ts` 与 `plugins/agy/lorelum/` 拥有）**：camelCase payload 字段名（`hookEventName` / `conversationId` / `rootConversationId` / `toolCall.args.CommandLine`）、`injectSteps.systemMessage` 与 `decision: "allow" + overwrite` 输出结构、`PreToolUse` 必须返回 `{"decision":"allow"}` 而非 `{}` 的降级语义、根目录 `hooks.json` 布局与 `agy plugin install` 目录直装。

### 维护演练

1. **场景 A：未来 Antigravity 在 `hooks.json` 新增 `PostCompact` 或 `SessionStart.source === "compact"`**
   - 仅需在 `packages/cli/src/hook/hosts/agy.ts` 为该事件分支调用既有 `readCatalogWithReadHints(services, mainSession.data)`（或两条独立 `injectSteps`），并在 `plugins/agy/lorelum/hooks.json`（若为新事件名）追加条目、更新 `agent-setup` 对比表与测试；共享服务、Backend 与其他宿主零改动。
2. **场景 B：调整 `agent.subagentPackCatalog` 或 `agent.shellSessionInjection` 配置解析规则**
   - 规则唯一归属 `packages/cli/src/hook/agent-settings.ts` 与 `services/shell-association.ts`，`omp` 与 `agy` 自动同步生效，无需在 `hosts/agy.ts` 重复修改。
3. **场景 C：本地 `~/.lorelum/config.yaml` 损坏或 Backend 未启动**
   - `SessionStart`（子 Agent）读取 `isSubagentCatalogEnabled()` 或 `readHintContext()` 失败时互不连坐、不抛断会话；`PreToolUse` 读取配置失败走 `fallback` 返回 `{"decision":"allow"}` 放行原命令。

## Risks / Trade-offs

- **`rootConversationId` 尚未写入 Antigravity 公开文档表格** → 已在 `agy 1.5.23` 实机验证其存在且准确区分主/子会话；代码对缺失该字段采取安全降级（按主会话处理），并在实机验收记录中锁定已验证宿主版本。若未来 Antigravity 变更字段名，可在 `hosts/agy.ts` 单点适配。
- **`PreToolUse` 改写 `CommandLine` 会在工具结果前附加一行宿主原生提示** → 默认 `agent.shellSessionInjection: lore-only` 将其严格限制在包含 `lore` 的命令上，日常构建/测试命令完全静默；在用户指南（`agy.mdx` / `agy.zh.mdx`）明确说明该提示原因，避免用户误判。
- **无第三方 marketplace 自动更新检查** → 用户通过重复运行 `agy plugin install <url>` 就地更新（已实测验证）；同时在 `plugin.json` 一次补全 Partner Marketplace 字段，为后续上架官方目录留好零改造路径。
- **Windows `run_command` 暂不做 shell 改写** → 避免盲猜 PowerShell/CMD 语法破坏用户命令；在 `agy.mdx` / `agy.zh.mdx` 诚实标明 macOS 优先验收与 Windows 边界。

## Deferred Work & Revisit Triggers

| 延后项 | 延后原因 | 重新开启门槛 |
| --- | --- | --- |
| compact 后自动刷新 Main 已读候选 | AGY `hooks.json` 尚未暴露 compact 事件 | Antigravity 在 `hooks.json` 公开 `PostCompact` 或 `SessionStart` compact 标记 |
| Windows `run_command` 会话身份注入 | 尚未在真实 Windows Antigravity 环境验证其执行 shell 类型 | 在真实 Windows 主机上验证 `run_command` 实际 shell 并完成回归 |
| Google Partner Marketplace 提审上架 | 依赖外部审核流程，非代码阻塞项 | v1 合入并经真实主干 URL 端到端安装验收后提交 partner intake form |
| `omp` 式 Practice todo 提醒 | AGY 无进程内扩展运行时与非持久化 `context` 注入通道 | Antigravity 提供不落盘的请求级临时上下文注入机制 |
