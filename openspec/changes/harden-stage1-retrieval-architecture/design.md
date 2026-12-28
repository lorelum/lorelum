# Design

## Context & Observed Evidence

本设计基于对当前 `origin/main` 检索源码与 11 个官方 Pack（229 条 Practice、本机 `granite-embedding-97m-multilingual-r2` Q4_0）32 题多领域评测的实证拆解：

- **源码现状**：
  - [packages/engine/src/query/semantic/methods/multi-view/scoring.ts](../../../packages/engine/src/query/semantic/methods/multi-view/scoring.ts)：`task-card` 最大分与 `body` 聚合分（`0.5 * max + 0.5 * mean`）按 50/50 均分。
  - [packages/engine/src/query/semantic/methods/multi-view/query-views.ts](../../../packages/engine/src/query/semantic/methods/multi-view/query-views.ts)：存在多个标点分句时丢弃整句，只对分句等权平均。
  - [packages/engine/src/query/semantic/methods/multi-view/method.ts](../../../packages/engine/src/query/semantic/methods/multi-view/method.ts) 与 [profile.ts](../../../packages/engine/src/query/semantic/profile.ts)：`profileId` 哈希包含 `documentVersion`（6）、`queryVersion`（2）与 `scoringVersion`（1）。
  - [packages/engine/src/query/keyword/tokenizer.ts](../../../packages/engine/src/query/keyword/tokenizer.ts) 与 [keyword-index.ts](../../../packages/engine/src/query/keyword/keyword-index.ts)：`encodeKeywordMatch` 将所有词元（含英文虚词）直接 `OR` 拼接；BM25 列权重为 `id:8, title:5, appliesWhen:3, techStack:2, stage:1, antiPatterns:1, body:1`。
  - [packages/engine/src/query/rank-fusion.ts](../../../packages/engine/src/query/rank-fusion.ts) 与 [semantic/query-service.ts](../../../packages/engine/src/query/semantic/query-service.ts)：`fuseRrf60` 对两路 Top-50 无条件等权融合并直接截断为 `request.limit`，未分离 Stage-1 候选池与 Stage-2 精排边界。
- **32 题实证结论**：
  - 现状基线 `S0`：All R@5 `88.0%`、MRR `0.880`、Recall@15 `96.4%`、纯症状 R@5 `83.3%`、诱饵反例 R@5 `86.7%`（Top1 `5/5`）。
  - 加入 `task-card` 门控 + 查询停用词过滤后（`S6`）：All R@5 升至 `89.6%`、MRR 升至 `0.917`、Recall@15 升至 `97.4%`、纯症状 R@5 升至 `93.3%`；进一步结合整句+分句视图与列权重重平衡（`S8`），All R@5 达 `90.6%`、诱饵反例 R@5 达 `93.3%`（Top1 `5/5`）、Recall@25 达 `100%`。
  - 实测否决的方案（不采纳）：在 97M 双塔文档 chunk 中硬塞 `tech_stack`（会把“PR fixes React cache bug”反例从 `#1` 砸到 `#4`）、ABTT / CSLS 向量后处理（多 Pack 规模不均衡下反噬大 Pack，污染率反升至 `55%–65%`）、以及将 FTS5 全局替换为 Porter 词干化（229 条语料下纯 BM25 R@5 从 `86.1%` 跌至 `75.5%`）。

## Goals / Non-Goals

- **Goals**：
  1. 在不引入领域词表与新模型的前提下，消除 `multi-view` 孤立正文越权、查询分句丢主语、关键词虚词噪声与弱 BM25 尾巴污染 RRF 的架构缺陷。
  2. 在 Engine 内部建立清晰的 `Stage-1 候选生成 → Stage-2 RerankerPort` 两阶段契约，默认透传，为阶段 2 接入 `native/embed` XLM-RoBERTa / `bge-reranker-v2-m3` 做好零侵入接口准备。
  3. 建立可复现的多 Pack 离线评测基准，量化守住 Recall@5、MRR、Recall@15/20、跨栈污染率与诱饵反例指标。
- **Non-Goals**：
  1. 不在阶段 1 引入 Reranker 模型、不修改 `native/embed` C++ 源码、不改变 CLI 参数或 Backend HTTP 协议。
  2. 不修改 `multi-view` 文档投影（`documentVersion` 维持 `6`），不新增 Drizzle / SQLite FTS5 表结构迁移。

