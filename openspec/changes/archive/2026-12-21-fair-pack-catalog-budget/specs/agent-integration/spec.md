## ADDED Requirements

### Requirement: Hook routing Catalog allocates budget fairly across Packs

共享 Installed Pack Catalog 渲染器 SHALL 使用 `8000` 字符作为默认上下文预算上限。当所有已安装 Pack 的名称、适用范围与描述完整渲染后不超过当前预算上限时，输出 MUST 完整保留每个 Pack 且不包含截断提示。

当完整渲染超过当前预算上限时，输出 MUST 严格不超过预算上限、保留截断提示与路由页脚，并按以下公平约束裁剪正文：

- 只要所有 Pack 的名称行都能装入可用正文预算，输出 MUST 保留全部 Pack 的完整名称（不得切断名称），并在剩余预算内为各 Pack 公平分配摘要配额——较短 Pack 完整保留自身适用范围与描述并将未用配额释放给其余 Pack，仅超出公平配额的较长 Pack 截断自身摘要并在截断处以 `...` 标示；不得因字母序靠前的 Pack 描述过长而将字母序靠后的 Pack 削为无摘要的纯名称。
- 当单个 Pack 的摘要超出其分配配额时，输出 SHALL 在该配额内保留完整名称，并优先保留 `Stack scope` 与截断后的 `Description` 开头，使入口路由提示尽可能可见。
- 仅当全部 Pack 的名称行本身已超出可用正文预算时，输出 MAY 按字典序省略装不下的后续 Pack，并保持已输出 Pack 名称完整。

#### Scenario: Ten official Packs render completely under the default budget

- **WHEN** 本机 Store 安装了包含 `agentic-coding`、`backend-engineering`、`code-review`、`product-first-spec` 等 10 个官方 Pack 且总渲染长度未超过 `8000` 字符，宿主触发 `SessionStart` 或 `lore hook omp` 的 Catalog 请求
- **THEN** 返回的 Installed Pack Catalog MUST 完整包含全部 10 个 Pack 的名称、`Stack scope` 与 `Description`（包含 `product-first-spec` 中的入口 `lore get` 指令），且不包含截断提示

#### Scenario: Oversized early Packs truncate only themselves instead of starving later Packs

- **WHEN** 字母序靠前的少数 Pack 拥有极长描述导致完整 Catalog 超出预算上限，而字母序靠后的 Pack（如 `product-first-spec`）描述较短且在公平配额内
- **THEN** 返回的 Catalog MUST 不超过预算上限、包含截断提示，仅截断靠前的超长 Pack 描述（以 `...` 结尾）并保留其名称、`Stack scope` 与开头内容，同时完整保留字母序靠后的 Pack 的 `Stack scope` 与 `Description`

#### Scenario: Many long Packs share bounded summary space fairly

- **WHEN** 多个 Pack 的描述均超出各自公平配额
- **THEN** 返回的 Catalog MUST 不超过预算上限，所有 Pack 均保留完整名称并在公平配额内保留 `Stack scope` 与截断后的 `Description` 开头（以 `...` 结尾）

#### Scenario: Extremely many Packs still preserve whole Pack names within budget

- **WHEN** 已安装 Pack 数量极多，连全部 Pack 的名称行合计都超出可用正文预算
- **THEN** 返回的 Catalog MUST 不超过预算上限、包含截断提示与刷新命令指引，且每个已输出的 Pack 名称 MUST 保持完整不被切断

## MODIFIED Requirements

### Requirement: Omp extension Catalog bridge

Lorelum SHALL 提供 `lore hook omp` 供原生 omp extension 调用。命令 SHALL 接受 stdin JSON `{"event":"catalog","agentKind":"main"}`；可选 `agentKind` SHALL 为 `main` 或 `sub`，省略 MUST 保持 main 旧语义。Main MUST 始终使用既有 Catalog；sub SHALL 由 CLI 读取 `~/.lorelum/config.yaml` 布尔项 `agent.subagentPackCatalog`，默认 false。false 时 MUST 在读取 Store 前正常返回 `{}`；显式 true 时 SHALL 复用共享 renderer。extension MUST 显式标记 sub 请求、接受正常 `{}`，MUST NOT 直接读取配置。成功输出单行 `{"additionalContext": "<Catalog>"}`；Catalog MUST 只含 Pack routing metadata，最多 8000 字符，MUST NOT 包含完整 Pack 或 Practice 正文、自动 query/get 或启动语义准备。

