## 1. Backend 与 CLI Hook ABI

- [x] 1.1 在 `packages/backend/src/modules/sessions/model.ts` 的 `hostKeySchema` 中加入 `"agy"`，并运行 `bun test packages/backend/src/modules/sessions packages/backend/src/modules/practice-hints` 验证 `agy` 会话读写与校验通过。
- [x] 1.2 在 `packages/cli/src/hook/types.ts`、`packages/cli/src/hook/command.ts` 注册 `"agy"`，新增 `packages/cli/src/hook/hosts/agy.ts`，实现 camelCase `SessionStart`（按 `rootConversationId` 分流主/子会话、子会话复用 `agent.subagentPackCatalog` 与源头主会话已读候选）及 `PreToolUse(run_command)`（macOS/Linux POSIX 改写、Windows 保守放行、无改写与故障均返回 `{"decision":"allow"}`），并运行 `bun test packages/cli/src/hook` 通过。
- [x] 1.3 新增 `packages/cli/src/hook/hosts/agy.test.ts` 与 `packages/cli/integration/scenarios/hook-agy.ts`（并接入 `packages/cli/integration/process.integration.ts`），验证主会话 Catalog/更新提示、子会话默认仅候选 / 开启 Catalog / Backend 不可用保留 Catalog、`PreToolUse` 改写与 `{"decision":"allow"}` 降级，运行 `bun test packages/cli/src/hook packages/cli/integration/process.integration.ts` 通过。

## 2. Plugin 产物、Skill 单源生成与版本管理

- [x] 2.1 创建 `plugins/agy/lorelum/`（`plugin.json`、`hooks.json`、`README.md`、`assets/lorelum-icon.svg`、`scripts/hooks-config.test.ts`），确认 `hooks.json` 位于插件根目录且 `plugin.json` 满足 Antigravity 官方 schema 与 Marketplace 必填字段，运行 `agy plugin validate --strict --json ./plugins/agy/lorelum` 确认退出码 `0` 且无 error/warning。
- [x] 2.2 在 `scripts/skill-guidance/profiles.ts` 新增 `agy` profile（明确主会话 Catalog 与子 Agent 默认仅收源头主会话已读候选、不自动补列 Pack），运行 `bun run skills:generate` 与 `bun run skills:check` 生成并验证 `plugins/agy/lorelum/skills/lorelum/` 一致性。
- [x] 2.3 在 `scripts/release/versions.ts` 及 `scripts/release/versions.test.ts` 注册 `agy` artifact（`--agy`，无 marketplace mirror），在 `plugins/scripts/plugin-layout.test.ts` 补齐 `agy` 目录与跨宿主隔离断言，运行 `bun test scripts/release/versions.test.ts plugins/scripts plugins/agy/lorelum/scripts` 与 `bun run release:version check` 通过。

## 3. 文档与宿主对比表同步

- [x] 3.1 新增双语用户指南 `apps/site/content/docs/agy.mdx` 与 `apps/site/content/docs/agy.zh.mdx`，更新 `apps/site/content/docs/meta.json`、`meta.zh.json`、`agent-setup.mdx` / `agent-setup.zh.mdx`（七宿主对比表：AGY 子 Agent Pack Catalog 标 `△`、compact 刷新标 `✗`）、`configuration.mdx` / `configuration.zh.mdx`（说明 `agent.subagentPackCatalog` 适用于 `omp` 与 `agy`）、`README.md` 与 `README.zh-CN.md`，并确认文档链接与中英内容对齐。
- [x] 3.2 更新维护者文档 `docs/cli/hook.md`、`docs/development/plugin-conventions.md`、`docs/development/plugins.md` 与 `plugins/README.md`，记录 `lore hook agy` 协议、根目录 `hooks.json` 规则、`PreToolUse` `{"decision":"allow"}` 约束与本地 checkout 验收命令。

## 4. 整体验收与真实宿主实机验证

- [x] 4.1 运行仓内校验 `bun run typecheck`、`bun run lint` 与受影响包测试套件（`packages/backend`、`packages/cli`、`plugins/`、`scripts/skill-guidance`、`scripts/release`），确认全部通过且无未同步生成产物。
- [x] 4.2 构建完整本地 CLI（`bun run build:cli`）并在隔离 `HOME` 与真实 `agy` CLI 中走通端到端路径：`agy plugin validate --strict` → `agy plugin install ./plugins/agy/lorelum` → 主会话启动收到 Pack Catalog → `run_command` 执行 `lore get` 关联当前 `agy` 会话 → 派发子 Agent 自动收到源头主会话已读候选且默认不含 Catalog → 重复 `agy plugin install` 就地更新与 `agy plugin uninstall lorelum` 保留 Store，记录实际结果与平台限制。
