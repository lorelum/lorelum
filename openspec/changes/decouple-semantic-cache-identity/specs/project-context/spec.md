## MODIFIED Requirements

### Requirement: Content-addressed derived cache and directory reuse

ProjectContext 的 keyword artifact、complete/progress semantic artifact 与 reusable embedding vector SHALL 是用户级 derived state。它们 MUST 不写入项目目录、`.lorelum/`、Git metadata（若存在）或 LocalStore，且 canonical Practice/provenance MUST 不以 cache 为事实来源。`projectRootId = SHA-256(realpath(leaf directory))` 只用于同一目录的高频 target coalescing；complete artifact identity MUST 只由 index kind/version、固定文档向量 Profile（semantic）、以及 ordered active `(practiceId, contentDigest)` 语料内容决定，MUST 不包含 project path、Git identity、Store root path、branch、commit、mtime、source provenance，以及纯查询期投影或评分版本。相同最终语料与相同文档投影 Profile 的任意目录 MUST 复用 ready artifact；相同编码契约、维度、归一化与纯文本摘要的 vector MUST 复用。shadowed 或 ignored source MUST 不进入 artifact、progress 或 embedding cache。

#### Scenario: Equivalent ordinary directories reuse an artifact

- **WHEN** 两个无关目录解析出相同 active Practice ID、content 与文档投影 Profile
- **THEN** 第二个目录 MUST 复用 ready keyword/semantic artifact 或 shared vector，且 MUST 不重复请求 embedding

#### Scenario: Cache loss does not alter canonical sources

- **WHEN** ProjectContext cache 丢失、损坏或被 prune
- **THEN** 后续 query 或 index MUST 从当前有效 layer/source 安全重建 derived state，且 MUST 不修改 LocalStore 或项目 Pack 文件
