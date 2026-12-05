## MODIFIED Requirements

### Requirement: Single public Plugin identity

每个受支持宿主 SHALL 在自己的原生分发机制中暴露恰好一个 Lorelum Plugin：有 marketplace 的宿主使用独立 registration，采用目录直装的宿主使用其原生插件清单目录。Lorelum 的产品 ID 与 Skill 名称 SHALL 为 `lorelum`；host-specific source root SHALL 为 `plugins/<hostKey>/lorelum/`，其中当前 `hostKey` 为 `agy`、`claude`、`codex`、`cursor`、`omp`、`workbuddy` 或 `zcode`。marketplace namespace、Plugin ID、source root 和 selector MUST 各自指向该宿主唯一的公开分发来源；同一个字符串 selector 可以在不同宿主中出现，但 MUST 被视为 host-local identity，而不得声称是跨宿主全局唯一值。

Codex 侧：公开 Codex marketplace SHALL 使用名称 `lorelum-plugins`，并且 SHALL 只暴露一个 ID 为 `lorelum` 的 Plugin。该 Plugin SHALL 保持显示名 **Lorelum**、source root `plugins/codex/lorelum/` 和 selector `lorelum@lorelum-plugins`。alpha 迁移后，公开文档和开发流程 MUST 只使用 `lorelum-plugins`；不得同时公开 legacy `lorelum@lorelum` selector。

ZCode 侧：仓库根 `marketplace.json` SHALL 使用名称 `lorelum-plugins`，并且 SHALL 只暴露一个 ID 为 `lorelum` 的 ZCode Plugin，source root `plugins/zcode/lorelum/`，selector `lorelum@lorelum-plugins`。ZCode marketplace entry MUST 声明与 `.zcode-plugin/plugin.json` 相同的 version。

Cursor 侧：仓库根 `.cursor-plugin/marketplace.json` SHALL 使用名称 `lorelum-plugins`，并且 SHALL 只暴露一个 ID 为 `lorelum` 的 Cursor Plugin，source root `plugins/cursor/lorelum/`，selector `lorelum@lorelum-plugins`（host-local）。当该 marketplace 参与更新检测时，entry `version` MUST 与 `.cursor-plugin/plugin.json` 的 `version` 一致。

WorkBuddy 侧：仓库根 `.codebuddy-plugin/marketplace.json` SHALL 使用名称 `lorelum-plugins`，并且 SHALL 只暴露一个 ID 为 `lorelum` 的 WorkBuddy Plugin，source root `plugins/workbuddy/lorelum/`，selector `lorelum@lorelum-plugins`（host-local）。WorkBuddy marketplace entry MUST 声明与 `plugins/workbuddy/lorelum/.codebuddy-plugin/plugin.json` 相同的 version。

Claude Code 侧：仓库根 `.claude-plugin/marketplace.json` SHALL 使用名称 `lorelum-plugins` 与必填的 `owner` 字段，并且 SHALL 只暴露一个 ID 为 `lorelum` 的 Claude Code Plugin，source root `plugins/claude/lorelum/`，selector `lorelum@lorelum-plugins`（host-local）。Claude Code marketplace entry MUST 声明与 `plugins/claude/lorelum/.claude-plugin/plugin.json` 相同的 version。

omp 侧：仓库根 `.omp-plugin/marketplace.json` SHALL 独立声明 `lorelum-plugins`、插件名 `lorelum`、source root `plugins/omp/lorelum/` 与宿主本地 selector `lorelum@lorelum-plugins`。entry version MUST 与对应 package version 一致；omp registration MUST NOT 指向 Codex 或 Claude artifact。

Antigravity（`agy`）侧：source root SHALL 为 `plugins/agy/lorelum/`，其原生 manifest 位于 `plugins/agy/lorelum/plugin.json`（`name: "lorelum"`、`displayName: "Lorelum"`），原生 Hook 配置位于插件根目录 `plugins/agy/lorelum/hooks.json`（不得置于 `hooks/hooks.json`），原生 Skill 位于 `plugins/agy/lorelum/skills/lorelum/SKILL.md`。仓库根 MUST NOT 为 `agy` 新增伪造或跨宿主复用的第三方 marketplace registration，且不得把 `plugins/agy/lorelum/` 声明到其他宿主的 marketplace 文件中。用户 SHALL 通过 Antigravity 原生 `agy plugin install` 直接安装 GitHub 子目录 URL 或本地插件目录。

