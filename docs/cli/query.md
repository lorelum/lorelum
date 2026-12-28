# Query installed Practices

当前可观察合同见 [retrieval query OpenSpec](../../openspec/specs/retrieval-query/spec.md)，面向用户的公开参数与默认值以 `lore query --help` 及自动同步的 [全部命令与参数速查](../../apps/site/content/docs/reference/commands.zh.mdx#query) 为准；本页说明内部路由、精简/完整 text、JSON machine output、Backend 协议与恢复细节。

`lore query <text>` 在当前 query context 中检索 Practice 并返回小型 summary。默认使用本地 semantic retrieval；`--mode keyword` 保留离线 FTS5 路径。有效项目目录或其父目录中的 `.lorelum/` 会按父到子合并为 ProjectContext；选中的 LocalStore 根目录不是项目 layer。没有有效项目 layer（包括整条路径没有 `.lorelum/`）或传入 `--no-project` 时，query 使用纯 LocalStore。

Backend 是用户级共享服务。内部协议兼容时，query 可以复用其他 build 启动的实例。CLI envelope 协议为 `2`，Backend 协议为 `5`。协议不兼容返回 `backend.protocol-mismatch`。若需验证当前 worktree 的 Backend 代码，使用 [backend start --current-build](backend.md)。

```sh
# Semantic is the default. A normal query starts the Backend and automatically prepares the fixed local model when needed.
lore query "React 登录页接入现有认证接口"
lore query "database migration rollback" --top-k 10
lore query "database migration rollback" --mode single-vector
lore query "database migration rollback" --mode multi-view-vector

# Explicit zero-configuration, offline keyword retrieval.
lore query "database migration rollback" --mode keyword

lore --store-root /path/to/isolated-store query "request validation"
lore query "request validation" --project-root /path/to/project
lore query "request validation" --no-project
lore query "request validation" --cache-root /path/to/user-cache
lore describe query
```

The positional text is trimmed before validation. It must contain at least one non-whitespace character and may contain at most 4,096 Unicode code points after trimming. `--top-k` is optional, defaults to `5`, and accepts a decimal positive integer from `1` through `50`. `--mode` accepts `semantic` (the default, following `query.retrievalMethod`), `keyword`, `single-vector`, or `multi-view-vector` (the last two are invocation-scoped vector method overrides). `--verbose` selects the complete existing data in text; `--json` returns the complete JSON envelope and data regardless of `--verbose`. `--project-root` selects an ordinary directory directly containing a project `.lorelum/`; it does not require Git and cannot select the chosen Store root. `--no-project` disables layer discovery. `--cache-root` selects only user-owned derived artifacts, never source Pack files or LocalStore.

Parent and child `.lorelum/` layers inherit by default. A child config adds or overrides declared fields and same-ID Practices, while unaffected parent/Store Practices stay in the candidate set. A malformed local Practice is ignored without hiding valid neighbors or a lower-priority fallback; query returns the remaining current winners and `lore context status` exposes the degraded context.

## Semantic mode

Ordinary queries and `--mode semantic` follow `query.retrievalMethod`. With the default `multi-view-vector`, the CLI requests `ranking: "rrf60"`. With `single-vector` configured, it requests `ranking: "vector"`. Explicit `--mode multi-view-vector` and `--mode single-vector` always request `vector` and override the configured method for that invocation, even if the method setting is invalid. CLI submits one semantic request with the selected method and ranking. The next invocation rereads the configuration. See the [maintainer configuration contract](../configuration/README.md#query-方法与前台预算) and [user configuration guide](https://lorelum.com/docs/configuration).

The first query with a method not yet built for the corpus starts that method's own background full index build (separate artifact and progress, sharing the single local model queue), so it may return `preparing` or `indexing`; rerun or follow `lore index operation <operationId>`. Existing single-vector artifacts remain available for explicit single-vector requests but cannot satisfy the multi-view default; compatible multi-view artifacts are reused without rebuilding merely because the default changed. No Backend restart is needed to change methods. `lore index status` reports only the configured method, also used by index build/rebuild and install synchronization. Method artifacts stay in the user cache and appear in `lore cache status`; `lore cache prune` removes every derived state not currently in use, including the default method's, which is rebuilt on next use.

`single-vector` compares one complete Practice document to one complete query by cosine similarity. The multi-view vector branch retains the 384 estimated-token document projection budget (`task-card` and heading-aware `body` chunks), anchors scoring to `task-card` with bounded `body` uplift, and keeps the compacted whole query alongside independent clauses for multi-clause queries. Both vector methods score the full eligible corpus.

Complete `rrf60` retrieval uses the same trimmed question and effective snapshot for both branches. Each branch supplies up to its first 50 distinct Practice IDs; keyword candidates below the relative BM25 confidence floor (`0.35 * topScore`) are filtered before fusion so weak tail matches do not inflate RRF ranking. For each remaining ID, sum `1 / (60 + rank)` across the vector and confident BM25 lists, using one-based ranks and zero for an absent ID. Sort by descending sum, then ascending vector rank in its top 50 (absent last), then lexicographic Practice ID in locale-independent order. Only then apply `--top-k` (or pass the bounded Stage-1 prefix through an optional internal reranker seam) and assemble the canonical summaries. With no keyword matches the result keeps the vector order and still reports `rrf60`.

When no complete artifact is available, `query` accepts or joins a content-addressed background index operation itself; callers do not need to run `lore index build` first. The foreground observation budget is `query.maxWaitMs` (default integer `3000` milliseconds, overridable with `--max-wait-ms`) after Backend accepts the query; it governs model preparation and index-progress observation, and never cancels the accepted operation. It is not a local Backend connection or RPC deadline: `--max-wait-ms 0` still submits or joins the operation, then returns a ready result or a recoverable `preparing`/`indexing` state.

When the Backend is stopped, a query starts it. When the model is absent or unloaded, Backend records the same operation as `preparing`, starts or joins fixed-model preparation, then continues the build. `--min-coverage-percent` requires a current progress coverage from `0` through `100`; `--require-complete` is the strict `100` percent shortcut and cannot be combined with it.

For a new machine, install a Pack normally. If model preparation is still running, query returns a machine-readable preparing result rather than waiting for the whole transfer:

```sh
lore --store-root /path/to/store pack install agentic-coding
lore --store-root /path/to/store query "how should I verify this release?"
```

`lore index build` and `lore index rebuild` remain useful to observe or force work explicitly. After automatic model/index preparation has started, ordinary semantic queries need neither `backend start` nor a preliminary index command. If the first query returns preparing, inspect `lore model status` and retry after it becomes ready. Explicit `lore model load` remains useful when a prior download failed and the user wants to wait for its retry.

Semantic ready data includes `mode`, `retrievalMethod`, `profileId`, `coverage`, `ranking`, and `results`, plus `empty` when no Practice is returned. Read `ranking` from `--verbose` or `--json`. It reports the actual execution and is absent from pending and keyword results. CLI pending data still identifies the selected `retrievalMethod`.

`coverage: "complete"` means the full artifact matches the current context. `coverage: "partial"` always uses `ranking: "vector"` and searches only the verified current rows. The result includes `indexedPracticeCount`, `totalPracticeCount`, and `operationId`. A changed, removed, shadowed, ignored, or incompatible Practice is excluded. Insufficient coverage returns `state: "indexing"`.

## Keyword mode

`--mode keyword` runs directly in Engine, does not need a Backend or model, and does not access the network. It validates only `query.textView` (not semantic-only `query.retrievalMethod`, `query.maxWaitMs`, or `query.minCoveragePercent`), so invalid semantic settings cannot disable offline keyword retrieval. A ProjectContext maintains a content-addressed FTS5 artifact under the user cache, never under `.lorelum/`; Store-only keyword retrieval retains its Store-derived FTS5 path. In both cases canonical Practice rows/files remain the source of returned summaries. A missing or corrupt artifact is rebuilt from a consistent current snapshot.

## Shared result behavior

Default successful text is a decision view controlled by user-level `query.textView` in `~/.lorelum/config.yaml` (`summary` default | `id-only` | `full`), not a fixed field-for-field rendering of `data`. Both semantic and `--mode keyword` share this setting from the invocation's config snapshot without restarting the Backend:

- `summary` (default): shows each ready hit's `practiceId`, `appliesWhen`, and non-default `severity` (omitting `title`, `stage`, and `techStack`).
- `id-only`: shows only each ready hit's `practiceId` and non-default `severity` (further omitting `appliesWhen`).
- `full`: renders the complete result data as text, equivalent to `--verbose`.

Under `summary` and `id-only`, `mode: keyword`, non-default `retrievalMethod` (`single-vector`), `coverage: partial` (with progress counts), degraded ProjectContext warnings, `preparing`/`indexing` states (including indexing operation ID and progress counts), and `empty.message` remain visible, while `contentDigest`, `profileId`, complete-coverage metadata, `ranking`, default `severity: warn`, and ready `operationId` are omitted.

`--verbose` always overrides `query.textView` for that invocation to render the complete result data as text. `--json` returns the complete envelope and data and is unaffected by `query.textView` or `--verbose`; use it for machine callers rather than parsing text. `results` may be empty and contains at most `top-k` entries. Results are Practice summaries, not source files. They omit the full body and internal scores; use `lore get <practice-id>` to retrieve the complete canonical Practice. Results are deterministic for the same Store snapshot and query implementation. A query does not pin a revision for a later `get` invocation.

Only a ready successful result with `results: []` adds an `empty` explanation to `data`; it exits `0`. Default text shows its message, `--verbose` shows the same explanation with the complete data, and `--json` includes the object:

```json
{
  "reason": "empty",
  "nextAction": "finish-lookup",
  "message": "Query completed successfully but returned no Practices (mode: keyword). No more specific cause is confirmed. Next: proceed with the current decision using other available evidence. Only if important context was missing, try at most one substantive rewrite for this lookup with the decision, constraints, and technology context. If the query was already specific or the rewrite is still empty, end this lookup only. Query Lorelum normally for other topics or new decisions."
}
```

`reason: "corpus-empty"` is used only when the same complete current snapshot proves there are no searchable Practices; otherwise the reason is `"empty"`, including a keyword miss or an empty partial result. The explanation retains the original mode, coverage and counts, and ProjectContext warnings. `nextAction: "finish-lookup"` ends only this lookup, not further Lorelum use for the task or session. Query Lorelum normally for other topics or new decisions. Only if important context was missing may the caller make one substantive rewrite for this lookup with the decision, constraints, and technology context. If the query was already specific or that rewrite is still empty, end this lookup; another empty response does not renew the allowance. A proven empty corpus offers no rewrite suggestion, and its finding is limited to the selected context and snapshot. Do not check status, install Packs, change configuration, or switch modes automatically; check Packs only if the user explicitly suspects a missing source. Use another mode only when user/host policy and the existing retrieval contract permit it (`keyword` is for explicit offline lookup or semantic-runtime diagnosis). Read a returned candidate with `lore get <practice-id>` before using it.

When automatic preparation has been accepted but is not ready within the observation interval, semantic query returns `ok: true`, exit code `1`, and no results:

```json
{
  "state": "preparing",
  "preparationId": "<uuid>",
  "message": "The local model is preparing in the background. Check lore model status, then retry this query."
}
```

When there are no eligible current vectors, or the caller requires more coverage than progress has reached, it similarly returns exit code `1` with the operation and exact coverage:

```json
{
  "state": "indexing",
  "operationId": "<uuid>",
  "indexedPracticeCount": 50,
  "totalPracticeCount": 100,
  "message": "The semantic index is building in the background. Retry this query shortly."
}
```

`preparing` and `indexing` only describe an operation that is still non-terminal. If the accepted model preparation or index operation has already failed, query returns its typed error envelope with exit code `2`; it does not keep returning `indexing`. For an `embedding.*` error, fix the reported model condition, run `lore model load` explicitly to retry preparation, then repeat the query.

## Errors and exit codes

Ready query results exit `0`. A successful preparing result exits `1`. Failures exit `2`. Default text success remains on stdout; default errors show complete `error.code` and message, plus diagnostics and resource information when present, on stderr. `--json` writes the complete envelope on stdout. Text and JSON use the same complete message. Machine callers branch on `data.state` and `error.code`, not text or message; failures do not contain a compatibility recovery policy.

Follow the complete error message: run `lore backend stop --if-idle`; only after `state: "stopped"`, run `lore backend start`, then retry the original command with the same arguments. If stop returns `deferred`, leave the instance and task running, report the safe refusal, and do not retry in the background or use ordinary stop without explicit user consent. `query` itself never runs stop or falls back to keyword retrieval.

| Code | Meaning |
| --- | --- |
| `usage.invalid` | Missing or invalid text, `--top-k`, or `--mode` (including an unknown mode). Validation happens before a semantic query connects to the Backend. |
| `query.config-invalid` | Invalid consumed `query` configuration, including an unknown `query.textView` (`summary`, `id-only`, or `full`) or invalid semantic `query.maxWaitMs`, `query.minCoveragePercent`, or `query.retrievalMethod` (`simple` and `multi-view` are not accepted aliases; keyword validates `query.textView` before execution without validating semantic-only `maxWaitMs`, `minCoveragePercent`, or `retrievalMethod`). |
| `backend.protocol-mismatch` | Backend internal protocol differs from the CLI's supported protocol. Follow the complete message: run `lore backend stop --if-idle`; only after `state: "stopped"`, run `lore backend start`, then retry the original query with the same arguments. On deferred, leave the instance and task running; do not retry in the background or use ordinary stop without explicit user consent. A build ID difference by itself is not an error. |
| other `backend.*` | The automatic Backend start could not safely complete because of a port conflict, busy state, or deadline. Inspect the reported condition. |
| `embedding.*` | Automatic preparation was disabled, failed, or cannot safely continue. A failed accepted operation returns this code rather than `indexing`; check `lore model status`, fix configuration/resources, then use `lore model load` to retry and wait. |
| `semantic.index-not-ready` | Compatibility-only Backend callers omitted the derived cache route. Normal CLI semantic query starts or joins its operation automatically. |
| `semantic.index-incompatible` | A legacy Store index does not match the request-selected Profile or selected Store. Normal cache-backed query safely rebuilds its current target. |
| `semantic.index-failed` / `semantic.embedding-failed` | The stored index or query embedding violates its contract. Rebuild the index; inspect model status for embedding failures. |
| `query.unavailable` / `query.failed` | The keyword index needed for a keyword query or complete fusion could not be used. If fusion fails after automatic cache recovery, use the same text with `--mode multi-view-vector` for pure vector ranking. |
| `store.busy` / `store.recovery-required` | The selected Store kept changing, is mutating, or needs recovery. |
| `runtime.unexpected` | An undeclared internal failure prevented completion. |