## Decisions

### 1. `multi-view` 查询期 `task-card` 门控与整句+分句联合视角

- **评分公式（`scoring.ts`，`scoringVersion: 1 → 2`）**：
  - 保留 `bodyEvidence = 0.5 * bodyMaximum + 0.5 * bodyMean` 的单条正文计算方式（防止重复段落线性加分）。
  - 当同时存在 `task-card` 与 `body` 通道时，对 `body` 施加相对 `task-card` 的有界上限：`gatedBody = Math.min(bodyEvidence, taskMaximum + BODY_UPLIFT_CAP)`（默认 `BODY_UPLIFT_CAP = 0.02`），并以 `task-card` 主导加权：`0.65 * taskMaximum + 0.35 * gatedBody`。
  - 仅存在单一通道（兼容单元测试与无正文 Practice）时，直接返回该通道得分，保持确定性不变。
- **查询视图（`query-views.ts`，`queryVersion: 2 → 3`）**：
  - 原子单句查询仍产生 1 个视图（`whole:0000` 或 `clause:0000`，权重 `1`）。
  - 多分句查询保留完整压缩原句作为 `whole:0000` 视图，与 `clause:0000..N` 共同参与打分；整句权重为 `0.5`、各分句权重为 `1`（由 `prepareMultiViewScorer` 按 `totalWeight` 自动归一化），在避免整句压过动作分句（守住背景词反例 Top-1）的同时，为脱离主语的碎片分句提供全局锚定。
- **Profile 版本与缓存影响（显式取舍）**：
  - 依据 `packages/engine/src/query/semantic/profile.ts`，递增 `queryVersion` 与 `scoringVersion` 会生成新的 `profileId`。
  - **为什么选择诚实递增而非复用旧 `profileId`**：`profileId` 契约明确绑定完整算法配方，诚实递增能防止新旧版本在同一缓存根下静默混用不同评分语义；老索引目录与 canonical Store 均不受影响，升级后首次语义查询按既有自动构建路径重建（229 条 Practice 本机耗时约数秒至十余秒）。`documentVersion` 维持 `6` 不变。

### 2. 关键词检索：查询期停用词过滤与列权重重平衡

- **查询期停用词过滤（`keyword/tokenizer.ts` + `keyword/keyword-index.ts`）**：
  - 新增纯查询期辅助函数 `filterKeywordQueryTokens(tokens)`，过滤常见英文功能虚词（冠词、介词、连词、代词、助动词，如 `a/an/the/and/or/in/on/to/for/of/with/is/are/how/what/when/while/...`）。
  - 仅在 `KeywordIndex.search` 构造 FTS5 `MATCH` 时调用，**绝不改变文档索引分词 `tokenizeDocument`**（因此无需修改 FTS5 表结构或递增 `KEYWORD_INDEX_VERSION`）。
  - 安全回退：若过滤后词元数组为空（例如用户显式查询 `"or"` 或纯停用词短语），自动回退使用未过滤的原始词元，不把合法查询变成空结果。
- **BM25 列权重重平衡（`keyword/keyword-index.ts`）**：
  - 将 `KEYWORD_FIELD_WEIGHTS` 从 `{ id: 8, title: 5, appliesWhen: 3, techStack: 2, stage: 1, antiPatterns: 1, body: 1 }` 调整为 `{ id: 8, title: 5, appliesWhen: 4, techStack: 2, stage: 1, antiPatterns: 2, body: 0.5 }`。
  - 原理：BM25 列权重只在 `SELECT bm25(keyword_documents, ...)` 查询期生效，零磁盘迁移成本；提高 `title / applies_when / anti_patterns` 并压低长 `body` 占比，可抑制跨领域长正文偶发词淹没精准适用条件。
- **保持 `unicode61` 默认分词器**：鉴于 32 题实测显示全库切 Porter 会拉低无精排 Top-5 精确度，本阶段不改 FTS5 tokenizer。

### 3. 关键词置信度门槛与 `Stage-1 → Stage-2 RerankerPort` 内部解耦

