## ADDED Requirements

### Requirement: Multi-view scoring anchors body evidence to the Practice applicability card

`multi-view-vector` 在计算单条 Practice 的语义相关性时，SHALL 以 `task-card` 视图作为适用性主锚点，并对 `body` 视图相对 `task-card` 的正向上浮幅度施加上界约束，使适用条件不匹配的长正文段落不得单凭局部相似片段盖过 `task-card` 更匹配的 Practice。当查询包含多个可拆分分句时，查询投影 SHALL 同时保留完整查询视图与各独立分句视图参与加权平均；对原子单句查询 SHALL 保持单一查询视图。上述改进 MUST 保持与具体技术栈、领域词表和 Pack 名称无关，且 MUST 不改变 `single-vector` 方法的投影与评分规则。

#### Scenario: Isolated body chunk cannot override a weak applicability card

- **WHEN** Practice A 的 `task-card` 与查询高度匹配而 `body` 分数中等，Practice B 的 `task-card` 与查询相关性低但某段 `body` 切片分数显著高于其 `task-card`
- **THEN** `multi-view-vector` 评分 MUST 限制 Practice B 的 `body` 上浮幅度，使 Practice A 排在 Practice B 之前

#### Scenario: Multi-clause query preserves whole-query context alongside clause views

- **WHEN** 调用方输入包含多个分句的复合查询（例如包含运行环境主语与具体症状/诉求）
- **THEN** `multi-view-vector` 查询投影 SHALL 同时生成完整查询视图与各分句视图，并在 `prepareMultiViewScorer` 中按权重归一化合并，不再因分句切分丢弃完整句语境

#### Scenario: Background noun in a multi-clause query does not hijack the primary intent

- **WHEN** 语料同时包含流程/协作类 Practice 与某具体技术栈 Practice，查询描述“提交修复该技术栈 bug 的 PR，供无聊天上下文的审阅者阅读”
- **THEN** 对应的 PR 写作 Practice SHALL 保持在首要结果位置，不被仅提及背景技术栈的条目取代

### Requirement: Stage-1 retrieval exposes an internal reranker seam without changing public output contracts

默认完整 `rrf60` 语义检索 SHALL 在 Engine 内部显式区分“Stage-1 候选召回与初排”和“Stage-2 可选精排”两个阶段，并保留确定性破同分规则。进入 `rrf60` 融合前，系统 SHALL 对关键词分支的尾部极弱命中施加相对置信度过滤，避免仅靠高频泛词进入前 50 的低分条目获得与高置信度命中相近的排名加权；当关键词分支无合格命中时，系统 SHALL 直接沿用向量分支排序。当未配置 Stage-2 精排器时，查询 MUST 零额外模型开销地直接返回 Stage-1 截断结果，且 CLI 与 Backend 的公开命令参数、输出结构、coverage 与错误语义 MUST 保持不变。

#### Scenario: Weak tail keyword hits do not inflate RRF ranking

- **WHEN** 关键词检索返回的最高分命中显著高于尾部仅靠泛词匹配的弱命中，且该弱命中同时位于向量分支中游
- **THEN** 相对置信度过滤 MUST 阻止过弱的尾部关键词命中参与 RRF 加权，避免挤出双路或高置信度命中的核心 Practice

#### Scenario: Default pass-through preserves Stage-1 results when no reranker is attached

- **WHEN** 调用方执行默认 `lore query` 且未启用任何 Stage-2 精排器
- **THEN** 查询 MUST 直接返回 Stage-1 排序后的前 `top-k` 条 canonical Practice summary，不触发额外模型加载、不改变公开 JSON/text 输出字段

#### Scenario: Attached reranker receives bounded structured candidates and falls back cleanly

- **WHEN** Engine 语义查询服务注入了可选的 Stage-2 精排适配器
- **THEN** Stage-1 SHALL 向精排器传递不超过配置候选宽度的有序结构化候选集（包含来自 canonical 快照的结构化适用性候选摘要），并按统一快照组装最终前 `top-k` 条摘要；当精排器返回空集时 SHALL 无损回退至 Stage-1 排序

## MODIFIED Requirements

### Requirement: Explicit offline keyword retrieval

`--mode keyword` SHALL 直接通过 Engine 查询 selected ProjectContext 的派生 keyword index；未发现或禁用项目时，该 context 仅由 selected LocalStore 构成。该路径 MUST 不启动或连接 Backend、MUST 不加载模型，并且 MUST 不访问网络。查询构造阶段 SHALL 过滤常见英文高频功能停用词以减少虚词噪声，但在过滤后无剩余词元时 MUST 回退使用原始分词结果，不得将合法非空查询静默变为空查询；CJK bigram 与技术标识符拆分 MUST 保持不变。BM25 列权重 SHALL 优先突出 `id`、`title`、`applies_when` 与 `anti_patterns`，并压低长正文 `body` 的相对权重。keyword index 损坏、缺失或无法安全复用时，系统 MUST 从同一已验证 context snapshot 重建它；canonical Store/局部 Pack source 仍然是返回摘要的事实来源。

#### Scenario: Keyword query without a model

- **WHEN** Backend 未启动且本地模型缺失时，调用方执行有效的 `lore query <text> --mode keyword`
- **THEN** 命令 MUST 只执行 keyword retrieval，且 MUST 不触发模型准备或网络传输

#### Scenario: Keyword query includes a local winner

- **WHEN** 当前 ProjectContext 有 active 局部 Practice 覆盖 selected Store 的同 ID Practice
- **THEN** keyword results MUST 仅从 context winner 取得候选与摘要，且不得索引被 shadowed source

#### Scenario: English stopwords are filtered in queries with safe fallback

- **WHEN** 调用方在 `--mode keyword` 下输入包含常见英文虚词与技术词的查询（如 `"how to prevent symlink escape on local path"`），或仅输入英文虚词（如 `"or"`）
- **THEN** 混合查询 MUST 忽略高频英文虚词仅按实义词检索，从而避免长正文文档凭虚词干扰排序；纯虚词查询 MUST 回退使用原始词元而不被静默视为空查询

#### Scenario: Applicability metadata outranks incidental long-body mentions

- **WHEN** Practice A 的 `title` 与 `applies_when` 直接匹配查询词，Practice B 仅在冗长 `body` 中零星出现相同词元
- **THEN** BM25 列权重 MUST 使 Practice A 排在 Practice B 之前
