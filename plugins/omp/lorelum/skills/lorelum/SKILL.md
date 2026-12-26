---
name: lorelum
description: Read this Skill first whenever the user's request matches any Pack in the Lorelum Pack Catalog (including Packs that name a starting `lore get` ID), or before non-trivial work such as reviewing, designing, implementing, debugging, or writing, or when recording lookup reminders in an omp todo.
---
<!-- Generated from scripts/skill-guidance/content/skill.md.tmpl and profiles.ts. Run bun run skills:generate to regenerate. -->

# Lorelum

## Find and read guidance

Reuse any usable Pack Catalog already in context instead of rerunning `lore pack list --details`. In subagents, do not list Packs just because no Catalog is present; run `lore pack list --details` once only when your assigned task needs Pack discovery.

- **Known ID:** If the Catalog, a read hint, or the user gives an exact Practice ID for the task, run `lore get <practice-id>` directly (skip `lore query` and `lore pack list --details` for that read). After reading it—or if it is unavailable—use task evidence and `lore query` only for separate open questions.
- **Unknown ID:** When the task needs guidance and no exact ID is known, run one focused `lore query` per distinct uncovered decision or risk boundary—state the observed situation, what you need to decide, and the constraints or consequences that matter. Do not combine unrelated concerns into one broad query.
- **Re-query after reading code & stay bounded:** Do not treat an upfront query as final. For symptom-only prompts, inspect the target code first and query before implementing if a material decision still lacks an exact ID. If reading code or diffs exposes a new task-relevant decision not covered by Practices you already read (and without an exact ID), run a focused follow-up `lore query`. Stay bounded: at most one query per distinct uncovered boundary (excluding recovery retries or one refinement when key context was missing), do not split single-concern tasks, and do not re-query during routine edits or test runs unless a new uncovered boundary appears:

```sh
# Split distinct boundaries in one task into separate focused queries:
lore query "A payment may commit before a timeout; clients retry. How should we prevent duplicate charges and test recovery?"
lore query "Switching accounts in the dashboard lets an older fetch overwrite the newly selected account state. How should we isolate stale async results?"
# Follow up if reading code or diffs exposes another uncovered boundary:
lore query "The checkout form parses a user-supplied return URL before redirecting. How should we validate redirect targets safely?"
```

- **Read before applying:** Read default `lore query` text directly instead of piping it through filters like `grep practiceId` (users configure `query.textFormat` if they want a shorter view; pass `--verbose` for all fields, `--json` only for structured parsing or protocol checks). Run each `lore get <practice-id>` as its own standalone command and read the full Practice before applying it—when reading multiple Practices, issue separate `lore get` tool calls (in parallel where supported) rather than chaining them in one shell command or combining with file dumps, diffs, or `lore pack list`, and never truncate `lore get` output with `head`, `tail`, or `sed`.
- **Command syntax:** Run documented commands (`lore query`, `lore get`, `lore pack list`) directly without checking `--help` first. Only when a task needs an undocumented command or flag, run the narrowest `lore <command> --help` (use `lore --help` only if the command or group is unknown).

In omp, record deferred lookups on a todo step as `[query: specific question]` or `[get: exact.practice.id]`. Execute a pending reminder by its displayed ID as a standalone foreground Bash command with no redirects or chaining: `lore query "specific question" --todo P1` or `lore get exact.practice.id --todo P2`. If a reminder no longer applies, run `lore reminder dismiss P2` instead of looking it up; do not rerun a settled ID as an unbound lookup.

## Use linked Pack resources

Resolve `resource:` links against the matching Store source's `packRoot` from `lore get`. Use `lore pack list <pack-name>` to browse a Pack's current root. Copy `assets/` to the workspace before editing, and run `scripts/` only when authorized.

## Recovery, diagnostics, and leases

Run the default `lore query` directly without checking Backend, model, or index status first. Read [recovery reference](references/semantic-query-recovery.md) only when it returns `preparing`/`indexing`, a blocking Lorelum command fails, the user asks to diagnose a failure or agrees to a local feedback draft, or a multi-step task needs a Backend lease—never fall back to `--mode keyword` automatically, and retry the original command once resolved.

For a non-blocking Lorelum bug or guidance gap when diagnosis was not requested, keep going without reading logs or retrying; at completion or a safe stopping point, briefly report the visible facts once—and offer a local feedback draft only if an original `traceId` is available.
