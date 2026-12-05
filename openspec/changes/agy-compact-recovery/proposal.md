## Why

Antigravity（`agy`）长对话在执行 `/compact` 或自动上下文压缩后，早期 `SessionStart` 注入的 Installed Pack Catalog 会从后续模型上下文中消失，本会话此前通过 `lore get` 读过的 Practice 候选也不会自动重新展示（见 #316）。由于当前 Antigravity `hooks.json` 尚未提供原生 compact 事件，用户在长对话压缩后只能退回纯手动检索，体验明显弱于 Codex、Claude Code 和 omp。

同时，本变更复用 `packages/backend` 的共享 `sessions` 目录边界，顺带清理 `sessions` 与 `practice-hints` 热路径上已确认的重复校验与多余文件系统 syscall（保持所有既有安全隔离与错误语义不变）。

## What Changes

本变更**引入新的产品行为**，并包含一次与本次复用边界直接相关的内部瘦身：

- **Antigravity 主会话压缩后恢复（`PreInvocation` + 懒落盘位点）**：
  - 在 `plugins/agy/lorelum/hooks.json` 新增 `PreInvocation` 入口（带跨 shell fail-open 兜底）。
  - `lore hook agy` 新增 `PreInvocation` 处理：仅对主会话（`!rootConversationId || rootConversationId === conversationId`）生效；子 Agent 会话直接返回 `{}`。
  - 按 `transcriptPath` 只读扫描新追加内容，仅在检测到新 `type: "CHECKPOINT"`（`step_index > lastCheckpointStep`）时触发一次恢复，复用共享 `readCatalogWithReadHints`（总计最多 4000 字符，候选最多 1800 字符），通过 `injectSteps` 的 `systemMessage` 注入主会话上下文。
  - 位点文件懒创建并保存在既有会话目录 `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json`（仅存 `offset` 与 `lastCheckpointStep` 两个数字，不含对话正文，不启动 Backend）；从未压缩的普通会话零磁盘写入。
  - 更新 `agy` 端点的 `fallback()`，使 `PreInvocation` 故障降级返回 `{}`（保持 `PreToolUse` 与畸形 JSON 降级为 `{"decision":"allow"}`）。
- **`sessions` 与 `practice-hints` 边界去冗余（保持公开合同不变）**：
  - `packages/backend/src/modules/sessions/service.ts`：热路径上 `existingSessionDirectory` 仅对目标会话目录做单次 `lstat` 校验，`ensureSessionDirectory` 目录已存在时走单次 `lstat` 短路（仅首次创建时建立三级 `0700` 目录）；`sessionIdSchema` 用零分配孤立代理对正则替代 `Buffer.from(...).toString()` 往返分配。
  - `packages/backend/src/modules/practice-hints/service.ts`：移除 `open(..., O_NOFOLLOW)` 前冗余的 `assertPrivateFile` 双重 `lstat`；移除内部拼装后重复的 `persistedReadHintSchema.parse`；将 `readRecentHints` 的响应大小判断从每条重做 `JSON.stringify([...hints, hint])` 改为累加字节数。
- **双语用户文档与维护者文档**：更新 `apps/site/content/docs/agent-setup*.mdx`、`agy*.mdx`、`docs/cli/hook.md` 与 `docs/development/plugins.md`，将 `agy` 主会话 compact 恢复从 `✗` 升级为 `✓`，并在 `agy` 指南的日常使用说明中讲清 `/compact` 生效时机。

完整用户路径、可见行为、失败恢复与非目标见 [product.md](./product.md)。

## Capabilities

### New Capabilities

- （无新增顶层 capability，所有行为变更均归属既有 `agent-integration`。）

### Modified Capabilities

- `agent-integration`：扩展 `lore hook agy` 原生 ABI 支持 `PreInvocation` 主会话压缩恢复（基于 `transcriptPath` `CHECKPOINT` 探测与 `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json` 懒位点，复用 `readCatalogWithReadHints` 4000/1800 预算与可选失败语义），并将宿主能力对比表中 `agy` 的主 Agent compact 刷新从 `✗` 更新为 `✓`。

## Impact

- `packages/cli/src/hook/hosts/agy.ts`、`agy.test.ts`、新增 `packages/cli/src/hook/hosts/agy-compact-cursor.ts`（及单测）、`packages/cli/integration/scenarios/hook-agy.ts`
- `plugins/agy/lorelum/hooks.json`、`plugins/agy/lorelum/scripts/hooks-config.test.ts`、`plugins/agy/lorelum/README.md`
- `packages/backend/src/modules/sessions/`（`model.ts`、`service.ts`、`service.test.ts`）与 `packages/backend/src/modules/practice-hints/`（`service.ts`、`service.test.ts`）
- `apps/site/content/docs/agent-setup.mdx`、`agent-setup.zh.mdx`、`agy.mdx`、`agy.zh.mdx`、`docs/cli/hook.md`、`docs/development/plugins.md`
