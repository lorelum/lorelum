<!-- Generated from scripts/skill-guidance/content/recovery.md. Run bun run skills:generate to regenerate. -->
# Lorelum recovery and diagnostics

Read this reference only when a semantic query reports `preparing`/`indexing`, a Lorelum failure blocks the task, the user asks for diagnosis or agrees to a local feedback draft, or a multi-step task needs a Backend lease. Do not use it as a preflight checklist.

## Diagnose a Lorelum failure

When a failure blocks the task or the user asks to diagnose it and `diagnostics.traceId` is present, inspect only that trace first—do not preflight status commands or scan other traces:

```sh
lore logs --trace-id <traceId>
```

Report verifiable facts and `missingEvidence` (if no trace is present, follow the visible error instead). For non-blocking failures when the user did not ask for diagnosis, continue the task without reading logs or retrying. Run `lore --debug <command>` only when the user asks to reproduce/diagnose or the task authorizes a minimal reproduction, and note that it creates a new trace rather than evidence of the original failure.

## Recover semantic queries and runtime errors

- **`state: "preparing"`:** Check `lore model status --json`; use `lore model load --json` if you need to wait for preparation. Retry the original query when the model is ready.
- **`embedding.*`:** Check `lore model status --json` and follow the specific error's recovery instructions before retrying. For example, fix invalid model configuration before loading again; a damaged native runtime requires reinstalling the matching complete CLI build, not another model load.
- **`state: "indexing"`:** Check the returned `operationId` with `lore index operation <operation-id> --json`. Retry the original query when `ready`. If `waiting-for-source`, retry the original query from the same project context to resume indexing. If the operation fails, stop polling and resolve the reported error before retrying the query. Keep polling only while `queued`, `preparing`, or `building`.
- **`semantic.index-not-ready` or incompatible/failed index:** Run `lore index build --json` for a missing index or `lore index rebuild --json` for an incompatible or failed index. If an operation is in progress, follow the `indexing` instructions above.
- **`backend.build-mismatch` or `backend.protocol-mismatch`:** Follow the error message: run `lore backend stop --if-idle`, then `lore backend start` only after `state: "stopped"`, and retry. If stop returns `deferred`, leave the running instance alone without background retries or an unguarded stop.
- **`backend.unavailable`:** Run `lore backend start` and retry.
- **`store.busy` or `store.recovery-required`:** Do not treat this as an empty result; wait for concurrent work or recover the Store, then retry.

## Explicit keyword lookup

Never fall back to keyword mode automatically. Use `--mode keyword` only when the user explicitly requests offline lexical lookup or semantic-runtime diagnosis, using concise terms and identifying the result as keyword retrieval:

```sh
lore query "idempotency key database uniqueness safe retry" --mode keyword
```

## Local feedback draft

If diagnosis confirms a Lorelum bug or improvement during a long task, offer a local draft at completion or a safe stopping point, unless you already offered one. Once the user explicitly agrees, use the original trace ID; if none is available, explain that a trace draft cannot be prepared.

```sh
lore feedback draft --trace-id <traceId> --kind <bug|improvement>
```

Add `--include-logs debug` only if the user explicitly selects it and debug records were already written (otherwise report `debug-records-not-found`). Show the local artifact paths, included evidence, `externalReview`, and `missingEvidence`. A draft stays local—uploading or opening an Issue requires separate explicit authorization, and only warn about redaction if the material actually contains credentials or sensitive data. If declined, do not create a draft or ask again.

## Keep Backend alive for a long task

A single query does not need a lease. When a multi-step task needs an already-running Backend to stay available between calls, acquire, renew before expiry, and release a lease:

```sh
lore backend lease acquire
lore backend lease renew <lease-id>
lore backend lease release <lease-id>
```
