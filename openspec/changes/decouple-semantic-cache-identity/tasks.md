## 1. Layer 1：编码契约、纯文本哈希与共享向量 Codec 收拢

- [x] 1.1 在 `packages/engine/src/query/semantic/encoding.ts` 归位 `SEMANTIC_NORMALIZATION = "l2"`，定义 `VectorEncodingIdentity`（`encodingId + dimensions + normalization`）与域分离纯文本哈希 `hashEmbeddingText(text)`，并在 `encoding.test.ts` 补齐哈希确定性与编码契约校验测试；通过 `bun test packages/engine/src/query/semantic/encoding.test.ts` 验证。
- [x] 1.2 在 `packages/engine/src/query/semantic/vector.ts` 收拢 `encodeVectorBlob`、`decodeVectorView`、`isNormalizedFloat32Vector` 与 `assertNormalizedFloat32Vector`，替换 `semantic/index/database.ts` 与 `semantic/index/reader.ts` 中重复的 BLOB/L2 校验实现；通过 `bun test packages/engine/src/query/semantic/index` 验证。

## 2. Layer 2 & Layer 3：独立 `projections/`、清理 `projectionDigest` 与 `profileId` 收敛

- [x] 2.1 新建 `packages/engine/src/query/semantic/projections/`（`types.ts`、`identity.ts`、`single-vector.ts`、`multi-view.ts` 及 colocated tests），将原 `projection-identity.ts`、`methods/single-vector/projection.ts` 与 `methods/multi-view/projection.ts` 迁入并删除旧文件；在 `representation.ts` 为 `EmbeddingInput` 增加 `textDigest` 并移除 `PracticeVectorProjection.projectionDigest` 死字段；通过 `bun test packages/engine/src/query/semantic/projections` 验证。
- [x] 2.2 重构 `packages/engine/src/query/semantic/methods/types.ts`、`methods/single-vector/method.ts`、`methods/multi-view/method.ts` 与 `semantic/index.ts`，将原 `VectorMethodRecipe` 拆分为 `DocumentProjectionRecipe`（通过 `documentProjection` 组合）与 `QueryExecutionRecipe`（`queryRecipe`），并同步更新 `profile.ts` 使 `profileId` 仅哈希 `(encodingId, dimensions, documentProjectionId, documentProjectionVersion, normalization)`；在 `profile.test.ts` 与 `methods/` 测试验证变更 `queryVersion`/`scoringVersion` 不改变 `profileId`、共享同一 `documentProjection` 的不同 method 产生相同 `profileId`、变更文档投影或编码契约则产生新 `profileId`；通过 `bun test packages/engine/src/query/semantic` 验证。

## 3. 共享向量缓存 Schema 迁移与增量构建简化

- [x] 3.1 更新 `packages/engine/src/persistence/schemas/semantic-vector-cache.ts`（移除 `profile_id` 与 `input_digest`、新增 `text_digest`、复合主键设为 `(encoding_id, dimensions, normalization, text_digest)`），运行 `bun run db:generate` 生成 `packages/engine/src/persistence/migrations/semantic-vector-cache/0002_*.sql` 并审阅确保刻意省略不可映射旧行复制语句；更新 `packages/engine/src/persistence/database/migrator.test.ts` 验证从旧迁移链升级、幂等重跑与新复合主键约束，通过 `bun test packages/engine/src/persistence` 验证。
- [x] 3.2 重构 `packages/engine/src/query/artifacts/vector-cache.ts`（仅依赖 `VectorEncodingIdentity`、`textDigest` 与 `semantic/vector.ts` codec，彻底移除对 `EmbeddingProfile`/`profileId` 的依赖）与 `semantic-progress.ts`（使用 `method.documentProjection.project`，按 `textDigest` 查写共享缓存并删除 `vectorsForBatch` 中先删再回插的冗余逻辑）；同步更新 `vector-cache.test.ts`、`semantic-progress.test.ts`、`cache-manager.test.ts` 与 `packages/backend/src/modules/query/content-addressed-semantic-runtime.test.ts`，覆盖跨 method/跨 ordinal/局部文档编辑复用文本向量、编码契约隔离与损坏向量自愈，通过 `bun test packages/engine/src/query/artifacts packages/backend/src/modules/query` 验证。

## 4. 文档、规范同步与全量验收

- [x] 4.1 更新维护文档 `docs/development/persistence.md` 与 `docs/cli/index.md` 中关于三层边界、`profileId` 组成和 `vector-cache` 主键的说明，并将本变更 delta specs 同步至 `openspec/specs/semantic-index/spec.md` 与 `openspec/specs/project-context/spec.md`。
- [x] 4.2 运行跨包自动化验证：`bun test packages/engine packages/backend packages/cli`、`bun run typecheck`、`bun run lint`，并运行 Codex 独立代码审查与 `semantic-progress.test.ts` 端到端集成测试（确认更新 `queryVersion`/`scoringVersion` 后索引保持 `ready` 且零重新推理，段前插行后移位未变段落命中共享向量缓存）。
