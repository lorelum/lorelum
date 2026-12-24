# Host Plugin checkout development

Read [Host Plugin conventions](./plugin-conventions.md) first. This guide is for working on the current host Plugin artifacts (Antigravity `agy`, DeepSeek Harness `dsh`, Claude Code, Codex, Cursor, WorkBuddy, ZCode, and omp) from a checkout; it does not define their public identities or marketplace schemas.

| Host | Source root | Plugin validation |
| --- | --- | --- |
| Codex | [`plugins/codex/lorelum`](../../plugins/codex/lorelum) | Codex validator and configuration tests |
| omp | [`plugins/omp/lorelum`](../../plugins/omp/lorelum) | Extension behavior tests and a real-host install |
| Antigravity (`agy`) | [`plugins/agy/lorelum`](../../plugins/agy/lorelum) | `agy plugin validate --strict`, configuration tests, and a real-host install |
| DeepSeek Harness (`dsh`) | [`plugins/dsh/lorelum`](../../plugins/dsh/lorelum) | Plugin behavior tests and a real-host profile install |
| Cursor | [`plugins/cursor/lorelum`](../../plugins/cursor/lorelum) | Configuration tests |
| WorkBuddy | [`plugins/workbuddy/lorelum`](../../plugins/workbuddy/lorelum) | Configuration tests and a real-host install |
| ZCode | [`plugins/zcode/lorelum`](../../plugins/zcode/lorelum) | Configuration tests and a real-host install |
| Claude Code | [`plugins/claude/lorelum`](../../plugins/claude/lorelum) | `claude plugin validate --strict`, configuration tests, and a real-host install |

All artifacts use the released `lore` executable. The CLI owns the Hook ABI and Catalog rendering; the Plugin owns host lifecycle matching and Skill guidance. Do not import Engine packages, read LocalStore files, duplicate retrieval/ranking logic, or add a local MCP wrapper.

## Hook code ownership

`packages/cli/src/main.ts` selects the Hook path before ordinary command parsing. `hook/command.ts` parses the invocation once, selects an explicit host endpoint, and assembles its dependencies. `hook/runner.ts` owns stdin/JSON/stdout and the error exit; the caller closes the process log runtime in `finally`.

- `hook/hosts/<host>.ts` owns native input interpretation, supported events, output envelopes, permission fields, and fallback responses. omp has a separate extension-bridge request contract; it is not another native session payload.
- `hook/services/` provides Catalog reads, shell session association, and read-hint context through narrow interfaces. It does not interpret host payloads. Catalog dependencies are resolved only when requested, including when an omp child Catalog is enabled; disabled requests do not touch Store services.
- `hook/pack-catalog.ts` remains the shared bounded metadata renderer. `backend/process-client.ts` connects to the verified running Backend without starting it; optional hint policy remains in `practice-hints/backend.ts`.
- Session snapshots and child-origin handoff remain in the omp extension. Session association and persisted read hints remain Backend-owned, not process-local CLI task state.

Keep host protocols in their endpoints instead of adding host branches to the runner or shared services. Tests exercise the production composition; they must not depend on removed per-host forwarding functions.

Colocate native protocol tests with `hook/hosts/<host>.ts`. Shared native alias and fallback cases live in `hook/hosts/native-protocol.test.ts`, not in one host's test file. Keep option parsing and ordinary CLI error routing in `hook/command.test.ts`, and transport/error-exit coverage in `hook/runner.test.ts`. Shared renderer, settings, and service tests remain next to their implementations. `hook/endpoint.test-helper.ts` is shared test support for invoking production composition; it does not replace a host endpoint.

## Verify source changes

After editing the shared Skill source or a genuine host adaptation, run:

```sh
bun run skills:generate
bun run skills:check
bun test scripts/skill-guidance
```