Codex 的 `.agents/plugins/marketplace.json`、ZCode 的根 `marketplace.json`、Cursor 的 `.cursor-plugin/marketplace.json`、WorkBuddy 的根 `.codebuddy-plugin/marketplace.json`、Claude Code 的根 `.claude-plugin/marketplace.json` 与 omp 的根 `.omp-plugin/marketplace.json` MUST 保持相互独立，且不得在其中一个 registration 中声明另一宿主的 artifact。

#### Scenario: Marketplace installation

- **WHEN** 用户按公开安装文档配置 Lorelum Codex integration
- **THEN** Codex SHALL 从 `lorelum-plugins` marketplace 安装 `lorelum` Plugin，且已安装 selector 为 `lorelum@lorelum-plugins`

#### Scenario: Alpha user migrates from the legacy selector

- **WHEN** 用户的 Codex 配置仍含有 legacy `lorelum` marketplace 或 `lorelum@lorelum` Plugin
- **THEN** 迁移文档 SHALL 要求先移除该 legacy source，再添加 `lorelum-plugins` 并安装 `lorelum@lorelum-plugins`，使迁移完成后只有一个 Lorelum marketplace source

#### Scenario: Distribution keeps the Plugin identity stable

- **WHEN** Codex 从 `lorelum-plugins` 解析 Lorelum Plugin
- **THEN** marketplace metadata SHALL 解析到 `plugins/codex/lorelum/`，Plugin manifest ID SHALL 为 `lorelum`，且用户可见显示名 SHALL 为 **Lorelum**

#### Scenario: ZCode marketplace installation

- **WHEN** 用户在 ZCode 中添加 Lorelum 仓库或本地目录作为 marketplace，并安装 Lorelum Plugin
- **THEN** ZCode SHALL 从仓库根 `marketplace.json` 的 `lorelum-plugins` 安装 `lorelum` Plugin，且已安装 selector 为 `lorelum@lorelum-plugins`

#### Scenario: ZCode Plugin update is discoverable

- **WHEN** 新版本 ZCode Plugin 发布到同一 marketplace
- **THEN** marketplace entry version MUST 与其 `.zcode-plugin/plugin.json` version 一致并高于已安装版本，使宿主可以判定更新可用

#### Scenario: Cursor marketplace installation

- **WHEN** 用户在 Cursor 中添加 Lorelum 仓库或本地目录作为 marketplace，并安装 Lorelum Plugin
- **THEN** Cursor SHALL 从仓库根 `.cursor-plugin/marketplace.json` 的 `lorelum-plugins` 解析到 `plugins/cursor/lorelum/` 并安装 `lorelum` Plugin，且该 Plugin 以 `.cursor-plugin/plugin.json` 为 manifest

#### Scenario: Cursor Plugin update is discoverable

- **WHEN** 新版本 Cursor Plugin 发布到同一 marketplace 且该 marketplace 参与更新检测
- **THEN** `.cursor-plugin/marketplace.json` entry `version` MUST 与其 `.cursor-plugin/plugin.json` `version` 一致并高于已安装版本，使宿主可以判定更新可用

#### Scenario: WorkBuddy marketplace installation

- **WHEN** 用户在 WorkBuddy 中添加 Lorelum 仓库或本地目录作为 marketplace，并安装 Lorelum Plugin
- **THEN** WorkBuddy SHALL 从仓库根 `.codebuddy-plugin/marketplace.json` 的 `lorelum-plugins` 安装 `lorelum` Plugin，且该 Plugin 以 `plugins/workbuddy/lorelum/.codebuddy-plugin/plugin.json` 为 manifest

#### Scenario: WorkBuddy Plugin update is discoverable

- **WHEN** 新版本 WorkBuddy Plugin 发布到同一 marketplace
- **THEN** `.codebuddy-plugin/marketplace.json` entry `version` MUST 与 `plugins/workbuddy/lorelum/.codebuddy-plugin/plugin.json` `version` 一致并高于已安装版本，使宿主可以判定更新可用

#### Scenario: Claude Code marketplace installation

