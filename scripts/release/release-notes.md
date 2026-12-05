## Lorelum __RELEASE_TAG__

> **Upgrade with your coding agent** — copy and paste into your agent:
>
> ```text
> Read the Lorelum __RELEASE_TAG__ release notes (https://github.com/lorelum/lorelum/releases/tag/__RELEASE_TAG__) and https://lorelum.com/en/docs/agents.md, then upgrade my local Lorelum setup to __RELEASE_TAG__ following the Upgrading steps:
> 1. Update the `lore` CLI and safely restart the Backend with `--if-idle` if required.
> 2. Update my current host's Lorelum integration: update its official plugin, migrate from the generic `lorelum` skill if my host now has an official plugin, or update the generic skill if no official plugin exists.
> 3. Ask me before running optional migrations (such as Store migrations), removing custom setups, or changing my config.
> 4. When finished, summarize what you changed, the release highlights that actually affect my setup, and any manual step I still need to take (such as starting a new session or approving host hooks).
> ```

This release makes multi-view + BM25 hybrid retrieval the default, introduces the official **Antigravity** plugin, adds source-aware Pack browsing and batch updates, streamlines Skills across all seven hosts, and reclaims idle embedding model memory automatically.

## Highlights

### Smarter default retrieval (multi-view + RRF60 fusion)

