## Lorelum __RELEASE_TAG__ (macOS Apple Silicon Preview)

> **Platform notice:** This is an early preview release shipping **macOS Apple Silicon (`darwin-arm64`)** archives only. Linux x64 and Windows x64 builds are not included in `__RELEASE_TAG__` and will be delivered in the upcoming multi-platform release (`lore update` on Linux and Windows automatically skips releases without a matching target archive).

> **Upgrade with your coding agent** — copy and paste into your agent:
>
> ```text
> Read the Lorelum __RELEASE_TAG__ release notes (https://github.com/lorelum/lorelum/releases/tag/__RELEASE_TAG__) and https://lorelum.com/en/docs/agents.md, then upgrade my local Lorelum setup on macOS Apple Silicon to __RELEASE_TAG__ following the Upgrading steps:
> 1. Before upgrading the CLI, check whether my Store still uses the legacy v1 layout (`packs/p-<name>/current`); if so, stop and ask me before migrating via `v0.1.0-alpha.8`.
> 2. Update the `lore` CLI and safely restart the Backend with `--if-idle` if required (protocol bumped to 6).
> 3. Update my current host's Lorelum integration: update its official plugin to `__RELEASE_VERSION__`, migrate from the generic `lorelum` skill if my host has an official plugin, or update the generic skill otherwise.
> 4. Ask me before running optional migrations, removing custom setups, or changing my config.
> 5. When finished, summarize what you changed, the release highlights that actually affect my setup, and any manual step I still need to take (such as starting a new session or approving host hooks).
> ```

This preview brings early access to the new first-party **Metal embedding runtime** (`liblore_embed`), **SQLite WAL single-master** storage and full-stack startup/query optimizations, **fair independent UTF-8 byte budgets** for Hook Pack Catalogs and read hints, **concurrent query-priority embedding**, **`lore hint`** session working-set controls, **compact `--help`**, and the **Practice triggers** foundation & offline explain CLI.

## Highlights

### First-party Apple Metal embedding runtime (`liblore_embed`)

`darwin-arm64` replaces the bundled CPU-only `llama-server` (~12.58 MB, HTTP loopback) with Lorelum's first-party `liblore_embed` (`lore-model`, ~264 KB, framed binary `stdin/stdout` pipe) accelerated by **Apple Metal GPU** with automatic Accelerate CPU fallback. ([#335](https://github.com/lorelum/lorelum/pull/335), [#337](https://github.com/lorelum/lorelum/pull/337), closes [#330](https://github.com/lorelum/lorelum/issues/330))

