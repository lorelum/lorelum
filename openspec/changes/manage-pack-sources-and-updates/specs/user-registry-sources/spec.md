## MODIFIED Requirements

### Requirement: Explicit default source and safe removal

`lore registry set-default <alias|official>` SHALL 只接受保存的 alias 或内置 `official`，并持久化选择；选择 official 可清除 override。`add` MUST 不隐式修改 default。删除 alias 后不能再按其旧配置解析；若是当前 default，MUST 在同一次原子更新中恢复 official。official 不可删除。default 用于未明确选源的新安装和没有来源记录的旧安装；catalog 修改 MUST NOT 重写任何 Store 的来源，已记录的入口遵循 `pack-source-tracking`。

#### Scenario: Explicit default changes unqualified Pack mutations
- **WHEN** 用户执行 `lore registry set-default team`
- **THEN** 成功结果 MUST 标识 team 为 default；未显式选源的新安装和没有来源记录的旧安装使用 team，已记录的入口不变

#### Scenario: Removing the default restores the safe built-in source
- **WHEN** 用户删除当前 default alias `team`
- **THEN** 同一次 Registry 修改 MUST 移除 team，并在成功结果中标识 default 已恢复为 official

#### Scenario: Built-in official source cannot be removed
- **WHEN** 用户执行 `lore registry remove official`
- **THEN** CLI MUST 返回 invalid invocation error，保留原 catalog 与 default

## ADDED Requirements

### Requirement: Pack 只在选源依赖用户配置时读取 catalog

显式选择 `official` 或远端 locator、普通更新/检查重用已记录的远端入口，以及显式 `--path` 的目录获取 SHALL 不依赖用户 catalog。alias 或当前 default 的解析确实需要 catalog 时，损坏或无法安全读取的 catalog MUST 产生原有错误，不得静默改用 official；批次限于受影响项。`--store-root` 只选择安装所在 Store，不改变用户 catalog 的作用域。

#### Scenario: 损坏的 catalog 不阻塞显式 locator
- **WHEN** 用户在损坏的 catalog 下用 `--registry ssh://git@git.example.com:2222/group/team.git` 点名检查或更新
- **THEN** CLI MUST 不读取、修复或重建 catalog，按该 locator 的传输规则与实际 Registry 结果完成操作；改用需查表的 `--registry team` 则返回 `registry.catalog-invalid`，不尝试任何远端

### Requirement: 浏览单个 Registry 的 Pack

`lore registry packs [source]` SHALL 使用现有 selector 读取所选 Registry 的 descriptor；省略时选当前 default（无设置则 official）。按 Pack 名排序，每个 Pack MUST 仅返回一个 `name` 和一个 `version`，取实际最高 SemVer，包括预发布；不能省略只有预发布的 Pack。无 Pack 时成功返回空数组。浏览 MUST 不读取已安装列表、启动 Backend、下载 Pack release、写 catalog 或改变 default。已明确的来源读取失败时不得换源。

#### Scenario: 乱序与未安装的预发布 Pack
- **WHEN** 未安装任何 Pack，所选 Registry 为 `tools` 列出乱序的 `1.10.0`、`2.0.0-beta.1` 和 `1.2.0`，并列出仅有 `0.1.0-alpha.1` 的 `editor`
- **THEN** `data.packs` SHALL 依次列出 `editor@0.1.0-alpha.1`、`tools@2.0.0-beta.1`，不返回版本历史，不改变无版本安装只选稳定版的规则

#### Scenario: 不依赖 catalog 的浏览
- **WHEN** catalog 损坏但用户显式指定有效远端 locator
- **THEN** MUST 从指定远端返回 Pack 列表；需通过 catalog 解析的 default 或 alias 则报告实际错误
