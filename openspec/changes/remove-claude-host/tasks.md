## 1. 移除 Claude Plugin、Marketplace 与脚本配置

- [x] 1.1 删除 `.claude-plugin/marketplace.json` 与 `plugins/claude/lorelum/`，更新 `plugins/README.md` 与 `plugins/scripts/plugin-layout.test.ts`
- [x] 1.2 从 `scripts/skill-guidance/profiles.ts`、`scripts/skill-guidance/render.test.ts`、`scripts/release/versions.ts`、`scripts/release/versions.test.ts` 移除 `claude`，运行 `bun run skills:generate` 与 `bun run skills:check`

## 2. 移除 CLI 与 Backend 运行时 `claude` 接入

- [x] 2.1 从 `packages/config/src/sessions/session-path.ts`、`packages/cli/src/runtime/session-ref.ts`、`packages/cli/src/hook/{types,command,hosts/native}.ts`、`packages/backend/src/modules/sessions/{model.ts,README.md}` 移除 `claude`
- [x] 2.2 删除 `packages/cli/src/hook/hosts/claude.test.ts` 与 `packages/cli/integration/scenarios/hook-claude.ts`，清理跨宿主测试矩阵并补充 6 宿主集合枚举与拒绝未知宿主的回归测试
- [x] 2.3 运行 `bun run cli-reference:generate` 与 `bun run cli-reference:check` 同步 CLI 参考文档

## 3. 清理官网、双语文档与维护文档

- [x] 3.1 删除 `apps/site/content/docs/claude*.mdx` 与 3 个 Claude 图标文件，更新 `meta*.json`、`NOTICE.md` 及官网 6 宿主布局、文案、SEO 与站点测试
- [x] 3.2 清理 `README*.md`、`CONTRIBUTING.md`、`apps/site/AGENTS.md`、双语文档、维护文档、`docs/adr/0002-bun-typescript-toolchain.md` 与 `scripts/release/release-notes.md` 中的 Claude 及 `CLAUDE.md` 提及

## 4. 同步 OpenSpec 与全量验证

- [x] 4.1 同步更新主规范 `openspec/specs/{agent-integration,plugin-distribution}/spec.md` 并删除 `openspec/changes/archive/2026-10-17-add-claude-code-host/`
- [x] 4.2 运行 `bun run typecheck`、`bun run lint`、`bun test`、`bun run build:site`、`bun run skills:check`、`bun run cli-reference:check` 与 `GPT 6.3 Astra` 交叉评审
