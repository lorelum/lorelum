# 公平分配 Pack Catalog 预算并修正宿主上限误解

本文件定义 Issue #353（Pack Catalog 4000 字符贪心截断与单位误解导致字母靠后 Pack 入口指令消失）的用户与 Agent 体验预期、可见输出、失败与降级行为及边界。对外可观察行为契约见 [agent-integration spec](./specs/agent-integration/spec.md)，宿主上限核实与配额算法取舍见 [design.md](./design.md)。

## 目标、范围与非目标

- **目标**：当用户安装全部 10 个官方 Knowledge Packs（当前完整目录约 5,342 字符）并在受支持的宿主（Antigravity、Claude Code、Codex、Cursor、Oh-My-Pi、WorkBuddy、ZCode）启动或压缩恢复会话时，所有 Pack（包括字母靠后的 `pack-creator`、`plain-language`、`product-first-spec`、`react-web-craft`）的 `Stack scope` 与 `Description`（含入口 `lore get` 指令）都能稳定可见；即使未来安装了更多 Pack 或存在个别超长描述触达总预算上限，也只截断超长条目自身，绝不把字母靠后的正常 Pack 削成没有描述的光杆名称。
- **范围**：
  - 将共享 Pack Catalog 默认预算上限从 `4000` 字符提升至 `8000` 字符（仍稳妥低于各宿主真实截断或 spill 上限）；
  - 原生 compact 恢复（Claude Code、Codex、WorkBuddy、Antigravity）的共享总预算同步提升至 `8000` 字符（已读候选片段仍最多 `1800` 字符，为 Catalog 留出至少 `6198` 字符）；Oh-My-Pi 扩展接受与 CLI 对齐的最多 `8000` 字符 Catalog（与独立 `1800` 字符已读候选片段）；
  - 将超预算时的截断策略从“按字母序贪心塞满、余量不足即整段丢弃描述与范围”改为“按公平配额分配，超长描述截断自身并保留完整 Pack 名称、`Stack scope` 与 `Description` 开头”。
- **非目标**：
  - 不新增用户配置项、CLI 参数或自定义截断开关；
  - 不修改 `lorelum-packs` 仓库中的 Pack 描述正文（Pack 侧瘦身另行独立推进，互为双保险）；
  - 不修改 Codex `hooks.json` 中已配置的 `"additionalContextLimit": 5000`（该字段单位为近似 token，已提供约 20,000 英文字符空间）；
  - 不向 Catalog 注入版本号、`packRoot`、Practice 列表或正文。

## 正常路径与关键场景可见输出

### 场景 1：安装全部 10 个官方 Pack 后启动会话（不再截断，入口指令完整露出）

- **起点**：用户已在本机默认 Store 安装全部 10 个官方 Pack（含 `agentic-coding`、`backend-engineering`、`code-review`、`product-first-spec` 等），在 Antigravity、Codex、Claude Code、Oh-My-Pi、WorkBuddy、ZCode 或 Cursor 开启新会话。
- **触发动作**：宿主自动执行对应 Hook 或扩展桥接（例如 `lore hook agy`、`lore hook codex` 或 `lore hook omp`）。
- **可见输出（末尾关键段落）**：总长度约 `5342` 字符（`<= 8000`），无截断警告，字母靠后的 4 个 Pack 均完整保留 `Stack scope` 与 `Description`：

```text
- pack-creator
  Stack scope: lorelum-pack-authoring
  Description: Practices for creating atomic, retrievable, reviewable Lorelum Knowledge Packs, including repository-local project layers and verifiable Registry releases.
- plain-language
  Stack scope: plain-language
  Description: Use Plain Language when the reader would have to guess how a piece of work affects what they care about. ...
- product-first-spec
  Stack scope: spec-driven-development
  Description: Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` (or `lore get product-first-spec.planning.explore-current-specs-before-proposing` when exploring) for gate triage and retrieval budget, and browse all 14 Practices with `lore pack list product-first-spec`. Tool-free Markdown + Git Practices: define concrete product expectations first and derive living behavioral specs from them—bounded scope, no implementation leakage, no sandbox workarounds, no silent narrowing during coding, and no premature doc publishing.
- react-web-craft
  Stack scope: react-web-craft
  Description: Practices for React web application design and performance across component state, async data flow, loading, rendering, and component composition.

For a matching task or decision, use the Lorelum Skill to retrieve detailed Practices. Do not infer that a Pack is irrelevant from missing description or stack scope.
```

- **结果**：无需用户干预，也不必重新运行 `lore pack list --details`。Agent 在面对行为变更需求时能直接看到 `product-first-spec` 的入口 `lore get` ID 并直读。

### 场景 2：单个或少数超长 Pack 导致总长度超出 8000 字符（只截断超长条目，不饿死靠后 Pack）

- **起点**：用户安装了 10 个官方 Pack 外加 2 个自定义超长描述 Pack（例如 `aaa-custom-mega` 描述 5,000 字符、`bbb-legacy-guide` 描述 4,000 字符），完整渲染总计约 14,400 字符，超过 `8000` 字符上限。
- **触发动作**：宿主启动会话调用 `lore hook <host>`。
- **可见输出（摘要片段）**：总长度 `<= 8000` 字符。所有短/中等长度 Pack（包含字母排在最后的 `product-first-spec`、`react-web-craft`）完整保留 `Stack scope` 与 `Description`；只有超出公平配额的 `aaa-custom-mega` 和 `bbb-legacy-guide` 在词边界处截断自身描述并附 `...`，底部附带截断提示：

```text
- aaa-custom-mega
  Stack scope: custom
  Description: Start here by running `lore get aaa-custom-mega.entry` ...
