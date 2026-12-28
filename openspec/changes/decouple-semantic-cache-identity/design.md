## Context

动机见 [proposal.md](./proposal.md) 与 [product.md](./product.md)。本节记录 `origin/main` 实测现状、目标三层目录与抽象边界、历史包袱清理清单、迁移策略与留后项。

### Observed Evidence（当前源码与测试基线）

- **Profile 身份混杂查询期字段**：[packages/engine/src/query/semantic/profile.ts](../../../packages/engine/src/query/semantic/profile.ts) 将 `encodingId`、`dimensions`、`methodId`、`documentProjectionVersion`、`queryProjectionVersion`、`scoringVersion`、`normalization`、`distanceMetric` 一并哈希为 `profileId`，[profile.test.ts](../../../packages/engine/src/query/semantic/profile.test.ts) 显式断言递增 `queryVersion` 或 `scoringVersion` 会改变 `profileId`。
- **磁盘索引 metadata 本就只存文档向量属性**：[packages/engine/src/persistence/schemas/semantic-index.ts](../../../packages/engine/src/persistence/schemas/semantic-index.ts) 与 [metadata.ts](../../../packages/engine/src/query/semantic/index/metadata.ts) 的 `semantic_index_metadata` 仅持久化 `profileId`、`encodingId`、`dimensions`、`documentProjectionVersion`、`normalization`、`vectorCount`，不含任何查询或评分字段；`ranking`（`vector` / `rrf60`）已复用同一 `profileId` 与 `active.sqlite`（[docs/api/query.md](../../../docs/api/query.md)）。
- **共享向量缓存错绑 `profileId` 与排版序号**：[packages/engine/src/persistence/schemas/semantic-vector-cache.ts](../../../packages/engine/src/persistence/schemas/semantic-vector-cache.ts) 与 [vector-cache.ts](../../../packages/engine/src/query/artifacts/vector-cache.ts) 以 `(profile_id, input_digest)` 为主键；[projection-identity.ts](../../../packages/engine/src/query/semantic/projection-identity.ts) 的 `inputDigest` 哈希 `[methodId, documentVersion, inputKey, channel, ordinal, text]`；而 [packages/backend/src/modules/index/embedding-adapter.ts](../../../packages/backend/src/modules/index/embedding-adapter.ts) 的文档推理实际只是无状态纯函数 `service.embed("document", inputs)`，与 `methodId`、`documentVersion`、`channel`、`ordinal` 均无关。
- **一并盘点出的相关历史包袱**：
  1. `VectorMethodRecipe` 将文档切块版本与查询/评分版本平铺在同一结构里，且文档投影散落在 `methods/single-vector/projection.ts` 与 `methods/multi-view/projection.ts` 下，导致“文档切法”在目录和类型上都从属于某个 `method`。
  2. `PracticeVectorProjection.projectionDigest`（[representation.ts](../../../packages/engine/src/query/semantic/representation.ts) / [projection-identity.ts](../../../packages/engine/src/query/semantic/projection-identity.ts)）在全仓库生产代码零引用，仅剩 3 个旧单测断言，但每次投影仍对每条 Practice 额外跑一遍 SHA-256。
  3. 向量 BLOB 编码与 L2 归一化校验在 [semantic/index/database.ts](../../../packages/engine/src/query/semantic/index/database.ts) 与 [artifacts/vector-cache.ts](../../../packages/engine/src/query/artifacts/vector-cache.ts) 各写了一套，且 `SEMANTIC_NORMALIZATION` 错放在 `profile.ts` 而非 `encoding.ts`。
  4. [semantic-progress.ts](../../../packages/engine/src/query/artifacts/semantic-progress.ts) 的 `vectorsForBatch` 为了去重，先 `newlyEmbedded.delete(...)` 再重新 `newlyEmbedded.set(...)`，存在不必要的原地变体操作。
- **迁移测试基线**：[packages/engine/src/persistence/database/migrator.test.ts](../../../packages/engine/src/persistence/database/migrator.test.ts) 覆盖了 `semantic-vector-cache` 从 `0000`（`projection_digest`）到 `0001`（`input_digest`）的迁移验证；[vector-cache.test.ts](../../../packages/engine/src/query/artifacts/vector-cache.test.ts) 覆盖共享缓存读写与隔离测试。

## Goals / Non-Goals

**Goals:**

1. 在目录结构、TypeScript 类型边界与持久化 schema 三个层面同步实现正交三层架构：**模型文本向量缓存**、**文档投影与语义索引产物**、**纯内存查询执行配方**，让依赖方向单向清晰（Layer 3 → Layer 2 → Layer 1，零回环）。
2. 让 `queryVersion` 与 `scoringVersion` 演进做到零索引重建、零重新推理、零磁盘冗余；让局部段落编辑和共享文档投影的新方法最大化复用已有缓存与索引。
3. 顺手清掉 `projectionDigest` 死字段、重复向量 codec、错位常量与扭曲去重代码，不把旧包袱带进后续检索优化工作。
4. 保持 `@lorelum/engine` 外部 barrel 契约（对外只改内部类型收口，外部依赖平滑适配）、CLI 参数、Backend HTTP 协议、JSON 字段名与 LocalStore canonical schema 零破坏。

