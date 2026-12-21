# Proposal: Per-Boundary `lore query` Splitting and Post-Code-Read Follow-Up

## Problem

Across hosts and models, Agents routinely bundle 3–4 unrelated engineering concerns into a single upfront `lore query` before inspecting target code—diluting semantic ranking and pushing high-value Practices out of Top 5—and then treat that single upfront query as final even when reading target code or diffs exposes an unstated decision boundary.

## Goal

- Update the shared Skill template (`scripts/skill-guidance/content/skill.md.tmpl`) and regenerate all 8 target `SKILL.md` artifacts via `bun run skills:generate` to guide:
  1. One focused `lore query` per distinct uncovered decision/risk boundary (do not combine unrelated concerns into one broad query);
  2. Symptom-first code inspection and focused follow-up `lore query` when reading code or diffs exposes a new uncovered task-relevant boundary without an exact ID;
  3. Restraint: at most one query per distinct uncovered boundary (excluding recovery retries or one refinement when key context was missing), no mechanical splitting on single-concern tasks, and no re-querying during routine edits or test runs.
- Keep the Skill concise, cross-domain (not overfitted to backend evaluation fixtures), and free of host-side sequential-call workarounds now that Backend queues concurrent embedding requests (#365) and Pack Catalog uses fair independent UTF-8 byte budgets (#364).

## Non-goals

- No changes to retrieval ranking, Top-K limits, CLI flags, or Pack Catalog hooks.
- No host-specific overrides in `scripts/skill-guidance/profiles.ts` or Skill frontmatter `description`.
- No site doc edits (`apps/site/content/docs/` does not prescribe internal Skill query-splitting wording).
