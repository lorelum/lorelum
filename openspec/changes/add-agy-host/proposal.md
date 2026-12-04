## Why

Antigravity（App、CLI `agy` 与 IDE）已成为优先支持的 AI 编码宿主之一，目前用户只能手工拼装 Skill，缺少宿主原生的 Pack Catalog 注入、会话读取关联与子 Agent 已读候选传递。引入官方 `agy` 插件（`hostKey: agy`），可以在保持 CLI-first 边界的前提下，提供与 Codex、omp 同级别的一等日常开发体验。

## What Changes

本变更**引入新的产品行为**：

- 新增 `agy` 宿主 Plugin 产物 `plugins/agy/lorelum/`（原生根目录 `plugin.json`、`hooks.json`、`README.md`、`assets/lorelum-icon.svg`、`scripts/hooks-config.test.ts` 与单源生成的 `skills/lorelum/`），通过 `agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum` 及本地目录直接安装，并通过 `agy plugin validate --strict` 校验。
- 新增 `lore hook agy` 原生 camelCase Hook ABI（`packages/cli/src/hook/hosts/agy.ts`），同时在 `packages/backend` 的 `hostKeySchema` 注册 `agy`：
  - `SessionStart`：通过 `rootConversationId` 区分主会话与子 Agent；主会话注入有界 Pack Catalog 与可选异步更新提示；触发 `SessionStart` 的子 Agent（如 `invoke_subagent` 及嵌套子 Agent）按 `rootConversationId` 注入源头主会话的已读 Practice 候选摘要，并复用 `agent.subagentPackCatalog`（默认 `false`）决定是否额外提供 Pack Catalog。
  - `PreToolUse`（`matcher: "run_command"`）：复用共享 `agent.shellSessionInjection` 策略，通过 `{"decision":"allow","overwrite":{"CommandLine":...}}` 注入当前会话身份并保留宿主原有审批；任何不改写或故障路径均返回 `{"decision":"allow"}`（避免 AGY 在 `{}` 时拒绝工具调用）。
- 在 `scripts/skill-guidance/profiles.ts` 新增 `agy` Skill profile，在 `scripts/release/versions.ts` 新增 `--agy` 独立版本选择器，在 `plugins/scripts/plugin-layout.test.ts` 与 `packages/cli/integration/` 补齐布局和进程级集成测试。
- 新增中英双语站点指南（`apps/site/content/docs/agy.mdx`、`agy.zh.mdx`），更新 `agent-setup` 宿主功能对比表（诚实标明 compact 刷新为 `✗`）、`configuration`（说明 `agent.subagentPackCatalog` 同时适用于 `omp` 与 `agy`）、`meta*.json`、`README*` 及维护者文档（`docs/cli/hook.md`、`docs/development/plugin-conventions.md`、`docs/development/plugins.md`）。

完整用户路径、失败恢复与明确不提供的能力见 [product.md](./product.md)。

## Capabilities

### New Capabilities

- （无新增顶层 capability，所有行为均归属既有 `agent-integration` 与 `plugin-distribution`。）

### Modified Capabilities

- `agent-integration`：扩展原生 Hook ABI 支持 `agy`（camelCase 协议、`SessionStart` 主/子分流与 `rootConversationId` 源头候选、`agent.subagentPackCatalog` 复用、`PreToolUse(run_command)` 改写与 `"decision": "allow"` 非阻塞语义），并在宿主能力对比表中纳入 `agy`（含 compact 刷新诚实标 `✗`）。
- `plugin-distribution`：扩展官方 Plugin 分发范围以纳入 `agy`（`plugins/agy/lorelum/` 原生根目录 manifest + `hooks.json`、GitHub 子目录与本地直装、无仓库根 marketplace registration、独立版本管理与安装归属边界）。

## Impact

- `packages/backend/src/modules/sessions/model.ts`（`hostKeySchema` 新增 `"agy"`）
- `packages/cli/src/hook/`（`types.ts`、`command.ts`、新增 `hosts/agy.ts` 及对应单测、集成测试）
- `plugins/agy/lorelum/` 与 `plugins/scripts/plugin-layout.test.ts`
- `scripts/skill-guidance/profiles.ts`（及 `bun run skills:generate` 生成的 `plugins/agy/lorelum/skills/lorelum/`）
- `scripts/release/versions.ts` 及 `versions.test.ts`
- `apps/site/content/docs/`、`README.md`、`README.zh-CN.md`、`docs/cli/hook.md`、`docs/development/plugin-conventions.md`、`docs/development/plugins.md`
