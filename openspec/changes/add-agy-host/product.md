# Antigravity (agy) 的 Lorelum 插件使用方案

本文件定义 `add-agy-host` 变更的用户路径、默认行为、失败恢复与边界。能力契约见 [agent-integration spec](./specs/agent-integration/spec.md) 与 [plugin-distribution spec](./specs/plugin-distribution/spec.md)，技术选型与探针证据见 [design.md](./design.md)。

## 用户要得到什么

用户已经安装了 Antigravity（Antigravity App、Antigravity CLI `agy` 或 Antigravity IDE，三者共用 `~/.gemini/config/plugins/` 插件目录）、已发布的 `lore` CLI（支持 `lore hook agy`），以及至少一个 Knowledge Pack。

安装 Lorelum 插件后，Antigravity 自动加载两项组件：

- `skills/lorelum/SKILL.md`（及同目录恢复参考文档）：按需触发检索指导，并由 Antigravity 自动注册为 `/lorelum` slash command；不再新增重复的 `commands/` 目录。
- 根目录 `hooks.json`：仅注册 `SessionStart` 与 `PreToolUse`（`matcher: "run_command"`），全部通过 `lore hook agy` 与已安装 CLI 交互。插件不自带本地 MCP server，不自动安装或升级 CLI、Pack、模型或 Backend。

主会话首次开始时，插件向对话注入一份有界的 Installed Pack Catalog（含可选的异步 CLI 更新提示）；主会话通过 `run_command` 成功执行 `lore get` 且本机 Backend 已在运行时，读取会关联到当前 Antigravity 会话。主会话随后派生触发 `SessionStart` 的子 Agent（包括 `invoke_subagent` 及嵌套子 Agent）时，子 Agent 自动收到源头主会话成功读取的 Practice 候选摘要，默认不重复注入 Pack Catalog，可在需要时自行 `lore get` 完整正文。对于 `/swarm`，coordinator 运行在主会话中并拥有完整插件能力；当前 Antigravity 不会对 `/swarm` worker 触发插件 Hook 或加载插件 Skill，worker 仍可直接运行 `lore` CLI 或通过 coordinator 的 `brief` / `fork` 接收上下文。

## 安装、更新与移除

### 个人级安装（App 与 CLI 同步生效）

Antigravity 目前不提供第三方自定义 `marketplace add` 订阅命令，直接从 GitHub 子目录安装：

```sh
agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum
agy plugin list
```

预期输出包含已启用的 `lorelum` 插件（安装路径为 `~/.gemini/config/plugins/lorelum`，包含 `skills: ["lorelum"]` 与 `hooks`）。在 Antigravity App 与 `agy` CLI 之间自动共享；安装后开启新对话即可生效。

本地开发 checkout 验收使用本地路径：

```sh
agy plugin validate --strict ./plugins/agy/lorelum
agy plugin install ./plugins/agy/lorelum
```

### 团队仓库级共享（可选）

需要只在特定项目启用时，遵循 Antigravity 自身的工作区发现规则，在项目 `.agents/plugins.json` 中显式声明插件目录，或在 `.agents/plugins/lorelum/` 放置插件副本，完全遵循 Antigravity 既有的工作区作用域与审批模型。

### 更新与移除

更新（重复执行 `install` 会就地替换既有安装并保留用户在 `config.json` 中的启用/禁用偏好）：

```sh
agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum
```

移除：

```sh
agy plugin uninstall lorelum
```

卸载插件后，新会话不再加载 Lorelum Skill 与 Hook；已安装的 `lore` CLI、Pack Store、索引缓存与 Backend 会话历史保持不变。

## 任务过程中的可见行为

以“支付请求超时后客户端可能重试，需要确定幂等与恢复边界”为例：

1. **主会话启动**：用户开启新会话并提出需求，不必手工贴 Pack 列表。`SessionStart` 调用 `lore hook agy`，把有界的 Installed Pack Catalog（若符合自动更新提示条件则附带一行更新提示）以 `systemMessage` 注入会话启动上下文。
2. **按需语义检索与完整读取**：Agent 到达需要工程判断的节点时，用自然语言执行 `lore query "..."`，再根据候选的 `title` 与 `appliesWhen` 执行 `lore get <practice-id>` 读取全文。Catalog 只是 Pack 级路由元数据，不是完整正文，也不代表未列出的 Pack 没有相关指导。
3. **shell 会话关联**：当 `run_command` 准备执行包含独立 `lore` 字样的命令（默认 `agent.shellSessionInjection: lore-only`）时，`PreToolUse` Hook 返回：

   ```json
   {
     "decision": "allow",
     "overwrite": {
       "CommandLine": "export LORELUM_HOST_KEY='agy'\nexport LORELUM_HOST_SESSION_ID='<conversationId>'\nlore get backend-engineering.idempotency.retry-keys"
     }
   }
   ```

   - `"decision": "allow"` 把审批决策交还给 Antigravity 默认权限策略，不会变成自动放行（`"auto_approve"`）。
   - 该次 `run_command` 工具结果前会出现 Antigravity 原生提示 `A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.`，用于透明告知参数改写；不含 `lore` 的普通 shell 命令在默认模式下原样放行，无改写也无提示。
   - 如需覆盖脚本内部间接调用 `lore get`，可在 `~/.lorelum/config.yaml` 显式设置 `agent.shellSessionInjection: all-shell`。

