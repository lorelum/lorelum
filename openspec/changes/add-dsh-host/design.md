## Context

本设计基于本机安装的 DeepSeek Harness 桌面版 `0.3.0-rc.4`（Electron 44.11.5、Node 24.22.3、内置 pnpm 11.28.5）随包发布的源码与文档（`resources/app.asar/dsh/node_modules/@deepseek-ai/*`，其中 `dsh/docs/**` 为官方文档）。下文“证据”指这些包内的路径；尚未在运行中的宿主验证的结论单列在“待实测事项”。

现有 Lorelum 宿主分两类：原生 JSON Hook（Claude Code、Codex、Cursor、WorkBuddy、ZCode、agy）和进程内 extension（omp，经 `lore hook omp` bridge 调用 CLI）。dsh 没有 JSON Hook 宿主协议，插件是运行在宿主 Node 进程内的 Cordis 插件，形态最接近 omp。

## Goals / Non-Goals

**Goals：** 在 dsh 桌面版、`dsh web`、`dsh headless` 中提供 Skill、主会话 Catalog、成功读取会话关联、子 Agent 源头主会话候选和主会话 compact 恢复；保持 CLI-first，复用现有 Catalog/候选 renderer 与 omp bridge 协议。

**Non-Goals：** 改写 shell 命令；依赖上游实验性 `dsh-hooks-codex` / `dsh-hooks-claude-code`（本 build 未附带，且只能读进程级单个 `hooks.json`）；npm 发布；为 dsh 沙箱定制 Lorelum 连接路径；`PTC` 工具模式下的工具结果追加提示。

## 上游观察证据

| 主题 | 观察 | 证据 |
| --- | --- | --- |
| 插件包形态 | npm 包，`package.json.dsh.bundle.patch` 指向 Cordis patch YAML，patch 用 `insert` 插入引用本包模块的条目；`engines.dsh` 在安装与启动时检查；与宿主共享的 dsh 包只能作 peer | `dsh/docs/user/develop/basic/publish.md`；`dsh-experimental-badge-skill-bundle/{package.json,cordis.patch.yml}`；`dsh-plugin-manager/README.md` |
| 安装 spec | 接受 npm 名、绝对本地路径/`.tgz`、Git（`github:`、`git+…`，支持 `#<ref>&path:<subdir>`）、HTTP tarball；相对路径拒绝；依赖写入 profile `package.json`，bundle 追加到 `dsh.profile.bundles` | `dsh-plugin-manager/src/types/install-spec.ts`（`parseInstallSpec`、`pinnedGitOrigin`） |
| 桌面 profile | `~/.dsh/profiles/desktop` 由 Electron 独占；普通 `dsh` 拒绝管理，但桌面自带 `resources/runtime/cli/bin/dsh.cmd` 以 `manageDesktopProfile: true` 允许 `plugin` 子命令；Plugins 页面使用同一 plugin-manager 与内置 pnpm | `dsh/src/args.ts`、`dsh/src/plugin.ts`、`dsh-desktop-host/lib/cli.js`、`dsh-desktop-host/lib/index.js` |
| Skill 注册 | `ctx.skills.registerProvider(() => ({ name, list, get }))` 在 `apply` 中同步注册；候选含 `resourceBase: { kind: 'directory', path }`；`dsh-tool-skill` 向模型暴露目录并按需加载 | `dsh/docs/subsystems/skills.md`；`dsh-skill-badge/src/index.ts` |
| Skill 冲突 | 文件系统 provider（含 `~/.agents/skills`）挂在 preset 作用域层，比 host 层的插件 provider 更近，同名时便携版胜出 | `dsh/docs/subsystems/skills.md`；`dsh-skill-filesystem/src/index.ts` |
| 上下文注入 | `ctx.systemPrompt.context({ name, order, text })` 作为持久 user 角色快照，内容不变不重复记录，compact 移除后重新记录；`text` 回调同步、每次 assemble 调用、必须无副作用 | `dsh/docs/subsystems/system-prompt.md`；`dsh/docs/cookbook/contributing-system-messages.md` |
| 会话事件 | `agent/created` 为 serial 事件（被 await，先于排队输入），payload 含 `source: startup/resume/clear/compact`；session header 含 `id`、`parentSession`、`origin: subagent/side/rewind`、`delegationDepth` | `dsh/docs/subsystems/core.md`；`dsh-session/src/types.ts` |
| 子 Agent | `ctx.subagents` 的 spawn 与 fork 后端各自创建新会话（新 UUID）并设置 `parentSession`；host 层注册的 system prompt 贡献对子 Agent 同样生效 | `dsh/docs/subsystems/subagent.md`；`dsh-subagent` manager |
| shell 参数 | `tools/pre-execute` 只能 allow/deny/cancel/ask，明确禁止改写参数 | `dsh/docs/subsystems/tools.md`；`dsh/docs/tool-execution-pipeline.md` |
| shell 环境 | 每次 shell 调用都注入 `DSH_SESSION_ID`（`execution.agent.session.header.id`）、`DSH_SHELL=1` 等；插件只能经 `ctx.shellEnv.register` 增加 `DSH_` 前缀变量 | `dsh-shell-env/src/index.ts`；`dsh/docs/subsystems/shell.md` |
| Windows shell | win32 禁用 `bash` 工具、启用 `pwsh` 工具（PowerShell 7 优先，回退 5.1）；默认新会话权限 `workspace-write` 时经 `dsh-pwsh-sandbox` 执行 | `dsh-base/cordis.patch.yml`；`dsh-pwsh-local/src/index.ts`；本机会话日志 `permission/preset` |
| 进程与 PATH | 桌面宿主以 `ELECTRON_RUN_AS_NODE=1` 运行插件进程；Windows 直接继承 GUI 环境 PATH，不读取登录 shell | Electron `lib/main.js`（`readDesktopLoginShellEnvironment`） |
| 会话 ID 字面 | 会话日志 header `id` 形如 `session-<uuid>`，满足 Backend `sessionIdSchema`（≤120 字节、单一路径段） | 本机 `~/.dsh/sessions/**/session.v4.jsonl.zstd` |

