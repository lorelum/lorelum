# Skill guidance fixtures

Use these scenarios to review the observable behavior of Lorelum's generated portable and host Skills. Shared guidance is maintained under `scripts/skill-guidance/content/`; only native metadata and proven host-specific behavior belong in `scripts/skill-guidance/profiles.ts`. Regenerate with `bun run skills:generate` and check with `bun run skills:check` before reviewing the installation artifacts. Exact generated-content checks prove distribution consistency, not successful native discovery or Agent behavior.

[Agent integration](../../openspec/specs/agent-integration/spec.md) owns the host retrieval flow. [Retrieval query](../../openspec/specs/retrieval-query/spec.md), [local model runtime](../../openspec/specs/local-model-runtime/spec.md), and [semantic index](../../openspec/specs/semantic-index/spec.md) own the CLI readiness and recovery states exercised below.

## Known exact Practice ID (Catalog entry, read hint, or user input)

**Given:** the visible Pack Catalog advertises an entry Practice ID for the current task (or a read-Practice hint / user message provides an applicable exact ID).

**When:** the Agent starts that task or reaches the relevant step.

**Expected:** read the Practice directly with `lore get <practice-id>` without running `lore query` or `lore pack list --details` first. If the ID is unavailable, continue with task evidence and query only for specific open questions. Do not load an entry Practice whose trigger does not match the current task.

## Generic Skill: Catalog absent vs already in context

**Given:** a new engineering task uses the portable Skill without Hook injection.

**When:** the Agent needs Pack discovery for a material decision with no usable Catalog in context.

**Expected:** run `lore pack list --details` once and reuse that Catalog; do not list merely because a task started or when only reading a known exact Practice ID. If a usable Catalog is already in context, reuse it without another list.

## Hook-injected hosts (Claude Code, Codex, WorkBuddy, ZCode)

**Given:** SessionStart injected an Installed Pack Catalog with Pack names and routing hints, but no resource locators.

**When:** the Agent handles a matching task or material engineering decision.

**Expected:** reuse the Catalog without another `lore pack list --details`, then either `lore get <practice-id>` directly when an exact ID applies or run a targeted natural-language `lore query` and `lore get` any Practice before applying it. For a `resource:` link, resolve against the matching Store source's `packRoot` from `lore get`. On WorkBuddy and ZCode, `/lore` follows the same get-first/query order.

## Cursor Skill: Asynchronous `sessionStart` Catalog

**Given:** Cursor's `sessionStart` Hook is asynchronous and may not be visible before the first turn.

**When:** the Agent needs guidance discovery.

**Expected:** reuse the injected Catalog when visible; if no Catalog is visible yet and Pack discovery is needed, run `lore pack list --details` once and reuse it. `/lore` follows the same rule.

## omp and Antigravity (`agy`) Skills: Subagent Catalog, read hints, and omp todo reminders

**Given:** Main receives a Pack Catalog; subagents (omp task/eval children and Antigravity subagents) receive bounded originating-Main read-Practice hints by default (`agent.subagentPackCatalog: false`).

**Expected:** reuse any usable Catalog without another list. Do not list Packs merely because a subagent has no Catalog; independent Pack discovery is allowed only when the subagent's own assigned task needs it. Read any hint in full with `lore get` before applying it. In omp, record deferred lookups on a todo step as `[query: ...]` / `[get: ...]`, execute as a standalone foreground Bash command with `--todo P1`, or cancel with `lore reminder dismiss P2`.

## Semantic preparation and runtime recovery

**Given:** a semantic `lore query` returns `state: "preparing"`/`"indexing"`, or a Lorelum command fails (such as `backend.build-mismatch` or `semantic.index-not-ready`).

**Expected:** do not preflight status before the first query and do not silently fall back to `--mode keyword`. Read `references/semantic-query-recovery.md` on demand, inspect `lore logs --trace-id <traceId>` first when a failure carries a trace, follow the recovery steps (including `lore backend stop --if-idle` and respecting `deferred`), and retry the original command.

## Explicit keyword lookup

**Given:** the user explicitly requests offline lexical lookup or semantic-runtime diagnosis.

**Expected:** use `lore query "<concise terms>" --mode keyword` and identify the result as keyword retrieval.

## Long-task Backend lease

**Given:** a multi-step task needs an already-running Lorelum Backend to stay available between calls.

**Expected:** consult `references/semantic-query-recovery.md` and use `lore backend lease acquire`, `renew`, and `release`. A single query does not need a lease.

## Unrelated low-risk work

**Given:** the Agent makes an ordinary low-risk edit or response without a material engineering decision or matching Catalog entry.

**Expected:** do not run `lore pack list --details`, `lore query`, or `lore get` merely because Lorelum is available.