**Non-Goals:**

- 不改动任何检索分句、打分或融合算法（由后续 PR #380 独立负责）。
- 不为 `0.1.0-beta.1` 旧版 `vector-cache.sqlite` 实现双键过渡查询逻辑。
- 不在本变更中新增后台自动缓存 GC/LRU 清理策略。

## Target Architecture & Module Layout

目录结构与抽象层严格一一对应，依赖方向严格单向（`methods/` 与查询服务依赖 `projections/` 与 `profile.ts`，`projections/` 与 `vector-cache.ts` 仅依赖 `encoding.ts` / `vector.ts`，绝不反向依赖 `methods/` 或 `profileId`）：

```text
packages/engine/src/query/semantic/
├── encoding.ts                # [Layer 1] 编码契约 & 文本向量空间
│                              #   - SEMANTIC_NORMALIZATION = "l2"（从 profile.ts 归位）
│                              #   - EncodingContract, VectorEncodingIdentity ({ encodingId, dimensions, normalization })
│                              #   - hashEmbeddingText(text): string（域分离 SHA-256: "embedding-text/v1\0" + text）
│                              #   - EmbeddingPort, EmbeddingBatch, validateEmbeddingBatch, embedInBatches
├── vector.ts                  # [Layer 1] 向量数学与 BLOB/L2 编解码单一事实来源
│                              #   - dotProduct, validateQueryVectors
│                              #   - encodeVectorBlob, decodeVectorView, isNormalizedFloat32Vector, assertNormalizedFloat32Vector
├── representation.ts          # 共享值类型：EmbeddingInput (含 textDigest & inputDigest),
│                              #   PracticeVectorProjection (移除死字段 projectionDigest),
│                              #   DocumentVector, QueryEmbeddingInput, QueryVector
├── projections/               # [Layer 2] 文档投影层（独立于 methods/，可被多个 method 复用）
│   ├── types.ts               #   DocumentProjectionId, DocumentProjectionRecipe ({ projectionId, version }), DocumentProjection
│   ├── identity.ts            #   createEmbeddingInput(projectionRecipe, channel, ordinal, text), createPracticeVectorProjection
│   ├── single-vector.ts       #   singleVectorDocumentProjection (v1) + colocated test
│   └── multi-view.ts          #   multiViewDocumentProjection (v6) + colocated test
├── profile.ts                 # [Layer 2/3 组装边界]
│                              #   - EmbeddingProfile: profileId 仅哈希 VectorEncodingIdentity + DocumentProjectionRecipe
│                              #   - VectorExecution: 绑定 (profile, method)
│                              #   - createVectorExecution(encoding, method)
├── index/                     # [Layer 2] 语义索引 SQLite 持久化适配器（active.sqlite / progress.sqlite）
│   ├── metadata.ts            #   SemanticIndexMetadata, metadataFor, stateForMetadata, isCompatibleMetadata
│   ├── database.ts            #   复用 vector.ts 的 BLOB/L2 codec
│   └── reader.ts              #   复用 vector.ts 的 decodeVectorView
├── methods/                   # [Layer 3] 查询拆句、打分公式与检索方法组合（纯内存执行配方）
│   ├── types.ts               #   VectorRetrievalMethodId, QueryExecutionRecipe ({ methodId, queryVersion, scoringVersion }),
│   │                          #   VectorRetrievalMethod ({ methodId, documentProjection, queryRecipe, projectQuery, prepareScorer }),
│   │                          #   VectorPracticeScorer
│   ├── catalog.ts             #   resolveVectorRetrievalMethod
│   ├── single-vector/         #   scoring.ts, method.ts, method.test.ts（组合 singleVectorDocumentProjection）
│   └── multi-view/            #   query-views.ts, scoring.ts, method.ts + colocated tests（组合 multiViewDocumentProjection）
├── read.ts                    # [Layer 3] 查询执行辅助
├── query-service.ts           # [Layer 3] 语义查询服务
├── errors.ts                  # 类型化错误
└── index.ts                   # 纯 barrel 导出

packages/engine/src/query/artifacts/
├── vector-cache.ts            # [Layer 1] 共享向量缓存适配器：仅依赖 VectorEncodingIdentity + textDigest + vector.ts codec
├── semantic-progress.ts       # [Layer 2] 增量索引构建：调用 method.documentProjection.project，按 textDigest 查写与批内去重
├── semantic.ts                # 内容寻址语义查询服务绑定
├── cache.ts / cache-catalog.ts / cache-manager.ts / index.ts
```

