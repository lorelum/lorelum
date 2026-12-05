---
name: lorelum
description: Read this Skill first whenever the user's request matches any Pack in the Lorelum Pack Catalog (including Packs that name a starting `lore get` ID), or before non-trivial work such as reviewing, designing, implementing, debugging, or writing, or when invoked via /lore.
---
<!-- Generated from scripts/skill-guidance/content/skill.md.tmpl and profiles.ts. Run bun run skills:generate to regenerate. -->

# Lorelum

## Find and read guidance

Reuse any usable Pack Catalog already in context instead of rerunning `lore pack list --details`. If no usable Catalog is in context and you need to discover installed Packs, run `lore pack list --details` once and reuse it. Do not list Packs merely because a task started or when you already have an exact Practice ID.

- **Known ID:** If the Catalog, a read hint, or the user gives an exact Practice ID for the task, run `lore get <practice-id>` directly (skip `lore query` and `lore pack list --details` for that read). After reading it—or if it is unavailable—use task evidence and `lore query` only for separate open questions.
- **Unknown ID:** When the task needs guidance and no exact ID is known, query with the observed situation, what you need to decide or do, and the constraints or consequences that matter:

```sh
lore query "A payment may commit before a timeout; clients retry. How should we prevent duplicate charges and test recovery?"
```

- **Read before applying:** Use default text output (`--verbose` for all fields, `--json` only for structured parsing or protocol checks). Run `lore get <practice-id>` to read the full Practice before applying it.

## Use linked Pack resources

Resolve `resource:` links against the matching Store source's `packRoot` from `lore get`. Use `lore pack list <pack-name>` to browse a Pack's current root. Copy `assets/` to the workspace before editing, and run `scripts/` only when authorized.

## Recovery, diagnostics, and leases

Run the default `lore query` directly without checking Backend, model, or index status first. If it returns `preparing`/`indexing`, a blocking Lorelum command fails (or the user asks to diagnose a failure), or a multi-step task needs a Backend lease, follow [recovery reference](references/semantic-query-recovery.md) instead of falling back to `--mode keyword`, and retry the original command once resolved.

If you notice a non-blocking Lorelum bug or guidance gap and the user has not asked for diagnosis, keep the visible facts and continue without reading logs or retrying. At completion or a safe stopping point, report the candidate and offer a local feedback draft at most once. Follow the recovery reference's draft instructions only if the user agrees.
