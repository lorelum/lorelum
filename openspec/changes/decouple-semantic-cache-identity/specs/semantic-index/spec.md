## ADDED Requirements

### Requirement: Semantic index profile and vector cache are orthogonal to query execution

semantic index 的固定 Profile 身份（`profileId`）SHALL 仅绑定决定磁盘文档向量内容的持久维度：模型编码身份（`encodingId`）、向量维度（`dimensions`）、归一化方式（`normalization`）以及文档投影身份与版本（`documentProjectionId`、`documentProjectionVersion`）。查询投影版本（`queryVersion`）、评分公式版本（`scoringVersion`）、距离度量名、混合融合策略与精排配置属于纯内存查询执行配方，MUST 不参与 `profileId`、semantic artifact 路径、索引 metadata 兼容性或共享向量缓存键的计算。

用户级共享向量缓存（`vector-cache`）SHALL 作为模型文档推理的纯函数缓存，仅按模型编码身份、向量维度、归一化方式与待编码纯文本内容摘要（`textDigest`）寻址与复用，MUST 不按 `profileId`、检索方法名、文档切块版本或片段序号隔离相同编码契约下的相同文本向量。不同编码身份、向量维度或归一化方式 MUST 继续严格隔离，损坏或非法的缓存向量 MUST 被视为 cache miss 而不得污染索引构建。

#### Scenario: Query projection or scoring update preserves ready semantic index

- **WHEN** 检索方法升级 `queryVersion` 或 `scoringVersion`，而模型编码契约、维度、归一化与文档投影身份/版本未变化
- **THEN** 计算得到的 `profileId` MUST 保持不变，既有 complete semantic artifact 与 progress artifact MUST 保持 `ready`/可复用，且 MUST 不触发索引重建或文档重新推理

#### Scenario: Methods sharing a document projection reuse the same semantic artifact

- **WHEN** 两个检索方法声明相同的 `documentProjectionId` 与 `documentProjectionVersion`，仅查询投影或评分规则不同，并在同一编码契约与语料下执行构建或查询
- **THEN** 两者 MUST 解析到相同的 `profileId` 并复用同一 complete semantic artifact，且 MUST 不重复构建磁盘索引

#### Scenario: Shared vector cache reuses identical text across ordinals, document versions, and methods

- **WHEN** 同一模型编码契约、维度与归一化下，某条 Practice 改动前段导致后段片段序号（`ordinal`）变化，或另一检索方法/新文档投影版本产生了与既有缓存完全相同的待编码文本
- **THEN** 构建流程 MUST 从共享向量缓存复用该文本的既有向量，且 MUST 不为该未变文本再次调用 document embedding

#### Scenario: Shared vector cache isolates different encoding contracts

- **WHEN** 模型编码身份、维度或归一化方式发生变化，即使待编码文本完全相同
- **THEN** 共享向量缓存 MUST 不返回旧编码契约的向量，构建流程 MUST 使用新编码契约重新编码

## MODIFIED Requirements

### Requirement: Build and rebuild preserve consistency

`lore index build` MUST 在 complete index 已与当前 query context 和 Profile 一致时避免重复编码。Store 发生连续变更时，build SHALL 仅重新编码新增或待编码文本改变的片段；ProjectContext SHALL 复用相同最终语料与相同文档投影 Profile 的 complete artifact，以及相同编码契约与文本内容的缓存向量。删除、shadowed、ignored 或仅 metadata 改变的记录 MUST 不要求 embedding。历史缺失、index 不兼容、artifact 损坏或安全复用不能证明时，build MUST 从完整 current context snapshot 构建。`lore index rebuild` MUST 强制完整构建当前 target。所有构建 MUST 保留此前 ready index，并在完整 target 通过 manifest、vector、row count 与 integrity 校验后原子发布 complete index；失败 MUST 不把未完成 index 标记为 ready。

在完整 publish 前，build MUST 建立或恢复与当前 target digest 精确匹配的持久 progress index。它 MUST 按批次事务写入已验证 vector rows 及 ready count；这些 rows 可以被 semantic query 作为 partial coverage 使用，但只有其 Practice ID、content digest、encoding-input identity、Profile 和编码仍与 current snapshot 匹配时才可见。每批完成的 vector SHALL 同时按编码契约、维度、归一化与文本内容摘要进入用户级可复用 vector cache；任意新 target 在同一编码契约下均可复用其中匹配相同文本的已验证向量，但不得跨不同编码身份、维度或归一化方式复用。

#### Scenario: Ready index is a no-op

- **WHEN** `lore index build` 发现 complete index 已完整覆盖当前 context 且 Profile 兼容
- **THEN** 命令 SHALL 返回 ready index，且 MUST 不请求 document embedding

#### Scenario: Incremental update

- **WHEN** Store 的连续 revision history 可以安全覆盖 active index 之后的变更，且本次目标有 20 条需要 embedding
- **THEN** build SHALL 仅编码这 20 条；每个已提交 batch MUST 增加 current progress coverage，而完整 target 仍只在全部 20 条完成后原子发布

#### Scenario: Equivalent ProjectContext artifact is reused

- **WHEN** 任意其他 ProjectContext 已发布相同 index kind/version、active Practice 语料与 Profile 的 complete semantic artifact
- **THEN** build MUST 复用该 artifact，且 MUST 不请求 document embedding

#### Scenario: Changed source never leaks through progress

- **WHEN** progress build 期间 target snapshot 改变
- **THEN** 旧 target 的后续 batch MUST 停止写入；只有同时匹配新 target manifest 与当前编码输入身份的已完成 vector 才能被新 target 复用，且旧 progress MUST 不作为新 query 的候选来源

#### Scenario: Failed replacement leaves current index usable

- **WHEN** full 或 incremental 构建在 progress、embedding 或完整发布前失败
- **THEN** 系统 MUST 不把未完成 index 标记为 ready，且此前 ready artifact 或 active Store index MUST 保留

### Requirement: Index and install share the multi-view default

未显式选择检索方法时，index status/build/rebuild 与 Pack 安装后的 indexSync SHALL 与普通 semantic query 一样使用 `multi-view-vector`。显式方法 MUST 继续按同一设置优先级生效；文档投影不同的方法（如 `single-vector` 与 `multi-view-vector`）的 Profile、complete artifact 与 progress MUST 保持隔离，不得删除或冒用另一文档投影的既有索引产物；同一编码契约下的用户级共享向量缓存 MAY 复用相同待编码文本的向量。默认切换 MUST 不自动写用户配置或迁移 canonical Store。

#### Scenario: Install creates the default multi-view index

- **WHEN** 用户没有方法配置，安装一个有效非空 Pack
- **THEN** 安装 SHALL 先提交 canonical Pack，再提交该 Store 的 multi-view 索引；在首次 query 之前即可通过原 operation/status 路径观察到完成，派生索引失败 MUST 不回滚 Pack

#### Scenario: Status remains read-only after default migration

- **WHEN** 用户未配置方法，只有旧 single 索引，执行 index status
- **THEN** 命令 SHALL 只报告当前 multi target 的状态，MUST 不把 single ready 报告为默认 ready，也不得为状态查询启动模型或构建

#### Scenario: Switch back reuses compatible single work

- **WHEN** 用户显式改用 single-vector，且其兼容 artifact 或 progress 仍保留
- **THEN** index/query SHALL 使用该方法的既有工作，不重启 daemon；方法切换前接受的 operation ID SHALL 继续指向原目标
