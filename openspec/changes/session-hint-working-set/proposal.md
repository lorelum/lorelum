## Why

目前所有依赖会话已读 Practice 的能力（子 Agent 源头候选透传与 `/compact` 后主会话候选恢复）都从 `~/.lorelum/sessions/<hostKey>/<sessionId>/practice-reads.jsonl` 按时间倒序去重读取，再按 1800 字符上限每条吐出完整 JSON 元数据（实际仅能容纳 5–6 条）。在跨越数天乃至数周、连续切换多个任务的长对话中，这一机制存在两类真实失真（见 #327）：一是上一阶段的一次性收尾 Practice（如发 PR 礼仪）极易霸占最后 5 个坑位，把仍在生效的核心工程 Practice 挤出窗口；二是用户既无法在老对话切换任务时清空过时候选，也无法钉住持续生效的关键约束。

## What Changes

本变更**引入新的产品行为**（CLI-first，不引入本地 MCP，不改变 Backend 内部协议版本 `PROTOCOL_VERSION = 5`）：

- **会话活跃候选工作集状态（独立快照文件 `hint-state.json`）**：
  - 保持 `practice-reads.jsonl` 为纯净的只追加客观读取历史，不原地修改或向其混写新事件类型。
  - 在同会话目录下新增极简 JSON 状态快照 `~/.lorelum/sessions/<hostKey>/<sessionId>/hint-state.json`，仅保存 `clearedBeforeLine`（按 `practice-reads.jsonl` 行数标记清理水位）、`droppedBeforeLine`（单条隐藏水位）与 `pinned`（置顶列表，上限 3 条）。
  - Backend 的 `readRecentHints()` 读盘时自动应用 `hint-state.json` 过滤被 `clear`/`drop` 隐藏的旧读取、将有效 `pinned` 条目置顶，并保持原 `ReadHint[]` 响应契约不变（无状态文件或文件损坏时无损降级为原行为）。
- **新增 `lore hint` 命令组（对齐 `lore pack`/`lore registry`/`lore reminder` 的两级单数资源风格）**：
  - `lore hint list`：查看当前会话活跃候选（区分已置顶与普通候选）及历史读取概况。
  - `lore hint clear`：清空当前会话活跃工作集（记录当前行水位，并清空既有 `droppedBeforeLine` 与 `pinned`）；后续新执行 `lore get` 的记录自动重新进入活跃集。
  - `lore hint drop <practice-id>`：隐藏单条不再适用的候选（若已置顶同步取消置顶）；后续再次显式 `lore get <practice-id>` 时自动重新生效。
  - `lore hint pin <practice-id>` / `lore hint unpin <practice-id>`：钉住/取消钉住当前会话活跃集中已读过的 Practice（最多同时钉住 3 条，防止将 1800 字符预算全部锁死）。
  - 自动读取宿主注入的 `LORELUM_HOST_KEY` 与 `LORELUM_HOST_SESSION_ID`；在外部终端或自动化脚本中支持显式传 `--host <hostKey> --session <sessionId>`（必须成对提供）；缺少会话作用域时返回 `hint.session-required` 错误，绝不猜测“最近会话”。所有 `lore hint` 命令直接读写本地会话目录，不启动 Backend。
- **两档分层候选渲染（`packages/cli/src/practice-hints/render.ts`）**：
  - 保持 1800 字符总上限、原有 3 行安全免责声明及完整 `- {json}` 条目格式不变。
  - 当活跃候选条数较少且完整格式放得下时行为与现状完全一致；当候选超出单档容量时，前 3 条（优先 `pinned` 与最近读取）以完整 `- {"id":...,"title":...,"appliesWhen":...}` 渲染，剩余预算以省略 `appliesWhen` 的紧凑 `- {"id":...,"title":...}` 渲染更多较早活跃条目，在同等 1800 字符内将常见可见容量从 5–6 条提升到约 9–11 条且保留可读标题。
- **文档与 CLI Reference 同步**：更新 `packages/cli/src/help/navigation.ts`、运行 `bun run cli-reference:generate` 同步双语 CLI 参考，并更新 `docs/cli/README.md` 与 `apps/site/content/docs/agent-setup*.mdx`。

完整用户路径、可见 text/JSON 输出、失败恢复与非目标见 [product.md](./product.md)。

## Capabilities

### New Capabilities

- （无新增顶层 capability，所有行为均归属既有 `agent-integration`。）

### Modified Capabilities

- `agent-integration`：新增会话已读 Practice 工作集管理契约（`lore hint list/clear/drop/pin/unpin`、`hint-state.json` 隔离存储、行水位重入与 `pin` 上限）及 1800 字符内的两档分层候选渲染契约，保留既有 `practice-reads.jsonl` 只追加兼容与全部安全免责边界。

## Impact

- `packages/backend/src/modules/practice-hints/`（新增 `working-set.ts` 与单测，更新 `service.ts`、`service.test.ts`）及 `packages/backend/src/client/index.ts`（导出工作集工具供 CLI 复用）
- `packages/cli/src/practice-hints/`（新增 `hint-commands.ts` 与单测，更新 `render.ts`、`render.test.ts`）
- `packages/cli/src/registry.ts`、`packages/cli/src/help/navigation.ts`、`packages/cli/src/registry.test.ts`、`packages/cli/src/hook/main-recovery.test.ts`
- `apps/site/content/docs/reference/commands.mdx`、`commands.zh.mdx`（由 `bun run cli-reference:generate` 生成）、`apps/site/content/docs/agent-setup.mdx`、`agent-setup.zh.mdx`、`docs/cli/README.md`
