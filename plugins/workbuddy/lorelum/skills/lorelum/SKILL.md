---
name: lorelum
description: When planning, note what to look up in Lorelum at the step that needs it; then read and apply the relevant Practice. Use the injected Pack Catalog to discover relevant guidance. The /lore command is also available.
---
<!-- Generated from scripts/skill-guidance/content/skill.md.tmpl and profiles.ts. Run bun run skills:generate to regenerate. -->

# Lorelum

## Find and read guidance

Use a Pack Catalog already available in the task context. Its descriptions and stack scopes help identify potentially relevant Packs, but do not rule out other Packs. If no usable Catalog is available and the current decision needs new guidance discovery, run `lore pack list --details` once and reuse it. If you only need to read a known exact Practice ID, do not establish a Catalog solely for that read. Do not run the list just because the task started.

Choose an entry from the activity the user is asking you to perform and what it acts on, as established by the request and conversation. Do not require a particular phrase or a domain-specific question. For a request with multiple activities, route each separately; guidance for one does not replace the entry for another.

If the Catalog names an entry Practice for the activity, read it first with `lore get <practice-id>`, before searching for guidance on specific decisions within that activity. Use its body to decide what to inspect or read next. Also read a relevant exact ID supplied by the user or a delegating agent directly; skip Pack discovery when the exact read is all you need. If the entry is unavailable, continue with task evidence and use semantic discovery only for specific questions still open. When delegating to an agent without a Catalog, pass the relevant entry ID or the guidance you already read along with the task.

When a material engineering decision needs guidance and the Practice ID is unknown, use `lore query`. Describe the observed situation, the decision you face, and the constraints or failure consequences that matter. For example:

```sh
lore query "A payment may commit before a timeout; clients retry. How should we prevent duplicate charges and test recovery?"
```

Read default text directly, use `--verbose` for all result fields as text, and use `--json` when a program needs to parse the result.

Before applying a Practice, read its full body with `lore get <practice-id>` and respect the user's authorization. Preserve existing tasks and statuses, and do not create or reset a plan just for Lorelum.

## Recover a query or diagnose a failure

When discovery requires a query, run the default semantic query before checking Backend, model, or index status. If it returns a preparation state, follow [semantic query recovery](references/semantic-query-recovery.md) and retry the same query when ready. Do not silently switch to keyword; use `--mode keyword` only for an intentional offline lookup or semantic-runtime diagnosis.

If a Lorelum invocation fails and blocks the task or the user asks to diagnose that invocation, inspect its original `diagnostics.traceId` first when available, then follow the recovery reference. If a non-query failure has no trace, state that limit and follow its visible error instead; do not manufacture a trace. Retry the same Lorelum command when its cause is resolved:

```sh
lore logs --trace-id <traceId>
```

For a project test or other non-Lorelum failure, diagnose that failure in its own task context and assess the relevant guidance gap; do not assume it has a Lorelum trace.

## Use linked Pack resources

Resolve the path after a Practice's `resource:` link against the `packRoot` of its corresponding Store source in `lore get`. If multiple sources provide the Practice, use the task's Pack context to identify the source; do not guess or mix their roots. A ProjectContext `project-layer-N` is provenance, not a filesystem path.

For explicit Pack browsing, get its current root with `lore pack list <pack-name>`. After a Pack mutation, refresh the locator with `lore get` or the named `pack list`, as appropriate. Copy Pack assets into the task workspace before editing them; run Pack scripts only when the task authorizes it and their purpose and inputs are clear.

## Keep Backend available for a long task

If a multi-step task needs an already-running Lorelum Backend to remain available between calls, acquire a lease before that work, renew it before expiry, and release it when the task completes or is cancelled. A single query does not need a lease:

```sh
lore backend lease acquire
lore backend lease renew <lease-id>
lore backend lease release <lease-id>
```
