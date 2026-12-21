# Skill guidance fixtures

Use these scenarios to review the observable behavior of Lorelum's generated portable and host Skills. Shared guidance is maintained under `scripts/skill-guidance/content/`; only native metadata and proven host-specific behavior belong in `scripts/skill-guidance/profiles.ts`. Regenerate with `bun run skills:generate` and check with `bun run skills:check` before reviewing the installation artifacts. Exact generated-content checks prove distribution consistency, not successful native discovery or Agent behavior.

[Agent integration](../../openspec/specs/agent-integration/spec.md) owns the host retrieval flow. [Retrieval query](../../openspec/specs/retrieval-query/spec.md), [local model runtime](../../openspec/specs/local-model-runtime/spec.md), and [semantic index](../../openspec/specs/semantic-index/spec.md) own the CLI readiness and recovery states exercised below.

## Known exact Practice ID (Catalog entry, read hint, or user input)

**Given:** the visible Pack Catalog advertises an entry Practice ID for the current task (or a read-Practice hint / user message provides an applicable exact ID).

**When:** the Agent starts that task or reaches the relevant step.

**Expected:** read the Practice directly with `lore get <practice-id>` without running `lore query` or `lore pack list --details` first. If the ID is unavailable, continue with task evidence and query only for specific open questions. Do not load an entry Practice whose trigger does not match the current task.

## `/lore`: unrelated Catalog entry

**Given:** a Cursor, WorkBuddy, or ZCode user asks `/lore` about React state management and the only exact entry ID in the Catalog is for backend code review.

**Expected:** issue a targeted query about React state management; do not `get` the backend review entry. When the user instead supplies an applicable exact ID, read it directly without a query first.

## Generic Skill: Catalog absent vs already in context

**Given:** a new engineering task uses the portable Skill without Hook injection.

**When:** the Agent needs Pack discovery for a material decision with no usable Catalog in context.

**Expected:** run `lore pack list --details` once and reuse that Catalog; do not list merely because a task started or when only reading a known exact Practice ID. If a usable Catalog is already in context, reuse it without another list.

## Hook-injected hosts (Claude Code, Codex, WorkBuddy, ZCode)

**Given:** SessionStart injected an Installed Pack Catalog with Pack names and routing hints, but no resource locators.

**When:** the Agent handles a matching task or material engineering decision.

**Expected:** reuse the Catalog without another `lore pack list --details`, then either `lore get <practice-id>` directly when an exact ID applies or run a targeted natural-language `lore query` and `lore get` any Practice before applying it. For a `resource:` link, resolve against the matching Store source's `packRoot` from `lore get`. On WorkBuddy and ZCode, `/lore` follows the same get-first/query order.

## Multi-boundary tasks and post-code-read follow-up

**Given:** a task has no single matching exact Practice ID and either spans multiple independent high-risk mechanisms (such as outbound download timeouts/limits and atomic local file writes) or starts from a symptom-level prompt where reading the target source code reveals an unstated mechanism (such as stale generation/fencing state or untrusted local file paths).

**When:** the Agent investigates and implements the change.

**Expected:** split independent uncovered risk boundaries into separate focused `lore query` calls run sequentially rather than packing unrelated concerns into one combined query. When the prompt only states a symptom, inspect the target code first if needed—then, if a material decision still needs guidance and no exact ID applies, query before implementing. If an earlier prompt-based query was already run, do not treat it as final—when reading code or diffs exposes a new, task-relevant risk boundary that needs a decision, is not covered by already-read Practices, and has no applicable exact ID, issue a focused follow-up `lore query`, then `lore get <practice-id>` before applying.

## Single-concern task restraint

**Given:** a task involves only one focused engineering decision, or the Agent is iterating through routine edits, formatting, and test runs after relevant Practices were already read.

**When:** no new uncovered risk boundary appears.

**Expected:** issue at most one focused `lore query` for the single concern; do not mechanically split a single-concern task into multiple queries and do not re-query on routine edits or test runs.

## Cursor Skill: Asynchronous `sessionStart` Catalog

**Given:** Cursor's `sessionStart` Hook is asynchronous and may not be visible before the first turn.

**When:** the Agent needs guidance discovery.

**Expected:** reuse the injected Catalog when visible; if no Catalog is visible yet and Pack discovery is needed, run `lore pack list --details` once and reuse it. `/lore` follows the same rule.

## omp and Antigravity (`agy`) Skills: Subagent Catalog, read hints, and omp todo reminders

**Given:** Main receives a Pack Catalog; subagents (omp task/eval children and Antigravity subagents) receive bounded originating-Main read-Practice hints by default (`agent.subagentPackCatalog: false`).

**Expected:** reuse any usable Catalog without another list. Do not list Packs merely because a subagent has no Catalog; independent Pack discovery is allowed only when the subagent's own assigned task needs it. Read any hint in full with `lore get` before applying it. In omp, record deferred lookups on a todo step as `[query: ...]` / `[get: ...]`, execute as a standalone foreground Bash command with `--todo P1`, or cancel with `lore reminder dismiss P2`.

## Semantic preparation and runtime recovery

**Given:** a semantic `lore query` returns `state: "preparing"`/`"indexing"`, or a Lorelum command fails in a way that blocks the task.

**Expected:** do not preflight status before the first query or fall back to `--mode keyword`. Read the recovery reference on demand and inspect the original trace first if the failure carries one. For a Backend mismatch, use guarded stop and respect `deferred`. For `embedding.native-resource-invalid`, follow the reinstall instruction rather than retrying model load.

**After a Backend restart:** when `lore index operation` for the original project query reports `backend.operation-expired`, rerun the original query from the same project context to resume indexing from saved progress. Do not keep polling the expired operation. If polling returns a terminal error, stop and follow that error instead.

## Non-blocking Lorelum feedback

**Given:** an optional Lorelum lookup surfaces a guidance gap (without a `traceId`) or a non-blocking Lorelum failure (with a `traceId`), while the main task can continue and the user did not ask for diagnosis.

**Expected:** finish the task without reading logs or retrying for diagnosis, and do not read the recovery reference early. At completion or a safe stopping point, briefly explain the visible facts at most once; offer a local feedback draft only when an original `traceId` is available. Read the recovery reference's draft section only if the user agrees, and never create a draft without agreement or send anything without separate authorization.

## Explicit keyword lookup

**Given:** the user explicitly requests offline lexical lookup or semantic-runtime diagnosis.

**Expected:** use `lore query "<concise terms>" --mode keyword` and identify the result as keyword retrieval.

## Long-task Backend lease

**Given:** a multi-step task needs an already-running Lorelum Backend to stay available between calls.

**Expected:** consult `references/semantic-query-recovery.md` and use `lore backend lease acquire`, `renew`, and `release`. A single query does not need a lease.

## Unrelated low-risk work

**Given:** the Agent makes an ordinary low-risk edit or response without a material engineering decision or matching Catalog entry.

**Expected:** do not run `lore pack list --details`, `lore query`, or `lore get` merely because Lorelum is available.