- **WHEN** 用户在 Claude Code 中添加 Lorelum 仓库或本地目录作为 marketplace，并安装 Lorelum Plugin
- **THEN** Claude Code SHALL 从仓库根 `.claude-plugin/marketplace.json` 的 `lorelum-plugins` 解析到 `plugins/claude/lorelum/` 并安装 `lorelum` Plugin，且该 Plugin 以 `plugins/claude/lorelum/.claude-plugin/plugin.json` 为 manifest

#### Scenario: Claude Code Plugin update is discoverable

- **WHEN** 新版本 Claude Code Plugin 发布到同一 marketplace
- **THEN** `.claude-plugin/marketplace.json` entry `version` MUST 与 `plugins/claude/lorelum/.claude-plugin/plugin.json` `version` 一致并高于已安装版本，使宿主可以判定更新可用（Claude Code 安装时以 manifest version 覆盖 entry version，一致性纪律不得因此放宽）

#### Scenario: Host registrations remain independent

- **WHEN** 仓库同时承载 Codex、ZCode、Cursor、WorkBuddy、Claude Code、omp 与 Antigravity 七个宿主 artifact
- **THEN** 各宿主 marketplace registration 文件 MUST 各自只声明本宿主的 source root，且任一 registration 中 MUST NOT 出现指向其他宿主（含 `plugins/agy/lorelum`）的条目

#### Scenario: Omp marketplace selects its artifact

- **WHEN** 用户添加 Lorelum 仓库为 omp marketplace 并安装 `lorelum@lorelum-plugins`
- **THEN** omp SHALL 从 `.omp-plugin/marketplace.json` 选择 `plugins/omp/lorelum/`，加载其中声明的 extension 与 Skill

#### Scenario: Agy installs directly from GitHub subfolder or local directory

- **WHEN** 用户运行 `agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum` 或 `agy plugin install ./plugins/agy/lorelum`
- **THEN** Antigravity SHALL 将 `plugins/agy/lorelum/` 安装为唯一 ID 为 `lorelum` 的插件，并发现根目录 `plugin.json`、`hooks.json` 与 `skills/lorelum/SKILL.md`

#### Scenario: Agy reinstall replaces the plugin in place

- **WHEN** 新版本 `plugins/agy/lorelum/plugin.json` 发布后，用户再次执行同一 `agy plugin install` 命令
- **THEN** Antigravity SHALL 就地替换已安装的 `lorelum` 插件并更新其版本号，同时保留用户在 `config.json` 中的启用/禁用偏好

## ADDED Requirements

### Requirement: Agy installation ownership and validation boundary

`agy` 插件 SHALL 依赖用户独立安装的 `lore` CLI，MUST NOT 安装、升级或卸载 CLI、Pack、模型或 Backend 状态，也 MUST NOT 打包 `mcp_config.json` 或自动修改用户的 `~/.gemini/config/config.json` 权限与账户设置。安装、更新、启用、禁用与卸载 SHALL 完全通过 Antigravity 原生机制（`agy plugin` CLI、Antigravity App Customizations 页面或工作区 `.agents/plugins.json`）完成。

`plugins/agy/lorelum/` SHALL 保持独立版本（由 `bun run release:version prepare --agy <version>` 管理），其 `plugin.json` 应满足 Antigravity 官方 `https://antigravity.google/schemas/v1/plugin.json` 契约与 Marketplace 必填元数据（`name`、`displayName`、`version`、`description`、`logo`、`suggestedPrompts`、`author`、`homepage`、`repository`、`license`、`keywords`），并在本机具备 `agy` CLI 时通过 `agy plugin validate --strict ./plugins/agy/lorelum`（0 error、0 warning）。

#### Scenario: Removing the agy plugin preserves Lorelum data

- **WHEN** 用户执行 `agy plugin uninstall lorelum` 或在 Antigravity App 中卸载插件
- **THEN** Antigravity SHALL 在新会话停止加载 Lorelum Skill 与 Hook，已安装的 `lore` CLI、Pack Store 与 Backend 会话数据 MUST 完整保留

#### Scenario: Strict Antigravity plugin validation succeeds

- **WHEN** 维护者对 `plugins/agy/lorelum` 运行 `agy plugin validate --strict --json`
- **THEN** 校验器 MUST 以退出码 `0` 通过，且报告加载了 `1` 个 Skill、`1` 个 Hook 组、`0` 个 MCP server，无 error 或 warning
