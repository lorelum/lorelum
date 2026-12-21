# Proposal: Bounded Priority Queue for Concurrent Embedding Requests

## Problem

`createEmbeddingService` in `packages/backend/src/modules/embedding/service.ts` currently enforces a strict single-flight gate (`if (inflight) throw new EmbeddingError("embedding.busy")`). Whenever two or more `lore query` processes, subagents, or concurrent host tool calls hit the shared local Backend simultaneously, the second request fails immediately with `embedding.busy` (exit 2) instead of waiting briefly for the active encoding request to finish.

With the first-party `liblore_embed` runtime replacing `llama-server` across all platforms (#335, #337), short query inference takes ~2–7 ms and idle wake takes ~50–100 ms, while the default `requestTimeoutMs` is 5,000 ms. Rejecting concurrency at `concurrency = 2` is a leftover llama-era safeguard that breaks normal parallel agent workflows without protecting any real resource bottleneck.

## Goal

- Replace immediate rejection on `inflight !== undefined` in `ready` state with a bounded in-process priority queue inside `createEmbeddingService`, keeping single-in-flight native pipe execution unchanged.
- Prioritize foreground `query` requests ahead of queued `document` indexing batches (FIFO within each class) so background indexing does not starve interactive queries.
- Bound waiting by queue capacity (`maxQueuedRequests = 32`), caller total deadline (`budgetMs` from admission), and optional caller cancellation (`AbortSignal`), without triggering `recover()` / process teardown when a queued request expires or cancels before reaching native execution.
- Fail fast and drain all queued waiters cleanly on `unload()`, native exit, or fatal `recover()`.

## Non-goals

- No changes to the native `lore-model --stdio` binary framing protocol or C++ runtime.
- No cross-request micro-batching (keeps per-request input-error isolation intact).
- No new user config keys, CLI flags, or error codes.
- No changes to `loading` / `unloading` / `failed` admission contracts (`embedQuery` still returns `embedding.not-loaded` while `loading` so `preparing` continues to work).
