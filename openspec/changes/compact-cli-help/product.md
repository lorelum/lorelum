# 终端 Help 与 CLI 参考

Help 只回答一个问题：下一条 `lore` 命令怎么写。知道命令就直接看该命令的 Help；只知道要做什么就从根页找。双语站点讲清什么时候用、结果意味着什么、失败如何恢复；自动化脚本直接向本机 CLI 查 `describe --json`。下方样稿用于对齐信息层次和密度，英文措辞与列对齐可在实现时微调，不构成可解析协议。

## 新用户：不知道从哪条命令开始

安装 `lore` 后运行 `lore --help`（`lore -h` 或无参数 `lore` 看到同一页）：

```text
Usage: lore <command> [options]

Start here:
  pack install      Install a Pack
  pack list         Browse installed Packs
  pack <command>    More Pack commands (outdated, update, remove, migrate)
  init              Set up a Lorelum project

Knowledge:
  query             Find relevant Practices
  get               Read a Practice in full
  registry <cmd>    Manage Registry sources and browse remote Packs

Diagnose:
  logs              Inspect or prune local logs
  context status    Inspect active ProjectContext layers
  cache <cmd>       Inspect or clear derived query cache
  feedback draft    Prepare a local feedback draft

Advanced:
  backend <cmd>     Manage the local Backend daemon
  model <cmd>       Manage the embedding model
  index <cmd>       Inspect or rebuild the semantic index
  validate          Validate a Pack directory
  format            Format Pack files
  i18n sync         Synchronize Pack translations
  update            Check for or apply CLI updates
  describe          Inspect the installed JSON command contract

Examples:
  lore pack install agentic-coding
  lore query "How should I report an engineering conclusion?"
  lore get agentic-coding.delivery.lead-with-engineering-conclusion

Run `lore <command> --help` for options (e.g. `lore query --help`, `lore pack --help`).
Global: --json, --debug, --log-level <level>, --store-root <path> · Version: `lore --version`
Contract: `lore describe <id> --json` · Docs: https://lorelum.com/en/docs/cli.md
```

说明：

- 列表直接展示可复制的空格语法，不再每行重复 `lore ... --help`；单子命令家族（`context status`、`feedback draft`、`i18n sync`）在根页直接展开，省掉一次只有一行的空跳。
- 仅在 Oh-My-Pi 内部提醒作用域有效的 `reminder dismiss` 不占根页位置，仍可通过 `lore reminder --help`、`lore reminder dismiss --help` 与 `lore describe reminder.dismiss --json` 访问。
- 看 Help 不安装 Pack、不读 Store、不启动 Backend、不联网。主动复制运行安装与检索示例时，若首次语义查询返回 `preparing` 或 `indexing`，按返回提示等待并重试；安装失败走原有错误处理，不会破坏已有 Pack。

## 钻取命令组：知道领域，不知道子命令

只想看 `pack` 下有哪些子命令时，运行 `lore pack --help`（同样适用于 `lore backend --help`、`lore backend lease --help`、`lore context --help` 等任意有效分组前缀）：

```text
Usage: lore pack <command> [options]

Commands:
  install     Install a Pack
  list        Browse installed Packs
  outdated    Check installed versions against their source
  update      Update installed Packs
  remove      Remove an installed Pack
  migrate     Migrate the selected Store layout

Run `lore pack <command> --help` for options and examples.
```

对于含嵌套子组的家族（如 `lore backend --help`），子组列为 `lease <command>`，继续运行 `lore backend lease --help` 即可看到 `acquire`、`renew`、`release`。分组 Help 允许附带 `--debug` 或 `--log-level <level>` 诊断参数，不读取 Store，也不展开子命令 flags。

## Agent：Skill 给够用法就直接执行，缺参数再查叶子 Help

Skill 已经直接写明 `lore query`、`lore get <practice-id>` 和 `lore pack list <pack-name>`。普通检索与读取直接执行这些命令，不先跑 `--help`、`describe` 或 `--version` 确认示例，也不为浏览不需要的可选参数多发一次工具调用。

只有当当前任务确实需要一个 Skill 没写明、Agent 也不知道的参数时（例如用户要求「只返回 8 条最相关的 Practice」），才直接查对应叶子 Help：

```text
Usage: lore query <text> [options]
Find current Practices by semantic or keyword relevance.

Arguments:
  <text>                              Non-empty after trim; max 4,096 Unicode code points

Options:
  --mode <mode>                       semantic (default), keyword (offline), single-vector, multi-view-vector
  --top-k <n>                         Maximum matches: 1–50 (default: 5)
  --max-wait-ms <milliseconds>        0–120000; uses query.maxWaitMs if omitted (built-in default: 3000)
  --min-coverage-percent <percent>    0–100; uses query.minCoveragePercent if omitted (built-in default: 0)
  --require-complete                  Require complete coverage; cannot combine with --min-coverage-percent
  --verbose                           Show all result fields as text
  --store-root <path>                 Use an explicit LocalStore directory
  --project-root <path>               Use a directory containing .lorelum as ProjectContext leaf
  --no-project                        Disable ProjectContext discovery and use only the Store
  --cache-root <path>                 Use an explicit directory for derived query artifacts

Example:
  lore query "How should I report an engineering conclusion?"

Global: --json, --debug, --log-level <level> (default: error), -h/--help
Contract: lore describe query --json
```

拿到 `--top-k` 后直接执行 `lore query "…" --top-k 8`；如果任务只是询问用法，回答完即停。叶子页只列出本命令自有选项和**对该命令实际生效的上下文选项**（例如 `lore backend start --help`、`lore model status --help`、`lore logs --help` 不列出 `--store-root`，以免误导用户）；通用全局选项收在底部一行，不再每页重复展开。

输入错误命令路径（如 `lore pak --help` 或把 `lore pack.list` 当成 shell 命令）仍按现有 `usage.invalid` 退出 `2`，并给出可执行的 Help 提示，不以根页冒充成功。

## 自动化脚本与双语文档分工

```sh
lore describe pack.list --json     # 单个命令的完整 schema、错误码与退出码
lore describe --json               # 动态发现全部普通命令的机器合同
lore pack list --help --json       # 保留既有机器入口，data 与单命令 describe 一致
```

- shell 路径一律空格分隔（`lore pack list`），点号 ID（`pack.list`）只用于 `describe` 参数与 JSON 响应。
- 分组不是可执行能力，没有机器合同：`lore pack --help --json` 返回标准 JSON `usage.invalid`（退出码 `2`），提示改用 `lore pack --help` 或 `lore describe --json`。
- 双语站点保留自然中英文的 [CLI 参考](https://lorelum.com/zh/docs/cli) 与各专题参考页（说明何时用、结果状态、错误码与恢复），并新增一份与 CLI 代码自动同步的[命令与参数速查页](https://lorelum.com/zh/docs/reference/commands)；所有页面均提供纯 Markdown 入口（如 `https://lorelum.com/en/docs/cli.md`、`https://lorelum.com/en/docs/reference/commands.md`），方便终端与 Agent 直接抓取而无需解析 HTML。站点与本机版本不同步时，始终以本机 `lore <command> --help` 或 `lore describe <id> --json` 为准。