- bbb-legacy-guide
  Stack scope: legacy
  Description: Legacy migration notes ...
...
- product-first-spec
  Stack scope: spec-driven-development
  Description: Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` ...

Catalog entries truncated. Other Packs may still be installed; run `lore pack list --details` to refresh when needed.

For a matching task or decision, use the Lorelum Skill to retrieve detailed Practices. Do not infer that a Pack is irrelevant from missing description or stack scope.
```

- **结果**：字母靠前的冗长 Pack 不会挤占靠后 Pack 的路由可见性；同时超长 Pack 自身依然保留 `Stack scope` 与开头入口说明，末尾 `...` 与底部提示清楚表明已被截断。

### 场景 3：大量 Pack 同时超出总预算（所有 Pack 共享保底配额）

- **起点**：用户安装了 30 个中等长度 Pack（每条约 400 字符，完整渲染约 12,300 字符）。
- **触发动作**：宿主启动会话或执行 compact 恢复。
- **可见输出**：总长度 `<= 8000` 字符（compact 恢复时 Catalog 与候选合计 `<= 8000` 字符）。30 个 Pack 按字典序全部列出，每条均保留完整 Pack 名称、`Stack scope` 以及均等预算内的 `Description` 开头（截断处以 `...` 结尾），底部保留截断提示与路由页脚。

### 场景 4：压缩后恢复主会话上下文（Catalog 与已读候选共享 8000 字符上限）

- **起点**：Claude Code、Codex、WorkBuddy 或 Antigravity 主会话已读过若干 Practice，发生 compact 并继续任务；已读候选片段占满 `1800` 字符。
- **触发动作**：`SessionStart(source=compact)` 或 Antigravity `PreInvocation`。
- **可见输出**：组合文本（Catalog + `\n\n` + 候选片段）总计不超过 `8000` 字符。Catalog 可用预算为 `6198` 字符，当前 10 个官方 Pack（约 `5342` 字符）无需截断即可与完整候选片段一并恢复；候选片段结构、免责声明与条目标记保持不变。
- **Oh-My-Pi 差异**：Oh-My-Pi 保持两条独立临时 `user` 消息——Catalog 最多 `8000` 字符、已读候选最多 `1800` 字符，互不扣减预算。

## 失败与降级行为

| 场景 | 可见结果 | 既有工作与恢复 |
| --- | --- | --- |
| 极端多 Pack（所有 Pack 名称行本身就超出可用正文预算） | 跳过单个装不下的超长名称行，按相对字典序保留其余能够完整装入的 `- <packName>` 行（绝不切断 Pack 名称），并附带 `Catalog entries truncated...` 提示，总长度与字节数均不超限 | 会话照常启动；按提示运行 `lore pack list --details` 查看完整列表 |
| 极窄预算（`>= 64` 字符，连头部、截断提示与页脚框架都无法完整容纳） | 返回固定短句 `Catalog truncated. Run \`lore pack list --details\`.`（50 字符），完整保留可执行刷新命令 | 不抛异常、不阻塞宿主；按需手动列举 Pack |
| 带有可选更新提醒（`SessionStart`） | 更新提醒仍最多 `400` 字符，附于 Catalog 之后，总计最多 `8402` 字符（低于 Claude Code 10,000 字符与 Codex 5,000 tokens 上限）；更新检查失败时仅略过提醒 | Catalog 正常可用，原任务不受影响 |
| 旧版 Oh-My-Pi 插件（上限仍为 4000 字符）搭配新版 CLI 且已安装 Pack 渲染超过 4000 字符 | Oh-My-Pi 扩展按旧上限拒绝该 Catalog，在 UI 通知或 stderr 输出一次非阻塞诊断，本轮不注入 Catalog | 对话照常继续，Agent 可按 Skill 缺失 Catalog 路径运行一次 `lore pack list --details`；升级 Oh-My-Pi 插件并重载后即恢复自动注入 |
| Pack Store 不可读或已读候选服务不可用 | 沿用既有非阻塞降级（候选失败保留完整 `8000` 字符 Catalog；Store 失败按宿主输出 `{ "continue": true }` 或 `{}` 并退出码 `0`） | 会话不被阻塞，已有 Store 与会话数据不受损 |

## 默认值、归属与不变契约

- **默认值**：共享 Pack Catalog 默认上限为 `8000` 字符；原生/Antigravity compact 恢复共享总上限 `8000` 字符（候选上限不变，仍为 `1800` 字符）；自动更新提醒上限不变（`400` 字符）；不新增配置项。
- **归属**：Catalog 渲染与预算分配继续完全由 `lore` CLI 拥有，各宿主 Hook 只负责协议映射，Oh-My-Pi 扩展仅校验与 CLI 对齐的响应上限。
- **不变契约**：
  - Catalog 仍只包含 Pack 名称、非空 `Stack scope` 与非空 `Description`，不含版本、`packRoot` 或 Practice 正文；
  - 排序（按 Pack 名称字典序）与去重规则不变；
  - Hook 失败降级 envelope、退出码 `0`、不自动执行 `lore query`/`lore get` 或启动 Backend 的边界不变；
  - `agent.subagentPackCatalog`、`agent.shellSessionInjection` 与子 Agent 已读候选边界不变。
