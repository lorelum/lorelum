# Proposal

## Why

在 [1,000 道新题的配对实验](evaluation.md#1000-道新题低级-top-5-复验)中，普通多视图向量前五条至少包含一条直接适用 Practice 的题数为 343，向量与 BM25 等权融合为 544。融合新增覆盖 261 题，失去 60 题。本变更将经过验证的排序用于真实默认查询，目标是提升候选覆盖。

## What Changes

- **BREAKING（默认排序）**：完整多视图索引上的普通 `lore query` 和 `--mode semantic`，从同一有效快照取两路前 50，使用 RRF60 排序后再应用调用方的 `--top-k`。不新增公共 hybrid 模式。
- 保留 `--mode multi-view-vector`、`--mode single-vector` 纯向量对照以及 `--mode keyword` 的离线行为。已有明确选择 `single-vector` 的用户不切换向量方法。
- 语义成功结果标明实际排名方式。仅部分覆盖时继续按已验证的向量行返回部分结果；准备中或失败时不以 BM25 代答。
- 用户操作、迁移、示例与失败路径见 [product.md](product.md)。不新增高级模型调用、精确 grep 命令、模型配置或索引预热命令。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `retrieval-query`：默认完整结果的候选选择、可观测排名方式、单路请求与可用性边界。

## Impact

Engine 在现有评分和 canonical 摘要组装之间融合。Backend 为每个请求选择实际排名策略，CLI 保持一次提交；CLI 和 Backend 的协议、发现 schema 以及相关文档需同步。向量方法、Profile 身份、索引格式和 Pack 内容不变。#310 的唯一标识符规则不进入产品。#126 的公开模式设想不作为本变更的默认需求。