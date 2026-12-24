<p align="center">
  <h1 align="center">Lorelum</h1>
  <p align="center">Retrieve the right Practice for your AI agent at the moment a task needs it.</p>
  <p align="center">
    <a href="./LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
    <a href="https://github.com/lorelum/lorelum/releases"><img alt="Status: public alpha" src="https://img.shields.io/badge/status-public%20alpha-orange"></a>
    <a href="./CONTRIBUTING.md"><img alt="Contributions welcome" src="https://img.shields.io/badge/contributions-welcome-brightgreen"></a>
  </p>
  <p align="center">
    <a href="https://lorelum.com/en/docs">Documentation</a> ·
    <a href="#quickstart">Quickstart</a> ·
    <a href="https://github.com/lorelum/lorelum-packs">Knowledge Packs</a> ·
    <a href="./README.zh-CN.md">简体中文</a>
  </p>
</p>

---

> **Public alpha.** Prebuilt binaries are published for macOS Apple Silicon (primary), Linux x64, and Windows x64 (best-effort). See [Alpha compatibility](https://lorelum.com/en/docs/alpha) before upgrading shared environments.

> **Let your agent set it up:**
>
> ```text
> Follow https://lorelum.com/en/docs/agents.md to set up Lorelum here: install the CLI and the
> agentic-coding Pack, connect Lorelum for this host, and verify with one natural-language query
> and one full `lore get`.
> ```

Lorelum is a local knowledge retrieval layer for AI agents. It stores reusable guidance as self-contained **Practices** (with `applies_when` conditions, concrete actions, and anti-patterns) and packages them into versioned **Knowledge Packs**.

Instead of stuffing hundreds of rules into `AGENTS.md` / `CLAUDE.md` or juggling dozens of overlapping knowledge Skills, install one thin Lorelum entry point so your agent shares the same Practices across design, implementation, and code review—loading only what fits the current decision (see [Why Lorelum](https://lorelum.com/en/docs/why-lorelum)).

## How it works

When a Pack's Catalog description or task already names an exact Practice ID (illustrative example when a matching Pack is installed), read it directly:

```sh
lore get code-review.navigation.backend
```

When the ID is unknown, query in natural language and read the matching Practice in full:

```sh
lore query "An order worker acks a queue message before charging payment; how should we avoid losing work?"
lore get backend-engineering.delivery.align-effects-and-acknowledgements
```

Retrieval runs locally against the Packs you install (built-in local embedding model by default, or explicit offline `--mode keyword`). Lorelum never searches the web.

## What is available today

- **Local semantic & hybrid retrieval:** `lore query` ranks installed Practices locally; a lightweight local Backend reuses the embedding model across calls.
- **Direct exact-ID reads:** `lore get <practice-id>` returns the full Practice body and linked Pack resource roots.
- **Versioned Knowledge Packs:** install, update, and isolate Packs from the [official catalog](https://github.com/lorelum/lorelum-packs), team Git registries, or local directories.
- **Native Agent integrations:** portable Skill plus official Plugins for Codex, Oh-My-Pi, Antigravity, DeepSeek Harness, Claude Code, Cursor, WorkBuddy, and ZCode.
- **Pack authoring tools:** `lore validate`, `format`, and `i18n sync` for creating and maintaining your own Packs.

## Quickstart

### 1. Install the CLI

Follow [Installation](https://lorelum.com/en/docs/installation) for macOS Apple Silicon, Linux x64, or Windows x64, then confirm `lore --version`.

### 2. Install a Pack and run your first lookup

```sh
lore pack install agentic-coding
lore query "I am adding a webhook retry worker and need to decide failure handling and completion boundaries."
# Replace <practice-id> with a practiceId returned by the query above
lore get <practice-id>
```

If the first query returns `state: preparing` while the local model downloads, run `lore model load` and retry; if it returns `state: indexing`, wait for the returned `operationId` with `lore index operation <id>` and retry. See [Troubleshooting](https://lorelum.com/en/docs/troubleshooting) for recovery steps.

### 3. Connect your agent

| Host | Official integration |
| --- | --- |
| [Codex](https://lorelum.com/en/docs/codex) | Skill, Main Pack Catalog, session read hints, subagent hints, post-compact refresh |
| [Oh-My-Pi](https://lorelum.com/en/docs/omp) | Skill, Main Pack Catalog, subagent hints (opt-in Catalog), post-compact refresh, todo reminders |
| [Antigravity](https://lorelum.com/en/docs/agy) | Skill (`/lorelum`), Main Pack Catalog, `run_command` session hints, subagent hints (opt-in Catalog) |
| [DeepSeek Harness](https://lorelum.com/en/docs/dsh) | Skill, Main Pack Catalog, automatic shell session recording, subagent hints (opt-in Catalog), post-compact refresh |
| [Claude Code](https://lorelum.com/en/docs/claude) | Skill (`/lorelum:lorelum`), Main Pack Catalog, session & subagent hints, post-compact refresh |
| [Cursor](https://lorelum.com/en/docs/cursor) | Skill, `/lore`, asynchronous Main Pack Catalog, Shell session recording |
| [WorkBuddy](https://lorelum.com/en/docs/workbuddy) | Skill, `/lore`, Main Pack Catalog, Bash session recording, post-compact refresh |
| [ZCode](https://lorelum.com/en/docs/zcode) | Skill, `/lore`, Main Pack Catalog, Bash session recording |
| Other CLI-capable agents | Portable Skill (`skills/lorelum/`) or project instructions |

See [Agent integration and the host capability matrix](https://lorelum.com/en/docs/agent-setup#host-capabilities) for full details.

## Authoring Knowledge Packs

Each Practice is a standalone Markdown file with structured frontmatter (`id`, `title`, `stage`, `tech_stack`, `applies_when`, `severity`) and optional `resource:` links to Pack `references/`, `assets/`, or `scripts/`. See [Create a Pack](https://lorelum.com/en/docs/create-pack) and [Pack format](https://lorelum.com/en/docs/reference/pack-format).

## Documentation & contributing

- [User documentation](https://lorelum.com/en/docs) — quickstart, host guides, configuration, and troubleshooting.
- [CLI reference](https://lorelum.com/en/docs/cli) — global flags, JSON envelope, exit codes, and command docs.
- [Maintainer development guide](./docs/development/README.md) — source builds, worktrees, and release runbooks.
- [Contributing](./CONTRIBUTING.md) & [Repository agent instructions](./AGENTS.md).
- [Discussions](https://github.com/lorelum/lorelum/discussions), [Issues](https://github.com/lorelum/lorelum/issues), and [Security policy](./SECURITY.md).

## License

Apache 2.0 ([LICENSE](./LICENSE)). Official Knowledge Packs in [`lorelum-packs`](https://github.com/lorelum/lorelum-packs) use CC-BY-4.0.

**Lorelum** combines **Lore** (knowledge passed through practice) and **Lum** (light): bringing hard-won experience into focus right when an agent needs it.
