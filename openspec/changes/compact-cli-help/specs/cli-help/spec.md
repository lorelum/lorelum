## Purpose

为本地 Lorelum 命令提供按需展开的紧凑终端 Help，让人和 Agent 以尽可能少的输出快速找到可执行的命令语法，同时完整保留既有机器协议与命令行为。

## ADDED Requirements

### Requirement: Default Help routes readers by command scope

不带参数的 `lore`、`lore --help` 和 `lore -h` SHALL 在 stdout 输出根 Help 并以退出码 `0` 结束。根 Help SHALL 按首次使用、知识检索、排障与进阶管理四组展示空格分隔的可执行命令语法，并附两到三条最短正常路径示例以及一条统一的下钻提示（如 `lore <command> --help`）；不得把 dotted capability ID 当作可执行命令，也不得在每个列表项逐行重复 `lore ... --help`。

单子命令的顶级命名空间（如 `context status`、`feedback draft`、`i18n sync`）SHALL 在根页直接展示可执行路径，避免无意义的空跳；多子命令命名空间 SHALL 标明其为命令组（如 `pack <command>`、`backend <command>`），并允许为高频入门动作（如 `pack install`、`pack list`）提供精选直达条目。面向人类或通用 Agent 的普通公开命令 MUST 能从根页直接或经其分组 Help 找到；仅限特定宿主内部运行时的专用命令（如 `reminder.dismiss`）MAY 从根页省略，但 MUST 仍可通过其分组 Help、叶子 Help 与 `describe` 访问。

#### Scenario: A new user locates the Pack lifecycle and Practice retrieval

- **WHEN** 用户执行 `lore --help`、`lore -h` 或无参数 `lore`
- **THEN** stdout SHALL 按任务分组展示 `pack install`、`pack list`、`query`、`get` 等可执行命令语法与上手示例，无需阅读其他命令的选项或完整协议树，且进程退出码为 `0`

#### Scenario: A reader drills into a namespace

- **WHEN** 用户执行 `lore pack --help`、`lore backend --help` 或更深的有效分组 Help（例如 `lore backend lease --help`），可附带合法的全局诊断选项（如 `--debug` 或 `--log-level`）
- **THEN** stdout SHALL 只说明所选分组，列出直属子命令或子组及继续查 Help 的提示；不得执行任何子项、展开其 flags、读取 Store 或提供虚构的分组 capability ID

### Requirement: Command Help describes only what is needed to invoke that command

普通可执行命令的 `--help` 与 `-h` SHALL 展示完整可执行路径的用法、摘要、位置参数、本命令自有选项、对该命令实际生效的上下文选项（例如仅在读/写 Store 的命令下展示 `--store-root`，按适用范围展示 `--project-root`/`--no-project`/`--cache-root`）、存在的默认值与枚举、影响有效调用的约束以及最小示例；按配置决定的默认值 MUST 区分配置键与内置回退值。通用全局选项（`--json`、`--debug`、`--log-level`、`-h/--help`）SHALL 以紧凑形式提示，不得在每个叶子页重复展开完整说明块。

根、分组和叶子 text Help MUST NOT 打印完整 result schema、错误码 allowlist 或 exit-code tree，MUST NOT 运行命令 handler、读取 Store、启动 Backend/model/index 或访问网络。未传 `--json` 时，这些输出同样适用于管道，且 text 版式 MUST NOT 作为机器协议。

#### Scenario: Query Help answers an invocation question offline

- **WHEN** 用户执行 `lore query --help`，未提供查询文本，且没有可用的 Store、Backend 或网络
- **THEN** 调用 SHALL 成功退出，说明 `query` 语法、`<text>` 长度限制、`--top-k` 的默认值与范围、实际支持的 mode、配置来源的等待/覆盖率选项、互斥约束以及适用上下文选项，不展示其他命令的参数，也不启动检索

#### Scenario: A non-Store command does not advertise Store-only options

- **WHEN** 用户执行不读写 LocalStore 的命令的 Help（例如 `lore backend start --help`、`lore model status --help` 或 `lore logs --help`）
- **THEN** 输出 SHALL 不在命令选项中列出 `--store-root`，避免误导读者以为该命令读取 Store；既有命令行对 `--store-root` 的宽容接收兼容不变

#### Scenario: A malformed path is not accepted as valid Help

- **WHEN** 用户请求不存在的命令或子项的 Help（如 `lore pak --help`），将 `pack.list` 当作 shell 命令执行，或为分组 Help 传入未知 flag 或多余参数
- **THEN** CLI SHALL 以既有 `usage.invalid` 路径退出 `2` 并给出可执行的 Help 提示，不返回伪装成成功的根页

### Requirement: Machine discovery remains complete and uses stable capability IDs

已支持的 `lore describe [command-id] --json`、普通命令与根的 `--help --json`、`lore --json` MUST 保留完整 JSON envelope、dotted capability ID、数据 schema、错误 allowlist 和退出语义；显式 `lore describe` text 不缩为紧凑 Help。没有独立 executable definition 的分组 MUST NOT 成为 `describe` ID；分组加 `--help --json` MUST 返回标准 JSON `usage.invalid`（退出码 `2`）并提示可用的 text 分组 Help 或 `lore describe --json`。普通命令、version、宿主 Hook ABI 与 omp `--omp-reminder-stdin` 路径的行为 MUST 不因 Help 更改。

#### Scenario: An existing automation requests one command contract

- **WHEN** 调用方执行 `lore describe pack.list --json` 或 `lore pack list --help --json`
- **THEN** 两者 SHALL 各输出一条 `command: "describe"` 的 JSON 成功 envelope；`data` 同样包含 `pack.list` 的完整参数、result schema、error codes 和 exit codes

#### Scenario: A namespace has no machine contract

- **WHEN** 调用方执行 `lore pack --help --json`
- **THEN** CLI SHALL 在 stdout 返回 JSON `usage.invalid` failure envelope 并退出 `2`，不发明新的 capability，也不修改 `describe --json` 的结果目录

### Requirement: References complement the installed command guidance

英文和中文站点 SHALL 提供与当前 CLI 命令定义自动同步的集中式命令与参数速查页（`reference/commands{,.zh}.mdx`），并在 CLI 参考入口（`cli{,.zh}.mdx`）清晰区分终端根/分组/叶子 Help 与 `describe --json` 的分工。根 Help 与面向 Agent 的文档入口 SHALL 优先链接站点的纯 Markdown 端点（例如 `https://lorelum.com/en/docs/cli.md`、`./reference/commands.md`），使 Agent 可直接读取无 HTML 包装的参考内容。双语专题参考页（如 `query`、`packs`）SHALL 保持自然可读的双语正文，聚焦适用场景、示例、结果状态、错误码与恢复，移除与 CLI 定义重复且易漂移的穷举参数细节，并指向本机 `lore <command> --help`、速查页与 `describe --json`。站点 SHALL 指明以本机已安装版本为准，且终端 Help MUST NOT 依赖站点或网络。

#### Scenario: A command option or default changes

- **WHEN** 公开命令新增、调整选项或更改默认值范围
- **THEN** CLI Help 与生成的双语命令速查页 SHALL 来自同一命令投影，只读漂移检查 SHALL 在速查页未同步时失败，且不需要手工同步多份分散在各专题页的穷举参数表
