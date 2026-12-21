# Verification Record: `refine-skill-query-guidance` (Issue #350)

- **Date:** 2026-12-21
- **Base commit:** `f1c60c9` (`main`, includes #364 fair UTF-8 byte Pack Catalog and #365 bounded priority embedding queue)
- **Tested binary:** locally compiled `dist/release/darwin-arm64/lore` (`bun run build:cli`, `backendProtocolVersion: 6`, `liblore_embed` Metal) against an isolated store containing all 9 installed official Knowledge Packs (`vectorCount: 199`)

## 1. Automated checks

| Check | Result | Notes |
| --- | --- | --- |
| `bun run skills:generate` & `bun run skills:check` | Pass | All 16 managed Skill guidance artifacts synchronized |
| `bun test scripts/skill-guidance/` | Pass | 11 pass, 0 fail (491 assertions across `generate.test.ts`, `artifacts.test.ts`, `render.test.ts`) |
| `openspec validate refine-skill-query-guidance --strict` | Pass | `Change 'refine-skill-query-guidance' is valid` |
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
| **Antigravity (`agy`)** | T1 | 3 queries (1 batched model turn), 5 gets (1 batched model turn), `0` busy: bundled outbound timeout/retry + SSRF into 1 query (`bound-outbound-calls-and-retries` missed Top 3) | **4 single-boundary queries in 1 batched model turn**, 5 gets in 1 batched model turn (`0` busy): all 4 core Practices hit **#1** (`bound-outbound-calls-and-retries`, `guard-outbound-requests-and-redirects`, `write-files-atomically-and-durably`, `contain-untrusted-paths-and-archives`) |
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
2. **Single-turn multi-toolcall execution & #365 parallel queueing:** Across all three hosts, T1 split queries were issued as **multiple independent `lore query` tool calls in a single model turn** (not shell-chained inside one bash call, and without devolving into multi-turn `query -> get -> query -> get` loops):
   - **OMP** (`parallel_overlaps=3`, ~188–205 ms/call) and **Codex** (`parallel_overlaps=7` across T1/T2, ~186–238 ms/call) executed their per-turn tool calls concurrently against the post-#365 Backend queue with **0 `embedding.busy`** errors and **0** CLI failures.
   - **Antigravity (`agy`)** transcript inspection confirmed all 4 `lore query` calls were emitted in one model response (and all 5 `lore get` calls in the next), while the `agy` host runner executed those 4 shell commands sequentially (~89–96 ms each, ~0.36 s total) before returning all results together to the next model turn.
   - Because all three hosts already collapse multi-boundary splitting into one LLM turn and total local execution is ~0.2–0.4 s under `liblore_embed` + #365, adding multi-argument CLI batch query syntax (`lore query "q1" "q2" ...`) is intentionally kept out of scope.
3. **Unrelated upgrade observation (#344):** If an older `0.1.0-alpha.8` (`backendProtocolVersion: 5`) Backend is left running while the compiled `main` (`backendProtocolVersion: 6`) CLI starts, `readRecord` rejects the legacy `modelProcess` key in `instance.json` with `backend.state-invalid`. Stopping the idle alpha.8 Backend cleanly before starting the v6 Backend isolates the test environment; cross-version `instance.json` tolerance belongs to a separate Backend compatibility issue.
