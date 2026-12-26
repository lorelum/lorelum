# Lorelum for DeepSeek Harness (dsh)

This is the first-party DeepSeek Harness integration for Lorelum. It brings relevant engineering Practices into the dsh desktop app, `dsh web`, and `dsh headless` when they can inform a task or decision, without loading every rule at once.

The current host integration contract is [agent-integration](../../../openspec/specs/agent-integration/spec.md); this README explains the dsh-specific distribution and operating model.

1. A compact **Installed Pack Catalog** makes locally available Knowledge Packs discoverable in each main session.
2. The bundled `lorelum` Skill uses that catalog as a routing hint, not as complete engineering rules or a hard filter.
3. At a material task or decision, the agent runs a targeted natural-language `lore query` before concluding that no guidance applies.
4. Before applying a Practice, the agent reads it in full with `lore get <practice-id>`.

## How it works

The package is a native dsh plugin bundle (`dsh.bundle.patch`) with no runtime dependencies and no build step. It uses only host services and the installed `lore` CLI:

- **Skill** — registers the generated `skills/lorelum/` directory through `ctx.skills`, so dsh's `skill` tool can load it with its relative `references/`. A same-named portable copy in `~/.agents/skills/lorelum` takes precedence; both come from the same source.
- **Catalog and read hints** — one `ctx.systemPrompt.context` snapshot per session, loaded by `lore hook dsh` in the awaited `system-prompt/assemble` waterfall and refreshed before the next model request (including `agent/request` right after automatic `agent/pre-step` or overflow compaction, ahead of synchronous `refreshContext()`). A main session gets the Catalog (plus an optional CLI update notice) on its first request; after a committed compaction it also gets its own read-Practice candidates. A subagent gets the candidates of its subagent tree's root session and, only with `agent.subagentPackCatalog: true` in `~/.lorelum/config.yaml`, the Catalog. dsh records the snapshot once and restores it after compaction, so the transcript never accumulates copies.
- **Session association** — dsh forbids plugins from rewriting tool input, but exports `DSH_SHELL=1` and `DSH_SESSION_ID` into every shell tool process. The CLI reads them directly, so every `lore get` in a dsh shell is recorded under the calling session (`agent.shellSessionInjection` does not apply). This works even without the plugin.

Every failure is non-blocking: a missing, old, or failing CLI leaves the session without Lorelum context and logs one warning.

## Installation

Install the `lore` CLI first and make sure `lore --version` works in the environment dsh starts with (restart the desktop app after installing the CLI). dsh installs plugins per profile.

Desktop app: **Plugins → Add plugin**, then enter

```text
github:lorelum/lorelum#main&path:/plugins/dsh/lorelum
```

CLI profiles:

```sh
# macOS / Linux
dsh plugin --profile web add "github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"
dsh plugin --profile headless add "github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"
```

```powershell
# Windows (PowerShell)
dsh plugin --profile web add '"github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"'
dsh plugin --profile headless add '"github:lorelum/lorelum#main&path:/plugins/dsh/lorelum"'
```

Remove with the Plugins page or `dsh plugin --profile <name> remove lorelum`. Removing the plugin keeps the CLI, Packs, and Backend data.

## Permissions

In dsh's default `workspace-write` permission preset:

- **Windows:** the sandboxed PowerShell tool cannot start `lore.cmd`. The Catalog and Skill still work (the plugin calls the CLI from the host process), but `lore query` / `lore get` in the shell need a session with a wider preset, for example `/permission danger-full-access`.
- **macOS:** the Seatbelt sandbox blocks file writes outside the workspace and temp directory. `lore pack list`, `lore get`, and `lore query` against an already-running local Backend work (with a non-fatal diagnostic log write warning), while starting the Backend or writing `~/.lorelum` state from inside the shell requires starting the Backend outside the sandbox (`lore backend start`) or widening the session's permission preset.

Lorelum does not change dsh permissions.

## Local validation

From the repository root:

```sh
bun test plugins/dsh packages/cli/src/hook/hosts/dsh.test.ts
dsh plugin --profile <dev-profile> add "$PWD/plugins/dsh/lorelum"
printf '%s\n' '{"event":"catalog","agentKind":"main"}' | bun packages/cli/src/main.ts hook dsh --store-root /tmp/lore-e2e-store
```
