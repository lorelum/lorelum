# Proposal: 加固 Stage-1 多 Pack 检索架构并解耦 Stage-2 精排边界

## Change Type

引入新的产品行为变更（修改 `multi-view-vector` 查询期评分与查询视图、关键词检索过滤与列权重、混合融合门槛，并在 Engine 内解耦 Stage-1 初召回与 Stage-2 精排接口），作为解决多 Pack 混装跨栈检索质量问题（Issue #377）的**第一阶段（先 C 后 A）**。

## Why

在全量安装 11 个官方 Pack（229 条 Practice）的 32 题多领域评测中，当前 Stage-1 检索管线暴露出四个与具体技术栈无关的基础架构缺陷：

1. **孤立正文越权**：`multi-view` 将不带标题与 `applies_when` 的 `body` 切片与 `task-card` 按 50/50 等权聚合，导致适用条件完全不符的文档仅凭单段高分正文闯入向量前 5。
2. **分句丢失主语**：`projectMultiViewQuery` 在遇到标点时丢弃完整原句，仅保留碎片分句平均打分，使脱离主语的症状分句漂移到其他运行端。
3. **关键词虚词噪声与列权重失衡**：FTS5 `MATCH` 将英文高频虚词（`and`/`to`/`on`/`or` 等）全部 `OR` 进查询，且长正文 `body` 列权重偏高，稀释了 `title` 与 `applies_when` 的判别力。
4. **融合与精排耦合**：`fuseRrf60` 无条件接收弱 BM25 尾部命中并直接截断到 `top-k`，未拆分“Stage-1 高覆盖候选池”与“Stage-2 精排接口”，阻碍后续接入本地 Cross-Encoder Reranker。

## What Changes

1. **多视图查询期加固**：`multi-view` 改为以 `task-card` 为主锚点并限制孤立 `body` 的最大上浮幅度；查询视图保留完整原句与分句联合评分（递增 `queryVersion` 与 `scoringVersion`，保持 `documentVersion` 不变）。
2. **关键词查询加固**：在查询构造边界过滤英文高频停用词（空结果安全回退），重平衡 FTS5 列权重以突出 `title`、`applies_when` 与 `anti_patterns`、压低长 `body` 噪声；保持精确词形优先与 CJK/技术标识符兼容，不引入新的持久 FTS5 表结构迁移。
3. **置信度门槛与两阶段内部契约**：融合前过滤相对 BM25 榜首过弱的尾部噪声；在 Engine 查询服务内显式拆出 Stage-1 候选输出与可选 `RerankerPort`（本阶段默认透传，为阶段 2 接入本地 Reranker 预留零侵入扩展点）。
4. **多 Pack 离线评测基准**：在 `packages/engine/benchmarks/` 固化覆盖跨栈复现、纯症状无栈词、背景词诱饵反例与多栈混合场景的可复现评测脚本与指标口径。

## Non-Goals

- **不包含阶段 2 的本地 Cross-Encoder Reranker 模型与 `native/embed` XLM-RoBERTa 引擎扩展**（待本阶段完成后独立提案实施）。
- **不引入硬编码技术栈/领域词表、Pack 白名单权重或 `SKILL.md` 软触发提示**。
- **不改变公开 CLI 命令参数、JSON/text 输出协议、Backend HTTP 协议版本或 Practice/Pack schema**（显式 `--pack <name>` 过滤作为独立正交需求另行评估）。
- **不宣称本阶段单独清零 97M 双塔的跨栈串台**：32 题实测表明纯 Stage-1 加固将 `MRR` 从 `0.880` 提升至 `0.917`、`Recall@15` 从 `96.4%` 提升至 `99.0%`（`Recall@20` 达 `100.0%`）、复现题跨栈污染率@5 从 `35.0%` 压降至 `20.0%`（`All R@5` 为 `87.0%`，诱饵反例 Top-1 保持 `5/5`），进一步把跨栈污染压至 `5%–10%` 留待阶段 2 Reranker 完成。
