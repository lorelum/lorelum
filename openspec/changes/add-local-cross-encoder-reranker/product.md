# Product Experience: 本地 Cross-Encoder 第二阶段精排

## 目标与用户痛点

当用户全量安装多个领域的官方 Pack（如后端、前端、React、Modern Web、Pack 创作、代码审查、规范写作等）后，即使经过 Stage-1 架构加固，纯 97M 双塔模型仍可能在部分高难度跨栈查询（如“Node 后端批量导入与事务超时”中夹杂浏览器或 Pack 规范条目）里出现 ~20% 的 Top-5 跨栈污染。

Phase 2 通过在本地引入轻量级多语言 Cross-Encoder（`BAAI/bge-reranker-v2-m3` Q4_0），对 Stage-1 召回的前 12–15 条高覆盖候选做“查询 × Practice 适用性卡片”联合打分精排，让普通用户在**零额外命令、零手工调参**的情况下获得高精准、低串台的 Top-5 结果。

---

## 普通用户的端到端路径

### 场景 1：首次升级后的平滑过渡（绝不卡住首条查询）

1. **起始状态**：用户已安装多套 Pack 与既有 63 MiB Embedding 模型，升级到包含 Phase 2 的 Lorelum 版本，本地尚未下载 403 MiB 的 Reranker 模型。
2. **用户动作**：像往常一样执行 `lore query "backend API bulk import idempotency and transaction timeout"`。
3. **用户看到的可见结果**：
   - `lore query` **立即按正常耗时完成并返回可用的 Stage-1 语义检索结果**（exit code `0`，不会因为缺少 403 MiB Reranker 而弹出 `preparing` 或阻塞等待下载）；
   - 与此同时，如果用户未禁用下载（`reranker.enabled: true` 且 `reranker.download.enabled: true`），Backend 在后台静默开始一次共享的 Reranker 模型下载与 SHA-256 校验（使用私有 `.part` 断点续传，且只在校验通过后原子落盘）；
   - 用户可以随时执行 `lore model status --json` 查看进度：
     ```json
     {
       "protocolVersion": 2,
       "toolVersion": "0.1.0-beta.1",
       "command": "model.status",
       "ok": true,
       "data": {
         "state": "ready",
         "encodingId": "ed34b3105cb6c3ab217fdb7b7c926c05808bd47474468c2f74a5110a590a42de",
         "device": "cpu",
         "dimensions": 384,
         "threads": 4,
         "reranker": {
           "enabled": true,
           "state": "loading",
           "device": "cpu",
           "threads": 4,
           "progress": {
             "phase": "downloading",
             "downloadedBytes": 125829120,
             "totalBytes": 422156704,
             "attempt": 1
           }
         }
       }
     }
     ```
4. **保持不变的内容**：CLI 命令行参数、查询输出字段、已建语义索引（`profileId` / `encodingId`）、canonical Packs 和 keyword 离线行为完全不变。

### 场景 2：Reranker 就绪后的日常多 Pack 检索

1. **起始状态**：Reranker 已下载校验完成并处于 `ready`（或空闲 60 秒后已休眠释放内存）。
2. **用户动作**：执行 `lore query "backend API bulk import idempotency and transaction timeout"`。
3. **用户看到的可见结果**：
   - Stage-1 从完整索引召回前 12–15 条高覆盖候选（11-Pack 基准 `Recall@15 = 99.0%`）；
   - Stage-2 本地 Reranker 对这批候选的紧凑适用性卡片（`Pack / Stack / Stage / Title / Applies when / Anti-patterns`）逐一打分，并与 Stage-1 排名按 3:1 RRF 轻量融合；
   - 返回的 Top-5 显著过滤掉 `applies_when` 不符的跨栈噪声（目标将复现集跨栈污染率@5 从 `20.0%` 降至 `≤ 10.0%`），同时保留原有精确命中与背景词反例的稳定性；
   - 性能代价明确可控：macOS Metal 预计额外增加 ~100–300 ms；Windows/Linux x86-64 CPU（4 线程，K=12）预计额外增加 ~1.5–2.3 s；
   - 连续空闲约 60 秒后，Reranker 子进程自动释放模型与工作区内存（约 555 MB RSS 归还系统），不长期占用后台内存；执行 `lore model unload` 时会同时卸载 Embedding 与 Reranker。

### 场景 3：离线、受限内存或追求极致速度的用户

1. **配置关闭 Reranker**：用户可在 `~/.lorelum/config.yaml` 中显式设置：
   ```yaml
   reranker:
     enabled: false
   ```
   设置后 Backend 永不下载或启动 Reranker，`lore query` 全程零额外开销走 Stage-1，`lore model status` 明确报告 `reranker.enabled: false`、`reranker.state: "disabled"`。
2. **本地预置模型（内网/离线）**：用户可配置 `reranker.modelPath: /abs/path/to/bge-reranker-v2-m3-Q4_0.gguf` 并设 `reranker.download.enabled: false`；系统按固定大小与 SHA-256 校验后直接使用，绝不访问网络。

---

## 真实失败场景与无损退化边界

| 场景 | 用户看到的实际结果 | 已有数据与索引状态 | 下一步恢复动作 |
| --- | --- | --- | --- |
| **网络不可用 / 下载失败或校验不通过** | `lore query` 仍成功返回 Stage-1 结果（exit code `0`）；`lore model status` 中 `reranker.state: "failed"` 并附受限 `error` / `resource` 信息（不含绝对路径或 URL），不会每次查询反复重试下载 | 索引、Pack、Embedding 与已下载 `.part` 完好无损 | 检查网络或修正 `reranker.modelPath` 后执行 `lore model load` 重试准备，或设 `reranker.enabled: false` |
| **单次查询精排超时（超过 `reranker.timeoutMs`，默认 8000 ms）或排队繁忙** | 本次 `lore query` 自动无损回退返回 Stage-1 结果（exit code `0`），不报查询失败 | 完整索引与 Embedding 进程不受影响；Reranker 按需回收恢复 | 正常继续查询；若机器 CPU 较弱可在配置中调大 `reranker.timeoutMs` 或关闭 `reranker.enabled` |
| **Reranker 进程异常退出或内存不足** | 本次 `lore query` 无损回退 Stage-1 结果；Embedding 进程与正在进行的后台索引任务完全不受波及 | 所有已发布索引和 Pack 完好 | 下次查询按需重启或由 `lore model status` 查看失败码后决定是否关闭 Reranker |
| **`partial` 覆盖查询、`--mode keyword`、`--ranking vector`、或候选 ≤ 1 条** | 直接跳过 Stage-2 Reranker，不触发下载也不增加延迟 | 无副作用 | 无需操作 |

---

## 刻意不做的事项

- **不阻塞或中断首条语义查询**：绝不因为 403 MiB Reranker 还在下载而把 `lore query` 变成 `preparing`（exit code 1）。
- **不在 `lore pack install` 或 `lore index build/rebuild` 时加载 Reranker**：建索引只用 63 MiB Embedding，不浪费 555 MiB 内存。
- **不发送任何查询文本、Practice 内容或索引数据到外部网络**：模型下载仅拉取固定 GGUF artifact，精排完全在本机执行。
