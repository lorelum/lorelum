<p align="center">
  <h1 align="center">Lorelum</h1>
  <p align="center">在任务需要时，为 AI Agent 按需检索合适的 Practice 指导。</p>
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

> **Public alpha。** 提供 macOS Apple Silicon（优先适配）、Linux x64 和 Windows x64（尽力支持）预编译包。升级共享环境前请先看 [Alpha 兼容性](https://lorelum.com/zh/docs/alpha)。

> **直接让 Agent 帮你配好：**
>
> ```text
> 请按 https://lorelum.com/zh/docs/agents.md 为当前环境配置 Lorelum：
> 安装 CLI 和 agentic-coding Pack，为当前宿主接入 Lorelum，
> 并用一次自然语言查询和一次 `lore get` 验证生效。
> ```

Lorelum 是面向 AI Agent 的本地知识检索层。它把可复用的经验组织成独立完整的 **Practice**（含适用条件、具体做法与反模式），并打包为版本化的 **Knowledge Pack（知识包）**。

与其把几百上千条规则塞进越写越长的 `AGENTS.md` / `CLAUDE.md`，或在宿主里装满彼此冲突的知识型 Skill，不如只装一个很轻的 Lorelum 入口，让 Agent 在设计、编码和 Code Review 时共用同一套 Practice，按需只取出当下真正需要的那几条（详见[为什么需要 Lorelum](https://lorelum.com/zh/docs/why-lorelum)）。

## 怎么用

如果 Pack Catalog 描述或任务本身已经给出了精确的 Practice ID（以下为已安装对应 Pack 时的示意），直接读取：

```sh
lore get code-review.navigation.backend
```

如果不知道确切 ID，用自然语言描述现状与要解决的问题，再读取匹配条目的全文：

```sh
lore query "订单消费者在扣款前就先确认了队列消息，进程崩溃时如何防止丢单？"
lore get backend-engineering.delivery.align-effects-and-acknowledgements
```

检索完全在本地针对已安装的 Pack 运行（默认走本地 embedding 模型，也支持离线 `--mode keyword`），不搜索互联网。

## 核心能力

- **本地语义与融合检索**：`lore query` 在本地对已安装 Practice 排序，轻量本地 Backend 在多次请求间复用模型。
- **精确 ID 直读**：`lore get <practice-id>` 返回 Practice 完整正文与关联资源目录。
- **版本化 Knowledge Pack**：支持从[官方目录](https://github.com/lorelum/lorelum-packs)、团队私有 Git Registry 或本地目录安装、更新与隔离管理。
- **主流 Agent 原生集成**：提供通用 Skill，以及 Codex、Oh-My-Pi、Antigravity、DeepSeek Harness、Claude Code、Cursor、WorkBuddy、ZCode 官方 Plugin。
- **Pack 编写工具链**：内置 `lore validate`、`format`、`i18n sync`，方便沉淀与维护团队知识库。

## 快速开始

### 1. 安装 CLI

按[安装指南](https://lorelum.com/zh/docs/installation)为 macOS Apple Silicon、Linux x64 或 Windows x64 安装 CLI，然后运行 `lore --version` 验证。

### 2. 安装第一个 Pack 并跑通检索

```sh
lore pack install agentic-coding
lore query "我正在写一个 webhook 重试 worker，需要确定失败处理和任务完成边界。"
# 将 <practice-id> 替换为上面查询返回的 practiceId
lore get <practice-id>
```

首次查询若在模型下载期间返回 `state: preparing`，运行 `lore model load` 后重试；若返回 `state: indexing`，用返回的 `operationId` 运行 `lore index operation <id>` 等待就绪后重试。其他异常见[故障排查](https://lorelum.com/zh/docs/troubleshooting)。

### 3. 接入你的 Agent

| 宿主 | 官方集成能力 |
| --- | --- |
| [Codex](https://lorelum.com/zh/docs/codex) | Skill、主会话 Pack Catalog、会话已读记录、子 Agent 候选提示、compact 后刷新 |
| [Oh-My-Pi](https://lorelum.com/zh/docs/omp) | Skill、主会话 Pack Catalog、子 Agent 候选（可选 Catalog）、compact 后刷新、todo 提醒 |
| [Antigravity](https://lorelum.com/zh/docs/agy) | Skill（`/lorelum`）、主会话 Pack Catalog、`run_command` 会话记录、子 Agent 候选（可选 Catalog） |
| [DeepSeek Harness](https://lorelum.com/zh/docs/dsh) | Skill、主会话 Pack Catalog、shell 自动会话记录、子 Agent 候选（可选 Catalog）、compact 后刷新 |
| [Claude Code](https://lorelum.com/zh/docs/claude) | Skill（`/lorelum:lorelum`）、主会话 Pack Catalog、会话与子 Agent 候选、compact 后刷新 |
| [Cursor](https://lorelum.com/zh/docs/cursor) | Skill、`/lore`、异步主会话 Pack Catalog、Shell 会话记录 |
| [WorkBuddy](https://lorelum.com/zh/docs/workbuddy) | Skill、`/lore`、主会话 Pack Catalog、Bash 会话记录、compact 后刷新 |
| [ZCode](https://lorelum.com/zh/docs/zcode) | Skill、`/lore`、主会话 Pack Catalog、Bash 会话记录 |
| 其他命令型 Agent | 通用 Skill（`skills/lorelum/`）或项目指令 |

完整对比见[接入 Agent 与宿主功能对比](https://lorelum.com/zh/docs/agent-setup#宿主功能对比)。

## 创建自己的 Knowledge Pack

每条 Practice 都是带结构化 frontmatter（`id`、`title`、`stage`、`tech_stack`、`applies_when`、`severity`）的独立 Markdown 文件，并支持通过 `resource:` 链接 Pack 内的 `references/`、`assets/` 与 `scripts/`。详见[创建 Pack](https://lorelum.com/zh/docs/create-pack)与 [Pack 格式规范](https://lorelum.com/zh/docs/reference/pack-format)。

## 文档与贡献

- [用户文档](https://lorelum.com/zh/docs)：快速开始、宿主指南、配置与故障排查。
- [CLI 参考](https://lorelum.com/zh/docs/cli)：全局参数、JSON envelope、退出码与子命令手册。
- [维护者开发指南](./docs/development/README.md)：源码构建、worktree 与发版流程。
- [贡献指南](./CONTRIBUTING.md)与[仓库 Agent 指令](./AGENTS.md)。
- [Discussions](https://github.com/lorelum/lorelum/discussions)、[Issues](https://github.com/lorelum/lorelum/issues) 与 [安全政策](./SECURITY.md)。

## License

本仓库采用 [Apache 2.0](./LICENSE)；[官方 Knowledge Pack](https://github.com/lorelum/lorelum-packs) 采用 CC-BY-4.0。

**Lorelum** 取自 **Lore**（在实践中传承的知识）与 **Lum**（光）：在 Agent 需要判断的那一刻，把沉淀下来的经验照进上下文。
