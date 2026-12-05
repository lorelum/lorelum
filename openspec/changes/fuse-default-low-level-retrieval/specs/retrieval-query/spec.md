## ADDED Requirements

### Requirement: 默认完整多视图结果融合两路候选

普通 semantic 查询选用 `multi-view-vector` 且覆盖完整时，系统 SHALL 用 trim 后的同一完整原题，独立取得同一有效快照内已有多视图向量和关键词排名各自的前 50 条（不足则全取）。每个 Practice ID SHALL 只出现一次；每路名次从 1 开始，贡献 `1/(60+名次)`，不在该路前 50 的贡献为零。按合计降序，同分按向量名次升序（缺失排最后），随后按 Practice ID 的确定性字典序升序。系统 MUST 在融合后才取请求的结果数，维持现有 canonical 摘要、输入验证、scope 选择和退出码契约。

#### Scenario: 调小 top-k 不改变候选预算
- **WHEN** 在同一完整快照上分别请求前 1、前 5 和前 50
- **THEN** 前两份名单 MUST 分别等于第三份的对应前缀，包括两路共同找回和仅关键词找回的条目。

#### Scenario: 没有词面命中
- **WHEN** 多视图向量查询成功而 BM25 没有匹配项
- **THEN** 结果 SHALL 保留原向量顺序，不因空分支报错或以另一种分词重试。

#### Scenario: 项目覆盖与变更
- **WHEN** 子项目覆盖了全局同 ID Practice 或请求期间有效快照改变
- **THEN** 两路排名及返回的摘要 MUST 仅来自同一有效快照的 winners；不得把旧正文的词面名次叠到新条目上，快照变更 SHALL 使用既有 freshness 处理。

### Requirement: 排名策略可见且纯向量和离线用法保留

省略 mode 和 `--mode semantic` SHALL 依据所选向量方法路由；多视图的完整结果用融合，单视图用纯向量。显式 CLI 方法 mode SHALL 返回相应纯向量结果，覆盖本次请求的配置且不写回。semantic ready 的 JSON 和 verbose MUST 显示实际 `ranking`（`rrf60` 或 `vector`）；`retrievalMethod` 仍指向量方法。pending 无实际排名，keyword 的字段及行为不变。

#### Scenario: 用户要求对照
- **WHEN** 用户依次执行相同题面的普通完整多视图查询、显式 `--mode multi-view-vector`、`--mode keyword`
- **THEN** 三者 SHALL 分别返回融合、纯多视图和原离线关键词名单；即使两份名单碰巧相同，语义结果也 MUST 准确标明排名方式。

#### Scenario: 只有部分覆盖或模型不可用
- **WHEN** 调用方接受 partial 且存在符合覆盖阈值的 current progress rows
- **THEN** SHALL 仅返回这些行的向量排序并标明 `coverage: partial` 和 `ranking: vector`；若阈值未满足、模型仍在准备或已失败，MUST 沿用相应 pending 或错误，不返回词搜结果。

#### Scenario: HTTP 调用者选择策略
- **WHEN** 内部 semantic query 省略方法和排名策略，或显式指定向量方法但未要求融合
- **THEN** 前者 SHALL 按普通多视图查询处理，后者 SHALL 保持纯向量。显式多视图加 `ranking: rrf60` MUST 等同普通查询；单视图加 `rrf60` MUST 返回 `usage.invalid`。

#### Scenario: 派生关键词索引无法恢复
- **WHEN** 完整融合所需的关键词缓存缺失或损坏
- **THEN** 系统 SHALL 从该有效快照自动准备或恢复缓存；恢复失败 MUST 保留 `query.unavailable` 或 `query.failed` 的可操作错误，不静默返回向量结果。