# Product Experience: Stage-1 多 Pack 检索架构加固

## 普通用户的端到端体验

### 起始状态

用户或 Agent 已安装多个不同领域的 Knowledge Pack（例如同时安装了后端、前端、React、代码审查、规格设计、Pack 编写等 11 个以上 Pack），通过默认 `lore query "<问题>"` 或离线 `lore query --mode keyword "<问题>"` 检索适用 Practice。

升级前，用户在默认查询中常遇到两类困扰：
- 描述具体故障症状（尤其含标点分句或中文症状）时，因分句丢失主语或某篇无关 Practice 的长正文里偶发出现共享词，导致明显不满足 `applies_when` 的条目挤占前 5；
- 离线 `--mode keyword` 查询包含大量英文虚词（`how to ... and ... on ...`）时，长正文文档靠虚词与偶发词盖过短小精准的目标 Practice。

### 用户执行的操作与可见结果

用户**无需修改任何配置、命令参数或工作流**，照常执行既有命令：

```sh
lore query "导出任务在客户断开连接后依然持续占用 CPU 和内存，如何限制准入并及时终止任务？"
lore query "How should I start reviewing a large mixed pull request diff safely?" --mode keyword
```

可见行为变化：
1. **CLI 界面与输出契约完全不变**：`--mode`、`--top-k`、`--json`、精简 text、verbose text、退出码（`0 / 1 / 2`）以及错误码集合均保持原样。
2. **排序质量更稳健**：
   - 默认完整语义融合查询与纯 `multi-view-vector` 查询不再被“标题与 `applies_when` 不符、仅单段正文撞词”的条目轻易越权挤进前 5；
   - 带背景词的复合查询（例如“正在提交修复 React 缓存 bug 的 PR，审阅者没有聊天上下文”）继续把主意图对应的 Practice 排在首位；
   - 离线 `--mode keyword` 查询不再被英文虚词与长正文稀释。
3. **保持不变的部分**：
   - 已安装的 canonical Pack 数据、用户配置 `config.yaml`、`single-vector` 模式以及离线 `keyword` 不连 Backend、不加载模型、不联网的边界全部不变。

### 升级后的首次语义查询（真实可遇状态）

由于本变更更新了 `multi-view-vector` 的查询视图版本（`queryVersion`）与评分版本（`scoringVersion`），对应的语义 `profileId` 会变更以隔离新旧检索算法：

- **用户看到什么**：升级后首次执行默认 `lore query` 时，若在 `--max-wait-ms`（默认 3000 ms）内完成新 Profile 索引构建，直接返回 `coverage: "complete"`（exit code 0）；若语料较大未在 3000 ms 内建完，按既有机制返回 `data.state: "indexing"`（exit code 1）或满足覆盖率的 `coverage: "partial"`（exit code 0），后台继续完成构建。
- **已有数据是否受损**：canonical Pack、旧 Profile 缓存目录与 `single-vector` 缓存均不被删除或破坏，离线 `--mode keyword` 随时立即可用。
- **恢复操作**：若返回 `indexing`，等待片刻后直接重试同一条 `lore query` 命令即可，无需手工清理缓存或执行额外迁移。

### 真实失败与边界情形

1. **纯停用词或极短查询（如 `lore query --mode keyword "to be or not to be"` 或 `"or"`）**：
   - 停用词过滤不会把合法查询变成空查询；当过滤后无剩余词元时，自动回退使用原始分词结果执行检索，保持既有结果或标准空结果说明。
2. **BM25 所有命中均偏弱或无命中（如跨语言中文查询检索纯英文 Pack）**：
   - 关键词分支按既有行为返回空候选集，默认融合查询无损回退到已加固的 `multi-view-vector` 排序结果，不报错也不返回假空结果。
3. **未安装或未启用 Stage-2 Reranker（本阶段常态）**：
   - 系统使用内置透传精排，直接输出 Stage-1 排序结果，不产生额外模型下载、额外进程或显著延迟变化。

### 明确不做的事

- 本阶段不通过提示词或 `SKILL.md` 软引导解决检索质量，也不要求用户手动指定技术栈。
- 本阶段不下载或启用第二套重排模型，因此不承诺单独消除 97M 向量模型在强跨栈同义词下的全部串台；该能力作为阶段 2 的本地 Cross-Encoder Reranker 独立交付。