4. **子 Agent 接收源头主会话已读候选**：主会话派发子 Agent 后，子 Agent 启动时触发 `SessionStart`。`lore hook agy` 通过 `rootConversationId !== conversationId` 识别子会话，按 `rootConversationId` 读取源头主会话的已读候选摘要并注入子会话启动上下文。
   - 默认（`agent.subagentPackCatalog: false`）只注入主会话已读候选，不注入 Pack Catalog；若没有候选或 Backend 未运行，返回 `{}` 静默放行。
   - 嵌套子 Agent（主 → 子 1 → 子 2）同样携带主会话的 `rootConversationId`，因此沿用源头主会话候选；子 Agent 自己执行 `lore get` 时记录在子 Agent 自己的 `conversationId` 下，不污染主会话候选。
   - 若希望子 Agent 同时获得 Pack Catalog 路由元数据，用户在 `~/.lorelum/config.yaml` 显式设置 `agent.subagentPackCatalog: true`；该设置在下一次新子 Agent 启动时生效，无需重启 Backend。
   - 子 Agent 不会仅因默认没有 Pack Catalog 就自动运行 `lore pack list --details`；当子任务决策确需独立发现未知指导时，仍可按需列一次 Pack 并复用。

## 实际失败与恢复

| 情况 | 用户 / Agent 看到什么 | 既有工作与下一步 |
| --- | --- | --- |
| `lore` 不在 Antigravity 继承的 `PATH` 中，或版本过旧不支持 `lore hook agy` | Hook 命令的跨 shell fail-open 兜底自动回退为 `{}`（`SessionStart`）或 `{"decision":"allow"}`（`PreToolUse`）并以退出码 `0` 结束，会话与 `run_command` 正常继续 | 既有任务与数据不受影响；安装或升级支持 `lore hook agy` 的 CLI，确认 `lore --version` 在宿主环境可用后开启新会话 |
| Store 不可读或 `SessionStart` 收到异常输入 | `lore hook agy` 写 stderr 诊断、stdout 返回 `{}`、退出码 `0`；主会话无 Catalog 继续 | 主任务继续；确需发现未知指导时按 Skill 路径运行 `lore pack list --details` 或排查 Store |
| `PreToolUse` 配置损坏、参数缺失或内部故障 | `lore hook agy` 写 stderr 诊断、stdout 返回 `{"decision":"allow"}`、退出码 `0`；不改写命令也不拦截工具 | `run_command` 按原命令与原权限继续执行；`lore get` 正常返回，仅本次可能漏记候选；修正 `~/.lorelum/config.yaml` 下次生效 |
| Backend 未运行或本会话暂无已读候选 | 子 Agent 启动正常继续，不自动启动 Backend；默认设置下返回 `{}` | 子 Agent 可按需直接 `lore query` / `lore get`，无需额外前置步骤 |
| `query` 返回 `preparing` | CLI 返回准备状态，不变成空结果或自动切 keyword | 按 Skill 附带的 `references/semantic-query-recovery.md` 等待准备完成后重试同一 semantic query |
| Windows `run_command` 场景（v1 未验证其 shell 语法） | `PreToolUse` 跳过命令改写，直接返回 `{"decision":"allow"}` | `run_command` 与 `lore get` 照常运行，仅不主动做 shell 会话注入；待 Windows 实机验证后再启用对应语法 |
| 手动或自动 `/compact` 后继续任务 | 旧的启动 Catalog 可能已被压缩进摘要，不会自动刷新主会话已读候选 | 继续正常使用 `lore query` / `lore get`；可在需要时按任务重新检索 |
| 用户在 Customizations 或 CLI 禁用 / 卸载插件 | 插件组件全部停用或移除 | `lore` CLI、Pack Store 与历史数据完整保留 |

## 明确不提供的能力（v1 边界）

- **不做 compact 后自动刷新主会话已读候选**：Antigravity `hooks.json` 目前没有 `PostCompact` 或 `SessionStart(source=compact)` 事件。v1 不通过每轮同步触发的 `PreInvocation` 轮询私有 `transcript.jsonl` 伪造压缩检测，功能对比表诚实标 `✗`。
- **不做 `omp` 式 Practice todo 提醒**：Antigravity 插件没有进程内 TypeScript 运行时与不落盘的临时 `context` 消息通道，不把 `practice-todo` 硬搬进持久化 `injectSteps`。
- **不引入本地 MCP server**：继续保持 CLI-first 边界，不打包 `mcp_config.json`。
- **不把 Google Partner Marketplace 上架作为 v1 阻塞门禁**：v1 按 Partner Marketplace 规范一次补齐 `plugin.json` 元数据与 `assets/lorelum-icon.svg`，先以 GitHub 子目录直装与 `agy plugin validate --strict` 交付；外部表单提审作为独立发布动作另行执行。
- **不假设 Windows 实机已验收**：v1 优先验收 macOS Apple Silicon 上的真实 `agy` CLI / Antigravity App 安装与运行路径；Windows shell 改写保持保守 no-op 直到有真实主机验证。
