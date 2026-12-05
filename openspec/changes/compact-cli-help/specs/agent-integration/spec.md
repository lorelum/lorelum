## ADDED Requirements

### Requirement: The Lorelum Skill discovers command syntax on demand

portable Lorelum Skill 与随各受支持宿主分发的 Lorelum Skill（含 `agy`、`claude`、`codex`、`cursor`、`omp`、`workbuddy`、`zcode`）MUST 指示 Agent 直接执行 Skill 已写明足够用法的命令（包括 `lore query`、`lore get` 与 `lore pack list`），不得为确认示例、浏览不需要的可选参数或例行核对版本先运行 `--help` 或 `describe`。

只有当前任务确需使用的命令或参数未在 Skill 中写明、且 Agent 尚不能组成有效调用时，才 SHALL 查阅本机已安装 CLI 的最窄 text Help：已知命令查 `lore <command> --help`，仅知命令族查 `lore <group> --help`，完全不知路径才查 `lore --help`。`lore describe … --json` 仅供明确需要机器合同的任务；不得用语义检索猜 CLI 语法，也不得向 Hook 或 Catalog 注入命令表、手册或自动 Help 调用。

#### Scenario: Ordinary retrieval uses documented commands without a Help preflight

- **WHEN** Agent 按官方 Skill 执行常规知识检索或已知 ID 读取（`lore query` / `lore get`），所需用法已在 Skill 中写明
- **THEN** Agent SHALL 直接执行对应命令，在这两条命令前不得为确认用法先调用 `--help`、`describe` 或 `--version`；实际返回的准备状态或错误继续走既有恢复流程

#### Scenario: The Agent needs an undocumented flag for the current task

- **WHEN** 用户要求指定查询返回条数等当前任务必需的参数，Skill 未写明该参数，且 Agent 不知道对应 flag
- **THEN** Agent SHALL 直接运行最窄的 `lore query --help`（不先读根 Help、全量 `describe`、网站或 Pack 内容），获取所需 flag 后立即执行目标查询，不再加载额外参考
