## Why

DeepSeek Harness（`dsh`，`@deepseek-ai/dsh`）是基于 Cordis 插件架构的 Agent 宿主，有桌面版、`dsh web` 与 `dsh headless` 三种入口。目前 Lorelum 在 dsh 上只能靠便携 Skill 被文件系统发现，没有会话开场的 Pack Catalog、读取会话关联、子 Agent 已读候选和压缩后恢复（Issue #373）。dsh 不提供 JSON Hook 宿主协议，而是提供进程内插件服务，需要一个原生 Cordis 插件适配；数据访问仍由已安装的 `lore` CLI 负责。

本 change 引入新的产品行为。

## What Changes

- 新增 dsh 插件产物 `plugins/dsh/lorelum/`：标准 ESM 包，`package.json` 声明 `dsh.bundle.patch` 与 `engines.dsh`，插件入口无运行时依赖、无构建步骤，可通过 Git 子目录 spec、绝对本地路径安装到任意 dsh profile。产品与 Skill 名称保持 `lorelum`，hostKey 为 `dsh`。
- 插件经 `ctx.skills` 注册随包生成的 `lorelum` Skill；经 `ctx.systemPrompt.context` 提供每会话一次的 Catalog 快照，在 `agent/created`（startup/resume/clear/compact）时调用 CLI 预取；子 Agent 默认只收到源头主会话的已读候选，`agent.subagentPackCatalog: true` 时额外收到 Catalog；主会话 compact 后恢复本会话候选。
- 新增 `lore hook dsh` extension bridge，复用 omp bridge 的 `catalog`（含 `agentKind`、`sessionId`、`checkUpdates`）与 `read-hints` 请求形状、共享 Catalog/候选 renderer 与非阻塞降级；不提供 `shell` 改写请求。
- CLI 会话身份解析在未设置 `LORELUM_HOST_KEY`/`LORELUM_HOST_SESSION_ID` 时，从 dsh shell 工具提供的 `DSH_SHELL=1` 与 `DSH_SESSION_ID` 推导 `{ hostKey: "dsh", sessionId }`；Backend `hostKeySchema` 增加 `dsh`。dsh 禁止插件改写工具参数，这是该宿主唯一可用的关联路径。
- 新增 `dsh` Skill guidance profile、`--dsh` 独立版本选择器、布局与配置测试，英中站点指南、宿主对比表与维护者文档。

完整用户路径、失败恢复与明确不提供的能力见 [product.md](./product.md)。

## Capabilities

### New Capabilities

无。行为归属既有 `agent-integration` 与 `plugin-distribution`。

### Modified Capabilities

- `agent-integration`：新增 dsh 插件 bridge、会话级 Catalog 快照生命周期、子 Agent 与 compact 候选、基于宿主环境变量的 shell 会话关联，以及 dsh 支持边界。
- `plugin-distribution`：新增 dsh 产物的身份、Git 子目录/本地路径安装、按 profile 安装与安装归属边界。

## Impact

- `packages/backend/src/modules/sessions/model.ts`、`packages/cli/src/runtime/session-ref.ts`（hostKey `dsh` 与环境推导）
- `packages/cli/src/hook/`（`lore hook dsh`，与 omp 共享 bridge 实现）及单元、进程级集成测试
- `plugins/dsh/lorelum/`、`plugins/scripts/plugin-layout.test.ts`、`scripts/skill-guidance/profiles.ts`、`scripts/release/versions.ts`
- `apps/site/content/docs/`（新增 dsh 英中指南、宿主对比表、配置说明）、`README*`、`docs/cli/hook.md`、`docs/development/plugin-conventions.md`、`docs/development/plugins.md`、`plugins/README.md`
- 不改 Engine、query/get 返回合同、MCP、release/publish workflow；不发布 npm 包。
