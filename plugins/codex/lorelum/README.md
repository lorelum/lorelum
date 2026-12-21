# Lorelum

This is the first Codex integration for Lorelum. It brings relevant engineering Practices into Codex when they can inform a task or decision, without loading every rule at once. Its progressive-disclosure flow is:

The current host integration contract is [agent-integration](../../../openspec/specs/agent-integration/spec.md); this README explains the Codex-specific distribution and operating model.

1. A compact **Installed Pack Catalog** makes the locally available Knowledge Packs discoverable.
2. The Lorelum Skill uses that catalog as a relevance hint, not as the full engineering rules or a hard filter.
3. At a material task, decision, verification, recovery, or completion moment, Codex uses one targeted natural-language semantic query before deciding retrieval is not worth attempting.
4. Before applying a Practice or claiming that work follows it, Codex reads the full Practice.

The bundled runtime integration calls `lore hook codex`, the versioned Codex Hook ABI introduced in Lorelum CLI v0.1.0-alpha.1. It runs for supported `SessionStart` sources, including `compact`, so the Catalog is regenerated before Codex continues after compaction. Codex's `PreToolUse` handles only the `Bash` tool: it preserves other tool input and prepends session assignments with `export` on macOS/Linux or `$env:` on native Windows PowerShell when the shared `agent.shellSessionInjection` policy matches. Codex no longer needs `PostToolUse`. Its `SubagentStart` reads bounded candidate metadata from the Backend and returns the Codex `hookSpecificOutput` envelope. See [the shared Agent behavior](https://lorelum.com/en/docs/agent-setup#session-read-hints) and [configuration](https://lorelum.com/en/docs/configuration#agent-shell-session-identity) for what is recorded, the default policy, and its limits; those contracts are not owned by this Plugin.

The integration requests Pack names and descriptions, but not stack scopes, Pack roots, Practice bodies, or resource content. It does not install or update Packs, or automatically run `lore query` or `lore get`; the Skill makes those task-specific decisions. Missing CLI or malformed output degrades without blocking work. An untrusted Hook or a command that clears its environment may lose session binding.

## Supported features

Codex provides the Skill, Main Catalog, successful-read association, and new-subagent read hints. `SessionStart(source=compact)` additionally restores Main's historical read candidates; startup/resume do not also deliver them. Catalog (up to 20000 UTF-8 bytes / ~5000 approx tokens) and candidates (up to 2000 UTF-8 bytes / ~500 approx tokens) use independent recovery budgets. Missing candidates preserve the Catalog. No separate subagent Catalog is supplied. See the [capability comparison](https://lorelum.com/en/docs/agent-setup#host-capabilities) and [Codex guide](https://lorelum.com/en/docs/codex#supported-features).

## Integration scope

This Plugin is deliberately CLI-first: it uses the compiled `lore` executable together with the Lorelum Skill and Codex Hook. It does not bundle, configure, or call a local MCP server, and a local MCP wrapper is not a planned Plugin optimization. MCP is reserved for a separately approved future platform remote-retrieval service.

## Retrieval availability

`lore query` defaults to local semantic retrieval. A ready semantic query is the normal path; expected latency alone is not a reason to skip it, and this documentation makes no fixed-latency promise. The normal Skill path starts by issuing its targeted natural-language query; it does not preflight Backend, model, index, or status commands. A `data.state: "preparing"` response, an unavailable model, or an unavailable semantic index is a lifecycle state or actionable error, not evidence that no relevant Practice exists. Only after such a response does the caller follow the documented model or index recovery path and retry the same query. Use `--mode keyword` only for an intentional offline lookup or semantic-runtime diagnosis, and identify those results as keyword retrieval.

## Installation

This Plugin is a Codex adapter and uses the installed `lore` CLI on `PATH` for both the Catalog and read-Practice hints. An older CLI that does not understand a Hook event leaves that Hook empty without blocking work. The Plugin does not embed, build, or update the CLI. Bun is only required for maintainers running the source and test workflows. See the [Codex installation guide](https://lorelum.com/en/docs/codex) for public marketplace commands and [the development guide](../../../docs/development/plugins.md) for a checkout-backed development install.

### Windows notes

Native Windows Codex uses PowerShell for its agent commands. The Plugin invokes the compiled `lore` command directly and does not require Bun or Node on the user machine. Hooks are gated by review: after any change to `hooks.json`, re-trust them in the Codex plugin UI, otherwise Codex silently skips them.

## Local validation

From the repository root:

```powershell
python "$env:USERPROFILE\.codex\skills\.system\plugin-creator\scripts\validate_plugin.py" plugins\codex\lorelum
bun test plugins/codex/lorelum/scripts
```

The CLI and Store integration is connected end to end: the Hook runs `lore hook codex` against the LocalStore and renders the returned summaries. To smoke-check current source, install Packs into an isolated Store root, then pipe a Hook event through the source entrypoint. This source-only check requires Bun; an installed Plugin does not.

```powershell
'{"hook_event_name":"SessionStart"}' | bun packages/cli/src/main.ts hook codex --store-root D:\Temp\lore-e2e-store
```
