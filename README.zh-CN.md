<p align="center">
  <h1 align="center">Lorelum</h1>
  <p align="center">在正确的任务、正确的时刻，为 Agent 提供正确的工程 Practice。</p>
  <p align="center">
    <a href="./LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
    <a href="https://github.com/lorelum/lorelum/releases"><img alt="状态：public alpha" src="https://img.shields.io/badge/status-public%20alpha-orange"></a>
    <a href="./CONTRIBUTING.md"><img alt="欢迎贡献" src="https://img.shields.io/badge/contributions-welcome-brightgreen"></a>
  </p>
  <p align="center">
    <a href="https://lorelum.com/zh/docs">文档</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="https://github.com/lorelum/lorelum-packs">Knowledge Packs</a> ·
    <a href="./README.md">English</a>
  </p>
</p>

---

> **Public alpha。** 提供 macOS Apple Silicon、Linux x64 和 Windows x64 的预编译发行包。macOS 是 Lorelum 优先适配、验证更充分的发布平台；Linux 和 Windows 提供尽力支持，不保证在所有发行版、系统构建、硬件和本地安全策略下的兼容性与性能。CLI 合同、Pack 格式和索引可能随版本变化，暂不保证自动迁移。

> [!IMPORTANT]
> **升到首个 beta 前，请用过渡 alpha 迁移每个 v1 Pack Store。** beta 会删除 `p-<name>` 目录布局和 alpha 专用的 `pack migrate` 命令。请用提供该命令的 alpha CLI 运行 `lore pack migrate`；其他 Store 使用 `lore --store-root <路径> pack migrate`。迁移后用 `lore pack list <名称>` 重新获取 `packRoot`，不要沿用旧资源路径。仅在 alpha 上更新 Pack **不需要迁移**。
>
> **准备发版？** 发布最后一个过渡 alpha 或首个 beta 前，请核对 [Pack Store 切换清单](./docs/development/release.md#pack-store-beta-cutover)。

> **将下面提示交给 Agent。**
>
> ```text
> 请根据 https://lorelum.com/zh/docs/agents.md 为当前项目配置 Lorelum。
> 安装 CLI 和 agentic-coding Pack，为当前宿主接入 Lorelum Skill；开始实际工作前，
> 完成一次自然语言检索和 Practice 全文读取来验证配置。
> ```

Lorelum 是工程知识的本地检索层。它把可复用的工程经验组织成 **Practice**：独立完整、带适用条件的指导。**Knowledge Pack（知识包）** 将 Practice 组织成可安装、可分享的版本化集合。

## 代码能运行，工程判断仍然需要有人负责

你让 Agent 实现一个登录页。页面正常渲染，表单可以提交，简单的浏览器检查也通过了。但组件同时承担了 HTTP 请求和 token 持久化。仅凭可见结果，很难判断实现是否遵守了应用的架构与安全边界。

如果你了解这些边界，可以在 review 时发现问题。如果你正是因为缺少相关经验，才借助 Agent 完成产品，你可能连应该追问什么都不知道。无论哪种情况，等到结果摆在面前时，工程选择已经做出了。

困境也发生在更小的判断中。一个设置卡片被加入额外交互和抽象，因为这些看起来像认真完成工作；一个长任务在组件测试通过后就被宣布完成，却还没有检查持久化或鉴权。写出代码、判断哪些工作属于需求、确认什么证据足以证明完成，是不同的工程判断。

这就是**知识与判断缺位**：能够改善决策的指导，可能尚未具备、没有被注意到，或被用在了不适合的条件下。

## 为什么继续增加指令还不够

`AGENTS.md`、`CLAUDE.md` 和 Skill 能为 Agent 提供有价值的指令。团队可以在其中记录约定，但随着内容增长，Agent 仍需判断哪条建议与眼前的工作有关。部署规则、UI 模式和数据库迁移清单都可能正确，却未必都适用于这次改动。

指导出现的时机也很重要。范围指导应在计划膨胀前发挥作用，验证指导应在宣布成功前进入判断。如果 compaction 后的摘要保留了通过的测试，却丢失了它对应的验收条件，继续加入通用规则并不能恢复那些事实。Agent 需要识别当前判断，再回到相关依据。

更何况，编写更大的规则库，前提是你已经知道应该写什么。小团队或 vibe coder 可能需要尚未积累的工程经验；有经验的团队则希望那些付出代价换来的教训，不只停留在撰写者的记忆里。

## 让相关 Practice 在决策时进入上下文

Lorelum 让工程经验可以在有帮助时被检索。Practice 写清具体做法、适用的任务或时刻，以及需要避免的反模式；Knowledge Pack 将这些指导组织成可以评审、版本化管理、跨 Agent 复用的集合。

选择登录页的实现方式前，Agent 可以描述认证改动，以及正在判断的责任边界；规划设置卡片前，可以寻找范围控制和适度验证的指导。Lorelum 根据描述检索已安装 Pack，Agent 从相关摘要中选择候选、读取完整 Practice，再结合仓库和用户要求判断如何应用。

专业团队可以把自己的标准整理成 Pack；vibe coder 和小团队也可以从共享 Pack 开始，不必先独自发现所有工程反模式。目标是在需要判断的时刻，让有用的知识和它的适用条件一起出现。Agent 仍需对决策负责，并用实际证据验证工作结果。

## 看看它如何使用

确定实现计划前，先描述当前任务和时刻：

```sh
lore query "我正在按现有设计实现设置卡片，准备确定改动范围、实现计划和验证方式。"
```

根据结果中的 `title` 和 `appliesWhen` 选择候选，再通过 `practiceId` 读取全文：

```sh
lore get <practice-id>
```

同一任务在不同阶段，可能需要不同的指导：

| 时刻             | Agent 可以寻找的指导                   |
| ---------------- | -------------------------------------- |
| 确定范围         | 哪些改动属于需求，哪些会引入额外工作？ |
| 选择实现         | 哪些既有合同和工程边界需要遵守？       |
| 上下文丢失后恢复 | 哪些需求、决策和证据需要重新核实？     |
| 准备宣布完成     | 验证是否覆盖了用户要求的完整结果？     |

Agent 判断何时查询、哪些 Practice 适用。Lorelum 提供检索到的知识，Agent 继续对工作负责。

## 当前可以使用什么

- **本地 semantic retrieval。** 用 `lore query` 围绕任务和时刻检索已安装 Practice，本地 Backend 在请求之间复用 embedding 模型。
- **Practice 全文读取。** 用 `lore get` 阅读完整指导和适用条件，再决定如何应用。
- **版本化 Knowledge Pack。** 安装、查看、更新和移除 Pack，通过 `--store-root` 管理独立知识集合。
- **Agent 集成。** 在能执行命令的 Agent 中使用 Lorelum Skill；Codex、Claude Code、WorkBuddy、ZCode、Cursor 和 omp 都有包含 Pack Catalog 的官方 Plugin。
- **明确的离线路径。** 用 `lore query --mode keyword` 按关键词匹配，无需模型或 Backend。
- **Pack 编写工具。** 通过 CLI 验证源文件、格式化 Practice，并维护本地化状态。

自然语言查询使用固定的本地 embedding 模型和所选 Store 的索引。首次安装 Pack 和准备模型需要下载；准备完成后，检索在本地运行。Lorelum 检索已安装知识，不搜索互联网。

## 快速开始

### 1. 安装 CLI

请按平台使用[安装指南](https://lorelum.com/zh/docs/installation)中的命令和支持说明。预编译发行包支持 macOS Apple Silicon、Linux x64 和 Windows x64；macOS 是优先适配、验证最充分的平台。

### 2. 安装 Pack

```sh
lore pack install agentic-coding
```

想选其他 Pack 或查看可用版本，请浏览[官方 Knowledge Pack 目录](https://github.com/lorelum/lorelum-packs)。

安装保存 Pack，并启动所需的 semantic index 工作。响应中的 `data.indexSync` 表示索引已就绪、尚未完成或失败。索引失败不会撤销 Pack 安装。

### 3. 检索并阅读

```sh
lore query "我正在修改登录流程，准备确定编码前需要检查的既有 API 和安全边界。"
lore get <practice-id>
```

将 `<practice-id>` 替换为 `data.results` 中的 `practiceId`。读完正文，再检查它是否适用于当前任务。

首次使用时，模型下载或加载可能让 query 返回 `data.state: "preparing"`。运行 `lore model load` 等待，再重试。如果 query 报告索引缺失，运行 `lore index build`；若返回 operation ID，用 `lore index operation <operation-id>` 检查直到完成。恢复步骤见[故障排查](https://lorelum.com/zh/docs/troubleshooting)。

## 接入 Agent

完成快速开始后，按你使用的编码 Agent 选择接入方式：

| 宿主                   | 接入方式                                               |
| ---------------------- | ------------------------------------------------------ |
| Codex                  | 官方 Plugin，包含 Skill 和 Pack 目录 Hook              |
| WorkBuddy              | 官方 Plugin，包含 Skill、`/lore` 命令和 Pack 目录 Hook |
| ZCode                  | 官方 Plugin，包含 Skill、`/lore` 命令和 Pack 目录 Hook |
| Claude Code            | 官方 Plugin，包含 Skill 和 Pack 目录 Hook              |
| Cursor                 | 官方 Plugin，包含 Skill、`/lore` 命令和 Pack 目录 Hook |
| omp                    | 官方 Plugin，包含 Skill、Pack Catalog、会话读取关联与 task/eval 子 Agent 已读候选提示 |
| 其他能执行命令的 Agent | 宿主支持的 Skill 或项目指令                            |

安装选定的 Skill 或 Plugin 后，启动一个新任务，要求 Agent 在确定重要计划或实现决定前使用 Lorelum。每个宿主页都提供各自的更新步骤和最短排查路径。

安装与功能差异见[接入 Agent 与宿主功能对比](https://lorelum.com/zh/docs/agent-setup#宿主功能对比)；[Codex](https://lorelum.com/zh/docs/codex)、[Claude Code](https://lorelum.com/zh/docs/claude)、[WorkBuddy](https://lorelum.com/zh/docs/workbuddy)、[ZCode](https://lorelum.com/zh/docs/zcode)、[Cursor](https://lorelum.com/zh/docs/cursor) 和 [omp](https://lorelum.com/zh/docs/omp) 指南分别说明宿主的安装与验证。

## 选择或创建 Knowledge Pack

在[官方 Knowledge Pack 目录](https://github.com/lorelum/lorelum-packs)查看各个 Pack 适用的场景。若只想在终端列出包名和各自的最新版本，运行：

```sh
lore registry packs official
```

把 `official` 换成 alias 或远端地址可浏览其他 Registry。若想看本机已安装的内容，使用：

```sh
lore pack list --details
lore pack list agentic-coding
```

Practice 是带结构化元数据的 Markdown 文档，例如：

```markdown
---
id: delivery.verify-user-flow
title: 验证完整用户流程
stage: verification
tech_stack: [web]
applies_when: 准备报告用户可见改动已完成时。
severity: warn
---

1. 选择验证方式前，阅读已确认的验收条件。
2. 检查用户操作、可观察结果和相关失败路径。
3. 分别报告已验证的条件与尚未完成的部分。

验证规模应与实际改动和风险相称。仅修改文案时，无需重新验证无关的 API 或存储行为。
```

每条 Practice 都应能独立理解：Agent 可能只检索到其中一条，并没有阅读整个 Pack。[创建 Pack](https://lorelum.com/zh/docs/create-pack)提供完整、可验证的示例。

## 职责与边界

| 组成部分       | 职责                                                 |
| -------------- | ---------------------------------------------------- |
| Agent 与 Skill | 描述任务和时刻、请求指导、阅读全文，并判断适用性。   |
| Lorelum 检索   | 搜索已安装 Pack、排序候选，返回摘要或完整 Practice。 |
| 本地 Backend   | 承载模型运行时和持续执行的 semantic index 工作。     |
| Store          | 保存所选 root 下的已安装 Pack 和派生索引。           |

Lorelum Core 不管理任务、不读取完整 transcript，也不判断实现是否通过验收。检索到的 Practice 是指导，不能代替验证证据。

官方 Plugin 会在受支持的宿主事件或模型请求中提供 Pack Catalog。omp 向主 Agent 提供 Catalog，子 Agent 的 Catalog 需显式开启；子 Agent 默认只收到主会话已读 Practice 的有界摘要。部分其他宿主也能向新子 Agent 提供已读候选提示，或只能记录读取而无法展示提示。具体见[宿主功能对比](https://lorelum.com/zh/docs/agent-setup#宿主功能对比)。Lorelum 不会从候选推断完整任务历史，也不会自动向子 Agent 注入 Practice 正文。

## 文档与贡献

- [用户文档](https://lorelum.com/zh/docs)：使用指南、配置和故障排查。
- [CLI 参考](https://lorelum.com/zh/docs/cli)：命令、JSON 响应、错误与退出码。运行 `lore describe query` 可查看已安装版本的 schema。
- [开发指南](./docs/development/README.md)：源码构建、本地 CLI 和独立 Store。
- [贡献指南](./CONTRIBUTING.md)：Issue、设计对齐、测试和 Pull Request。
- [本仓库的 Agent 指令](./AGENTS.md)：AI 辅助贡献的工作约定。
- [Discussions](https://github.com/lorelum/lorelum/discussions) 与 [Issues](https://github.com/lorelum/lorelum/issues)：问题、建议和缺陷报告。
- [安全政策](./SECURITY.md)：私下报告安全漏洞。

## License

本仓库采用 [Apache 2.0](./LICENSE)。[官方 Knowledge Pack](https://github.com/lorelum/lorelum-packs) 使用 CC-BY-4.0；其他 Pack 遵循各自的许可证。

Lorelum 的名字来自 **Lore**（通过实践传承的知识）和 **Lum**（光）：让工程经验成为 AI Agent 可以依循的指引。
