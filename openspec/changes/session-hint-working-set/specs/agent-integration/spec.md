## ADDED Requirements

### Requirement: Session read-Practice working set management via lore hint

Lorelum CLI SHALL 提供两级命令组 `lore hint`（包含 `list`、`clear`、`drop <practice-id>`、`pin <practice-id>` 与 `unpin <practice-id>`），允许用户显式查看和整理单个宿主会话的已读 Practice 活跃候选工作集。命令 MUST 使用标准 CLI v2 envelope（支持 `--json` 与可读 text 输出），直接读写本地 `~/.lorelum/sessions/<hostKey>/<sessionId>/` 目录，MUST NOT 自动启动 Backend，也 MUST NOT 修改或删除只追加的 `practice-reads.jsonl` 历史事实日志。

会话作用域解析 SHALL 严格遵循显式边界：若用户传入 `--host` 或 `--session`，二者 MUST 成对提供并通过 `sessionRefSchema` 校验；若均未传入，命令 SHALL 读取进程环境中的 `LORELUM_HOST_KEY` 与 `LORELUM_HOST_SESSION_ID`。当缺少有效作用域时，命令 MUST 以错误码 `hint.session-required`（退出码 `2`）拒绝执行，MUST NOT 猜测“最近会话”或修改其他会话。

工作集状态 SHALL 独立保存在同会话目录的 `hint-state.json`（权限 `0600`，原子替换写入），仅记录基于 `practice-reads.jsonl` 当前行数的清理水位（`clearedBeforeLine`）、单条隐藏水位（`droppedBeforeLine`）与置顶列表（`pinned`）。Backend 的 `readRecentHints` 与 `lore hint list` MUST 共用同一聚合逻辑：
- 过滤位于 `clearedBeforeLine` 之前或对应 `droppedBeforeLine[id]` 之前的旧读取；
- 后续同一会话重新执行 `lore get <practice-id>` 追加新行时，该 Practice MUST 自动重新进入活跃工作集；
- 有效 `pinned` 条目 MUST 优先排在普通活跃条目之前，其余活跃条目按最近读取倒序排列；
- `lore hint pin <practice-id>` MUST 仅允许钉住当前会话活跃集中已读过的 Practice（不在活跃集时返回 `hint.not-found`），且每会话最多同时钉住 3 条（超限时返回 `hint.pin-limit`）；
- `lore hint drop <practice-id>` MUST 同步取消该条目的置顶状态；`lore hint clear` MUST 推进 `clearedBeforeLine` 至当前行数并清空 `droppedBeforeLine` 与 `pinned`；
- `hint-state.json` 缺失或损坏时，读取路径 MUST 无损回退为空工作集状态，保留原 `practice-reads.jsonl` 行为。

Lorelum Skill MUST NOT 引导 Agent 在普通任务轮次中自行静默调用 `lore hint drop` 或 `lore hint clear` 删除此前已读约束。

#### Scenario: User clears an older conversation before starting a new task

- **WHEN** 某宿主会话的 `practice-reads.jsonl` 已记录多条历史读取，用户在绑定终端（或显式传入 `--host` 与 `--session`）运行 `lore hint clear`，随后在同一会话中重新 `lore get` 一条新 Practice
- **THEN** `clear` 之前的旧条目 MUST 不再出现在 `lore hint list`、子 Agent 透传或 `/compact` 恢复中；新 `lore get` 的 Practice MUST 立即出现在活跃工作集中，且 `practice-reads.jsonl` 原始历史行保持完整不被改写

#### Scenario: User drops a stale Practice and later re-reads it

- **WHEN** 用户运行 `lore hint drop <practice-id>` 移除一条活跃（或已置顶）候选
- **THEN** 该条目 MUST 立即退出活跃工作集并解除置顶；若同一会话后续再次通过 `lore get <practice-id>` 成功读取，该条目 MUST 自动重新进入活跃工作集

#### Scenario: User pins core Practices to protect them from eviction

- **WHEN** 用户对当前活跃工作集中的一条已读 Practice 运行 `lore hint pin <practice-id>`，随后同一会话又连续读取多条其他 Practice
- **THEN** 已置顶条目 MUST 在 `readRecentHints` 返回结果与渲染输出中排在最前，不被后续临时读取挤出；尝试钉住未读条目 MUST 返回 `hint.not-found`，尝试钉住第 4 条不同条目 MUST 返回 `hint.pin-limit`

#### Scenario: Command runs without session scope

- **WHEN** 用户在未注入 `LORELUM_HOST_KEY`/`LORELUM_HOST_SESSION_ID` 的终端中运行 `lore hint clear`（或仅传 `--host` 未传 `--session`）
- **THEN** 命令 MUST 以退出码 `2` 返回 `hint.session-required`，MUST NOT 猜测会话或修改任何会话文件

#### Scenario: Corrupt hint-state.json falls back cleanly

- **WHEN** 会话目录中的 `hint-state.json` 包含损坏 JSON 或非法字段
- **THEN** `readRecentHints` 与 `lore hint list` MUST 回退为空工作集状态并正常返回 `practice-reads.jsonl` 中的历史候选，不抛错也不阻塞宿主 Hook

### Requirement: Two-tier bounded candidate rendering preserves older active hints

共享的已读候选 renderer（`renderReadHints`）SHALL 继续严守 1800 字符总上限、保留原有的 3 行元数据与不可信数据免责声明，并确保每个输出条目完整且通过合法 JSON 转义（防止不可信标题注入换行）。

当全部活跃候选按完整 `- {"id":...,"title":...,"appliesWhen":...}` 行渲染后不超过 1800 字符时，renderer SHALL 全部以完整格式输出。当活跃候选超过单档容量时，renderer SHALL 保留前 3 条（优先包含已置顶与最近读取）为完整 `- {"id":...,"title":...,"appliesWhen":...}` 条目，并利用剩余字符预算以紧凑 `- {"id":...,"title":...}`（省略 `appliesWhen`）继续渲染更多较早的活跃候选。

#### Scenario: Short session fits entirely in full-detail tier

- **WHEN** 会话仅有少量活跃候选且全部完整 `- {"id":...,"title":...,"appliesWhen":...}` 条目连同头部不超过 1800 字符
- **THEN** `renderReadHints` MUST 输出全部完整条目（含 `appliesWhen`），不提前降级为仅 `id + title`

#### Scenario: Long session spills older active candidates into compact id+title tier

- **WHEN** 会话存在 10 条以上带 `appliesWhen` 的活跃候选，完整格式无法全部放入 1800 字符上限
- **THEN** `renderReadHints` MUST 输出不超过 1800 字符的结果，保留完整 3 行免责声明、前 3 条完整条目（含 `appliesWhen`），并在剩余预算内以合法 JSON `- {"id":...,"title":...}` 继续渲染更多较早的活跃候选，使总可见候选数量超过仅单档渲染的上限
