# DeepSeek Harness（dsh）的 Lorelum 插件使用方案

本文件定义 `add-dsh-host` 的用户路径、默认行为、失败恢复与边界。能力契约见 [agent-integration spec](./specs/agent-integration/spec.md) 与 [plugin-distribution spec](./specs/plugin-distribution/spec.md)，技术选择与上游证据见 [design.md](./design.md)。

## 用户要得到什么

用户已经安装 DeepSeek Harness（桌面版，或通过 `dsh web` / `dsh headless` 使用 CLI），已经安装支持 `lore hook dsh` 的 Lorelum CLI，以及需要使用的 Knowledge Pack。

把 Lorelum 插件加到某个 dsh profile 后，该 profile 的新会话自动得到三样东西，用户不用手工复制文件，也不用改 dsh 配置：

- 内嵌的 `lorelum` Skill（随插件包注册，模型可以通过 dsh 的 `skill` 工具加载）；
- 主会话开始时的一份有界 Installed Pack Catalog，只列 Pack 名称和描述，帮助 Agent 判断何时检索；
- Agent 在 shell 工具里成功执行 `lore get` 后，读取记录自动关联到当前 dsh 会话，子 Agent 和压缩后的主会话能拿到这些已读 Practice 的提示。

插件不安装或升级 CLI、Pack、模型或 Backend，不改 dsh 的权限、沙箱或账户设置，不提供本地 MCP。

## 安装、更新与移除

dsh 的插件按 profile 安装，各 profile 互不共享插件：桌面版使用 `desktop` profile，`dsh web` 和 `dsh headless` 各有自己的 profile。用户在实际使用的 profile 里各装一次。

### 桌面版（主要路径）

在 DeepSeek Harness 桌面版的 **Plugins → Add plugin** 中输入：

```text
github:lorelum/lorelum#main&path:/plugins/dsh/lorelum
```

桌面版会显示插件名称、版本与兼容范围，确认安装后按提示重新加载或重启。之后新建会话即可生效。

桌面版也自带 CLI（默认不在 PATH）：macOS 位于 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，Windows 位于 `<安装目录>\resources\runtime\cli\bin\dsh.cmd`。在完全退出桌面版后，可以用它完成同样的安装：

```sh
# macOS
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"
```

```powershell
# Windows（PowerShell）
& "<安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add '"github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"'
```

### `dsh web` 与 `dsh headless`

```sh
dsh plugin --profile web add "github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"
dsh plugin --profile headless add "github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"
```

### 本地 checkout 验收

dsh 只接受绝对本地路径：

```sh
dsh plugin --profile headless add /absolute/path/to/lorelum/plugins/dsh/lorelum
```

### 更新与移除

更新使用 dsh Plugins 页面的更新操作，或对同一 profile 重新执行 `add`。移除使用 Plugins 页面的移除操作或 `dsh plugin --profile <name> remove lorelum`。移除插件不会删除 Lorelum CLI、Pack、Backend 数据或已有会话记录。

## 第一次使用

以“支付请求超时后客户端可能重试，要确定幂等边界”为例：

1. 用户在新会话中直接描述任务，不需要先调用 Skill。
2. 会话第一次模型请求前，Agent 上下文里已经有一份 Installed Pack Catalog，例如：

   ```text
   Lorelum Installed Pack Catalog
   This compact catalog is a relevance hint, not complete guidance.
   - backend-engineering: Make cross-language backend decisions ...
   - code-review: Start any review of existing code changes ...
   ```

3. Agent 判断 `backend-engineering` 可能相关，按 Skill 指引在 shell 工具里运行 `lore query "..."`，再用 `lore get <practice-id>` 读取完整 Practice。
4. 成功的 `lore get` 自动记在当前 dsh 会话下；用户不需要配置任何会话变量。
5. Agent 派发子 Agent（dsh 的 `subagent` / `subagent_fork`）时，子 Agent 默认收到主会话已读 Practice 的简短候选列表，不重复收到 Pack Catalog。需要时子 Agent 自己 `lore get` 全文。
6. 长会话被压缩后，主会话在继续任务时重新得到 Catalog 和本会话的已读候选，transcript 中不会累积多份 Catalog。`dsh headless` 每个任务是独立进程：把手动 `/compact` 单独作为一个 headless 任务执行后，恢复的会话只有 Catalog，没有已读候选。

