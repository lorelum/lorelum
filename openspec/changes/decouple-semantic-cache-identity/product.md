# Product Experience: 解耦语义索引身份、向量推理缓存与查询执行配方

## 普通用户的端到端体验

### 起始状态

用户已安装若干 Knowledge Pack（或使用项目级 `.lorelum/packs`），并完成了默认 `multi-view-vector` 语义索引构建。此前，只要 Lorelum 发布一个只改进查询拆句或打分公式的新版本（即使模型和文档内容完全未变），用户的语义索引与本地向量缓存就会全部失效，升级后第一次执行 `lore query` 被迫重跑十几秒的模型推理并经常撞上 `state: "indexing"`。

### 升级到本版本的一次性体验（`0.1.0-beta.x` 一次性切分）

由于本版本将 `profileId` 从旧的混合哈希收敛为纯文档向量存储身份，并将 `vector-cache.sqlite` 升级为纯文本内容寻址：

- **推荐升级路径（发布说明提示，二选一）**：用户在升级新版 `lore` CLI 后，按需执行以下两条命令之一（不要连续执行两条，因为 `lore cache prune` 会删除全部未被占用的派生索引与共享向量缓存）：
  - 仅预建当前语料的新索引（保留旧缓存目录）：
    ```sh
    lore index build
    ```
  - 清空全部旧派生缓存（含旧 keyword/semantic 索引与共享向量缓存）后干净重建当前索引：
    ```sh
    lore cache prune && lore index build
    ```
  这样一次性文档向量重建会在升级阶段完成，不会落到后续正常 `lore query` 的交互路径上。
- **未提前 build 直接执行 `lore query` 时的默认行为**：
  - 按既有机制自动触发后台索引构建；若在 `--max-wait-ms`（默认 3000ms）内完成则直接返回 `coverage: "complete"`（exit code 0），否则返回 `data.state: "indexing"`（exit code 1）或满足覆盖率策略的 `coverage: "partial"`（exit code 0）。
  - canonical Pack 数据、用户 `config.yaml` 以及离线 `--mode keyword` 均不受任何影响。

### 升级完成后（此后所有版本的长期体验）

1. **纯查询/打分迭代零感知热更新**（例如后续合入 PR #380 调整 `query-views`、`scoring` 权重或新增 Stage-2 Reranker）：
   - 升级后 `lore index status` 直接保持 `ready`，`profileId` 不变；
   - 第一次 `lore query` 直接复用磁盘上既有的 `active.sqlite`，**0 毫秒索引重建、0 次文档重推理、不产生重复索引文件**。
2. **局部文档编辑与局部切块演进显著减少重推理**：
   - 用户在项目局部 Pack 中修改某条 Practice 的第一段正文、导致后续段落序号顺移时，未改动段落的纯文本直接命中 `vector-cache.sqlite`，仅对真正新增或修改的文本段调用本地模型；
   - 未来升级 `documentVersion`（例如只改正文切块逻辑而 `task-card` 文本未变）时，所有未变动的 `task-card` 同样直接命中共享向量缓存，无需重复推理。
3. **显式切换 `single-vector` 与 `multi-view-vector` 保持原有隔离语义**：
   - 两种方法文档切块方式不同，各自的 `active.sqlite` 与 `progress.sqlite` 仍完全隔离互不覆盖，来回切换继续复用各自已建索引；
   - CLI 命令参数、精简/verbose text 输出、JSON 字段名、退出码（`0 / 1 / 2`）与错误码集合均无变化。

### 失败与恢复语义

1. **旧版 `vector-cache.sqlite` 自动迁移**：
   - 打开已有 `vector-cache.sqlite` 时，Drizzle 迁移自动重建 `embedding_vectors` 为新主键结构并清空无法映射 `text_digest` 的旧缓存行；若缓存文件损坏或不可读，沿用既有策略视为 cache miss，不影响主流程或 canonical Store。
2. **`lore index build` 或 `lore query` 中途中断**：
   - 既有 `progress.sqlite` 按批持久化与重启续传行为不变，已完成批次的向量同步写入新 `vector-cache.sqlite`，下次执行直接复用。

### 明确不做的事

- 不为 `0.1.0-beta.1` 旧版 `vector-cache.sqlite` 保留双键过渡兼容逻辑（保持代码库长期干净，在 beta 期一次性切清）。
- 不在本变更内实现自动后台缓存 GC（用户仍通过既有 `lore cache prune` 清理旧缓存目录）。
- 不在本变更内改动任何检索排序、分句或打分算法（保持与 `origin/main` 检索结果完全一致）。
