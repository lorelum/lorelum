## Context

当前仓库（`main` `b7c13299`）将 Claude Code 作为 7 个官方宿主之一维护在插件分发、CLI/Backend 运行时、官网与主规范中。本设计仅覆盖 #358（移除 Claude Code 官方宿主接入与文档残留），保持改动最小且聚焦。

## Goals / Non-Goals

**Goals:**
- 彻底移除 Claude Code 分发清单、插件目录、CLI/Backend `claude` 宿主键与发版参数。
- 同步生成其余 6 个宿主的 Skill 与 CLI 参考文档，并将官网 7 宿主布局与文案更新为 6 宿主。
- 同步更新 `openspec/specs/{agent-integration,plugin-distribution}/spec.md`，删除专属归档 `openspec/changes/archive/2026-10-17-add-claude-code-host/`。

**Non-Goals:**
- 不修改 `LICENSE`、包许可证元数据或 `robots.txt`（#359）。
- 不新增 CI 检查脚本或改 PR 模板（#360）。
- 不修改 Git 历史（#361），也不误改其他正在进行中的无关 OpenSpec 变更。

## Decisions

1. **宿主键收口点单一化**：从 `packages/config/src/sessions/session-path.ts`（`SESSION_HOST_KEYS`）、`packages/cli/src/runtime/session-ref.ts`（`HOST_KEYS`）、`packages/cli/src/hook/types.ts`、`packages/cli/src/hook/command.ts`、`packages/cli/src/hook/hosts/native.ts` 与 `packages/backend/src/modules/sessions/model.ts` 移除 `"claude"`，依赖既有参数校验路径直接拒绝非法宿主键，不新增额外特殊分支或兼容层。
2. **生成产物走现有脚本**：修改 `scripts/skill-guidance/profiles.ts` 与 `HOST_KEYS` 后，直接执行 `bun run skills:generate` 与 `bun run cli-reference:generate` 保持单一信源。
3. **官网 6 宿主对称布局**：`agent-bus-section.tsx` 由“上弧 4 + 下弧 3”调整为“上弧 3（Codex、Oh-My-Pi、Antigravity）+ 下弧 3（Cursor、WorkBuddy、ZCode）”，同步移除 `hero-section.tsx` / `hero.css` / `agent-icons.tsx` / `ecosystem.tsx` / `generate-seo-assets.ts` 中的 Claude 项与 3 个图标文件。

## Risks / Trade-offs

- **旧版 Claude 插件用户升级新版 CLI**：旧 Hook 调用 `lore hook claude` 会退出非零；因 `plugins/claude/lorelum/hooks/hooks.json` 的 PreToolUse/SubagentStart 已有 fail-open 包装，且不影响本地 Pack Store，行为明确且安全。
- **跨文件耦合**：部分测试（如 `plugin-layout.test.ts`、`native-protocol.test.ts`、`landing-content.test.ts`、`docs-head.test.ts`、`start.test.ts`）显式断言了 7 个宿主或 `/logos/claude.svg`，需一并同步并通过全量测试与站点构建。
