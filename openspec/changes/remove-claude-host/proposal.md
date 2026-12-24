## Why

Lorelum 决定终止对 Claude Code 的官方宿主支持，将官方原生宿主集合由 7 个收缩为 6 个（Antigravity、Codex、Cursor、Oh-My-Pi、WorkBuddy、ZCode）。当前仓库仍在分发、CLI/Backend 运行时、官网与主规范中把 Claude Code 作为一等官方宿主维护，需要一次聚焦且完整的变更（对应 #358）彻底移除。

本变更引入**新的产品边界（移除官方宿主支持）**。

## What Changes

- **BREAKING**：删除 Claude Code 官方 Plugin 与根 Marketplace 注册（`.claude-plugin/marketplace.json`、`plugins/claude/lorelum/`），并从插件布局测试、统一 Skill 生成器与 `release:version`（`--claude`）中移除 `claude`。
- **BREAKING**：从 CLI 与 Backend 运行时移除 `claude` 宿主键及 Hook 端点（`lore hook claude`、`HOST_KEYS`、`HookHost`、Backend `SessionService` 合法宿主列表），调用方传入 `claude` 时返回明确不支持错误，不静默降级、不破坏本地 Pack Store；同步重生成 CLI 参考文档与其余 6 个宿主 Skill。
- 删除官网 Claude Code 文档页、侧边栏项与 3 个图标，将首页与文档的 7 宿主文案及对称几何布局调整为 6 宿主；清理 README、双语文档、维护文档、ADR 示例与发版说明中的 Claude 接入及 `CLAUDE.md` 提及。
- 同步更新主规范 `openspec/specs/{agent-integration,plugin-distribution}/spec.md`，删除 Claude Code 专属归档 `openspec/changes/archive/2026-10-17-add-claude-code-host/`。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `agent-integration`: 从原生 Hook ABI、受支持宿主键、Catalog 复用与 compact 恢复中移除 `claude` / Claude Code，并删除 Claude Code 专属的两条需求。
- `plugin-distribution`: 从单一公开 Plugin 身份与独立 marketplace registration 集合中移除 `claude`、`.claude-plugin/marketplace.json` 与 `plugins/claude/lorelum/`。

## Impact

- 插件与发版：`.claude-plugin/`、`plugins/claude/`、`plugins/README.md`、`plugins/scripts/plugin-layout.test.ts`、`scripts/skill-guidance/`、`scripts/release/versions*`。
- CLI 与 Backend：`packages/cli/src/runtime/session-ref.ts`、`packages/cli/src/hook/`、`packages/backend/src/modules/sessions/` 及对应单测/集成测试。
- 官网与文档：`apps/site/`、`README*.md`、`CONTRIBUTING.md`、`docs/`、`scripts/release/release-notes.md`、`openspec/specs/`。
