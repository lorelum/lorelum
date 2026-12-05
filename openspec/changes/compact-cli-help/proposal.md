## Why

[#225](https://github.com/lorelum/lorelum/issues/225) 是一项面向终端用户和 AI Agent 的公开 CLI 变更。当前 `lore --help` 与子命令 `--help` 直接展开完整 capability 协议树（全量命令、result schema、错误码和退出码），而且把 `pack.list` 这样的 dotted capability ID 当成命令列表展示，用户无法直接复制执行；与此同时，命令语法、选项默认值与限制在 CLI 和站点文档里分别手写，容易随版本漂移。

## What Changes

- 把默认 text Help 改为借鉴 Bun 风格的三级按需导航：
  - **根页**（`lore`、`lore --help`、`lore -h`）：按任务分组展示可直接复制的空格命令语法（单子命令家族直接展开，如 `context status`、`feedback draft`、`i18n sync`；多子命令家族标明 `<command>`）和 3 条最短上手示例，底部一行给出下钻、全局选项、版本和文档入口；宿主内部专用的 `reminder.dismiss` 不占根页位置。
  - **分组页**（如 `lore pack --help`、`lore backend lease --help`）：只列该组直属子命令与下钻提示，不展开子命令 flags，接受 `--debug` / `--log-level` 等全局诊断选项。
  - **叶子页**（如 `lore query --help`、`lore pack list --help`）：展示完整用法、位置参数、本命令选项、该命令实际消费的上下文选项（如仅对读/写 Store 的命令展示 `--store-root`）、默认值、范围/互斥约束与最小示例；通用全局选项（`--json`、`--debug`、`--log-level`、`-h/--help`）在底部折叠为单行，末尾一行指向 `lore describe <id> --json`。
- 完整机器发现保持不变：`lore describe [command-id] --json`、根/叶子 `--help --json`、`lore --json`、显式 `lore describe` text 以及所有业务命令、version 和宿主 Hook ABI（含 omp `--omp-reminder-stdin` 路径）保持原有语义；分组没有机器合同，`lore <group> --help --json` 返回 `usage.invalid`（退出码 `2`）。
- 在共享 Skill 模板（基于 `#318` 精简后的 `skill.md.tmpl`）补一条紧凑规则：已写明的命令（`lore query`、`lore get`、`lore pack list`）直接执行，不先查 `--help`；仅当任务缺少未记录的命令或参数时，才查最窄的 `lore <command> --help`。通过 `skills:generate` / `skills:check` 同步到 portable 与全部受支持宿主（含 Antigravity）。
- 以单点生成衔接双语站点参考：从同一份 CLI Help 投影生成一份集中式命令与参数速查页（`reference/commands{,.zh}.mdx`）并纳入 `bun test` 漂移检查；保留 `#320` 重构后的双语专题参考页的自然中英文写法，删除其中容易漂移的穷举参数细节并指回本机 `--help` 与速查页，同步更新 `cli{,.zh}.mdx` 与维护者 `docs/cli/` 链接。
- 顺着 Help 链路收掉已确认的重复实现：统一命令路径与 Help 提示规则；在 `registry.ts` 中通过已验证快照集合实现 `snapshotCommandDefinitions` 的 O(1) 复用，消除每次调用的双重验证与 schema 深拷贝；把 `format-selection.ts` 的 6 遍 argv 扫描合并为一次路径解析加单遍选项扫描；合并 `main.run` 快捷路径与常规路径的成功收尾逻辑。

## Capabilities

### New Capabilities

- `cli-help`: 根、分组和命令级紧凑 text Help，及其与完整 JSON discovery、命令执行、诊断日志和双语站点参考之间的可观察边界。

### Modified Capabilities

- `agent-integration`: 官方 Skill 直接执行已写明命令（零 Help 预检），仅在确有未记录的语法缺口时按需查阅最窄的本机 text Help，不向 Hook 或 Catalog 注入命令参考。

## Impact

- **CLI（`packages/cli`、`packages/engine`）**：调整 Help 渲染、argv 选择、`registry` 快照复用和 `query` 常量导出；不改变任何业务命令行为、JSON envelope/schema、capability ID、退出码、Hook ABI 或 `--store-root` 的既有宽容接收兼容。
- **Skill（`scripts/skill-guidance`、`plugins/`、`skills/`）**：仅修改共享模板并重新生成，不改 Hook、Catalog、recovery 参考或宿主配置协议。
- **文档（`apps/site/content/docs/`、`scripts/cli-reference/`、`docs/cli/`）**：新增集中式生成速查页与只读漂移检查，精简专题页重复参数表；CLI 运行时不依赖站点或网络，站点构建不加载 CLI/Engine 运行时。
- 详见 [产品路径与输出样稿](./product.md) 与 [代码与文档架构](./design.md)。
