# retrieval-query Delta Specification

## MODIFIED Requirements

### Requirement: Stage-1 retrieval exposes an internal reranker seam without changing public output contracts

默认完整 `rrf60` 语义检索 SHALL 在 Engine 内部显式区分“Stage-1 候选召回与初排”和“Stage-2 可选精排”两个阶段，并保留确定性破同分规则。进入 `rrf60` 融合前，系统 SHALL 对关键词分支的尾部极弱命中施加相对置信度过滤，避免仅靠高频泛词进入前 50 的低分条目获得与高置信度命中相近的排名加权；当关键词分支无合格命中时，系统 SHALL 直接沿用向量分支排序。当本地 Stage-2 Reranker 就绪且启用时，完整 `rrf60` 语义检索 SHALL 将 Stage-1 有界候选池（`K = 15`）送入本地 Cross-Encoder 精排，并与 Stage-1 排名按确定性 3:1 RRF 轻量融合后截断至 `top-k`，以显著降低多 Pack 混装场景下的跨领域/跨技术栈误排；当 Reranker 未启用、未就绪、准备中、超时或不可用时，查询 MUST 无损回退返回 Stage-1 截断结果，不得将 `lore query` 转为 `preparing` 或错误失败。CLI 与 Backend 的 `lore query` 公开命令参数、输出结构、coverage 与错误语义 MUST 保持不变。

#### Scenario: Weak tail keyword hits do not inflate RRF ranking

- **WHEN** 关键词检索返回的最高分命中显著高于尾部仅靠泛词匹配的弱命中，且该弱命中同时位于向量分支中游
- **THEN** 相对置信度过滤 MUST 阻止过弱的尾部关键词命中参与 RRF 加权，避免挤出双路或高置信度命中的核心 Practice

#### Scenario: Ready local reranker refines multi-pack Stage-1 candidates

- **WHEN** 本地 Cross-Encoder Reranker 已就绪且启用，用户在安装多套不同领域 Pack 的 Store 中执行默认完整 `rrf60` 语义查询，且 Stage-1 候选池包含多个候选
- **THEN** 系统 SHALL 使用候选 Practice 的紧凑适用性卡片执行本地交叉注意力打分并与 Stage-1 排名按 3:1 RRF 融合，将适用条件不匹配的跨领域条目降权并从 canonical snapshot 返回至多 `top-k` 条摘要

#### Scenario: Unavailable or preparing reranker degrades losslessly to Stage-1

- **WHEN** Reranker 模型尚未下载、正在后台准备、已禁用、单次精排超时或子进程异常，用户执行默认完整 `rrf60` 语义查询
- **THEN** `lore query` MUST 立即返回有效的 Stage-1 完整检索结果并以 exit code `0` 结束，MUST NOT 返回 `data.state: "preparing"` 或因 Reranker 故障使查询失败

#### Scenario: Keyword, partial semantic, and vector-only queries bypass Stage-2 reranking

- **WHEN** 调用方执行 `--mode keyword`、仅达到 `partial` 覆盖的语义查询或显式 `ranking: "vector"` 查询
- **THEN** 系统 MUST 跳过 Stage-2 Reranker，且 MUST NOT 因此触发 Reranker 模型下载或加载