## Decisions

### 1. 原生 Cordis 插件，而不是 Hook 兼容桥

插件直接使用 `ctx.skills`、`ctx.systemPrompt` 与 `agent/created`。Codex hooks 兼容桥不在当前 build，且即使可装也无法改写参数、无法区分子 Agent 来源，换来的只是另一层上游实验依赖。

### 2. 会话关联由 CLI 读取 `DSH_SESSION_ID`

dsh 禁止改写工具参数，插件也只能注入 `DSH_` 前缀变量，所以 omp/Claude 式命令前缀不可行。dsh 已在每次 shell 调用中提供实际会话 ID，因此在 `packages/cli/src/runtime/session-ref.ts` 的 `sessionRefFromEnvironment` 增加一条后备：无有效显式 Lorelum 身份、且 `DSH_SHELL === "1"` 与 `DSH_SESSION_ID` 通过 `isValidSessionId` 时返回 `{ hostKey: "dsh", sessionId }`。所有使用该函数的路径（读取报告、更新提醒资格等）获得一致身份；`practice-hints/backend.ts` 与 `main.ts` 中重复的环境解析改为调用同一函数，避免两套规则。

替代方案：插件经 `ctx.shellEnv` 注入 `DSH_LORELUM_HOST_KEY`，CLI 读取它。它只是把一个宿主已提供的事实再声明一遍，且没装插件时关联失效，不采用。`DSH_SHELL` 条件用来避免在非 dsh 进程里仅凭一个泄漏变量推导身份。

结果是 dsh 中所有 shell 命令都带身份（等同 `all-shell`），子 Agent 的读取自然落在子会话；`agent.shellSessionInjection` 对 dsh 无意义，文档说明即可，不加分支。

### 3. `lore hook dsh` 复用 omp bridge 协议

