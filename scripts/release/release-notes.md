## Lorelum __RELEASE_TAG__

This release switches default semantic retrieval to multi-view with RRF60 fusion, adds official Antigravity (`agy`) host support with post-compaction recovery, introduces source-aware Pack browsing, batch updates, and opt-in offline Store migration, and adds Oh-My-Pi Practice todo reminders. It also reclaims idle native embedding memory after 60 seconds and fixes Windows Oh-My-Pi shell syntax selection and crashed-Backend process detection.

## New capabilities

### Default multi-view retrieval with RRF60 fusion

Default semantic queries, indexing, and post-install index sync now use `multi-view-vector` instead of `single-vector`. On a complete effective snapshot, default `multi-view-vector` queries fuse the top-50 multi-view vector and persisted BM25 candidates with equal-weight RRF60 before applying `topK`, reporting `ranking: rrf60`. Explicit vector requests (`--mode multi-view-vector`, `--mode single-vector`, or `query.retrievalMethod: single-vector`) and partial-index results return `ranking: vector`; `--mode keyword` remains offline. [#306](https://github.com/lorelum/lorelum/pull/306), [#311](https://github.com/lorelum/lorelum/pull/311)

In an evaluation on 1,000 frozen public engineering Issues, top-5 candidate sets with at least one directly applicable Practice increased from 343 to 544 (+261 gained, −60 lost) under blind model judging; the dataset has licensing limits, a 36-question blind answer evaluation had 33 ties, and 115 of the 1,000 items exceed `main`'s 4,096-codepoint query limit (refs [#310](https://github.com/lorelum/lorelum/issues/310), [#126](https://github.com/lorelum/lorelum/issues/126)). See the [query reference](https://lorelum.com/en/docs/reference/query) and [semantic retrieval configuration](https://lorelum.com/en/docs/configuration#semantic-retrieval-method).

### Official Antigravity (`agy`) Plugin and post-compaction recovery

Lorelum now ships a first-class Antigravity host Plugin (`plugins/agy/lorelum`, installable via `agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum`) backed by `lore hook agy`. Main conversations receive a bounded Installed Pack Catalog and optional async CLI update notices on `SessionStart`, macOS/Linux `run_command` tool calls associate `lore get` reads with the active session via `PreToolUse` without auto-approving commands, and `invoke_subagent` subagents receive originating-Main read-Practice candidates (`agent.subagentPackCatalog` defaults to `false`). [#317](https://github.com/lorelum/lorelum/pull/317)

After `/compact` or automatic compaction in an Antigravity Main conversation, `PreInvocation` detects the new checkpoint in the host transcript and re-injects the Installed Pack Catalog and bounded read-Practice candidates once per checkpoint using a lazy cursor under `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json`. If `lore` is missing or predates `lore hook agy`, `hooks.json` fails open so turns and commands continue without errors. [#323](https://github.com/lorelum/lorelum/pull/323), closes [#316](https://github.com/lorelum/lorelum/issues/316)

See the [Antigravity setup guide](https://lorelum.com/en/docs/agy) and [host capabilities](https://lorelum.com/en/docs/agent-setup#host-capabilities).

### Source-aware Pack browsing, batch updates, and offline Store migration

Users can now browse Packs in a Registry, check for updates, and update multiple Packs without remembering which Registry supplied each install:

- `lore registry packs [source]` lists each Pack in one Registry once at its highest SemVer (including prereleases), while unversioned installs still select the highest stable release.
- `lore pack outdated [names...]` checks Registry descriptors without downloading archives; directory snapshots (`--path`) report manual updates.
- `lore pack update`, `lore pack update <names...>`, and `lore pack update -i` update all, named, or interactively selected Packs. Unversioned batch updates only move forward; a failed Pack does not roll back successful ones, and scripts receive ordered `data.items` results with a nonzero exit on partial failure. Known failing sources never silently fall back to another Registry.
- `lore --store-root <path> pack migrate` converts an existing v1 Store offline to the name-based v2 layout (`packs/<name>/current`).

Single-Pack commands (including `--path`) preserve `data.pack.version`. [#313](https://github.com/lorelum/lorelum/pull/313)

See [managing Packs](https://lorelum.com/en/docs/packs) and the [Pack command reference](https://lorelum.com/en/docs/reference/packs).

### Streamlined host Skills, direct known-ID reads, and Oh-My-Pi Practice todo reminders

The shared Skill template, on-demand recovery reference (`references/semantic-query-recovery.md`), and host `/lore` commands (`cursor`, `workbuddy`, `zcode`) across all seven host Plugins were streamlined so Agents read known applicable Practice IDs directly with `lore get <practice-id>` before falling back to `lore query`, trigger broadly across non-trivial work (review, design, implementation, debugging, writing) rather than only planning, and keep Backend lease and trace-bounded recovery guidance on demand. [#318](https://github.com/lorelum/lorelum/pull/318)

In Oh-My-Pi, the Plugin registers `[query: ...]` and `[get: ...]` markers from committed todo tasks, carries pending reminders across todo rebuilds on the active session branch, consumes a bound lookup in one standalone foreground Bash call (`lore query "..." --todo P1` / `lore get <id> --todo P2`), and supports explicit cancellation via `lore reminder dismiss <id>` under native Bash approval. Update both the CLI and the Oh-My-Pi Plugin to use bound lookups and dismissal. [#309](https://github.com/lorelum/lorelum/pull/309), refs [#307](https://github.com/lorelum/lorelum/issues/307)

See the [Oh-My-Pi setup guide](https://lorelum.com/en/docs/omp) and [Oh-My-Pi todo reminders CLI note](https://lorelum.com/en/docs/agent-setup#cli-for-oh-my-pi-todo-reminders).

## Bug fixes and behavior changes

### Native embedding runtime reclaims idle memory

Long supported embedding requests could leave the native CPU runtime holding ~1.5 GiB across subsequent short requests and idle periods. The runtime now releases its loaded model and compute context after 60 seconds of continuous inactivity (`--sleep-idle-seconds 60`) while keeping the managed process alive, automatically reloading on the next encode. `model status` and repeated `model load` while ready do not wake the model; explicit `model unload` still stops the owned process. [#306](https://github.com/lorelum/lorelum/pull/306), closes [#305](https://github.com/lorelum/lorelum/issues/305)

On Apple M4 / macOS 15.7.1 arm64 with the fixed Q4_0 model and identical native settings, footprint dropped from ~1,553 MiB before idle to 29.74 MiB after the first idle window and 32.77 MiB after the second (~98.1% reduction), waking and completing a 2,012-token mixed batch in 1,002.35 ms (detailed method in [#306](https://github.com/lorelum/lorelum/pull/306)). This does not reduce active peak memory during a long request and is single-host/model evidence, not a cross-platform guarantee. See the [model reference](https://lorelum.com/en/docs/reference/model).

### Oh-My-Pi selects session identity syntax from the active shell

On Windows, Oh-My-Pi's ordinary embedded Bash tool runs POSIX commands, but the shell bridge previously chose PowerShell assignment syntax solely from the operating system, breaking session read association. Ordinary embedded Bash now uses POSIX syntax automatically, while external shells (`bash`/POSIX, PowerShell/`pwsh`, CMD, `fish`) are resolved from Oh-My-Pi's shell settings with an optional `agent.omp.shell` override. Unsafe CMD commands/session IDs and unknown shells fail open without rewriting. Update both the CLI and Oh-My-Pi Plugin for automatic selection. [#308](https://github.com/lorelum/lorelum/pull/308)

See [Oh-My-Pi external shell override](https://lorelum.com/en/docs/configuration#oh-my-pi-external-shell-override).

### Windows Backend recovery detects terminated processes

On Windows, a crashed Backend with a lingering open handle could still return a creation time from `OpenProcess` / `GetProcessTimes` and block crash recovery from starting a replacement daemon. `windowsProcessStartTime` now checks `WaitForSingleObject(handle, 0)` before reading creation time so exited processes are recognized immediately while keeping PID-reuse protection for live processes. [#314](https://github.com/lorelum/lorelum/pull/314)

## Documentation, site, and distribution updates

- Bilingual user documentation and READMEs were restructured around clear user journeys, documented repo-local Project Packs (`.lorelum/packs/`), standardized full Agent names, and replaced duplicated Pack catalog tables with links to the [official Knowledge Pack catalog](https://github.com/lorelum/lorelum-packs). The bilingual landing page was redesigned with Light and Dark modes and synced with `public-release.json`. [#312](https://github.com/lorelum/lorelum/pull/312), [#320](https://github.com/lorelum/lorelum/pull/320), [#321](https://github.com/lorelum/lorelum/pull/321), [#322](https://github.com/lorelum/lorelum/pull/322)
- CLI and all seven host Plugins (`agy`, `claude`, `codex`, `cursor`, `omp`, `workbuddy`, `zcode`) are prepared as `0.1.0-alpha.8` because every artifact changed in this release; independent versioning remains supported. Update each host Plugin through its host-native mechanism and start a new session.

## Upgrade and compatibility

From an `alpha.5` or later CLI managed by the official default-location installer, run `lore update` to inspect the release, then `lore update --apply` to upgrade explicitly. Older versions or custom/manual installations can use the exact-version installer below or their original install method.

**Backend protocol 5:** CLI envelope protocol remains **2**; Backend internal protocol is now **5** (up from **4**). An older incompatible daemon is not silently replaced during retrieval. Follow the guarded handoff:

```sh
lore backend stop --if-idle
```

Only if it reports `stopped`, run `lore backend start`, then retry your command. If deferred, let active work finish first rather than forcing an unconditional stop.

**Default retrieval method:** Users without an explicit `query.retrievalMethod` now use `multi-view-vector` (with `rrf60` fusion on complete snapshots). Existing `single-vector` artifacts and canonical Packs remain untouched; the first query under the new default may report `preparing` or `indexing` while the multi-view index builds. To keep `single-vector`, set `query.retrievalMethod: single-vector` in config or pass `--mode single-vector` per call.

**Pack Store v1 → v2 transition alpha:** Existing v1 Stores created by `0.1.0-alpha.7` or earlier continue to work for ordinary Pack installs and updates without migration (`packs/p-<name>/current`). Running `pack migrate` is **optional until the first beta**, which plans to remove v1 Store layout support and `pack migrate`. To convert an existing Store offline now:

```sh
lore pack migrate
# Or for a non-default Store:
lore --store-root <path> pack migrate
```

Migration moves Pack roots to `packs/<name>/current`, which **changes saved `packRoot` paths**—reacquire them with `lore pack list <name>` or `lore get` (if both `foo` and `p-foo` exist, an old saved path can point to the other Pack). Do not use a v1-only CLI on a migrated Store. New Pack admissions reject reserved Windows device names such as `con`; previously installed v1 entries remain readable and removable. See [Migrate an existing Store to the new layout](https://lorelum.com/en/docs/packs#migrate-an-existing-store-to-the-new-layout).

## Known limitations

- Antigravity (`agy`) real-host validation covered the `agy 1.5.23` CLI on macOS arm64; Antigravity App GUI/IDE surfaces and Windows hosts were not exercised. Windows `run_command` shell rewriting is intentionally a fail-open no-op, and `/swarm` workers on `agy 1.5.23` do not trigger user plugin hooks or load user plugin skills.
- Native Windows junction recovery after an interrupted `lore pack migrate` remains unverified (POSIX symlink recovery was verified).
- Oh-My-Pi todo reminders preserve explicitly registered lookups; whether the model registers a lookup, reads a Practice, or applies it remains model behavior.
- Idle embedding memory reclamation measurements are single-host/model (Apple M4 / macOS arm64 / Q4_0) and do not reduce active long-request peak memory; Linux and Windows idle reclamation was not measured.
- Release CI verifies archive integrity and basic Backend lifecycle on macOS, Linux, and Windows, not real-model inference or cross-platform retrieval quality.

## Install __RELEASE_TAG__

### macOS on Apple Silicon and Linux x64

```sh
curl -fsSL https://raw.githubusercontent.com/lorelum/lorelum/main/install.sh | sh -s -- --version __RELEASE_VERSION__
```

### Windows x64

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/lorelum/lorelum/main/install.ps1))) -Version __RELEASE_VERSION__
```

The installers download the matching archive and `SHA256SUMS`, verify the archive checksum, and install the complete release directory. Run the Windows command from an already-open PowerShell session so any error remains visible.

## Downloads

- lore-__RELEASE_VERSION__-darwin-arm64.tar.gz — macOS on Apple Silicon
- lore-__RELEASE_VERSION__-linux-x64.tar.gz — Linux x64
- lore-__RELEASE_VERSION__-win32-x64.zip — Windows x64
- lore-__RELEASE_VERSION__-darwin-arm64.metadata.json
- lore-__RELEASE_VERSION__-linux-x64.metadata.json
- lore-__RELEASE_VERSION__-win32-x64.metadata.json
- SHA256SUMS — checksums for every archive and metadata file

macOS on Apple Silicon is the priority and most thoroughly validated platform. Linux x64 and Windows x64 remain best-effort targets, not guarantees for every operating-system build, CPU or local security policy.

## Full changelog

[Compare v0.1.0-alpha.7 to __RELEASE_TAG__](https://github.com/lorelum/lorelum/compare/v0.1.0-alpha.7...__RELEASE_TAG__)

## Verification boundary

Release CI builds on macOS, Linux and Windows, verifies archive/metadata checksums, unpacks each archive, checks CLI/native version and CLI describe, and exercises packaged Backend start/status. These checks establish package integrity and basic lifecycle, not cross-platform semantic quality or real-model inference. Exact release-run, checksum and isolated public-installer smoke results belong in the release verification record.
