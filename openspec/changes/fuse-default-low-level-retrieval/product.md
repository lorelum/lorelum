# 普通查询如何找到适用的 Practice

已安装 Pack 的用户仍然只需运行 `lore query "同步任务按 updated_at 翻页，同一时间戳有多行，重启时怎么续读？"`。索引完整时，Lorelum 既按问题含义寻找指导，也查找正文和目录中的用词。两路共同决定同一份摘要名单，默认最多五条。用户根据适用条件选一条，用 `lore get <practice-id>` 阅读全文。没有第二条查询命令、服务、模型下载或同意向外部提供商发送题面的步骤。标识符出现在结果里不能证明这条指导适用；如果时间戳保证唯一，仍要按实际前提判断。

### 已有安装

升级后无需改配置、重装 Pack 或重建多视图向量索引。首次完整查询可能需要从当前语料生成本地 BM25 派生缓存，后续复用。摘要内容、`get` 用法和数量上限照旧，但过去排在前五的 Practice 可能掉出。结果不是逐字查找证明，也不保证比以前回答得更好。

### 如何确认与比较

以下是预期交互示例，`jq` 仅摘取实际排名方式，并非完整 envelope：

```sh
lore query "如何在并发编辑时避免覆盖？" --json | jq '.data | {mode,retrievalMethod,ranking,coverage}'
# {"mode":"semantic","retrievalMethod":"multi-view-vector","ranking":"rrf60","coverage":"complete"}
lore query "如何在并发编辑时避免覆盖？" --mode multi-view-vector --json | jq '.data.ranking'
# "vector"
```

`--mode semantic` 与省略 mode 相同。`query.retrievalMethod` 仍选择向量方法：配置成 `multi-view-vector` 时普通完整查询融合，配置成 `single-vector` 时仍是纯单向量；显式 `--mode single-vector` 或 `--mode multi-view-vector` 只对本次请求使用纯向量。`--mode keyword` 仍能离线查询，不启动 Backend。普通 text 继续优先展示可读的摘要；需要区分排序时用 `--verbose` 或 `--json`。

### 项目、部分索引与失败

项目目录中只查合并后生效的 Practice；子项目覆盖的旧正文不会因关键词命中重新出现。`--no-project` 只用选定 Store。若索引正在准备，用户按现有 operation 提示等待，或在允许部分结果时先用已验证的向量行；`coverage: partial, ranking: vector` 明确说明这次结果的来源。需要完整融合就用 `--require-complete`。模型错误不会被词搜伪装成一次成功检索。

关键词缓存损坏时自动按现有缓存恢复流程重建，不更改 Pack。确实无法生成或使用时，完整融合查询失败并给出原因；用户若需要继续可用 `--mode multi-view-vector` 取得纯向量结果。若升级时 CLI 与旧 Backend 协议不匹配，沿用现有受保护的停启指引；查询本身不强制重启共享服务。