希望子 Agent 也看到 Pack 目录时，在 `~/.lorelum/config.yaml` 设置 `agent.subagentPackCatalog: true`（默认 `false`），与 omp、agy 使用同一个设置。

## 会话关联的工作方式

dsh 在每次 shell 工具调用中提供当前会话 ID（`DSH_SESSION_ID`），dsh 插件也不能修改工具命令。所以会话关联由 CLI 直接读取宿主提供的这个变量完成：

- 在 dsh 的 shell 工具里运行的每个 `lore` 命令（包括脚本内部调用）都带当前会话身份，相当于其他宿主的 `all-shell`；`agent.shellSessionInjection` 对 dsh 没有作用。
- 子 Agent 的 shell 调用带子 Agent 自己的会话 ID，所以子 Agent 的读取记在子会话下，不并入主会话。
- 只要 CLI 版本足够新，即使没装插件，dsh 中的读取也会被关联；插件负责 Catalog、Skill 和提示注入。
- 已经显式设置 `LORELUM_HOST_KEY` / `LORELUM_HOST_SESSION_ID` 的环境保持原有优先级。

## 实际失败与恢复

| 情况 | 用户/Agent 看到什么 | 既有工作与下一步 |
| --- | --- | --- |
| `lore` 不在 dsh 能看到的 PATH 中（例如安装 CLI 后没有重启桌面版） | 会话正常开始，没有 Catalog；dsh 插件日志有一条“Lorelum CLI not found”诊断 | 安装或修复 CLI 后完全退出并重新打开桌面版 |
| CLI 太旧，没有 `lore hook dsh` | 同上，诊断提示升级 CLI | 升级 CLI；Skill 和手工 `lore query/get` 不受影响 |
| Catalog 读取超时、Store 错误 | 本次没有 Catalog，而不是“没有 Pack”；任务继续 | Agent 按 Skill 需要时检索；问题按 CLI 错误恢复 |
| 有效 Store 没有 Pack | Catalog 明确说明没有已安装 Pack | 用户按 Pack 安装指南添加需要的 Pack |
| Backend 未运行 | `lore get` 正常返回内容，只是这次读取可能不被记录；子 Agent/压缩后可能没有候选 | 下一次语义查询会按需启动 Backend；不影响任务 |
| Windows 默认 `workspace-write` 沙箱中，shell 工具无法启动 `lore.cmd`（实测报 `Access to the path '\\.\pipe\LOCAL\dotnet_…' is denied`） | Catalog 与 Skill 正常；Agent 在 shell 里的 `lore query`/`lore get` 报拒绝访问 | 用 dsh 自己的 `/permission` 或新建会话时的权限预设放宽当前会话；Lorelum 不修改 dsh 权限 |
| macOS 默认 `workspace-write` Seatbelt 沙箱中，阻止向工作区与临时目录以外写文件 | `lore pack list`、`lore get` 与外部已运行 Backend 时的 `lore query` 可正常退出（带非致命日志写入 `EPERM` 警告）；沙箱内自动拉起 Backend 或写 `~/.lorelum` 状态受阻 | 先在沙箱外运行 `lore backend start`，或用 dsh 权限控制放宽当前会话 |
| 插件与当前 dsh 版本不兼容 | dsh 安装前提示版本不匹配，或启动时停用该插件 | 升级到受支持的 dsh 版本，或安装与之兼容的插件版本 |
| 同时存在 `~/.agents/skills/lorelum` 便携 Skill | dsh 优先使用用户目录中的便携版；两者由同一来源生成，指导一致 | 不需要处理；想只用插件版时删除便携副本 |

只有需要排障时才读取对应调用的 trace 日志，插件不自动外发日志或创建 Issue。

## 明确不提供的能力

- 不改写 shell 命令，不注入 dsh 未提供的环境变量，不修改宿主权限、沙箱或审批策略。
- 不依赖上游实验性的 Codex hooks 兼容桥（当前桌面版未附带）。
- 不发布 npm 包；npm 分发需要维护者另行批准。
- 首个版本以桌面版 `0.3.0-rc.4` 为验收基线，声明兼容 `>=0.3.0-rc.4 <0.4.0`；其他平台和版本以验证记录为准，不推定已验证。
- 中英文站点指南在真实安装路径走通后再更新为已支持状态。