Review and commit the source and generated artifacts together. Do not edit an installed Plugin cache or a generated `SKILL.md` to maintain guidance. The content ownership and host-difference rules are in [Host Plugin conventions](./plugin-conventions.md#what-can-be-shared).

From the repository root:

```sh
bun test plugins/scripts plugins/agy/lorelum/scripts plugins/claude/lorelum/scripts plugins/codex/lorelum/scripts plugins/cursor/lorelum/scripts plugins/workbuddy/lorelum/scripts plugins/zcode/lorelum/scripts
bun test packages/cli/src/hook
bun test plugins/omp/lorelum
agy plugin validate --strict --json plugins/agy/lorelum
python3 "$HOME/.codex/skills/.system/plugin-creator/scripts/validate_plugin.py" \
  plugins/codex/lorelum
claude plugin validate plugins/claude/lorelum --strict
```

The Python validator is Codex-specific and may require PyYAML. If it is unavailable, report that separately; passing configuration tests are not a successful validator run. `claude plugin validate` requires the Claude Code CLI; when it is unavailable, treat the gap the same way and cover the artifact with the configuration tests until a real run is possible.

Smoke-test the source Hook with an isolated Store root:

```sh
printf '%s\n' '{"hookEventName":"SessionStart","conversationId":"probe","rootConversationId":"probe"}' \
  | bun packages/cli/src/main.ts hook agy --store-root /absolute/path/to/isolated-store

printf '%s\n' '{"hook_event_name":"SessionStart"}' \
  | bun packages/cli/src/main.ts hook codex --store-root /absolute/path/to/isolated-store

printf '%s\n' '{"hook_event_name":"sessionStart"}' \
  | bun packages/cli/src/main.ts hook cursor --store-root /absolute/path/to/isolated-store

printf '%s\n' '{"hook_event_name":"SessionStart"}' \
  | bun packages/cli/src/main.ts hook workbuddy --store-root /absolute/path/to/isolated-store

printf '%s\n' '{"hook_event_name":"SessionStart"}' \
  | bun packages/cli/src/main.ts hook zcode --store-root /absolute/path/to/isolated-store

printf '%s\n' '{"hook_event_name":"SessionStart"}' \
  | bun packages/cli/src/main.ts hook claude --store-root /absolute/path/to/isolated-store

printf '%s\n' '{"event":"catalog"}' \
  | bun packages/cli/src/main.ts hook omp --store-root /absolute/path/to/isolated-store
```

The WorkBuddy and Cursor identity rewrites can be smoke-checked the same way — pipe their tool events through the source entrypoint and confirm the rewritten command prefix:

```sh
printf '%s
' '{"hook_event_name":"PreToolUse","tool_name":"Bash","session_id":"probe","tool_input":{"command":"lore get sample.read"}}'   | bun packages/cli/src/main.ts hook workbuddy --store-root /absolute/path/to/isolated-store

printf '%s
' '{"hook_event_name":"preToolUse","tool_name":"Shell","conversation_id":"probe","tool_input":{"command":"lore get sample.read"}}'   | bun packages/cli/src/main.ts hook cursor --store-root /absolute/path/to/isolated-store
```

With a source-matched Backend running, executing the returned command records a candidate under `~/.lorelum/sessions/<hostKey>/<session id>/practice-reads.jsonl`; stopping the Backend keeps the `get` result unchanged and adds no record.

## Antigravity (`agy`) checkout install

Antigravity installs directly from the plugin directory without a repository-root marketplace file. Build the complete local CLI bundle first, validate the plugin strictly, and install from the checkout directory (use an isolated `HOME` during automated smoke checks so you do not overwrite your personal `~/.gemini/config/plugins/`):

```sh
bun run build:cli
agy plugin validate --strict --json ./plugins/agy/lorelum
agy plugin install ./plugins/agy/lorelum
PATH="$PWD/dist/release/darwin-arm64:$PATH" agy
```

Re-running `agy plugin install ./plugins/agy/lorelum` replaces the existing installation in place. Verify that:

1. A new Main session receives the Pack Catalog from `SessionStart`.
2. With Backend running on macOS/Linux or Windows, a `run_command` calling `lore get` injects `LORELUM_HOST_KEY` (`agy`) and `LORELUM_HOST_SESSION_ID` (POSIX `export` on macOS/Linux, PowerShell `$env:` on Windows) and records a read candidate under `~/.lorelum/sessions/agy/<conversationId>/practice-reads.jsonl`.
3. A spawned subagent receives originating-Main read candidates from `SessionStart` (`rootConversationId`) without Pack Catalog by default (`agent.subagentPackCatalog: false`), and receives both when `agent.subagentPackCatalog: true`.
4. After running `/compact` in Main, the next turn's `PreInvocation` recovers the bounded Pack Catalog and Main's read candidates once, persists `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json`, and returns `{}` on subsequent ordinary turns.
5. `agy plugin uninstall lorelum` removes the plugin while keeping the CLI, Packs, and Backend session data intact.

## DeepSeek Harness (`dsh`) checkout install

dsh installs a plugin into one profile from an absolute path. Use a dedicated development profile instead of `desktop`, which only the desktop app manages. The bundled CLI (`/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh` on macOS, `<install directory>/resources/runtime/cli/bin/dsh.cmd` on Windows) carries its own pnpm, so no global pnpm is needed:

```sh
bun run build:cli
dsh --profile lorelum-dev --from-default-profile headless --dump-default-config
dsh plugin --profile lorelum-dev add "$PWD/plugins/dsh/lorelum"
PATH="$PWD/dist/release/<target>:$PATH" dsh --profile lorelum-dev --json --permission-mode danger-full-access --approval-policy never "<task>"
```

The shipped `headless` template disables dsh's credential store. To reuse a model key saved in the desktop app, add `- id: credentials` / `disabled: false` and the desktop profile's model rows to the development profile's `cordis.patch.yml`; otherwise export the key the default route expects. Start the source-matched Backend with `backend start --current-build` in the same shell session that runs dsh. Verify that:

1. A new main session's context contains the Installed Pack Catalog and the `lorelum` Skill.
2. A shell check (`echo "$DSH_SHELL|$DSH_SESSION_ID"` in bash on macOS/Linux, or `echo "$env:DSH_SHELL|$env:DSH_SESSION_ID"` in PowerShell on Windows) prints `1|session-<uuid>`, and a successful `lore get` records a candidate under `~/.lorelum/sessions/dsh/session-<uuid>/`.
3. A `subagent` child receives the main session's candidates and no Catalog by default.
4. Under the default `workspace-write` preset, Windows PowerShell cannot start `lore.cmd` (Catalog and Skill still load), while macOS Seatbelt allows `lore pack list`/`lore get` and `lore query` against an externally started Backend (with a non-fatal diagnostic log write warning).
5. `dsh plugin --profile lorelum-dev remove lorelum` removes the plugin and leaves CLI and Backend data intact.

## Codex checkout install

The repository's Codex marketplace is `.agents/plugins/marketplace.json`. Do not enable a checkout-backed marketplace together with the remote `lorelum-plugins` marketplace: both offer `lorelum@lorelum-plugins` to Codex.

```sh
codex plugin marketplace list
codex plugin remove lorelum@lorelum-plugins
codex plugin marketplace remove lorelum-plugins
codex plugin marketplace add "$PWD"
codex plugin add lorelum@lorelum-plugins
```

For a local iteration, update the development-only cachebuster, reinstall the Plugin, then start a new task. Re-trust Hooks after changing `hooks/hooks.json`.

```sh
python3 "$HOME/.codex/skills/.system/plugin-creator/scripts/update_plugin_cachebuster.py" \
  plugins/codex/lorelum
codex plugin add lorelum@lorelum-plugins
```

Do not commit the cachebuster version. To return to the remote source, remove the checkout marketplace, add `lorelum/lorelum`, and reinstall the same selector.

## WorkBuddy checkout install

Headless engine runs (`node <install>/resources/app.asar.unpacked/cli/dist/codebuddy.js -p "…"`) do not load installed plugin Hooks by default; pass `--plugin-dir <path-to-plugins/workbuddy/lorelum>` to exercise the Hook chain in that mode. Verified with engine 2.137.1.

WorkBuddy discovers the checkout through the root `.codebuddy-plugin/marketplace.json`. The public install path and its desktop-registry caveats are documented in [the WorkBuddy guide](https://lorelum.com/en/docs/workbuddy); for local iteration, add the repository root as a marketplace with the embedded CodeBuddy CLI:

```sh
export WORKBUDDY_CONFIG_DIR=~/.workbuddy CODEBUDDY_CONFIG_DIR=~/.workbuddy
codebuddy plugin marketplace add "$PWD"
codebuddy plugin install lorelum@lorelum-plugins
```

`marketplace add` expects the repository root (it discovers the metadata directory inside); passing `.codebuddy-plugin` itself or the manifest file path is rejected. Fully quit and restart WorkBuddy after installing so the resident CLI host reloads the registry.

The marketplace entry version and `plugins/workbuddy/lorelum/.codebuddy-plugin/plugin.json` version must change together. Plugin Hooks are enabled automatically when the Plugin contributes one. Start a new task and verify that a SessionStart boundary provides the Pack Catalog; `/lore` should appear wherever the host surfaces plugin commands. For each local iteration, uninstall and reinstall from the marketplace so WorkBuddy reads the updated artifact. During automated checks keep to `--plugin-dir` or the checkout marketplace; do not write the user-level `~/.workbuddy` or `~/.codebuddy` registries.

## ZCode checkout install

ZCode discovers the checkout through the root `marketplace.json`. Add the repository root in **Settings → Plugin Management → Discover → +**, then install **Lorelum** from `lorelum-plugins`. The marketplace entry version and `plugins/zcode/lorelum/.zcode-plugin/plugin.json` version must change together.

Plugin Hooks are enabled automatically when the Plugin contributes one. Start a new session and verify that `/lore` is present and a SessionStart boundary provides the Pack Catalog. For each local iteration, uninstall and reinstall from Discover so ZCode reads the updated artifact.

## Claude Code checkout install

Claude Code discovers the checkout through the root `.claude-plugin/marketplace.json`. From a terminal:

```sh
claude plugin marketplace add "$PWD"
claude plugin install lorelum@lorelum-plugins
```

Both steps are also available in a session through `/plugin` and in the desktop app's plugin manager (`+ → Plugins`); the default install scope is the user account, with `--scope project` or `--scope local` as alternatives. The marketplace entry version and `plugins/claude/lorelum/.claude-plugin/plugin.json` version must change together, and Claude Code pins an installed Plugin until the manifest version changes — bump both for each iteration and run `claude plugin update lorelum@lorelum-plugins` (or Update now in `/plugin`).

Plugin Hooks are enabled automatically when the Plugin is installed. Plugins are unavailable in cloud and WSL sessions; verify in a local session that a SessionStart boundary provides the Pack Catalog and that `/lorelum:lorelum` appears in the skill list. The read-Practice hint chain adds two more verifications: a successful `lore get` in a shell tool call records a candidate under `~/.lorelum/sessions/claude/<session-id>/practice-reads.jsonl` (requires a running Backend), and a subagent started afterwards receives the bounded candidate hint. On macOS and Linux the Hook resolves the plain `lore` executable directly; on Windows, Hook commands run through Git Bash and the `|| lore.cmd` fallback in `hooks/hooks.json` is what makes the CLI shim resolvable; see [Host Plugin conventions](./plugin-conventions.md#claude-code-hook-declaration). When no `claude` CLI is available, iterate by uninstalling and reinstalling from the plugin manager.

## omp checkout install

To verify todo reminders before release, use the Plugin and CLI built from the same checkout. Add the checkout as an omp marketplace and build the complete local CLI bundle for semantic retrieval, as described in [the development guide](./README.md#normal-development-workflow).

```sh
bun run build:cli
omp plugin marketplace add "$PWD"
omp plugin install lorelum@lorelum-plugins
PATH="$PWD/dist/release/darwin-arm64:$PATH" omp
```

The final command selects this worktree's complete compiled CLI for this omp invocation only. Do not repoint the global `lore` or modify shell configuration. Use the complete directory for your target, keeping its native runtime adjacent. Do not enable both checkout and remote sources with the same marketplace name.

To diagnose a CLI mismatch, probe the CLI selected from that bundle in a separate shell. Set `candidate` to the absolute path of its `lore` executable (`lore.exe` on Windows):

```sh
"$candidate" reminder dismiss --help
printf '%s\n' '{"event":"read-reminder-directory","sessionId":"lorelum-capability-check"}' \
  | "$candidate" hook omp --store-root /absolute/path/to/isolated-store
```

The first command should show `Usage: reminder dismiss <id>`; the second should return JSON with a `directory` field without creating the session directory. These probes check the command and directory bridge, not bound lookup completion. In the same checkout installation, register a todo marker and verify that a bound lookup or an approved dismissal settles its ID in the original Bash call.

After changing extension or Skill files, reinstall the checkout Plugin with `--force` and start a new session. For release-style update detection, bump marketplace entry and package version together; the Plugin does not update the CLI.

Verify Skill and extension discovery, Main Catalog delivery, and invalidation at startup/reload/switch/branch/tree/compact: the next context reads once and subsequent requests reuse temporary snapshots without permanent messages or repeated queries. Query a concrete decision and get a real Practice in full. With Backend running, verify successful Bash gets record under `~/.lorelum/sessions/omp/<actual-session-id>/practice-reads.jsonl` and failed gets add nothing.

Using the final installed Plugin, an official Pack, and normal user provider configuration, capture actual task/eval provider payloads for both default `agent.subagentPackCatalog: false` and explicit `true`. Default children must contain only originating Main's successful-read metadata; enabled children additionally contain bounded Pack Catalog, never full Pack or Practice bodies. Include nested children retaining Main origin and child gets staying in their own records, not automatically joining Main. Missing origin must never guess candidates, but must not prevent explicitly enabled Catalog. Disabled `{}` is normal and must not read Store or warn. Candidate lookup is independent of the switch.

The CLI reads the setting on the next sub Catalog bridge call: a new child or the next session/compact refresh sees the change; ordinary requests reuse their lifecycle snapshot and Backend needs no restart. Do not change user configuration merely for verification; isolate the setting for the acceptance process. Check that absent child Catalog does not cause automatic Skill Pack listing, that missing CLI does not block tasks, and uninstall preserves Packs. Record versions, provider evidence, and platform coverage separately.
