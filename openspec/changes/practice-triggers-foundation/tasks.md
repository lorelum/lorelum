## 1. Practice 协议与校验护栏（`packages/format`）

- [x] 1.1 新增 `packages/format/src/schema/triggers.ts` 并在 `PracticeSchema` 与包入口导出可选 `triggers`（含 `TRIGGER_EVENTS`、`TriggerPathGlobSchema` 安全校验与 `normalizePracticeTriggers()` 空值宽容规范化），补充单测覆盖合法声明、空对象/空数组宽容与绝对路径/`..`/反斜杠/未知事件报错，运行 `bun test packages/format/src/schema` 通过
- [x] 1.2 新增 `packages/format/src/validate/triggers.ts` 实现 `isBroadTriggerPath()` 判定，扩展 `validateParsedPack` / `validatePack` 支持可选 `{ warnBroadTriggerPaths?: boolean }`（默认 `true`），在 `validate.test.ts` 与 `formatter.test.ts` 中覆盖过宽通配警告、开启/关闭切换、窄文件名放行、格式化键序稳定性与无 `triggers` 旧 Pack 零摘要变化，运行 `bun test packages/format` 通过

## 2. 校验提醒配置项（`packages/config`）

- [x] 2.1 新增 `packages/config/src/validate.ts`（读取用户级 `~/.lorelum/config.yaml` 可选 `validate.warnBroadTriggerPaths`，默认 `true`，非法类型返回 `ConfigError`），并扩展 `packages/config/src/project.ts` 的 `parseProjectConfig()` 支持项目级 `validate.warnBroadTriggerPaths`，运行 `bun test packages/config` 通过

## 3. LocalStore 持久化与离线只读触发查询（`packages/engine`）

- [x] 3.1 更新 `packages/engine/src/local-store/model/canonical-practice.ts` 与 `types.ts`，仅在 `normalizePracticeTriggers(practice.triggers)` 非空时写入 `canonicalObject`，并增加回归测试验证无 `triggers` 或空 `triggers` 的既有 Practice 其 `canonicalContent` 与 `contentDigest` 逐字节不变，运行 `bun test packages/engine/src/local-store/model` 通过
- [x] 3.2 在 `packages/engine/src/persistence/schemas/local-store.ts` 为 `effective_practices` 增加可空列 `triggers_json`，运行 `bun run db:generate` 生成标准 Drizzle 迁移，更新 `state-writer.ts`、`snapshot-reader.ts` 与 `LocalStore` 接口暴露 `readTriggeredPractices()`（跳过 `canonical_content` 列仅读 `WHERE triggers_json IS NOT NULL`），并测试旧版 SQLite 原地无损升级，运行 `bun test packages/engine/src/local-store` 通过
- [x] 3.3 扩展 `packages/engine/src/project-context/types.ts` 与 `resolver.ts` 在内存中保留 `layerRootPaths`（不泄漏到 cache 或协议输出）并按父到子 fold `validate.warnBroadTriggerPaths`；新增 `packages/engine/src/triggers/glob.ts` 与 `packages/engine/src/triggers/query.ts` 实现 `queryDeterministicTriggers()`（离线融合 Store + ProjectContext 遮蔽优先级，返回 `packName`、`origin`、`matchBasePath`，并按项目层自身目录 / Store 工作区根执行相对路径匹配），运行 `bun test packages/engine/src/project-context packages/engine/src/triggers` 通过

## 4. CLI 适配与文档同步（`packages/cli` + 文档）

- [x] 4.1 更新 `packages/cli/src/get/result-schema.ts` 增加可选 `practice.triggers` schema，并在 `packages/cli/src/get/` 单测中验证带 `triggers` 与无 `triggers` 的 `lore get --json` 输出契约，运行 `bun test packages/cli/src/get` 通过
- [x] 4.2 更新 `packages/cli/src/localization/validate-command.ts`，将用户级/项目级 `validate.warnBroadTriggerPaths` 透传到 `lore validate`（含单 Pack 与 ProjectContext 根目录校验），补充 `localization-command.test.ts` 回归测试，运行 `bun test packages/cli/src/localization` 通过
- [x] 4.3 同步维护者文档与双语用户文档（Pack 编写/配置/CLI 校验说明），并运行 `bun run cli-reference:check` 确认无 CLI reference 漂移

## 5. 全量验证与实机检查

- [x] 5.1 运行 `openspec validate "practice-triggers-foundation" --strict`、`bun run typecheck`、`bun run lint`、`bun run fmt:check`（改动文件）、`bun run skills:check`、`bun test packages/format packages/config packages/engine packages/cli` 全部通过
- [x] 5.2 构建当前 worktree CLI（`bun run build:cli-only`）并在临时目录实机验证：含 `triggers` 的 Pack 与 monorepo 项目 `.lorelum/` 通过 `lore format`、`lore validate`（含关闭 `warnBroadTriggerPaths`）、安装至隔离 `--store-root` 后 `lore get --json` 输出及离线只读触发查询，确认旧 Pack 零回归并清理临时目录