- On Apple M4 (`darwin-arm64`, `granite-q4_0.gguf`), full end-to-end semantic index rebuild across 9 official Knowledge Packs (132 Practices, 107,127 tokens) dropped from **13.7 s to 1.77 s (7.7× speedup)** while keeping `ENCODING_ID` and existing semantic indexes compatible (`minCos = 0.999817`, `meanCos = 0.999906`; see [#335](https://github.com/lorelum/lorelum/pull/335) for measurement details).

### Fair UTF-8 byte budgets for Pack Catalog & read hints, plus query-priority embedding

- **Independent fair Hook budgets:** Replaced the old shared 4,000-character alphabetical truncation with independent UTF-8 byte budgets: **20,000 UTF-8 bytes** (~5,000 approx tokens) for the Hook Pack Catalog and **2,000 UTF-8 bytes** (~500 approx tokens) for read-Practice hints. Oversized early Packs now truncate only themselves via max-min fair allocation instead of starving later Packs, and redundant `Stack scope` lines are omitted from the Hook Catalog (still available in `lore pack list --details`). Updated **Codex** (`additionalContextLimit: 6000`) and **Oh-My-Pi** bridge limits to match. ([#364](https://github.com/lorelum/lorelum/pull/364), closes [#353](https://github.com/lorelum/lorelum/issues/353))
- **Concurrent query-priority embedding queue:** Parallel `lore query` calls (from concurrent tool calls, subagents, or multiple sessions) no longer fail immediately with `embedding.busy`. Requests now wait in a bounded priority queue (cap 32) that prioritizes foreground `query` embeddings ahead of background document indexing batches. ([#365](https://github.com/lorelum/lorelum/pull/365), closes [#355](https://github.com/lorelum/lorelum/issues/355))
- **Sharper Skill retrieval guidance:** Updated the shared `lorelum` Skill across all hosts so Agents split unrelated engineering concerns into focused per-boundary `lore query` calls, follow up when reading code or diffs exposes new boundaries, and invoke every `lore get <practice-id>` as a standalone untruncated command (avoiding shell loops or `head`/`sed` pipelines that silently clip Practice bodies). ([#366](https://github.com/lorelum/lorelum/pull/366), [#369](https://github.com/lorelum/lorelum/pull/369), closes [#350](https://github.com/lorelum/lorelum/issues/350), [#368](https://github.com/lorelum/lorelum/issues/368))

### Session read-hint working set (`lore hint`) & two-tier rendering

Long conversations now retain earlier key Practices instead of letting recent bursts evict them:

- **Two-tier default rendering:** Keeps the top 3 active read-Practice hints (pinned items first) in full detail (`id`, `title`, `appliesWhen`) and uses remaining budget to list earlier active candidates compactly (`id` + `title`).
- **Explicit working-set commands:** Run `lore hint list`, `lore hint pin <practice-id>` (up to 3 per session), `lore hint unpin <practice-id>`, `lore hint drop <practice-id>`, and `lore hint clear` without starting the Backend or hand-editing session files. ([#338](https://github.com/lorelum/lorelum/pull/338), closes [#327](https://github.com/lorelum/lorelum/issues/327))

### Compact `--help` & Practice triggers foundation

- **Compact runnable `--help`:** Replaced the 6,000+ line capability dump with a scannable three-level Help hierarchy (root → command group → leaf command) using runnable shell syntax; full machine schemas remain under `lore describe [id] --json` and `--help --json`. ([#333](https://github.com/lorelum/lorelum/pull/333), closes [#225](https://github.com/lorelum/lorelum/issues/225))
- **Practice `triggers` schema, policy & offline `lore trigger explain`:** Pack authors can now declare optional deterministic `triggers` (`events`, `paths`, `delivery: hint | inject`) in Practice frontmatter, persisted in LocalStore and visible in `lore get --json`. Users can configure opt-in trigger policies and `trustedProjects` in `~/.lorelum/config.yaml` (defaulting completely `off`) and dry-run them offline with `lore trigger explain`. Live host Hook injection is not yet enabled in this preview. ([#348](https://github.com/lorelum/lorelum/pull/348), [#349](https://github.com/lorelum/lorelum/pull/349), closes [#340](https://github.com/lorelum/lorelum/issues/340), [#341](https://github.com/lorelum/lorelum/issues/341), refs [#325](https://github.com/lorelum/lorelum/issues/325))

## Performance, security, and bug fixes

- **Full-stack latency & footprint overhaul:**
  - **Engine (`LocalStore`):** Simplified `store.sqlite` to a SQLite WAL single-master source of truth (with `installed-packs.json` kept as a backup mirror for `lore reindex` recovery) and removed legacy dual-source reconciliation and hot-path re-validation, improving measured Engine workloads by **1.08×–142×** ([#339](https://github.com/lorelum/lorelum/pull/339)).
  - **CLI startup & state:** Lazy-loaded CLI routes, grouped diagnostic logs by conversation session (`~/.lorelum/logs/sessions/<host>/<sessionId>.jsonl` with 950 KB rotation), and replaced `updates.sqlite` with an atomic private `updates.json`. Measured cold no-op hooks dropped from **74.5 ms → 16.8 ms (4.44×)**, `--version` from **94.6 ms → 50.1 ms (1.89×)**, and Pack validation without `i18n/` from **10.45 ms → 2.14 ms (4.87×)** ([#345](https://github.com/lorelum/lorelum/pull/345)).
  - **Backend runtime:** Removed `llama-server` leftovers, `got`, disk operation journaling, redundant internal schema checks, and pre-connect `ps` forks ([#344](https://github.com/lorelum/lorelum/pull/344)).
- **Security fix — removed `gray-matter` JS frontmatter RCE:** Replaced `gray-matter` (which left `---js`/`---javascript` `eval` engines enabled on untrusted Practice frontmatter) with a strict YAML-only frontmatter parser. Also fixed a prototype-chain `"constructor"` alias corruption bug in `registries.yaml`, a credential-redaction bypass and trace memory leak in `@lorelum/log`, and a log-rotation ownership race. ([#346](https://github.com/lorelum/lorelum/pull/346))
- **Accurate `lore-only` hook command detection:** Fixed `agent.shellSessionInjection: "lore-only"` so ordinary commands that merely mention `lore` inside arguments, commit messages, PR bodies, or heredocs are no longer rewritten by `PreToolUse` hooks. ([#363](https://github.com/lorelum/lorelum/pull/363), closes [#351](https://github.com/lorelum/lorelum/issues/351))
- **Root-cause diagnostics & `lore update` fixes:** Preserved underlying error causes, HTTP statuses, and bounded subprocess `stderr` across Engine, Backend, CLI, and **Oh-My-Pi**. `lore update` now distinguishes GitHub rate limits (including reset time and optional `GH_TOKEN`/`GITHUB_TOKEN` reuse) and correctly verifies multi-line `lore --version` output after `--apply`. ([#329](https://github.com/lorelum/lorelum/pull/329))

## Upgrading

1. **Check for legacy v1 Stores first (Breaking — `lore pack migrate` removed):**
   - Legacy v1 Pack Store support (`packs/p-<name>/current`, created on `0.1.0-alpha.7` or earlier) and the `lore pack migrate` command have been removed in this release ([#339](https://github.com/lorelum/lorelum/pull/339)).
   - If you already created your Store on `0.1.0-alpha.8` or ran `lore pack migrate`, your v2 Store upgrades automatically in place.
   - If you still have an unmigrated v1 Store, first install the last transition alpha ([`v0.1.0-alpha.8`](https://github.com/lorelum/lorelum/releases/tag/v0.1.0-alpha.8)), run `lore pack migrate` (pass `--store-root <path>` for non-default Stores), reacquire any saved `packRoot` paths, and then upgrade to `__RELEASE_TAG__`.
2. **Update the CLI (macOS Apple Silicon) and host Plugins:**
   - If installed via the official installer (`0.1.0-alpha.5` or later), run `lore update` and `lore update --apply`, or use the `install.sh` command below.
   - All seven host Plugins (**Antigravity**, **Claude Code**, **Codex**, **Cursor**, **Oh-My-Pi**, **WorkBuddy**, **ZCode**) were updated to `__RELEASE_VERSION__` (picking up the updated Skills from `#366` and `#369`, the **Codex** `SessionStart` limit bump from `#364`, and the **Oh-My-Pi** budget/diagnostics updates from `#329` and `#364`)—update your host Plugin through its native mechanism and start a new session.
3. **Restart the local Backend (protocol 5 → 6):**
   - Backend internal protocol bumped from **5** to **6** (CLI JSON envelope remains **2**). Hand off cleanly if an older daemon is running:

     ```sh
     lore backend stop --if-idle
     ```

   - Once it reports `stopped`, run `lore backend start` and retry your command.
4. **Local state & log layout changes (automatic):**
   - Update-check state moved from `~/.lorelum/updates.sqlite` to `~/.lorelum/updates.json` automatically (old `updates.sqlite*` files are unused and safe to delete).
   - Diagnostic logs are now grouped under `~/.lorelum/logs/sessions/<host>/<sessionId>.jsonl`, `cli/<date>.jsonl`, and `hooks/<host>/<date>.jsonl` (`lore feedback draft` still reads legacy log files).

## Notes and known limits

- **macOS Apple Silicon only:** `__RELEASE_TAG__` provides locally built and verified `darwin-arm64` archives only. Linux x64 and Windows x64 archives (including the new x86-64 multi-ISA CPU backend from [#337](https://github.com/lorelum/lorelum/pull/337) and Windows **Antigravity** PowerShell `PreToolUse` support from [#367](https://github.com/lorelum/lorelum/pull/367)) are not packaged in this preview.
- **Website recommendation unchanged:** `lorelum.com` installation guides continue pointing to `0.1.0-alpha.8` until the multi-platform release is ready.
- **Verification scope for this preview:** Verified on macOS 15.7.1 Apple Silicon (`darwin-arm64`, Bun 1.4.2): archive SHA-256 checksums, unpacked `lore --version`, `lore describe`, `lore --help`, `native/darwin-arm64/lore-model --version`, and isolated `lore backend start` / `status` / `stop`. Live end-to-end model inference and cross-host live hook suites were exercised in their respective PRs rather than re-run during packaging.

## Install __RELEASE_TAG__ (macOS Apple Silicon)

```sh
curl -fsSL https://raw.githubusercontent.com/lorelum/lorelum/main/install.sh | sh -s -- --version __RELEASE_VERSION__
```

## Downloads

- `lore-__RELEASE_VERSION__-darwin-arm64.tar.gz` — macOS on Apple Silicon
- `lore-__RELEASE_VERSION__-darwin-arm64.metadata.json` — Build & SHA-256 metadata
- `SHA256SUMS` — SHA-256 checksums for the archive and metadata file

## Full changelog

- Base commit: `e96a9abe` (19 merged PRs after `v0.1.0-alpha.8`, covering [#329](https://github.com/lorelum/lorelum/pull/329) through [#369](https://github.com/lorelum/lorelum/pull/369); excludes site-only updates [#334](https://github.com/lorelum/lorelum/pull/334) and [#336](https://github.com/lorelum/lorelum/pull/336) from CLI highlights).
- [Compare `349b9d1f` (`v0.1.0-alpha.8` on `main`) to `__RELEASE_TAG__`](https://github.com/lorelum/lorelum/compare/349b9d1f...__RELEASE_TAG__)
