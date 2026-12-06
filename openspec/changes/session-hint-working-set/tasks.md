## 1. 会话工作集存储与 Backend 聚合

- [x] 1.1 新增 `packages/backend/src/modules/practice-hints/working-set.ts` 与 `working-set.test.ts`，实现 `hint-state.json` 读写/原子写回、行水位过滤（`clear`/`drop` + 后续 `lore get` 重新生效）、`pin`/`unpin`（限当前活跃集、上限 3 条）与损坏/截断自愈，运行 `bun test packages/backend/src/modules/practice-hints/working-set.test.ts` 通过
- [x] 1.2 更新 `packages/backend/src/modules/practice-hints/service.ts`、`service.test.ts` 与 `packages/backend/src/client/index.ts`，让 `readRecentHints()` 复用 `loadHintWorkingSet()`（保持 `PROTOCOL_VERSION = 5` 与 `ReadHint[]` 契约不变）并导出工作集接口供 CLI 复用，运行 `bun test packages/backend/src/modules/practice-hints` 通过

## 2. 两档分层候选渲染

- [x] 2.1 更新 `packages/cli/src/practice-hints/render.ts`、`render.test.ts` 与 `packages/cli/src/hook/main-recovery.test.ts`，在 1800 字符总上限内实现短会话全完整渲染、长会话前 3 条完整 `- {"id":...,"title":...,"appliesWhen":...}` + 剩余预算紧凑 `- {"id":...,"title":...}` 渲染，运行 `bun test packages/cli/src/practice-hints packages/cli/src/hook` 通过

## 3. `lore hint` CLI 命令组与 Help / 文档同步

- [x] 3.1 新增 `packages/cli/src/practice-hints/hint-commands.ts` 与 `hint-commands.test.ts`，实现 `lore hint list/clear/drop/pin/unpin`（支持环境变量绑定、成对 `--host`/`--session`、离线执行不启 Backend、标准 CLI v2 `--json` 与 text 输出、类型化错误码 `hint.session-required`/`hint.not-found`/`hint.pin-limit`），并接入 `packages/cli/src/registry.ts`、`packages/cli/src/help/navigation.ts` 与 `registry.test.ts`，运行 `bun test packages/cli/src/practice-hints packages/cli/src/registry.test.ts packages/cli/src/help` 通过
- [x] 3.2 运行 `bun run cli-reference:generate` 同步 `apps/site/content/docs/reference/commands.mdx` 与 `commands.zh.mdx`，更新 `docs/cli/README.md` 与 `apps/site/content/docs/agent-setup.mdx` / `agent-setup.zh.mdx`（保持用户文档面向用户行为，不写内部实现术语），抽查 `bun packages/cli/src/main.ts hint --help` 与各子命令 `--help`

## 4. 全量验收与实机端到端检查

- [x] 4.1 运行 `openspec validate "session-hint-working-set" --strict`、`bun run typecheck`、`bun run lint`、`bun run fmt:check`、`bun run skills:check`、`bun test packages/backend/src/modules/practice-hints packages/cli` 全部通过（含 `cli-reference:check`）
- [x] 4.2 用当前 worktree 构建 CLI（`bun run build:cli`）并启动同版本 Backend，在隔离会话中实机验证 `lore get` → `lore hint list` → `lore hint pin` → `lore hint drop` → 重新 `lore get` 恢复 → `lore hint clear` 及长会话两档渲染输出（含 `--json` 与默认 text），并清理测试会话目录
