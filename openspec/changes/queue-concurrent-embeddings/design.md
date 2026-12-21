# Design: Bounded Priority Queue in `createEmbeddingService`

## Architecture and Ownership

Single-flight admission currently lives exclusively in `createEmbeddingService` (`packages/backend/src/modules/embedding/service.ts`). The underlying `lore-model --stdio` sidecar already has a dedicated stdin reader thread and request queue, while `pipe-embedding-client.ts` intentionally uses a simple single-in-flight framed request/response protocol. Keeping native execution single-in-flight and queueing concurrent callers inside `createEmbeddingService` solves #355 with minimal complexity and zero protocol changes.

## Queue Data Structure and Scheduling

- Maintain two FIFO queues inside `createEmbeddingService`: `queryQueue` (`kind === "query"`) and `documentQueue` (`kind === "document"`).
- Combined capacity is bounded by `maxQueuedRequests` (default `32`, injectable via `EmbeddingServiceOptions` for deterministic unit tests).
- Fast path: when `state === "ready"`, `runtime !== undefined`, and `inflight === undefined`, dispatch directly with zero queue allocation or extra timer overhead.
- Contended path: when `inflight !== undefined`:
  - Reject immediately with `embedding.busy` if `queryQueue.length + documentQueue.length >= maxQueuedRequests`.
  - Otherwise compute end-to-end `deadline = Date.now() + budgetMs`, register a wait timeout timer and optional `AbortSignal` listener, and enqueue into the matching queue.
- Dispatch order on `inflight` settlement: clear `inflight` synchronously before resolving/rejecting the finished caller, then iteratively pump `queryQueue.shift() ?? documentQueue.shift()` until either a new request enters `inflight` or both queues are empty.

## Cancellation, Deadlines, and Runtime Isolation

- **Queue wait expiry / caller abort**: Remove the entry from its queue, clear its timer and abort listener, and reject with `embedding.deadline-exceeded` without calling `recover()` or altering `state` / `runtime`.
- **In-flight execution**: Once dispatched to `runtime.encodeBatch`, use the remaining budget (`deadline - Date.now()`) as the service-owned execution timeout. Do **not** wire caller HTTP disconnect directly into `runtime.encodeBatch`'s abort signal: aborting the stdio pipe mid-frame desynchronizes the stream and forces `recover()` to kill the shared native process for all other callers.
- **HTTP controller integration**: `embeddingController` forwards `request.signal` into `service.embed(body.kind, body.inputs, { signal: request.signal })` so disconnected HTTP clients immediately vacate queued slots.

## Lifecycle Draining

- `unload()`: synchronously switches `state = "unloading"` and drains all queued waiters with `embedding.busy` before waiting for the single active `inflight` request and recycling `runtime`.
- `handle.exited` (unexpected exit while `ready`) and `recover()` (non-unloading failure): synchronously transition `state = "failed"` and drain all queued waiters with `embedding.not-loaded`.
- Recoverable input errors (`embedding.input-invalid`, `embedding.input-too-long`): keep `state === "ready"` and `runtime` alive; `inflight` clears and the next queued request proceeds immediately.

## Cold-Wake Timing Evidence

From PR #335 and PR #337 benchmarks on `liblore_embed` (`granite-q4_0.gguf`):
- macOS arm64 Metal: load 107.8 ms, idle wake 53.1 ms, short query 2.97 ms mean.
- macOS arm64 CPU: load 70.4 ms, idle wake 48.0 ms, short query 2.34 ms mean.
- Linux x64 (AVX-512 VNNI / AVX2 / SSE4.2): load 77–104 ms, idle wake 96.7–98.9 ms, short query 2.86–7.07 ms mean.

The existing `requestTimeoutMs = 5_000` default provides ample headroom for idle wake plus concurrent queued queries without raising timeout defaults.
