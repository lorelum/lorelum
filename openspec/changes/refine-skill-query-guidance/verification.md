# Verification Record: `refine-skill-query-guidance` (Issue #350)

- **Date:** 2026-12-21
- **Base commit:** `f1c60c9` (`main`, includes #364 fair UTF-8 byte Pack Catalog and #365 bounded priority embedding queue)
- **Tested binary:** locally compiled `dist/release/darwin-arm64/lore` (`bun run build:cli`, `backendProtocolVersion: 6`, `liblore_embed` Metal) against an isolated store containing all 9 installed official Knowledge Packs (`vectorCount: 199`)

## 1. Automated checks

| Check | Result | Notes |
| --- | --- | --- |
| `bun run skills:generate` & `bun run skills:check` | Pass | All 16 managed Skill guidance artifacts synchronized |
| `bun test scripts/skill-guidance/` | Pass | 11 pass, 0 fail (491 assertions across `generate.test.ts`, `artifacts.test.ts`, `render.test.ts`) |
| `bunx oxfmt --check scripts/skill-guidance/render.test.ts` | Pass | Clean |
| `bun run typecheck` | Pass | 0 errors |
| `bun run lint` (`oxlint .`) | Pass | 0 errors (34 pre-existing unrelated warnings) |

## 2. Decoupled 3-host before/after evaluation (`agy`, `omp`, `codex`)

To avoid prompt-to-test keyword leakage, all three evaluation tasks in the temporary fixture repo were decoupled from the examples in `SKILL.md` (which illustrate payment retries, dashboard account-switch async races, and checkout return-URL redirects):

- **T1 (`src/report-exporter.ts` — multi-boundary + hidden code risk):** Prompt names outbound webhook timeout/size/retry bounds (`notifyWebhook`) and concurrent file corruption (`writeExportFile`); inspecting the file reveals a hidden third boundary—untrusted archive/symlink extraction via `path.join` (`extractTemplateArchive`).
- **T2 (`src/worker-pool.ts` — symptom-only prompt + hidden code mechanism):** Prompt states only that cancelling and restarting a background sync job occasionally lets a stale callback close the newly started session; inspecting the file reveals an unguarded `this.generation` counter and detached `close()` calls.
- **T3 (`src/slugify.ts` — single-concern restraint control):** One-line trim fix for leading/trailing hyphens.

All installed host `SKILL.md` files were backed up before evaluation and verified restored byte-for-byte via `cmp` afterward; the temporary v6 Backend was stopped cleanly after completion. (A post-CR wording clarification added `unless a new uncovered boundary appears` to the routine-loop clause; the 3-host table below was measured immediately before that minor clause clarification and not rerun.)

| Host / Model | Task | Before (`origin/main` `SKILL.md`) | After (updated `SKILL.md`) |
| --- | --- | --- | --- |
| **Antigravity (`agy`)** | T1 | 3 queries, 5 gets (`0` busy): bundled outbound timeout/retry + SSRF into 1 query (`bound-outbound-calls-and-retries` missed Top 3) | **4 single-boundary queries**, 5 gets (`0` busy): all 4 core Practices hit **#1** (`bound-outbound-calls-and-retries`, `guard-outbound-requests-and-redirects`, `write-files-atomically-and-durably`, `contain-untrusted-paths-and-archives`) |
| **Antigravity (`agy`)** | T2 | 2 queries, 3 gets (`0` busy) | 1 focused code-grounded query (`own-task-lifetimes` **#1**, `preserve-result-ownership` #3), 2 gets (`0` busy) |
| **Antigravity (`agy`)** | T3 | 0 queries, 0 gets | **0 queries, 0 gets** |
| **OMP (`openai/gpt-6.3-astra / medium`)** | T1 | 3 parallel queries (`parallel_overlaps=3`, `0` busy), 4 gets (`bound-outbound-calls-and-retries` ranked #3) | **3 parallel single-boundary queries** (`parallel_overlaps=3`, `0` busy), 4 gets: all 3 core Practices hit **#1** (`contain-untrusted-paths-and-archives`, `bound-outbound-calls-and-retries`, `write-files-atomically-and-durably`) |
| **OMP (`openai/gpt-6.3-astra / medium`)** | T2 | 1 vague symptom query (`own-task-lifetimes` outside Top 3), 1 get | 1 `SyncWorkerPool generation`-grounded query (`own-task-lifetimes` **#1**), 1 get |
| **OMP (`openai/gpt-6.3-astra / medium`)** | T3 | 0 queries, 0 gets | **0 queries, 0 gets** |
| **Codex (`gpt-6.3-astra / medium`)** | T1 | 2 bundled queries (`archive` + `atomic writes` combined into 1 query), 2 get commands (`0` busy) | **4 parallel single-boundary queries** (`0` busy across all 11 Codex v6 queries with 7 parallel overlaps): all 4 core Practices hit **#1** (`guard-outbound-requests-and-redirects`, `bound-outbound-calls-and-retries`, `write-files-atomically-and-durably`, `contain-untrusted-paths-and-archives`) |
| **Codex (`gpt-6.3-astra / medium`)** | T2 | 1 symptom query, 0 gets | 2 focused queries (grounded in `SyncWorkerPool generation` + stale async result isolation hitting `preserve-result-ownership` **#1**), 1 `lore get` |
| **Codex (`gpt-6.3-astra / medium`)** | T3 | 2 unnecessary queries + 1 get on a 1-line `slugify` fix | **0 queries, 0 gets** (restraint restored) |

## 3. Environment limits and independent observations

1. **Codex non-interactive hook trust:** In non-interactive `codex exec` (`approval: never`), Codex rejects modified/untrusted plugin `SessionStart` hooks without prompting. For the Codex before/after runs, the exact `additionalContext` generated by the freshly compiled `lore hook codex` was supplied alongside `ZDOTDIR` PATH isolation so `/bin/zsh -lc` resolved the newly built `lore` CLI rather than global `0.1.0-alpha.8`.
2. **Parallel `lore query` validation (#365):** Across all 18 v6 runs—including concurrent 3–4 query bursts on OMP (`parallel_overlaps=3`) and Codex (`parallel_overlaps=7`)—`embedding.busy` count was **0** and CLI failures were **0**, confirming that removing the sequential-only workaround from `SKILL.md` is safe on the post-#365 Backend.
3. **Unrelated upgrade observation (#344):** If an older `0.1.0-alpha.8` (`backendProtocolVersion: 5`) Backend is left running while the compiled `main` (`backendProtocolVersion: 6`) CLI starts, `readRecord` rejects the legacy `modelProcess` key in `instance.json` with `backend.state-invalid`. Stopping the idle alpha.8 Backend cleanly before starting the v6 Backend isolates the test environment; cross-version `instance.json` tolerance belongs to a separate Backend compatibility issue.