Default semantic queries and indexing now use `multi-view-vector` instead of `single-vector`. Once an index is complete, `lore query` automatically fuses the top-50 multi-view vector and persisted BM25 candidates with equal-weight RRF60 (`ranking: rrf60`). Explicit vector modes (`--mode single-vector`, `--mode multi-view-vector`) and offline keyword mode (`--mode keyword`) continue to work as before. ([#306](https://github.com/lorelum/lorelum/pull/306), [#311](https://github.com/lorelum/lorelum/pull/311))

In a blind evaluation across 1,000 frozen public engineering issues, top-5 results with at least one directly applicable Practice rose from **343 to 544** (+261 gained, −60 lost; see [#311](https://github.com/lorelum/lorelum/pull/311) for the evaluation setup and bounds, refs [#310](https://github.com/lorelum/lorelum/issues/310), [#126](https://github.com/lorelum/lorelum/issues/126)).

→ [Query reference](https://lorelum.com/en/docs/reference/query) · [Semantic retrieval configuration](https://lorelum.com/en/docs/configuration#semantic-retrieval-method)

### Official Antigravity plugin

Lorelum now ships an official **Antigravity** (`agy`) plugin with full host integration:

```sh
agy plugin install https://github.com/lorelum/lorelum/tree/main/plugins/agy/lorelum
```

It injects the Installed Pack Catalog and optional CLI update notices into main conversations, tracks `lore get` reads on macOS/Linux without auto-approving shell commands, forwards read candidates to `invoke_subagent` subagents (`agent.subagentPackCatalog` defaults to `false`), and restores the catalog and read candidates after compaction. Hooks fail open if `lore` is missing or not yet upgraded. ([#317](https://github.com/lorelum/lorelum/pull/317), [#323](https://github.com/lorelum/lorelum/pull/323), closes [#316](https://github.com/lorelum/lorelum/issues/316))

→ [Antigravity setup guide](https://lorelum.com/en/docs/agy) · [Host capabilities](https://lorelum.com/en/docs/agent-setup#host-capabilities)

### Source-aware Pack browsing, batch updates, and offline Store migration

Installed Packs now remember where they came from, so you can browse a Registry, check for updates, and update Packs in batches without tracking registries by hand:

| Command | What it does |
| --- | --- |
| `lore registry packs [source]` | Lists each Pack in a Registry once at its highest SemVer (including prereleases); unversioned installs still pick the highest stable release. |
| `lore pack outdated [names...]` | Checks Registry descriptors for available updates without downloading archives. Local `--path` snapshots report as manual updates. |
| `lore pack update [names...] [-i]` | Updates all, named, or interactively selected Packs. Batch updates only move forward, keep successful updates if another Pack fails, and never silently switch registries. |
| `lore --store-root <path> pack migrate` | Converts an existing v1 Store offline to the cleaner `packs/<name>/current` layout (see [Upgrading](#upgrading) below). |

Single-Pack commands (including `--path`) keep their existing `data.pack.version` JSON shape; batch checks and updates return ordered `data.items`. ([#313](https://github.com/lorelum/lorelum/pull/313))

→ [Managing Packs](https://lorelum.com/en/docs/packs) · [Pack command reference](https://lorelum.com/en/docs/reference/packs)

### Leaner Skills across all 7 hosts & Oh-My-Pi todo reminders

- **Direct known-ID reads & leaner Skills:** The generated `lorelum` Skill and host `/lore` commands (**Cursor**, **WorkBuddy**, **ZCode**) were trimmed across all seven hosts. When the Pack Catalog, a read hint, or the user already provides an exact Practice ID, Agents now call `lore get <practice-id>` directly instead of running an unnecessary `lore query` first. Activation also covers everyday engineering tasks (review, design, implementation, debugging, writing) rather than only planning, while detailed recovery and lease steps stay in the on-demand reference. ([#318](https://github.com/lorelum/lorelum/pull/318))
- **Oh-My-Pi Practice todo reminders:** In **Oh-My-Pi**, todo items marked with `[query: ...]` or `[get: ...]` are tracked on the active session branch and preserved across todo rebuilds. Agents can settle a reminder in one foreground Bash call (`lore query "..." --todo P1` / `lore get <id> --todo P2`) or dismiss it explicitly with `lore reminder dismiss <id>` under native approval. Update both the CLI and the Oh-My-Pi plugin to use bound lookups and dismissal. ([#309](https://github.com/lorelum/lorelum/pull/309), refs [#307](https://github.com/lorelum/lorelum/issues/307))

→ [Oh-My-Pi setup guide](https://lorelum.com/en/docs/omp) · [Oh-My-Pi todo reminders CLI note](https://lorelum.com/en/docs/agent-setup#cli-for-oh-my-pi-todo-reminders)

## Fixes and improvements

- **Idle embedding memory reclamation:** After 60 seconds of inactivity, the native embedding runtime releases its loaded model and compute buffers while keeping the managed process alive, automatically reloading on the next encode (`model status` does not wake it). On Apple M4 (macOS arm64, Q4_0 model), idle footprint dropped from **~1.55 GiB to ~30 MiB** (~98% reduction), waking and encoding a 2,012-token batch in ~1.0s (peak memory during active long requests is unchanged; see [#306](https://github.com/lorelum/lorelum/pull/306), closes [#305](https://github.com/lorelum/lorelum/issues/305), [model reference](https://lorelum.com/en/docs/reference/model)).
- **Oh-My-Pi active shell detection on Windows:** Fixed Windows read-session association where Oh-My-Pi's embedded Bash tool ran POSIX commands while the bridge emitted PowerShell syntax. Embedded Bash now uses POSIX automatically; external shells (`bash`/POSIX, PowerShell/`pwsh`, CMD, `fish`) follow Oh-My-Pi's shell settings with an optional `agent.omp.shell` override. Update both the CLI and the Oh-My-Pi plugin for automatic detection. ([#308](https://github.com/lorelum/lorelum/pull/308), [configuration](https://lorelum.com/en/docs/configuration#oh-my-pi-external-shell-override))
- **Windows Backend crash recovery:** Fixed an issue where a crashed Backend with a lingering open handle could still look alive on Windows and block recovery from launching a replacement daemon. ([#314](https://github.com/lorelum/lorelum/pull/314))
- **Refreshed bilingual docs & website:** Restructured the English and Chinese guides (including repo-local `.lorelum/packs/` Project Packs), replaced static Pack tables with direct links to the [official Knowledge Pack catalog](https://github.com/lorelum/lorelum-packs), and launched the redesigned Light/Dark landing page. ([#312](https://github.com/lorelum/lorelum/pull/312), [#320](https://github.com/lorelum/lorelum/pull/320), [#321](https://github.com/lorelum/lorelum/pull/321), [#322](https://github.com/lorelum/lorelum/pull/322))

## Upgrading

1. **Update the CLI and host Plugins:** If you installed `alpha.5` or later with the official installer, run `lore update` to inspect the release and `lore update --apply` to upgrade. All seven host Plugins (**Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Oh-My-Pi**, **WorkBuddy**, **ZCode**) were updated to `0.1.0-alpha.8`—update your host Plugin through its native mechanism and start a new session.
2. **Restart an older Backend (protocol 5):** Backend internal protocol bumped from **4** to **5** (CLI JSON envelope stays **2**). If an older daemon is running, hand off cleanly:

   ```sh
   lore backend stop --if-idle
   ```

   Once it reports `stopped`, run `lore backend start` and retry your command. If it reports `deferred`, wait for active work to finish first.
3. **First query on the new default retrieval:** Without an explicit `query.retrievalMethod`, Lorelum now builds and queries the `multi-view-vector` index on first use while leaving existing `single-vector` artifacts untouched. To keep `single-vector`, set `query.retrievalMethod: single-vector` in config or pass `--mode single-vector`.
4. **Optional Pack Store v1 → v2 migration (transition alpha):**
   - Existing v1 Stores (`0.1.0-alpha.7` and earlier) continue to work normally for installs and updates—**running `pack migrate` is optional until the first beta**, which plans to remove v1 Store support and `pack migrate`.
   - To migrate an existing Store offline now:

     ```sh
     lore pack migrate
     # For a non-default Store:
     lore --store-root <path> pack migrate
     ```

   - Migration moves Pack roots from `packs/p-<name>/current` to `packs/<name>/current`, which **changes saved `packRoot` paths**—reacquire them with `lore pack list <name>` or `lore get` (if both `foo` and `p-foo` exist, an old saved path can point to the other Pack). Do not open a migrated Store with a v1-only CLI. New Pack names also reject reserved Windows device names such as `con` (existing v1 entries remain readable and removable). See [Migrate an existing Store to the new layout](https://lorelum.com/en/docs/packs#migrate-an-existing-store-to-the-new-layout).

## Notes and known limits

- **Antigravity:** Live host validation covered the `agy` CLI on macOS arm64; App GUI/IDE surfaces and Windows hosts were not exercised. Windows `run_command` rewriting is a fail-open no-op, and `/swarm` workers on `agy 1.5.23` do not run user plugin hooks or load user plugin skills.
- **Pack migration on Windows:** Interrupted-migration recovery was verified on POSIX symlinks; native Windows junction recovery remains unverified.
- **Idle memory measurements:** Measured on Apple M4 / macOS arm64 with the Q4_0 model; Linux and Windows idle reclamation was not separately benchmarked.
- **Release CI scope:** Release CI builds and verifies archive checksums, unpacked CLI/native versions, `lore describe`, and Backend `start`/`status` on macOS, Linux, and Windows; it does not run live model inference or cross-platform retrieval quality suites.

## Install __RELEASE_TAG__

### macOS on Apple Silicon and Linux x64

```sh
curl -fsSL https://raw.githubusercontent.com/lorelum/lorelum/main/install.sh | sh -s -- --version __RELEASE_VERSION__
```

### Windows x64

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/lorelum/lorelum/main/install.ps1))) -Version __RELEASE_VERSION__
```

Run the Windows command from an already-open PowerShell session so any error remains visible.

## Downloads

- `lore-__RELEASE_VERSION__-darwin-arm64.tar.gz` — macOS on Apple Silicon *(priority platform)*
- `lore-__RELEASE_VERSION__-linux-x64.tar.gz` — Linux x64 *(best-effort)*
- `lore-__RELEASE_VERSION__-win32-x64.zip` — Windows x64 *(best-effort)*
- `lore-__RELEASE_VERSION__-darwin-arm64.metadata.json`
- `lore-__RELEASE_VERSION__-linux-x64.metadata.json`
- `lore-__RELEASE_VERSION__-win32-x64.metadata.json`
- `SHA256SUMS` — SHA-256 checksums for every archive and metadata file

## Full changelog

[Compare v0.1.0-alpha.7 to __RELEASE_TAG__](https://github.com/lorelum/lorelum/compare/v0.1.0-alpha.7...__RELEASE_TAG__)
