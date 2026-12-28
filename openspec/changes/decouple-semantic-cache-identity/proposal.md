## Why

当前语义检索把“模型与文档切块存储身份”和“纯内存查询/打分执行版本”揉进了同一个 `profileId` 哈希（`encodingId + dimensions + methodId + documentProjectionVersion + queryProjectionVersion + scoringVersion + normalization + distanceMetric`），同时共享向量缓存 `vector-cache.sqlite` 以 `(profile_id, input_digest)` 为主键（其中 `input_digest` 又绑定了 `methodId`、`documentVersion`、`channel` 和段落序号 `ordinal`）。

这导致任何只修改查询拆句（`queryVersion`）或打分公式（`scoringVersion`）的纯内存检索迭代（如 PR #380），都会在文档向量内容一字节未变的情况下触发全量索引失效、共享向量缓存 100% miss、全库重新推理（229 条 Practice 约 11.5s，超过默认 3s 等待预算而触发 `state: "indexing"`）以及磁盘冗余副本累积；同时编辑某条 Practice 的前段文字导致后段 `ordinal` 变化，或升级 `documentVersion` 中局部切块规则时，也无法复用内容未变的文本向量。本变更作为检索优化的前置架构重构，一次性将语义向量缓存、语义索引产物与查询执行配方彻底解耦为正交的三层模型。

## What Changes

- **Change Type**：引入新的持久化与缓存生命周期行为（**BREAKING** 派生缓存身份切分，不涉及 canonical Pack/LocalStore 数据变更，不改变公开 CLI 参数或 JSON schema 结构）。
- **三层身份与模块目录正交重构**：
  1. **Layer 1 — 模型编码与纯文本向量缓存（`encoding.ts` / `vector.ts` / `vector-cache.ts`）**：统一 `VectorEncodingIdentity`（`encodingId + dimensions + normalization`）、纯文本域分离哈希 `hashEmbeddingText` 与共享向量 BLOB/L2 编解码；`embedding_vectors` 主键迁移为 `(encoding_id, dimensions, normalization, text_digest)`，彻底解除 `vector-cache.ts` 对 `EmbeddingProfile`/`profileId` 的依赖。
  2. **Layer 2 — 文档投影与语义索引产物（`projections/` / `profile.ts` / `index/` / `semantic-progress.ts`）**：把文档投影从 `methods/` 独立为 `semantic/projections/`（`DocumentProjection` 作为可复用一等抽象）；`EmbeddingProfile.profileId` 收敛为 `sha256({ encodingId, dimensions, documentProjectionId, documentProjectionVersion, normalization })`，彻底移除 `queryProjectionVersion`、`scoringVersion` 与 `distanceMetric`。
  3. **Layer 3 — 查询拆句、打分与方法组合（`methods/` / `read.ts` / `query-service.ts`）**：`VectorRetrievalMethod` 改为显式组合 `{ methodId, documentProjection, queryRecipe, projectQuery, prepareScorer }`，将查询投影与评分版本隔离在纯内存执行配方 `QueryExecutionRecipe` 中，不再进入任何磁盘路径、SQLite 元数据校验或共享向量缓存键。
- **顺带清理历史包袱**：
  - 删除 `PracticeVectorProjection.projectionDigest`（生产代码零消费、每条 Practice 白算一次 SHA-256 的 v0 遗留字段）；
  - 收拢 `semantic/index/database.ts` 与 `artifacts/vector-cache.ts` 重复的向量 BLOB 编解码与 L2 校验到 `semantic/vector.ts` 单一事实来源；
  - 将 `SEMANTIC_NORMALIZATION` 从 `profile.ts` 归位到 `encoding.ts`；
  - 简化 `semantic-progress.ts` 中 `vectorsForBatch` 的“先 delete 再回插”去重写法，直接按 `textDigest` Map 批量写共享缓存。
- **干脆的一次性 Beta 切分（不留旧键兜底）**：鉴于当前处于 `0.1.0-beta.x` 阶段，`semantic-vector-cache` 新增 Drizzle 迁移重建 `embedding_vectors` 表并主动丢弃无法映射到 `text_digest` 的旧缓存行，不做旧 `input_digest` 双查兼容；发布说明提示升级后执行 `lore index build`（或 `lore cache prune && lore index build`）将这一次性的索引重建前置到升级阶段。
- **文档与规范同步**：更新 `openspec/specs/semantic-index/spec.md`、`openspec/specs/project-context/spec.md`、`docs/development/persistence.md`、`docs/cli/index.md` 与对应单测/迁移测试。

## Capabilities

### New Capabilities

（无新增独立 capability，全部收敛到既有 `semantic-index` 与 `project-context` 规范。）

### Modified Capabilities

- `semantic-index`: 新增三层身份解耦要求（`profileId` 仅绑定编码契约与文档投影身份/版本，不包含查询与打分版本）；修改 `Build and rebuild preserve consistency`、`Published semantic artifacts have a bounded read boundary` 与 `Index and install share the multi-view default` 中关于共享向量缓存键与文档投影隔离的规范。
- `project-context`: 更新 `Content-addressed derived cache and directory reuse` 中关于语义索引 `profileId` 与共享向量缓存按编码契约 + 文本内容复用的描述。

## Impact

- **`packages/engine`**：
  - `src/query/semantic/methods/types.ts`、`methods/single-vector/method.ts`、`methods/multi-view/method.ts`（显式 `documentProjectionId`）
  - `src/query/semantic/profile.ts`、`profile.test.ts`（`profileId` 仅哈希存储身份）
  - `src/query/semantic/representation.ts`、`projection-identity.ts`（`EmbeddingInput.textDigest`、`inputDigest` 基于 `documentProjectionId`）
  - `src/persistence/schemas/semantic-vector-cache.ts`、`src/persistence/migrations/semantic-vector-cache/`、`src/persistence/database/migrator.test.ts`（新表主键与迁移）
  - `src/query/artifacts/vector-cache.ts`、`vector-cache.test.ts`、`semantic-progress.ts`、`semantic-progress.test.ts`（按 `textDigest` 查写与批内去重）
- **`packages/backend` / `packages/cli`**：公开 CLI 参数、HTTP/JSON 字段结构不变；验证 `semantic-retrieval-harness`、Backend `index`/`query` 测试与 `profileId` 透传全绿。
- **文档与发布**：更新 `docs/development/persistence.md`、`docs/cli/index.md`；发布说明记录本次一次性 `lore index build` 提示。
- **Non-Goals**：不修改检索排序/分句/打分算法（保留给 PR #380）；不实现自动旧缓存 GC/LRU 淘汰；不保留旧版 `vector-cache` 的双键回退查询；不改变 LocalStore canonical schema 或 CLI/HTTP 公开接口字段。
