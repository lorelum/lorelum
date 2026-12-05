## Purpose

记住今后更新可用的 Registry 入口，让用户改 default 后不用反复输入团队来源，同时让没有旧记录的 Pack 直接沿用原有更新方式。

## ADDED Requirements

### Requirement: 已验证的 Pack 提交记住实际使用的更新入口

新安装或替换内容成功时，所选 Store SHALL 随 Pack 提交其实际更新入口：内置 `official`、可复用的安全远端 Registry locator、已配置的本地 Git Registry alias，或无路径的目录快照。远端保存足以重用原传输的 locator（含必要的 SSH 用户、端口和 repository path），不得仅存展示名、alias 或某次 release 的地址。本地 Git 只存 alias，不存 worktree 或 remote；目录不存路径。入口是更新偏好，不是历史审计；MUST NOT 保存或公开凭据，不进入 Pack 正文、Practice 检索或宿主 Catalog。取得或校验失败 MUST 保留原安装和来源。

同 digest 时，只有显式单项 `pack update <specifier> --registry <source>` 或 `pack update --path <directory>` 完整取得、解码并核对目标 identity 和 artifact 后，才 SHALL 将缺失或不同的入口改为实际选定的入口。此提交只推进 Store generation；artifact、canonical Practice、`effectiveRevision` 和索引不变，也不触发 `indexSync`。同 digest 且同入口不推进 generation。普通幂等 install、隐式选源的同内容更新、只读检查和批次跳过 MUST NOT 回填或纠正入口。

#### Scenario: An already installed Pack acquires a source naturally
- **WHEN** 用户正常更新此前未记录来源的 Pack，并提交新内容
- **THEN** 后续更新 MUST 使用这次实际提交时选用的入口，不需单独设置

#### Scenario: 非显式同内容操作不制造历史来源
- **WHEN** 无记录的旧 Pack 按 default 更新得到相同 artifact，或用户在其他来源对同一 artifact 重复 install
- **THEN** 来源和 generation MUST 不变；结果可显示本次来源，但不把它记作该安装的入口

#### Scenario: 显式纠正旧入口后不会再次用坏源
- **WHEN** Pack 记住的入口已不可用，用户以另一 Registry 显式点名 update；新入口取得并验证的 artifact 与已装 digest 相同
- **THEN** MUST 保持原单项结果格式，只提交新入口；后续无 flag 的检查和更新只用新入口。重复同一命令为完整 no-op；仅匹配版本号或无法验证 artifact 均不得换源

#### Scenario: 来源纠正也可以跨类别
- **WHEN** 用户用 `pack update --path` 对已记录 Registry 的 Pack 提交相同 artifact，随后用显式点名 Registry update 提交同一 artifact
- **THEN** 第一次后无参数检查 MUST 报 `manual`，第二次后 MUST 改查该 Registry，两次均不改内容或索引

#### Scenario: 来源提交中断
- **WHEN** 来源单独变化或随内容变化的提交在 Store 发布期间中断
- **THEN** 按既有 journal 恢复后，读者 MUST 看到完整旧记录或完整新记录，不能看到新入口配旧 generation 或已替换内容配过期入口

### Requirement: Recorded sources are usable without the default

普通检查和更新 SHALL 优先使用该安装已记录的入口。远端按保存的 locator（`official` 按内置入口）使用，不依赖原 alias 或当前 default；本地 Git 按 alias 解析当前配置且 MUST 仍是本地 Git 类别。若入口不可用、alias 不存在/改类或 release 不存在，MUST 报告该项错误，不从 default、同名远端 alias 或其他来源补取。用户可恢复原配置或显式点名另一来源重新取得并验证 Pack。

#### Scenario: Changing the default does not change a recorded Registry
- **WHEN** 用户从团队 Registry 安装后把 default 改为 official
- **THEN** 普通更新 MUST 继续访问已记录的团队 locator；即使原远端 alias 被删除或改指其他仓库也不随之改变

#### Scenario: Reconfiguring a local alias changes that user-controlled entry
- **WHEN** 用户删除并将同名 alias 重新注册为另一处本地 Git Registry
- **THEN** 依赖该 alias 的后续更新 MUST 只访问新的本地入口，无需重新安装 Pack

#### Scenario: 本地 alias 改为远端不能隐式联网
- **WHEN** 已记录的本地 Git alias `team` 被删除，随后注册成同名远端 alias
- **THEN** 未显式选源的检查和更新 MUST 对该项报错，不联系远端或 default；`pack update <name> --registry team` 则明确允许用当前远端配置，成功后按远端 locator 记录

#### Scenario: 单个来源记录异常不阻塞 Store
- **WHEN** 某个 Pack 的可选更新入口无法识别、不再受支持，或含不可公开的值
- **THEN** 本地读取与其他 Pack 的更新 MUST 正常进行；依赖该入口的检查或更新 MUST 只对该项返回 `source.unavailable`，不得访问默认源或回显原值。详情 JSON MUST 用 `updateSource: null` 区分“不可用”和“无记录”。未操作该项时不得抹掉原记录；显式指定可用来源并验证内容后可正常更换。Pack 身份、digest、布局及提交一致性的校验不变。

### Requirement: Source details are available offline

`pack list --details` SHALL 从同一已提交 Store 快照显示可公开的来源；对无记录的安装可说明更新会用 default，但 MUST NOT 将其显示为历史来源。读取不依赖 Registry catalog，不访问 Registry 或启动 Backend，不改变普通 list、query/get 或宿主 Catalog 的字段。

#### Scenario: Earlier installations remain readable
- **WHEN** 用户离线查看升级前已安装的 Pack
- **THEN** 详情 MUST 正常返回且不要求补录来源
