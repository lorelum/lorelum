# Query API

当前可观察合同见 [retrieval query OpenSpec](../../openspec/specs/retrieval-query/spec.md)；本页说明 Backend HTTP adapter 的请求与响应细节。

`POST /internal/v1/query` uses the Backend's local authentication boundary. Omitting `mode` selects semantic retrieval; callers that need the offline keyword path must send `mode: "keyword"` explicitly. Normal CLI calls include either `query.cacheRoot` for Store-only semantic retrieval or `query.projectContext` for a directory ProjectContext; this selects user-owned derived state only, never source data or model/runtime settings.

请求 body：

```json
{
  "storageRoot": "/absolute/path/to/isolated-store",
  "query": {
    "text": "responsibility boundary",
    "limit": 5,
    "mode": "semantic",
    "retrievalMethod": "multi-view-vector",
    "ranking": "rrf60",
    "cacheRoot": "/absolute/path/to/user-cache",
    "maxWaitMs": 3000,
    "minCoveragePercent": 0
  }
}
```

`storageRoot` must be an absolute path. `text` must not be blank and is limited to 4,096 Unicode code points; `limit` defaults to 5 and ranges from 1 through 50. `mode` is `semantic` or `keyword`; it is optional and defaults to `semantic`. `maxWaitMs` is an integer 0–120000 and `minCoveragePercent` is an integer 0–100. `projectContext` is `{ cacheRoot, startDirectory?, projectRoot? }` with absolute paths and must include at least one of `startDirectory` or `projectRoot`; it and direct `cacheRoot` are mutually exclusive. The request body is a strict JSON object and rejects extra fields.

`query.retrievalMethod` selects `multi-view-vector` (default when omitted) or explicitly selected `single-vector`. `simple` and `multi-view` are not aliases. This is a per-request selection, not daemon configuration: HTTP callers do not inherit the CLI's YAML setting, and the same daemon can serve both methods without restart. Keyword requests ignore this semantic-only value. An invalid semantic method is checked by the controller and returns HTTP `400` / `usage.invalid`; malformed JSON, unknown fields, or other invalid wire shapes still return `backend.invalid-request`.

`query.ranking` selects the semantic result order. Omitting both `retrievalMethod` and `ranking` selects multi-view with `rrf60`. Supplying a method alone selects pure `vector` ranking, even for `multi-view-vector`. An explicit `ranking: "rrf60"` requests fusion with the default or explicit multi-view method. Pairing it with `single-vector` returns HTTP `400` / `usage.invalid`.

The CLI sends `query.mode: "semantic"`, the selected `query.retrievalMethod`, and its requested `query.ranking`. Explicit CLI vector modes send `vector`. The HTTP response reports the ranking actually executed on ready semantic results. The CLI also includes the selected `retrievalMethod` in its semantic result data.

The `profileId` belongs to the request's encoding and vector recipe. The ranking choice uses the same Profile, vector artifact, progress, and shared-vector cache. Complete fusion reads both candidate lists and assembles summaries from the same effective Store or ProjectContext snapshot. The candidate budget and tie order are specified in the [CLI maintainer contract](../cli/query.md#semantic-mode). See also the [persistence guide](../development/persistence.md#semantic-encoding-input-schema).

成功 `200`：

```json
{
  "mode": "semantic",
  "profileId": "...",
  "coverage": "complete",
  "ranking": "rrf60",
  "results": [
    {
      "practiceId": "example.api.guidance",
      "title": "API boundary guidance",
      "stage": "api",
      "techStack": ["typescript"],
      "appliesWhen": "When exposing a local API",
      "severity": "info",
      "contentDigest": "…"
    }
  ]
}
```

`coverage: "complete"` means the complete artifact matches the current Store/ProjectContext corpus. `ranking` is `rrf60` for complete fused retrieval and `vector` for pure vector retrieval. `coverage: "partial"` always reports `ranking: "vector"`, `indexedPracticeCount`, `totalPracticeCount`, and `operationId`. Only verified current rows participate. If progress falls short of the requested coverage, the API returns HTTP `200` with the indexing state shown below.

```json
{
  "state": "indexing",
  "operationId": "<uuid>",
  "indexedPracticeCount": 50,
  "totalPracticeCount": 100
}
```

Model preparation similarly returns `200` with `{ "state": "preparing", "preparationId": "<uuid>" }`. Both pending states omit `ranking` and leave their accepted operation running. Keyword results keep the shape `{ "mode": "keyword", "results": [...] }`. Semantic model failures keep their model error.

Responses expose only public Practice summary fields, never a body, vector, SQLite handle, or internal score.

## 错误映射

| HTTP | code | Meaning |
| --- | --- | --- |
| 400 | `backend.invalid-request` | JSON, fields, or request body violates the wire contract. |
| 400 | `usage.invalid` | Invalid text, limit, semantic method or ranking selection, including `single-vector` with `rrf60`. |
| 503 | `embedding.*` | The local model is not loaded, busy, timed out, or failed. |
| 503 | `semantic.index-not-ready` | Compatibility-only callers omitted the cache-backed automatic target route. |
| 503 | `semantic.index-incompatible` | The index does not match the Store or request-selected Profile. |
| 500 | `semantic.index-failed` | SQLite/index data or candidate verification failed. |
| 503 | `semantic.embedding-failed` | The query embedding violated the request-selected Profile contract. |
| 503 | `query.unavailable` | Required keyword index unavailable, including during complete fusion. |
| 500 | `query.failed` | Required keyword index failed. If automatic recovery fails during fusion, request `ranking: "vector"` to continue with the multi-view vector result. |
| 503 | `store.busy` | A stable Store snapshot could not be obtained. |
| 503 | `store.recovery-required` | The Store requires recovery. |

认证、Origin、Host 及通用内部错误见 [API 入口](README.md)。