## Decisions

### 1. 将 `DocumentProjection` 独立为 `semantic/projections/`，并拆分 `VectorRetrievalMethod`

- **做法**：
  - 将原 `methods/single-vector/projection.ts`、`methods/multi-view/projection.ts` 与 `semantic/projection-identity.ts` 统一归位到 `semantic/projections/`，对外以 `DocumentProjection`（`{ recipe: { projectionId, version }, project(practice) }`）作为一等可复用抽象。
  - 原扁平 `VectorMethodRecipe` 拆分为 `DocumentProjectionRecipe`（Layer 2 持久契约）与 `QueryExecutionRecipe`（Layer 3 内存配方：`{ methodId, queryVersion, scoringVersion }`）；`VectorRetrievalMethod` 直接组合 `documentProjection` 与 `queryRecipe`，不再暴露混杂的 `recipe` 与重复的 `projectDocument` 包装。
  - 删除 `PracticeVectorProjection.projectionDigest` 死字段，同步清理 3 处旧测试断言，并使 `openspec/specs/project-context/spec.md` 与 `indexCorpusDigest` v2 保持一致。
- **收益**：
  - 类型系统直接杜绝 `projections/` 或 `vector-cache.ts` 反向耦合查询层；
  - 未来新增共享同一文档切块的新检索方法时，只需直接引用 `multiViewDocumentProjection`，零复制即可自动共用同一个 `profileId` 与 `active.sqlite`。

### 2. `profileId` 收敛为纯文档向量存储身份（不引入第二套并行 ID）

- **做法**：
  - `EmbeddingProfile` 保留 `methodId`、`documentProjectionId`、`documentProjectionVersion`、`queryProjectionVersion`、`scoringVersion` 作为运行时元信息，但 **`profileId` 仅哈希存储身份**：
    ```ts
    const storageIdentity = {
      encodingId: encoding.encodingId,
      dimensions: encoding.dimensions,
      documentProjectionId: method.documentProjection.recipe.projectionId,
      documentProjectionVersion: method.documentProjection.recipe.version,
      normalization: SEMANTIC_NORMALIZATION,
    };
    ```
  - `createEmbeddingInput` 用 `(projectionRecipe.projectionId, projectionRecipe.version, inputKey, channel, ordinal, text)` 计算 `inputDigest`，确保共享同一文档投影的方法在 `progress.sqlite` / `active.sqlite` 行校验上完全一致。
- **为什么不保留旧 `profileId` 再新增 `indexProfileId`**：
  - CLI `lore index status`、`lore query --json`、Backend HTTP 协议与 `semantic-retrieval-harness` 全部消费单一 `profileId`，且 `ranking`（`vector` vs `rrf60`）早已说明 `profileId` 从未覆盖全部查询期逻辑。直接让 `profileId` 诚实回归“文档向量存储 Profile”最简洁且零外部协议破坏。

### 3. `vector-cache.sqlite` 按 `(encoding_id, dimensions, normalization, text_digest)` 建表并收拢向量 Codec

- **做法**：
  - 在 `encoding.ts` 新增 `VectorEncodingIdentity`、`SEMANTIC_NORMALIZATION` 与 `hashEmbeddingText(text)`（`sha256("embedding-text/v1\0" + text)`），在 `representation.ts` 的 `EmbeddingInput` 新增 `readonly textDigest: string`。
  - 在 `vector.ts` 集中提供 `encodeVectorBlob`、`decodeVectorView`、`isNormalizedFloat32Vector` 与 `assertNormalizedFloat32Vector`，`semantic/index/database.ts`、`reader.ts` 与 `artifacts/vector-cache.ts` 统一复用，消除重复实现。
  - 更新 [packages/engine/src/persistence/schemas/semantic-vector-cache.ts](../../../packages/engine/src/persistence/schemas/semantic-vector-cache.ts)：移除 `profile_id` 与 `input_digest`，新增 `text_digest`，复合主键设为 `(encoding_id, dimensions, normalization, text_digest)`，保留 `embedding_vectors_by_access(last_accessed_at)` 索引。
  - 通过 `bun run db:generate` 生成 `packages/engine/src/persistence/migrations/semantic-vector-cache/0002_*.sql`，并按 [docs/development/persistence.md](../../../docs/development/persistence.md) 的 SQLite rebuild 规则审阅迁移 SQL：**刻意省略不可映射旧行的 `INSERT ... SELECT` 复制语句**，干净重建空表。
  - `vector-cache.ts` 函数签名收紧为：
    - `readSharedEmbeddingVectors(cacheRoot: string, encoding: VectorEncodingIdentity, textDigests: readonly string[]): Promise<ReadonlyMap<string, Float32Array>>`
    - `writeSharedEmbeddingVectors(cacheRoot: string, encoding: VectorEncodingIdentity, entries: ReadonlyMap<string, Float32Array>): Promise<void>`
  - `semantic-progress.ts` 的 `embedMissingInputs` 与 `vectorsForBatch` 直接以 `textDigest` 去重并把 `newlyEmbedded` Map 原样传给 `writeSharedEmbeddingVectors`，消除原有 `delete` 再回插的绕路代码。
