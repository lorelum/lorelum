## 1. 精简 sessions 与 practice-hints 热路径冗余

- [x] 1.1 优化 `packages/backend/src/modules/sessions/model.ts` 与 `service.ts`（孤立代理对正则替换 Buffer 往返；`existingSessionDirectory` 缺失 1 次 `lstat` 短路且存在时保留父级防 symlink 校验；`ensureSessionDirectory` 已存在热路径免 `mkdir` 短路），运行 `bun test packages/backend/src/modules/sessions` 验证所有权限与路径校验测试通过
- [x] 1.2 优化 `packages/backend/src/modules/practice-hints/service.ts`（移除 `open(O_NOFOLLOW)` 前冗余 `assertPrivateFile` 双重 `lstat` 并补 `O_NONBLOCK` 与 `ELOOP`/`EMLINK`/`EISDIR` 映射、移除内部重复 `persistedReadHintSchema.parse`、`readRecentHints` 改为增量字节计数），运行 `bun test packages/backend/src/modules/practice-hints` 验证 300 条写入、超限截断、残缺尾行与私有权限测试全部通过

## 2. 实现 Antigravity `PreInvocation` 压缩恢复与懒位点

- [x] 2.1 新增 `packages/cli/src/hook/hosts/agy-compact-cursor.ts` 与 `agy-compact-cursor.test.ts`，实现 64 KB 分块增量扫描 `type: "CHECKPOINT"` 与 `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json` 懒落盘原子写回（含截断重置、损坏行跳过、跨块换行、256 KiB 尾部静默推进与写盘失败保护），运行对应单测通过
- [x] 2.2 更新 `packages/cli/src/hook/hosts/agy.ts`、`packages/cli/src/hook/command.ts`、`agy.test.ts` 与 `packages/cli/src/hook/main-recovery.test.ts`，接入主会话 `PreInvocation` 恢复（复用 `readCatalogWithReadHints`、写回位点成功后再返回 `injectSteps`、子会话直接返回 `{}`、`PreInvocation` fallback 返回 `{}`），运行 `bun test packages/cli/src/hook` 全部通过
- [x] 2.3 在 `packages/cli/integration/scenarios/hook-agy.ts` 增加真实进程级 `PreInvocation` 场景（无压缩 `{}` 且不落盘、首次/二次 `CHECKPOINT` 恢复、子会话 `{}`），运行 `bun packages/cli/integration/process.integration.ts` 通过

## 3. 插件 Hook 配置与双语文档同步

- [x] 3.1 更新 `plugins/agy/lorelum/hooks.json` 与 `plugins/agy/lorelum/scripts/hooks-config.test.ts`，注册 `PreInvocation` 跨 shell fail-open 包装命令，运行 `bun test plugins/agy/lorelum/scripts plugins/scripts` 与 `agy plugin validate --strict --json ./plugins/agy/lorelum`（`findings: []`）通过
- [x] 3.2 更新 `apps/site/content/docs/agent-setup.mdx`、`agent-setup.zh.mdx`、`agy.mdx`、`agy.zh.mdx`、`plugins/agy/lorelum/README.md`、`docs/cli/hook.md` 与 `docs/development/plugins.md`，将 `agy` 主会话 compact 刷新更新为 `✓` 并在 `agy` 指南的日常使用说明中同步双语生效时机

## 4. 全量验收与 macOS 实机 `/compact` 验证

- [x] 4.1 运行 `openspec validate "agy-compact-recovery" --strict`、`bun run typecheck`、`bun run lint`、`bun run fmt:check`、`bun run skills:check` 与 `bun run release:version check` 全部通过
- [x] 4.2 用当前 worktree 重新构建 CLI（`bun run build:cli`）并启动同版本 Backend，在 macOS `agy` CLI 实机完成端到端验收：主会话 `lore get` → 未压缩前不落盘位点 → 裸 `/compact` → 下一轮模型调用一次性恢复 Pack Catalog 与主会话已读候选、后续普通轮次不重复注入（注：第二次裸 `/compact` 因上下文极短被 `agy` 判定已压缩未生成新 `CHECKPOINT`，多轮二次压缩恢复路径已由单测与进程级集成测试覆盖），并清理临时测试插件与会话目录
