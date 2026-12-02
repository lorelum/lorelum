# Tasks

## 1. Engine：同一快照的两路名次

- [x] 1.1 实现两路有序候选的 RRF60、确定性破同分和融合后 top-k；用固定期望名单覆盖双路共同命中、仅词面命中、仅向量命中、无词面命中、截断边界与不同 K 的前缀一致性。
- [x] 1.2 在完整内容寻址语义查询路径接入持久关键词候选读取，复用 lease/open/build/repair/close，融合后从同一 corpus 组装 canonical 摘要；用 Store-only 和含覆盖项的项目验证不会返回旧正文或混合 digest，覆盖缓存首建、暖态复用及损坏恢复。

## 2. Backend 与 CLI：默认排序切换

- [x] 2.1 更新 Backend 请求模型、内部协议版本、client/controller 和结果适配；测试省略方法、显式方法、冲突选项、完整/部分/准备/失败、不可恢复的词索引错误以及旧协议恢复。保持 index/embedding 配置、认证和 freshness 边界。
- [x] 2.2 在 CLI 解析阶段区分普通 semantic、配置方法与显式向量 mode；更新结果类型、describe schema、verbose/text 和 JSON，验证完整真实 ranking、partial 纯向量、pending 不伪造 ranking，既有离线 keyword 不连接 Backend。

## 3. 用户路径和交付

- [x] 3.1 同步双语站点 query/配置页、维护者 CLI/API 与协议说明，使产品示例与实现一致，不将评测候选提升宣称为回答或修复成功率提升。
- [x] 3.2 使用目标 worktree 的完整 native 构建和 `backend start --current-build`，在隔离的 1,115 条冻结 Store 上执行普通 query、显式 multi/single 和 keyword。对有授权的 1,000 题取实际完整结果，与冻结名单逐项比较，失败单列；记录首次与暖态单次 CLI 的 p50/p95 及索引复用。用随仓固定小语料验证无需私有快照也能重现同分、补入和前缀语义。
- [x] 3.3 运行改动边界的 Engine、Backend、CLI 测试和类型检查、OpenSpec 严格验证；在变更中记录实际构建、协议、Profile、快照和验证结果。

实际构建和逐项比对结果见[验收记录](verification.md)。