- **备选方案与取舍**：
  - _备选_：保留旧 `input_digest` 回退查询以实现 `0.1.0-beta.1` 到本版本的零重算过渡。
  - _否决理由_：当前仍在 `0.1.0-beta.x`、用户基数小，在 release notes 提醒升级后执行 `lore index build`（或 `lore cache prune && lore index build`）即可把最后一次重建前置到升级阶段，换取零历史兼容包袱。

### 4. 迁移需求与代码/测试归属映射

| 变更要求 | 归属代码 | 归属测试 |
| --- | --- | --- |
| Layer 1 编码契约、`hashEmbeddingText` 与共享向量 BLOB/L2 codec | `packages/engine/src/query/semantic/encoding.ts`, `vector.ts` | `packages/engine/src/query/semantic/encoding.test.ts`, `index/database` 与 `vector-cache.test.ts` |
| Layer 2 独立 `projections/`、移除 `projectionDigest` 与 `profileId` 收敛 | `packages/engine/src/query/semantic/projections/*`, `representation.ts`, `profile.ts`, `methods/*` | `projections/*.test.ts`, `profile.test.ts`, `methods/single-vector/method.test.ts`, `methods/catalog.test.ts` |
| `vector-cache.sqlite` 新主键与 Drizzle 迁移 | `packages/engine/src/persistence/schemas/semantic-vector-cache.ts`, `migrations/semantic-vector-cache/0002_*.sql` | `packages/engine/src/persistence/database/migrator.test.ts` |
| 共享向量缓存按 `textDigest` 复用、编码隔离与 `semantic-progress` 简化 | `packages/engine/src/query/artifacts/vector-cache.ts`, `semantic-progress.ts` | `packages/engine/src/query/artifacts/vector-cache.test.ts`, `semantic-progress.test.ts`, `cache-manager.test.ts` |
| Backend / CLI / 维护文档与规格对齐 | `packages/backend/src/modules/query/*.test.ts`, `docs/development/persistence.md`, `docs/cli/index.md`, `openspec/specs/*` | `bun test packages/engine packages/backend packages/cli`, `typecheck`, `lint`, `openspec validate` |

## Risks / Trade-offs

- **[Risk] 升级到本版本时老用户的 `profileId` 最后变动一次且旧 `vector-cache` 清空** → **Mitigation**：本版本发布说明明确提示升级后运行 `lore index build`（可选先 `lore cache prune` 清理旧目录），将一次性耗时前置到升级步骤；未提前构建的用户走既有自动后台构建与 `maxWaitMs` 安全兜底，canonical Store 零风险。
- **[Risk] `active.sqlite` 旧 profile 目录残留磁盘** → **Mitigation**：因以后纯查询/打分改动不再更换 `profileId`，残留只发生在这最后一次切分与未来真正的模型/文档投影大版本变更；用户随时可用既有 `lore cache prune` 回收。
- **[Risk] 未来某新方法若为不同文本通道注入不同的模型级指令前缀** → **Mitigation**：按 [embedding-adapter.ts](../../../packages/backend/src/modules/index/embedding-adapter.ts) 契约，模型级指令前缀属于 `encodingId` 的一部分；若在输入文本自身拼接前缀（如 `single-vector` 的 `"Title: ..."`），其 `textDigest` 天然不同；若未来新增带不同模型级指令的编码通道，须用新 `encodingId` 隔离。

## Migration Plan

1. 合并本前置 PR 并同步更新 `openspec/specs/semantic-index/spec.md`、`openspec/specs/project-context/spec.md` 与维护文档。
2. 随下一次版本发布在 release notes 注明本次语义缓存身份一次性升级，建议升级后执行 `lore index build`（或 `lore cache prune && lore index build`）。
3. 后续检索优化 PR（如 PR #380）基于本变更 rebase 后，递增 `queryVersion` / `scoringVersion` 不再触发索引重建或文档重推理。

## Deferred Work

- 自动清理长期未访问的旧 `profileId` 语义索引目录与共享向量行（LRU / 配额回收），按需在独立缓存管理变更中评估。
- 若未来需要向外部日志或 CLI verbose 暴露独立的查询配方指纹（如 `queryRecipeId`），另行作为可观测性变更设计，不与存储层 `profileId` 混淆。
