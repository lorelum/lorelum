# Lorelum for Antigravity (agy)

This is the first-party Antigravity (`agy`) integration for Lorelum. It brings relevant engineering Practices into Antigravity App, Antigravity CLI (`agy`), and Antigravity IDE when they can inform a task or decision, without loading every rule at once.

The current host integration contract is [agent-integration](../../../openspec/specs/agent-integration/spec.md); this README explains the Antigravity-specific distribution and operating model.

1. A compact **Installed Pack Catalog** makes locally available Knowledge Packs discoverable in the Main session.
2. The Lorelum Skill uses that catalog as a routing hint, not as complete engineering rules or a hard filter.
3. At a material task, decision, verification, recovery, or completion moment, Antigravity uses a targeted natural-language semantic query before concluding that no guidance applies.
4. Before applying a Practice or claiming work follows it, Antigravity reads the full Practice with `lore get <practice-id>`.

Antigravity automatically exposes the bundled `lorelum` Skill as `/lorelum` in chat and loads it progressively from its frontmatter description.

## Supported features

Antigravity (`agy`) provides the Skill, Main Pack Catalog with optional async CLI update notices, `run_command` session association (macOS/Linux POSIX shells and Windows PowerShell), originating-Main read-Practice hints for subagents, opt-in subagent Pack Catalog via `agent.subagentPackCatalog: true` (default `false`), and Main-session post-compaction Catalog + read-candidate recovery via `PreInvocation`.

- **`SessionStart`** calls `lore hook agy`. Main sessions (`rootConversationId` absent or equal to `conversationId`) receive the bounded Installed Pack Catalog (up to 20000 UTF-8 bytes / ~5000 approx tokens) and an optional async CLI update notice. Subagent sessions (`rootConversationId !== conversationId`) receive bounded originating-Main read-Practice hints (up to 2000 UTF-8 bytes / ~500 approx tokens, without starting Backend) and receive Pack Catalog metadata only when `agent.subagentPackCatalog: true` is configured in `~/.lorelum/config.yaml`.
- **`PreInvocation`** calls `lore hook agy`. Main sessions incrementally scan `transcriptPath` for newly committed `type: "CHECKPOINT"` records and recover the bounded Installed Pack Catalog (up to 20000 UTF-8 bytes) together with Main's read-Practice candidates (independent 2000-byte budget), lazily persisting only `{ offset, lastCheckpointStep }` in `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json` once a checkpoint is recovered. Bare `/compact` recovers on the next user turn immediately; `/compact <instruction>` recovers on the following model step. Subagent sessions and ordinary turns return `{}`.
- **`PreToolUse`** (`matcher: "run_command"`) calls `lore hook agy`. When a command matches the shared `agent.shellSessionInjection` policy (default `lore-only`, optional `all-shell`) on macOS, Linux, or Windows, it returns `{"decision":"allow","overwrite":{"CommandLine":...}}` to inject `LORELUM_HOST_KEY` (`agy`) and `LORELUM_HOST_SESSION_ID` (POSIX `export` on macOS/Linux, PowerShell `$env:` on Windows) while delegating approval to Antigravity's normal permission policy. Any non-matching, unsupported-platform, missing/old CLI, or degraded path returns `{"decision":"allow"}` so Lorelum's Hook does not deny the command (Antigravity's own permission policy still applies).

See the [capability comparison](https://lorelum.com/en/docs/agent-setup#host-capabilities) and [Antigravity guide](https://lorelum.com/en/docs/agy).

## Integration scope

This Plugin is deliberately CLI-first: it uses the released `lore` CLI together with the bundled Skill and root `hooks.json`. It does not bundle, configure, or call a local MCP server (`mcp_config.json` is intentionally absent), and does not install, upgrade, or modify the `lore` CLI, Packs, models, or Antigravity settings.

## Installation

Install the `lore` CLI first and make sure `lore --version` works in the environment inherited by Antigravity.

```sh
agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum
agy plugin list
```

Plugins installed with `agy plugin install` unpack into `~/.gemini/config/plugins/lorelum` and sync across Antigravity App and Antigravity CLI. Start a new conversation after installing or updating.

To update in place, re-run the same `agy plugin install` command. To uninstall (preserving CLI, Packs, and Backend data):

```sh
agy plugin uninstall lorelum
```

## Local validation

From the repository root:

```sh
bun test plugins/agy/lorelum/scripts
agy plugin validate --strict --json ./plugins/agy/lorelum
```

Smoke-test the Hook ABI against an isolated Store:

```sh
printf '%s\n' '{"hookEventName":"SessionStart","conversationId":"demo","rootConversationId":"demo"}' \
  | bun packages/cli/src/main.ts hook agy --store-root /tmp/lore-e2e-store
```
