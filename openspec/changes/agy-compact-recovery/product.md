# Antigravity (agy) 压缩后恢复主会话 Catalog 与已读候选

本文件定义 `agy-compact-recovery`（对应 #316）的用户路径、可见输出、失败恢复与边界。能力契约见 [agent-integration spec](./specs/agent-integration/spec.md)，架构、位点机制与 `sessions` 瘦身细节见 [design.md](./design.md)。

## 用户要得到什么

在 Antigravity（App、CLI `agy` 或 IDE）长对话中，用户照常工作并在主会话通过 `lore get` 读过若干工程 Practice；当对话执行 `/compact`（或自动压缩）后继续任务时，用户无需手工提醒 Agent 重列 Pack 或回忆之前读过的 Practice，插件会在压缩后的主会话模型调用前自动恢复一次：

- 一份有界的 **Installed Pack Catalog**；
- 一份本主会话此前通过 `lore get` 成功读取过的 **Practice 候选摘要**（仅含 ID、标题、可选适用条件与“仅为历史元数据，使用前须重新 `lore get` 全文”声明，不含正文）。

两条内容共用最多 **4000 字符**总预算（候选部分最多 **1800 字符**），作为单条 `systemMessage` 注入当前主会话上下文；既不增加额外模型 turn，也不触发新的用户审批确认。

## 正常使用路径与可见行为

1. **普通未压缩轮次（零噪音、零位点文件写入）**：
   - 用户正常进行多轮对话和工具调用。
   - `PreInvocation` 触发 `lore hook agy`；未检测到 `CHECKPOINT` 时直接返回 `{}`，不注入任何消息，也不在 `~/.lorelum/sessions/agy/<conversationId>/` 创建位点文件（Hook 通用诊断日志仍沿用所有宿主共享的 CLI 日志行为）。
   - 实测在 macOS Apple Silicon 上，编译版 `lore hook agy` 空路径耗时约 85–90ms（相对 2–15 秒的模型响应基本无感）。
2. **裸 `/compact` 后继续对话（下轮首调立即可见）**：
   - 主会话此前已通过 `run_command` 成功执行 `lore get backend-engineering.idempotency.retry-keys`（Backend 运行中，已写入 `~/.lorelum/sessions/agy/<conversationId>/practice-reads.jsonl`）。
   - 用户输入 `/compact` 完成压缩；随后发送下一条消息继续任务。
   - 该轮 `PreInvocation` 检测到 `transcript_full.jsonl` 中新增的 `type: "CHECKPOINT"`（例如 `step_index: 438`），调用共享 `readCatalogWithReadHints` 组合 Pack Catalog 与该主会话已读候选，返回：

     ```json
     {
       "injectSteps": [
         {
           "systemMessage": {
             "systemMessage": "Lorelum Installed Pack Catalog...\n\nPreviously read Lorelum Practice candidates..."
           }
         }
       ]
     }
     ```

   - 同时在 `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json` 记录 `{"offset":...,"lastCheckpointStep":438}`。
   - 同一次压缩后的后续普通轮次，检测到没有新的 `CHECKPOINT`，直接返回 `{}`，不会重复注入。
3. **`/compact <后续指令>`（压缩并紧接着继续，存在 1 步时序延迟）**：
   - Antigravity 在 `/compact <后续指令>` 当轮会先执行首轮 `PreInvocation`，再落盘 `CHECKPOINT`。
   - 因此压缩当轮的第 1 次模型响应尚不包含恢复消息；一旦该轮进入下一次模型调用（例如调完工具后）或用户发出下一条消息，`PreInvocation` 立即检测到新 `CHECKPOINT` 并补注一次。
   - 宿主能力对比表中 `agy` 的主会话 compact 刷新标为 `✓`，并在 `agy` 双语指南的日常使用说明中自然说明直接 `/compact` 与带后续指令的生效时机（不将其归类为功能限制）。
4. **同一长对话多次 `/compact`**：
   - 第二次压缩写入更高 `step_index` 的 `CHECKPOINT` 时，游标检测到新步骤号，按当前最新 `practice-reads.jsonl` 与 Pack Store 再次恢复一次并更新 `compact-cursor.json`。
5. **子 Agent 会话不受干扰**：
   - `invoke_subagent` 派发的子 Agent（`rootConversationId !== conversationId`）在 `PreInvocation` 中直接返回 `{}`，既不读主会话 transcript，也不写位点文件，继续完全沿用 `SessionStart` 的源头主会话候选契约。

## 失败与降级行为

| 场景 | 可见结果 | 既有工作与恢复 |
| --- | --- | --- |
| 新版插件装在旧版 `lore` 或缺失 `lore` 环境 | 缺失 `lore` 或 `<= 0.1.0-alpha.7` 触发 `hooks.json` 跨 shell `||` 兜底返回 `{}` 并以 `0` 退出；已含 `lore hook agy` 但未含 `PreInvocation` 的早期版本以 `0` 退出返回 `{"decision":"allow"}`（实测 AGY 对两者均原生 fail-open） | 主会话照常进行，无报错步骤；升级 `lore` CLI 后新轮次自动生效 |
| Backend 未运行或本主会话尚未 `lore get` 过任何 Practice | 省略已读候选片段，仍使用完整 4000 字符预算恢复 Installed Pack Catalog，不自动启动 Backend | 原任务继续；需要指导时正常 `lore query` / `lore get` |
| `transcriptPath` 缺失、不可读、包含损坏 JSON 行或尚未创建 | 跳过无法解析的行或在不可读时直接返回 `{}`，不阻塞主会话 | 既有对话不受影响；按 Skill 路径随时可 `lore pack list --details` |
| `compact-cursor.json` 损坏或写盘失败（例如目录权限异常） | 不阻塞主会话；如果无法写回位点，降级跳过本次写入并记录 stderr 诊断 | 对话照常继续（写盘失败时宁可本次不注入或记录诊断，避免每轮无限重复注入） |
| Pack Store 不可读且无可用 Catalog | `lore hook agy` 写 stderr 诊断、stdout 返回 `{}`、退出码 `0`，且不推进 `lastCheckpointStep` | 对话继续；修复 Store 后下次仍可恢复 |

## 默认值与明确非目标

- **默认开启、零新配置项**：复用现有 `agent.shellSessionInjection` 与会话目录 `~/.lorelum/sessions/agy/<conversationId>/`，不新增配置开关。
- **不做每轮同步全文件重解析，也不引入外部脚本运行时**：继续保持纯 TypeScript + 编译版 `lore hook agy` 单源，不依赖 Python/jq。
- **不把动态恢复内容写进 `rules/`，不引入本地 MCP，不自动执行 `lore query`/`lore get`，不自动启动 Backend**。
- **不改动 Backend HTTP 公开路由契约与 `PROTOCOL_VERSION`**：本次 `sessions` / `practice-hints` 瘦身只消除重复校验与冗余 syscall，保持全部对外行为、目录权限边界与错误码不变。
