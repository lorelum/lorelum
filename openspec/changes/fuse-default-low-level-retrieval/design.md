# Design

## Context

`packages/cli/src/query/query-command.ts` 当前把普通 `semantic` 和显式多视图最终都编码成同一方法；只改默认常量无法保留纯向量基线。Backend 的 `ContentAddressedSemanticRuntime.queryTarget` 已区分 complete、pending、partial 并持有 `target.corpus`。Engine 的 `searchSemanticArtifact` 负责向量投影与评分，`assembleQueryHits` 按 ID 和 digest 从有效语料生成摘要。`queryContentAddressedKeyword` 已有同语料的持久词索引、lease、修复和来源复用路径。既有评测在完整索引上使用两路各前 50 的名次，没有评估 partial 融合。

## Goals / Non-Goals

- Goals：让同一默认调用返回评测过的排名；保留纯向量和 keyword 的独立结果；无需新建向量 Profile 或在 CLI 上做两次查询。
- Non-Goals：不新增公开 mode、可调 RRF 权重、模型重排、精确词扫描或高阶选择接口。不把研究用全库重排、内存建索引或每题全库校验移到热路径。

## Decisions

1. **区分方法与排序。** CLI 在解析 mode 时保留一次请求的意图：普通/semantic 配上多视图时发送 `ranking: rrf60`，显式向量 mode 或单视图发送 `vector`。YAML 方法继续只选向量方法。内部 Backend 请求 `query.ranking` 允许 `rrf60|vector`；无显式策略时，省略方法使用普通默认，显式传了方法保留纯向量。新请求字段和 complete/partial 的实际 ranking 纳入内部协议版本升级，使仍在运行的旧 daemon 不会在新 CLI 下悄悄执行旧算法。保持 CLI envelope 结构；更新 `describe query` 和 JSON 严格 schema。pending 结果不声称已执行某种排序。
2. **在 Engine 组装一次。** Backend 将完整 target 和策略交给 Engine，继续使用已有读取 lease 和尾部 freshness 边界。Engine 在拿到向量候选身份（ID、digest）后，在组装摘要前读取关键词候选身份；从 `query/keyword/content-addressed-query.ts` 提取同语料的有序候选读取路径，复用现有 open/build、repair、catalog/lease 和 close。两路均使用 `target.corpus`、`target.cacheRoot`；不再从 CLI 或 Backend 发起 `queryKeyword` 解析第二份语料。候选 ID 并集最多 100 个，完成融合后只为返回的 K 条组装摘要，保留 Engine 所有上游承诺的 digest/快照一致性检查。不对两个已组装的 summary 数组再做业务校验，不以完整语料逐项重算两路分数。
3. **稳定排序。** 实现复用评测规则的有界纯函数；各路只取前 50，以一开始的实际名次计分，相同 ID 累计两路各一次。同分使用完整的向量分支前 50 名次，再按无 locale 的 ID 顺序；不用未截断的全库向量名次破同分。无关键词命中时直接复用向量前缀。研究 trace、显式向量、partial progress 保持原向量排序。上线验收以冻结集合中实际候选 ID 比对，不能只检查结果数或存在 `ranking` 字段。
4. **索引与失败归属。** 空语料不必开 BM25；成功空结果仍表示所选 scope 已完成查询。关键词派生缓存没有对应 corpus 或损坏时用现有内容寻址流程重建；正常命中不得重建。Store-only 和项目请求都可使用内容寻址关键词路径；独立离线 Store 查询仍可有原有 Store-local 缓存，不为合并两种缓存而迁移 canonical 数据。若无法恢复，通过已有 Backend `query.unavailable`/`query.failed` 报错，指向显式纯向量查询这一可用选择。模型本身不能执行时保持原模型错误，绝不降级成关键词。partial 不接入关键词分支，包含当前源码已支持的 operation 和已验证计数。

## Risks / Trade-offs

- 双路共同命中压低仅单路靠前的相关项，是等权 RRF60 的已知取舍。1,000 题有 60 道失去原有覆盖；不在实现时临时调参或宣称修复了这些退步。用户可显式请求纯向量。
- 完整语料第一次建词索引可能增加本地时间和磁盘占用。复用持久 reader/索引生命周期；分别测首次和暖态的真实单命令开销，不将双 CLI 串行的开销或旧评测耗时写成新实现性能。
- 新旧协议交接依既有 mismatch 恢复流程。已有模型、索引、Store 和项目不迁移。新代码的结果对照必须使用目标构建对应 Backend，而不是另一个可兼容的 daemon。
