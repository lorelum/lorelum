# Host Plugin conventions

Use this page before adding, moving, or releasing a Lorelum host Plugin. It defines the names and source layout that Lorelum controls; each host keeps its own manifest, marketplace format, lifecycle events, and permission model.

## Identity and layout

| Concept | Rule | Current examples |
| --- | --- | --- |
| Product ID | Always `lorelum`; this is the user-facing Plugin and Skill identity. | Codex, omp, Antigravity (`agy`), DeepSeek Harness (`dsh`), WorkBuddy, ZCode, Cursor, and Claude Code use `lorelum`. |
| Host key | Lowercase kebab-case; it identifies the host adapter, not the product. | `codex`, `omp`, `agy`, `dsh`, `workbuddy`, `zcode`, `cursor`, `claude` |
| Source root | `plugins/<hostKey>/lorelum/` | [`plugins/codex/lorelum`](../../plugins/codex/lorelum), [`plugins/omp/lorelum`](../../plugins/omp/lorelum), [`plugins/agy/lorelum`](../../plugins/agy/lorelum), [`plugins/dsh/lorelum`](../../plugins/dsh/lorelum), [`plugins/workbuddy/lorelum`](../../plugins/workbuddy/lorelum), [`plugins/zcode/lorelum`](../../plugins/zcode/lorelum), [`plugins/cursor/lorelum`](../../plugins/cursor/lorelum), [`plugins/claude/lorelum`](../../plugins/claude/lorelum) |
| Marketplace | A host-owned registration file with its host-native schema (when the host supports repo-hosted marketplaces; Antigravity installs directly from its plugin directory; DeepSeek Harness installs the package per profile). | [Codex registration](../../.agents/plugins/marketplace.json), [omp registration](../../.omp-plugin/marketplace.json), [WorkBuddy registration](../../.codebuddy-plugin/marketplace.json), [ZCode registration](../../marketplace.json), [Cursor registration](../../.cursor-plugin/marketplace.json), [Claude Code registration](../../.claude-plugin/marketplace.json) |
| Selector | Unique inside the host marketplace. It is not a global key across hosts. | `lorelum@lorelum-plugins` |
| Release version | Each host uses its native version fields. When the marketplace participates in update detection, its entry version MUST equal the native manifest version. | Cursor `.cursor-plugin/marketplace.json`, WorkBuddy `.codebuddy-plugin/marketplace.json`, ZCode `marketplace.json`, Claude Code `.claude-plugin/marketplace.json`, and their `plugin.json` manifests |

Do not encode a host name into the public Plugin ID merely because the source directory is host-specific. `lorelum-zcode` is an implementation path, not a product identity. Conversely, do not use a marketplace name or a host cache path as a repository directory convention.

## What can be shared

Edit the shared content under `scripts/skill-guidance/content/`, then regenerate and check the installation files:

```sh
bun run skills:generate
bun run skills:check
```

Commit the content source and generated files together. `skills/lorelum/` and every `plugins/<hostKey>/lorelum/skills/lorelum/` are complete, generated installation artifacts, not independently edited sources. Each carries its own relative recovery reference; loading it does not require the source checkout, generator, Hook success, or a CLI-managed content locator. End users install through their existing host mechanism and do not run these commands.

`scripts/skill-guidance/profiles.ts` owns only real host differences: native frontmatter descriptions (injected Pack Catalog, `/lore` command, or omp todo availability), the subagent Catalog rule shared by `omp` and `agy`, and `omp`'s todo-reminder protocol. Ordinary hosts and the portable Skill share one visible-Catalog discovery rule; core get-first/query retrieval, resource lookup, and the on-demand recovery reference (diagnostics, semantic recovery, feedback draft, and Backend leases) share one source across every target.