dsh 插件需要的正是 omp bridge 已有的 `catalog`（main/sub、`sessionId`、`checkUpdates`）与 `read-hints`。实现把两者的请求校验与响应组装抽到 `hosts/extension-bridge.ts`，omp 与 dsh 端点共同使用；dsh 端点不接受 `shell` 与 reminder 事件。这样不新增协议，也不复制 renderer。omp 插件对旧 CLI 的回退分支只为 omp 服务，dsh 不继承：dsh 插件随同版本 CLI 首发，不存在旧 bridge。

### 4. 上下文用 `systemPrompt.context`，在 `system-prompt/assemble` 中懒加载

Catalog 来自 Pack 元数据，不应提升到 system 角色（omp 也刻意使用 user 消息），因此选 `context`（user 角色持久快照）而不是 `section`。`text` 回调是同步的，所以 CLI 调用放在宿主会等待的 `system-prompt/assemble` waterfall 中，做法与官方 `dsh-working-directory-context` 在同一 waterfall 里 `await ensure()` 相同，也与 omp 在 `context` 回调中懒加载对应。`agent/created` 只有 startup/resume 两种实际来源（agent-loop 不为 compaction 发出它），而第一次 assembly 天然覆盖这两种情况，因此不监听它。

- 每个会话第一次 assembly：主会话请求 main Catalog（带 `sessionId`、`checkUpdates: true`）；`updateNotice` 拼在同一快照前，后续刷新时去掉。
- 主会话 `compaction/end`（无 error）后的下一次 assembly 或同一步 `agent/request`（覆盖 `agent/pre-step` 自动压缩与 `agent/request-error` 溢出重试压缩，在宿主同步 `systemPrompt.refreshContext()` 之前完成刷新）：并行请求 Catalog 与本会话 `read-hints`；刷新失败时保留已有 Catalog。子 Agent 的快照由 dsh 原样恢复，不刷新。
- 子 Agent（`header.origin === 'subagent'`）：用 `ctx.get('subagents')?.rootOf(agent)` 取子 Agent 树的根作为源头主会话（与官方 `dsh-agent-team` 判断树根的方式相同），请求其 `read-hints` 与 sub Catalog；取不到根时只请求 sub Catalog。
- 状态按会话 ID 缓存，`agent/disposed` 时删除；compaction 与 disposal 通过 generation 检查丢弃晚到结果，并发加载状态（promise/controller/waiters）挂在单次 in-flight 对象上以避免跨代取消串扰与取消后立即重试命中旧中止请求。CLI 调用期限 10 秒（与 omp 一致），所有异常在插件内收敛为“无上下文 + 一次诊断”（Catalog 与 read-hints 各自独立诊断）。

### 5. 子进程启动

插件进程的 `process.execPath` 是 Electron 可执行文件，不能当作 Node 使用，也不需要。所有平台均仅从 `PATH` 中的绝对路径目录解析可执行文件（拒绝空段与相对目录，避免不受信任工作区里的同名文件在宿主进程中劫持执行）：Windows 优先直接执行解析出的 `lore.exe`，仅在只有 `lore.cmd` 时经 `cmd.exe /d /s /c` 加引号执行；POSIX（macOS / Linux）直接执行解析出的绝对路径 `lore`（校验普通文件且具 `X_OK` 权限，支持符号链接）。请求 JSON 只经 stdin，argv 固定，超时或取消时 Windows 用 `taskkill /T` 结束整棵进程树，stdout 有字节上限、stderr 保留头部有界字节并在脱敏后取首行。PATH 继承宿主环境（macOS 桌面版启动时通过登录交互 shell `-ilc` 读取用户 PATH）；安装 CLI 后未重启桌面版导致找不到命令，属于产品文档中的恢复路径。

### 6. Skill 随包生成并经 provider 注册

`scripts/skill-guidance/profiles.ts` 增加 `dsh` profile（描述沿用注入 Catalog 的宿主文案，Catalog 规则用 `subagentManagedCatalog`），`bun run skills:generate` 生成 `plugins/dsh/lorelum/skills/lorelum/`。插件 provider 的 `list()` 返回一个候选，`get()` 读取包内 `SKILL.md`，`resourceBase` 指向该目录，使 `references/semantic-query-recovery.md` 可按相对链接解析。与 `~/.agents/skills/lorelum` 同名时 dsh 让便携版胜出；两份内容同源，不做检测或改名。