- **融合前关键词置信度门控（`rank-fusion.ts`）**：
  - `fuseRrf60` 支持传入可选 `keywordScores`（BM25 正分数映射）：当关键词结果非空且最高分 `topScore > 0` 时，剔除 `score < topScore * KEYWORD_FUSION_MIN_SCORE_RATIO`（经 32 题 11-Pack 消融对比 `0.00 / 0.25 / 0.30 / 0.35` 后锁定为 `0.35`）的纯长尾弱命中，再执行有界 `RRF60`（保持 `vectorRank` 与无 locale Practice ID 的确定性破同分规则）。
  - 若关键词结果为空，沿用既有“直接返回向量前缀”的零开销路径。
- **两阶段内部接口（新增 `packages/engine/src/query/rerank.ts`）**：
  - 定义最小化的、不依赖任何模型或 HTTP 细节的 Engine 内部契约：
    - `RerankCandidate`：`QueryPractice` + `stage1Rank`（0-based）与紧凑结构化文本视图构造辅助（`formatRerankCard(effective)`：`Pack / tech_stack / stage / title / applies_when / anti_patterns` 名称）；
    - `QueryRerankerPort`：`rerank(input: { query: string; candidates: readonly RerankCandidate[]; limit: number }): Promise<readonly QueryPractice[]>`；
    - 阶段 2 融合辅助 `blendRerankWithStage1`（供后续 Cross-Encoder 复用实测最优的 3:1 RRF 轻量融合）。
  - 在 `createSemanticQueryService` 与 `createContentAddressedSemanticServices` 中支持可选注入 `reranker?: QueryRerankerPort` 与有界候选宽度 `candidateWidth`（默认 `15`，严格作为传递给 Stage-2 的候选上限；若 `request.limit > candidateWidth`，Stage-2 只重排前 `candidateWidth` 条，Engine 将重排结果按 canonical 快照去重还原后，补齐剩余 Stage-1 尾部至 `request.limit`；若 Stage-2 返回空集则无损回退至 Stage-1）。
  - **阶段 1 不向 Backend/CLI 暴露任何新配置或协议字段**，默认不传 `reranker` 即保持零额外开销。

### 4. 可复现的多 Pack 离线评测基准

- 遵循 [docs/development/keyword-query-benchmark.md](../../../docs/development/keyword-query-benchmark.md) 惯例（不把外部 Pack 内容提交进仓库）：
  - 在 `packages/engine/benchmarks/` 新增 `multi-pack-retrieval.bench.ts`，支持两种模式：
    1. **仓库内自包含合成多 Pack 回归集**（默认无外部依赖，可直接运行，验证跨栈正文越权、虚词查询、背景词诱饵反例等核心不变量）；
    2. **外部全量 Pack 目录评测模式**（通过环境变量如 `LORELUM_BENCH_STORE_ROOT` 指向本机已安装多 Pack Store 与本地模型，输出 32 题的 Recall@5 / MRR / Recall@15 / Recall@20 / 跨栈污染率@5 / 诱饵反例 Top-1）。

## Deferred Work (Stage 2)

- **阶段 2（路线 A / 方案 1）**将作为独立 OpenSpec 变更推进：
  1. 扩展自研 `native/embed` 支持 XLM-RoBERTa / BERT + SentencePiece/Unigram 分词与序列分类头，在 CPU（x86 SIMD）与 Apple Metal 上原生运行 `bge-reranker-v2-m3`（或同等验证权重）；
  2. 在 Backend 管理 Reranker 模型生命周期与空闲内存回收，并通过本阶段预留的 `QueryRerankerPort` 接入 `createContentAddressedSemanticServices`，未就绪或超时时无损退回 Stage-1；
  3. 同步评估并独立决策 `--pack <name>` 显式过滤需求。

## Risks / Trade-offs

- **Profile 变更带来一次自动重建**：升级后首次默认语义查询会按新 `profileId` 构建索引；可通过现有增量 progress 与 `maxWaitMs` 平滑处理，不破坏用户数据，但需在发布说明中如实说明。
- **关键词置信度门槛的保守度**：门槛过高可能误滤掉召回率高的次优词搜命中，门槛过低则无法拦截泛词噪声；需在实现前用 32 题真实 11-Pack 语料 + 现有全部单测校验 `0.35`（或对比 `0.25 / 0.30 / 0.35`）后锁定默认值。
- **阶段 1 的质量预期管理**：在未接入阶段 2 Reranker 前，Issue #377 的部分跨栈串台仍会存在（这是 97M 双塔的实测上限），验收以整体 Recall@5 / MRR / Recall@15 / 纯症状与反例提升、及无退步为准。