Before adding an adapter difference, establish why it exists from the current host contract, implementation, and tests. A stale instruction, an internal Hook implementation detail (such as Cursor's asynchronous `sessionStart`), or prose already carried by CLI/Hook output (such as read-Practice hint framing) does not belong in a host override. Use [Skill guidance fixtures](./skill-guidance-fixtures.md) to check the resulting behavior.

The read-only check reports stale or missing artifacts without repairing them. It also compares the profiles with actual Plugin directories, so adding a host without deciding its guidance fails instead of silently excluding it. The same check runs in `bun test`; CI never generates and hides an uncommitted update.

The released `lore` CLI owns Pack Catalog retrieval, semantic query behavior, Practice reads, and the shared Catalog renderer. A host Hook calls a narrow `lore hook <hostKey>` ABI rather than importing Engine or Store code.

## What must remain host-native

Keep these inside `plugins/<hostKey>/lorelum/` and maintain them independently:

- manifest location and schema;
- marketplace registration file and update metadata;
- Hook matcher, payload/envelope translation, environment variables, execution mode, and any platform wrapper the host genuinely requires;
- commands, rules, agents, UI, or runtime-plugin modules that exist only in that host;
- install, trust, update, and recovery documentation; and
- configuration and real-host smoke tests.

Do not create a generic manifest or copy a host-only field into another marketplace just because the names look compatible. Lorelum remains CLI-first: host artifacts use the released CLI plus native Skills/Hooks and do not add a local MCP surface.

### ZCode Hook declaration

ZCode automatically loads a Plugin's `hooks/hooks.json`. Do not duplicate that discovery path as `"hooks": "hooks"` in `.zcode-plugin/plugin.json`: the manifest field means an inline Hook object or an exact Hook-file path, so a directory value is diagnosed as an unreadable Hook file. Keep the Hook matcher and `process`/`command` configuration only in `hooks/hooks.json` unless a verified ZCode manifest contract requires an additional source.

### WorkBuddy Hook declaration

WorkBuddy also discovers a Plugin's `hooks/hooks.json` automatically, and its manifest `hooks` field carries the same inline-object-or-file-path meaning, so the same duplication trap applies to `.codebuddy-plugin/plugin.json`. WorkBuddy Hooks use the host-native `command` form only: the schema (verified in the WorkBuddy 5.5.6 desktop, engine `@tencent-ai/codebuddy-code` 2.137.1) has no `commandWindows` and no `additionalContextLimit` key — unknown keys are silently stripped — so neither field may ship. WorkBuddy executes Hook commands through Git Bash on Windows (the desktop bundles a PortableGit and injects it into PATH), which is why every command carries the `lore hook workbuddy || lore.cmd hook workbuddy` chain instead of a platform-keyed variant. The SessionStart command degrades to `{"continue":true}`; the per-tool-call `PreToolUse` command (matcher `^Bash$`) is wrapped fail-open so a missing or old CLI prints `{}` instead of blocking the tool call.

WorkBuddy compiles SessionStart matchers as a regular expression (`RegExp(matcher).test(source)`), not as a `|`-split exact-token list: keep the plain alternation `startup|resume|clear|compact`, which covers all four session sources, and avoid forms that would accidentally match more (an anchored `^(startup|resume|clear|compact)$` also works, but is no longer required). WorkBuddy dispatches a `SubagentStart` event but discards Hook stdout, so the Plugin registers no SubagentStart Hook and `lore hook workbuddy` answers that event with an empty no-op.

### Cursor Hook declaration

Cursor's hooks schema is its own: `{ "version": 1, "hooks": { "<event>": [...] } }` with camelCase event names, a `command` string, and a seconds-based `timeout` (verified in Cursor 3.21.16). Hook commands run fail-open by default (`failClosed` is absent), and on Windows they execute through PowerShell with the payload piped on stdin, where the `lore.cmd` shim resolves by name — so the bare command `lore hook cursor` needs no wrapper and no platform variant. The terminal tool is named `Shell`, so the identity rewrite hangs off a `preToolUse` entry with matcher `^Shell$`; Cursor applies the flat `updated_input` response field without a permission decision. Cursor's `sessionStart` accepts no matcher, and its `subagentStart` response cannot inject context, so no subagent Hook is registered.

### Claude Code Hook declaration

Claude Code discovers a Plugin's `skills/` and `hooks/hooks.json` from their conventional directories, and the manifest `hooks` field carries the same inline-object-or-file-path meaning as ZCode/WorkBuddy, so `.claude-plugin/plugin.json` declares no path pointers and no `hooks` field. The marketplace registration additionally requires an `owner` object that the other host schemas do not have. Do not ship a `commands/` directory: Claude Code positions commands as the legacy form of skills, and the plugin-namespaced Skill `/lorelum:lorelum` is the single explicit entry.

Claude Code Hooks use the shell `command` form. Use the chained command `lore hook claude || lore.cmd hook claude` rather than a bare `lore` invocation or the exec (`args`) form: on macOS and Linux the first term resolves the plain `lore` executable and short-circuits; the second term only covers Windows, where Claude Code runs Hook commands through Git Bash and the Windows installer's `lore.cmd` shim resolves only with its extension (a bare `lore` fails with command-not-found), while the exec form cannot spawn `.cmd`/`.bat` shims at all. No `commandWindows` or `additionalContextLimit` field exists in the Claude Code Hook schema — omit both. SessionStart matchers are exact-token lists; include `fork` (`startup|resume|clear|compact|fork`) because a forked session loses the injected Catalog. Claude Code treats every Hook failure as non-blocking (the session continues), and `lore hook claude` additionally degrades its own failures to `{"continue":true}` with exit code 0, so a wrapper fallback is not used; a missing CLI stays visible as the shell's non-zero exit.

The read-Practice hint chain adds two Hook entries. `PreToolUse` matches the exact token list `Bash|PowerShell` (Claude Code may run shell commands through its PowerShell tool — without Git Bash on Windows the Bash tool is not registered at all) and rewrites the command with session identity; unlike Codex, the rewrite syntax keys on the tool name rather than the platform — the Bash tool runs through a POSIX-style shell even on Windows, so it always gets `export` assignments, and the PowerShell tool always gets `$env:` assignments. The rewrite response carries `updatedInput` without a `permissionDecision`, so Claude Code's normal permission flow still evaluates the rewritten command; Codex's existing `"allow"` shape is unchanged. Because these two Hooks fire on every shell tool call and every subagent start, their commands use the fail-open wrapper (CLI missing or exiting non-zero prints `{}`) instead of the bare `||` chain, and the PreToolUse wrapper additionally normalizes a legacy `{"continue":true}` degrade to `{}`. `SubagentStart` declares no matcher so every subagent type can receive the bounded hint.

### Antigravity (`agy`) Hook and layout declaration

Antigravity native plugins place `plugin.json` and `hooks.json` directly at the plugin root (`plugins/agy/lorelum/plugin.json` and `plugins/agy/lorelum/hooks.json`). Do **not** place hooks under `hooks/hooks.json`: native plugins skip extension staging and only load root `hooks.json`. Do not add a repository-root marketplace file for `agy`; users install directly via `agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum` or a local directory.

`hooks.json` maps a top-level named hook group (`"lorelum"`) to event entries: `SessionStart` is a flat handler array, and `PreToolUse` groups handlers under `{ "matcher": "run_command", "hooks": [...] }`. Antigravity has no `commandWindows` field (Unix runs `sh -c`, Windows runs `cmd /c`), and live probing confirmed `PreToolUse` fails closed on non-zero exit (such as an older CLI returning exit 2 or `lore` missing from `PATH`). Both hook commands therefore use a cross-shell `||` fail-open fallback (`command printf` on POSIX shells, PowerShell `Write-Output` on Windows `cmd`) emitting `{}` for `SessionStart` and `{"decision":"allow"}` for `PreToolUse`.

Antigravity payloads are camelCase (`hookEventName`, `conversationId`, `rootConversationId`, `toolCall.args.CommandLine`). `SessionStart` fires for both Main and subagents: when `rootConversationId` is present and differs from `conversationId`, `lore hook agy` treats the session as a subagent, fetches originating-Main read hints using `rootConversationId`, and consults `agent.subagentPackCatalog` (default `false`); if opt-in Catalog loading fails after hints are retrieved, the hints are still preserved. `PreToolUse` MUST always return `{"decision":"allow"}` (with optional `overwrite.CommandLine` using POSIX `export` on macOS/Linux and PowerShell `$env:` on Windows) because Antigravity denies tool calls when `PreToolUse` returns `{}`.

### omp extension declaration

omp discovers the Plugin through `.omp-plugin/marketplace.json` and loads the entry listed in `package.json.omp.extensions`. The marketplace uses a relative source string and requires `owner`; its entry version must match the package version. Package the Skill in the conventional `skills/` directory.

The extension uses `context` for temporary Catalog and child read-hint metadata, lifecycle callbacks for invalidation, and `tool_call` for Bash session association. Main always receives Catalog; sub Catalog is CLI-controlled by boolean `agent.subagentPackCatalog` (default false), not by extension-side file reads. Explicitly mark sub requests and accept `{}` as normal disabled output. Capture the originating Main session at native task/eval dispatch and carry it through all nested children; verify direct-parent identity without replacing that origin. Each child's gets stay its own. Child event buses are not shared. Use user messages because omp converts ordinary custom messages to developer priority. Preserve permissions and command-local environment changes. See [Host Hooks](../cli/hook.md#omp-extension-bridge).

### dsh bundle declaration

DeepSeek Harness has no marketplace file. `plugins/dsh/lorelum/package.json` is both the bundle (`dsh.bundle.patch` → `cordis.patch.yml`, which inserts the `lorelum` row) and the plugin module (`lib/index.js`). Keep it free of `dependencies`, `peerDependencies`, and build scripts: profiles use `autoInstallPeers: false`, and Git-subdirectory installs would otherwise need dsh's build approval. Reach host services only through `inject` and `ctx.get()`, never by importing `@deepseek-ai/*` packages; mirror the few constants you need (such as the bundled Skill rank) with a comment. `engines.dsh` is the compatibility gate dsh enforces at install and startup.

The plugin calls `lore hook dsh` from the awaited `system-prompt/assemble` waterfall and serves the result through `ctx.systemPrompt.context`, so dsh owns snapshot recording and post-compaction restore. dsh forbids tool-input rewriting; session association comes from the CLI reading `DSH_SHELL`/`DSH_SESSION_ID`, so no shell bridge exists. See [Host Hooks](../cli/hook.md#dsh-extension-bridge).

## Add a host only when it has a real integration need

1. Confirm the host's official install root, manifest/marketplace contract, trust or permission flow, update mechanism, and command capability.
2. Decide whether `skills/lorelum/` alone solves the user need. Add a Plugin only for a concrete host-native capability such as a session Hook or command.
3. Create `plugins/<hostKey>/lorelum/` only after those facts are verified; do not add placeholder directories for a future host.
4. Keep the public product ID `lorelum`, register only that host's artifact in its native marketplace, and add focused configuration tests for the mapping.
5. Add matching user documentation in English and Chinese. It should explain install, first use, update, and recovery; protocol and source details belong in maintainer material.
6. Validate the portable Skill behavior, host configuration, released-CLI boundary, and a clean host install before claiming support.

The current behavioral contracts are [agent integration](../../openspec/specs/agent-integration/spec.md) and [plugin distribution](../../openspec/specs/plugin-distribution/spec.md).
