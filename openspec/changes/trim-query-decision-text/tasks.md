# Tasks: trim-query-decision-text

- [x] 在 `packages/cli/src/query/settings.ts` 新增 `QUERY_TEXT_VIEWS`（`summary` | `id-only` | `full`，默认 `summary`）与 `query.textView` 枚举校验（非法值映射 `query.config-invalid`），补充 `settings` 单元测试。
- [x] 更新 `packages/cli/src/query/text.ts` 与 `packages/cli/src/query/query-command.ts`：`summary` 仅输出 `practiceId`、`appliesWhen` 及非默认 `severity`；`id-only` 仅输出 `practiceId` 及非默认 `severity`；`full` 与 `--verbose` 输出完整文本；`--json` 不受影响；保留全部 pending/partial/degraded/empty 提示。
- [x] 更新 `packages/cli/src/query/text.test.ts` 与 `packages/cli/src/query/query-command.test.ts`，覆盖默认 `summary`、`id-only`、`full`、`--verbose` 覆盖、`--json` 不变、keyword 与 semantic 共用配置及非法 `query.textView` 在 Backend 连接前报错且不抢占 `usage.invalid`。
- [x] 更新 `scripts/skill-guidance/content/skill.md.tmpl`（指引直接阅读默认输出而不管道剥离字段），运行 `bun run skills:generate` 与 `bun run skills:check`。
- [x] 同步更新 `docs/cli/query.md`、`docs/configuration/README.md`、`apps/site/content/docs/reference/query*.mdx` 与 `apps/site/content/docs/configuration*.mdx`。
- [x] 运行 CLI 单元测试、文档/Skill 一致性检查，并同步 `openspec/specs/agent-readable-output/spec.md` 与 `openspec/specs/retrieval-query/spec.md`。