### 7. 包形态与源语言

`plugins/dsh/lorelum/` 同时是 bundle 与插件：`package.json` 含 `name: "lorelum"`、`type: "module"`、`main: "lib/index.js"`、`engines.dsh: ">=0.3.0-rc.4 <0.4.0"`、`dsh.manifestVersion: 1`、`dsh.bundle.patch: "./cordis.patch.yml"`；patch 插入 `{ id: lorelum, name: lorelum }`。插件只通过 `inject` 拿宿主服务，不 import 任何 dsh 包，因此没有 dependencies/peerDependencies，Git 子目录安装无需 build。

源码直接写带 JSDoc 的 ESM JavaScript（`lib/*.js`），测试用 `bun:test` 放在同目录。Node 不对 `node_modules` 中的 `.ts` 做类型剥离，而提交编译产物需要额外的生成/一致性检查；直接写 JS 是最短路径。与其他宿主插件目录一样，插件源码不纳入 `bun run typecheck` 的 workspace 配置，由单元测试与真实宿主验收覆盖。同包 bundle+插件已在 `dsh plugin --profile <name> add <绝对路径>` 实测通过。

### 8. 分发与版本

公开 spec 为 `github:lorelum/lorelum#main&path:/plugins/dsh/lorelum`，与 agy 从 `main` 子目录安装的做法一致；pnpm 会把解析出的 commit 记录在 profile 中，dsh 插件管理据此提供更新。`scripts/release/versions.ts` 注册 `dsh` artifact（`--dsh`，manifest 为 `plugins/dsh/lorelum/package.json`，无 marketplace mirror）。npm 发布与 release workflow 变更不在范围内。

## Risks / Trade-offs

- **dsh 处于预览期** → `engines.dsh` 只声明 `<0.4.0`；`system-prompt/assemble`、`systemPrompt.context`、`DSH_SESSION_ID` 若在后续版本改名，插件按非阻塞路径失去功能，不影响宿主。
- **默认 `workspace-write` 沙箱阻止 pwsh 启动 `lore.cmd`**（实测：`Access to the path '\\.\pipe\LOCAL\dotnet_…' is denied`）→ 这是宿主正常权限模型，按仓库运行环境边界不为沙箱设计专用路径；指南说明用 dsh 的 `/permission` 或权限预设为会话放行。插件自身在宿主进程内调用 CLI，不受 shell 沙箱影响，Catalog 与 Skill 照常工作。
- **首次 assembly 可能被挂起的 CLI 拖住最多 10 秒** → 只在 CLI 异常时发生；正常 Catalog 读取远低于该期限。
- **便携 Skill 覆盖插件 Skill** → 内容同源，接受。
- **`DSH_SESSION_ID` 后备对未装插件的 dsh 用户同样生效** → 只增加成功读取的会话记录，无用户可见副作用，视为收益。

## 待实测事项（实施第一步，结论写入验证记录）

1. 本地绝对路径与 Git 子目录 spec 在桌面 Plugins 页面、桌面自带 `dsh.cmd` 与 `dsh plugin --profile headless` 中的安装、启用与是否需要重启；同包 bundle+插件是否被接受；`engines.dsh` 对预发布版本范围的判定。
2. 插件所见 `session.header.id` 与 shell 中 `DSH_SESSION_ID` 是否同一字符串（含 `session-` 前缀）。
3. `agent/created` 中异步预取后，首个 step 的 `systemPrompt.context` 回调能否读到缓存；`text` 返回空字符串时是否不记录快照。
4. 子 Agent 会话的 `parentSession` 读取方式（`ctx.sessions` 接口）与 spawn/fork 两种后端的一致性。
5. 默认 `workspace-write` 与 `danger-full-access` 下 pwsh 工具执行 `lore get` 能否连上 Backend 并写入读取记录。
6. 桌面版从 GUI 启动时 `spawn('lore', …, { shell: true })` 的解析结果。
