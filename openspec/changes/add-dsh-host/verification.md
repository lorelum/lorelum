# 验证记录

记录时间：2026-12-23。环境：Windows，DeepSeek Harness 桌面版 `0.3.0-rc.4`（Electron 44.11.5、Node 24.22.3、内置 pnpm 11.28.5），worktree `feat/issue-373-dsh-host`（基于 `e96a9abe`），`bun run build:cli` 生成的 `dist/release/win32-x64/lore.exe`。

## dsh 本机配置对插件的影响

| 配置事实 | 对插件的影响 | 结论 |
| --- | --- | --- |
| `desktop` profile 由 Electron 独占；普通 `dsh` 拒绝管理 | 开发验收不能用 `--dump-config` 检查桌面组合；桌面自带 `dsh.cmd` 只允许 `plugin` 子命令，且要求桌面已退出 | 开发用独立 profile（`lorelum-dev`，headless 模板）；桌面安装走 Plugins 页面 |
| 桌面 profile `pnpm-workspace.yaml`：`nodeLinker: hoisted`、`autoInstallPeers: false` | 插件不能依赖自动安装的 peer | 插件零依赖、只用 `inject`/`ctx.get()`，不受影响 |
| 自定义模型路由的 key 存在 dsh 凭据库（`.credentials.yaml` 的 `refs`） | headless 模板禁用凭据库，CLI profile 默认拿不到该 key；环境变量 `DEEPSEEK_API_KEY` 对默认 DeepSeek 路由返回 401 | 只影响开发验收：在 `lorelum-dev` 的 `cordis.patch.yml` 里 `credentials: disabled: false` 并复制桌面的模型行后可用；插件本身与模型配置无关 |
| 新会话默认权限 `workspace-write`（Windows 下 pwsh 沙箱） | shell 工具中启动 `lore.cmd` 被拒：`Access to the path '\\.\pipe\LOCAL\dotnet_…' is denied` | 按仓库运行环境边界不做沙箱专用路径；文档说明用 `/permission` 放宽。插件在宿主进程内调用 CLI，Catalog 与 Skill 不受影响 |
| `dsh` 不在用户 PATH；全局 `lore` 为已发布 `0.1.0-alpha.8`（无 `lore hook dsh`） | 桌面版启动时继承的 `lore` 不支持新 bridge | 需发布含本改动的 CLI 后桌面版才能取得 Catalog；未改用户 PATH |
| `~/.agents/skills/lorelum` 不存在；无 `$DSH_HOME/cordis.patch.yml` | 不会出现便携 Skill 覆盖插件 Skill，也无全局 patch 干扰 | 无影响 |

## 实测结果（`lorelum-dev` profile，`dsh --profile lorelum-dev --json`）

1. `dsh.cmd plugin --profile lorelum-dev add <checkout>\plugins\dsh\lorelum`：使用内置 pnpm 安装成功，依赖记为 `link:`，bundle `lorelum` 追加到 `dsh.profile.bundles`；`--dump-config` 显示 `# == lorelum` 层与 `{ id: lorelum, name: lorelum }`。`engines.dsh: ">=0.3.0-rc.4 <0.4.0"` 被接受。
2. 主会话：模型确认上下文含 “Lorelum Installed Pack Catalog”（前两个 Pack 为 `agentic-coding`、`backend-engineering`），`lorelum` Skill 可用。CLI 日志 `hook.dsh hook.completed event=catalog`，耗时 32–49 ms。
3. pwsh 工具 `echo "$env:DSH_SHELL|$env:DSH_SESSION_ID"` 输出 `1|session-<uuid>`，与 `--json` 的 `sessionId` 一致；CLI 会话日志写入 `~/.lorelum/logs/sessions/dsh/session-<uuid>.jsonl`。
4. `danger-full-access` 下 `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` 退出码 0；Backend 运行时读取被记录。
5. 新建 `subagent`（spawn）与 `subagent_fork`（fork）子 Agent：
   - 默认（`agent.subagentPackCatalog: false`）：两者上下文均不含 Catalog，均含 “Lorelum Practice candidates read in this conversation” 并列出主会话读取的 `product-first-spec.planning.decide-spec-and-product-plan-gate`；插件以 `ctx.subagents.rootOf()` 的根会话 ID 请求 `read-hints`。
   - 开启 `agent.subagentPackCatalog: true`：两者上下文同时包含 Catalog 与已读候选（测后已恢复原 `~/.lorelum/config.yaml`）。