输入不支持、JSON 损坏或 Catalog 读取失败时，bridge MUST 输出单行 `{}` 并以退出码 0 返回，诊断 MUST 写 stderr；非法命令参数 SHALL 保持普通 CLI 用法错误语义。

#### Scenario: Extension obtains metadata from the selected Store

- **WHEN** omp extension 用有效 Catalog 请求和指定 Store root 调用自己的 bridge
- **THEN** 返回值 MUST 包含该 Store 的有界 Pack Catalog（最多 8000 字符），与既有宿主保持相同的 Catalog 语义

#### Scenario: Empty Store differs from failed discovery

- **WHEN** 一个有效 Store 没有已安装 Pack
- **THEN** bridge SHALL 返回说明无已安装 Pack 的 Catalog；读取失败时 MUST 返回无 context 的 `{}`，而不是把故障表示成空 Pack 结果

#### Scenario: Malformed extension request remains non-blocking

- **WHEN** bridge 收到畸形输入或不支持的 event
- **THEN** 它 MUST 输出 `{}`、stderr 诊断和退出码 0，且 MUST NOT 输出另一宿主的 Hook envelope

#### Scenario: Sub Catalog is disabled by default

- **WHEN** Catalog 请求标为 sub，且设置缺省或 false
- **THEN** CLI MUST 返回正常 `{}` 而不读取 Store，extension MUST NOT 诊断为故障，Main Catalog 与 read-hints MUST 不受影响

#### Scenario: Explicit opt-in adds metadata only

- **WHEN** sub Catalog 设置显式为 true，即使没有可靠 Main 身份
- **THEN** CLI SHALL 返回共享 renderer 的 Pack metadata；子 Agent MUST NOT 因而获得完整正文或猜测的候选

#### Scenario: Configuration changes while a snapshot exists

- **WHEN** 用户修改子 Agent Catalog 设置但当前生命周期已有快照
- **THEN** 普通请求 SHALL 继续复用快照；CLI SHALL 在新子 Agent 或下一次会话/compact 刷新的 sub Catalog bridge 调用读取新值，无需重启 Backend，关闭开关 MUST NOT 关闭已读摘要

### Requirement: Recovery shares bounded context and preserves optional failure semantics

恢复 SHALL 复用已有候选簿与 renderer，MUST NOT 新增持久阅读历史。候选片段最多 1800 字符；Claude Code、Codex、WorkBuddy 与 Antigravity（`agy`）的 compact 恢复文本（Catalog、分隔符、候选）总计最多 8000 字符。有候选时 SHALL 缩减 Catalog 预算，无候选时 SHALL 使用完整原预算；条目和免责声明 MUST 完整。omp SHALL 保持 Catalog 8000 与候选 1800 的独立片段预算。

候选为空、身份无效、Backend 不可用、失败或超时 MUST 省略候选、保留可用 Catalog 并继续任务，不自动启动 Backend、不逐请求重试、不把未记录说成从未阅读。Catalog 自身失败 SHALL 沿用既有失败语义。更新通知、权限、shell 身份策略与子 Agent 来源合同 MUST 保持不变。

#### Scenario: Large Catalog and candidates

- **WHEN** 原生 compact 恢复的两段内容原始合计超过预算
- **THEN** 返回文本 MUST 不超过 8000 字符，同时保留完整候选条目、既有 Catalog 截断提示以及各 Pack 间的公平配额裁剪

#### Scenario: Candidate service alone fails

- **WHEN** Catalog 可读而候选为空、失败或超时
- **THEN** 集成 MUST 仍提供 Catalog，不增加候选恢复前置步骤，原任务继续