6. Backend 未运行时，子 Agent 的 `read-hints` 以 `hook.degraded`（Backend not running）降级，会话正常完成。
7. 进程内自动压缩恢复（`--patch compact.patch.yml`，`thresholdRatio: 0.05`）：同一 headless 任务中先执行 `lore get` 再触发自动压缩，CLI 会话日志记录了压缩后新的 `hook.dsh read-hints` 调用，模型确认压缩后上下文包含 “Lorelum Practice candidates read in this conversation” 且首条为 `product-first-spec.planning.decide-spec-and-product-plan-gate`。
8. 单独 headless 任务执行 `/compact` 后再恢复会话：上下文有 Catalog，没有已读候选（新进程首次 assembly 按会话开始处理）。
9. CLI 缺失降级（从 `PATH` 移除 `lore`）：会话正常结束（exit 0），无 Catalog，内嵌 `lorelum` Skill 仍可用，`DSH_SESSION_ID` 正常导出；确认 `dsh headless` stderr 不输出 `ctx.logger.warn`，已同步修正文档排障指引。
10. Git 子目录 spec 安装与卸载（独立 `lorelum-git` profile，本地 Git 快照 `git+file:///...#<commit>&path:/plugins/dsh/lorelum`）：
    - 实测发现 Windows 上 `dsh.cmd` 会让 `cmd.exe` 按 `&` 截断参数，PowerShell 中需两层引号 `'"<spec>"'`；已同步修正中英文安装文档与 `product.md`。
    - 零构建审批、1.5s 完成安装；新会话注入 Catalog，`skill` 工具正常加载 `lorelum` Skill 且 `Base directory` 指向安装目录下的 `skills/lorelum/`。
    - `dsh plugin --profile lorelum-git remove lorelum` 干净移除依赖、`node_modules/lorelum` 与 `--dump-config` 中的 `# == lorelum` 层，CLI/Pack/Backend 数据保持完整。
11. Windows 可信 `PATH` 与工作区防劫持回归（2026-12-24，CR 修复后）：在工作区放置同名诱饵 `lore.cmd`，同时 `PATH` 前置仅含 `lore.exe` 的构建目录 `dist/release/win32-x64`（无 `lore.cmd`），运行 `dsh --profile lorelum-dev --json`：`exit=0`、诱饵未执行（`hijacked=False`），模型确认收到真实 Installed Pack Catalog。

## 仓库内检查

- `bun test plugins/dsh packages/cli/src/hook packages/cli/src/runtime plugins/scripts scripts/release/versions.test.ts scripts/skill-guidance`：562 pass，6 fail。6 个失败在未改动的 `main`（`git stash -u` 后）同样失败：omp “Windows default Bash commands …” 依赖 POSIX shell；release 的两条 lockfile 用例与 skill-guidance 的两条读写用例在本 Windows checkout 失败；“generated-guidance drift” 仅因 `core.autocrlf=true` 的 CRLF 工作副本，`bun run skills:generate` 后 `skills:check` 通过。
- `bun run typecheck` 通过；`oxlint` 0 warning；改动文件 `oxfmt --check` 通过；`openspec validate add-dsh-host --strict` 通过；`bun run release:version check` 通过。

## macOS 验证记录（2026-12-24）

环境：macOS 15.7.1（arm64），已安装 DeepSeek Harness 桌面版 `0.3.0-rc.5`（`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，内置 pnpm 11.28.5），Bun 1.4.2，`bun run build:cli` 生成的 `dist/release/darwin-arm64/lore`。

1. 独立临时 `DSH_HOME` 下 `dsh --profile lorelum-dev --from-default-profile headless --dump-default-config`、`dsh plugin --profile lorelum-dev add "$PWD/plugins/dsh/lorelum"` 与 `remove lorelum`：零构建审批 213ms 安装成功，`engines.dsh: ">=0.3.0-rc.4 <0.4.0"` 在 `0.3.0-rc.5` 下被接受，`--dump-config` 含 `# == lorelum` / `- id: lorelum` / `name: lorelum`，卸载后干净移除。
2. 编译产物进程集成场景 `verifyDshHookScenario`（隔离临时 `HOME`）通过。
3. POSIX 可信 `PATH` 防劫持回归：在临时工作区放置可执行诱饵 `./lore` 并传 `PATH=":.:$PWD/dist/release/darwin-arm64"`，调用 `createBridgeExecutor()` 执行 `catalog`：`hijacked=false`，返回真实 Installed Pack Catalog。
4. macOS `workspace-write` Seatbelt 沙箱实测：使用与上游 `dsh-sandbox-local` `seatbeltProfileArgs` 相同的 `sandbox-exec` 策略运行 `lore pack list`、`lore get` 与（外部 Backend 运行时的）`lore query`，均以退出码 0 完成（stderr 输出一条非致命的日志写入 `EPERM` 提示）。
5. 仓库内检查（macOS）：`bun test plugins/dsh plugins/scripts packages/cli/src/hook packages/cli/src/runtime packages/backend/src/modules/sessions packages/config/src/sessions scripts/release/versions.test.ts scripts/skill-guidance` 全绿；`bun run lint` 0 error（`plugins/dsh` 0 warning）；`bun run fmt:check`、`bun run typecheck`、`bun run release:version check`、`openspec validate add-dsh-host --strict` 均通过。

## 未验证

- 桌面版 `desktop` profile 中的真实安装（Plugins 页面 UI 操作）与 UI 会话：桌面继承的全局 CLI 尚不支持 `lore hook dsh`。
- macOS / Linux 完整模型会话（含主/子 Agent 与进程内自动压缩端到端 LLM 轮次，当前以 macOS 宿主源码核对、独立插件安装/卸载与真实时序单元测试覆盖）。
