## MODIFIED Requirements

### Requirement: Local directory result provenance is deliberately transient

`source.type: "directory"` 标识本次 candidate 来自显式目录。Store SHALL 按 `pack-source-tracking` 记录目录快照类别，但 MUST NOT 保存、显示或隐式重用输入路径。类别不进入 query/get 或宿主 Catalog，公开的 `packRoot` 仍是已安装 Store 根而非输入目录。未显式指定 Registry 时，无参数更新 SHALL 跳过已记录的目录快照；点名更新 MUST 提示 `pack update --path <directory>`，`outdated` MUST 报 `manual`，均不尝试同名 Registry Pack。无记录的旧安装按 `pack-management` 的既有规则选源，不检查或猜测原目录。显式 `--path` 始终独立于 Registry catalog，保持现有单 Pack result。

#### Scenario: An isolated Store does not retain local path provenance
- **WHEN** 用户运行 `lore --store-root ./scratch pack install --path ./team-pack`
- **THEN** 安装只进入选定 Store，详情 MUST 标识目录快照，不公开原目录，不改变用户 Registry catalog 或项目配置

#### Scenario: A known directory snapshot is not automatically replaced
- **WHEN** 无参数更新遇到已标记的目录快照，而 default 中也有同名 Pack
- **THEN** MUST 跳过该项并说明需要 `--path`；显式 `pack update --path` 仍可更新该快照

#### Scenario: 目录可纠正已失效的 Registry 记录
- **WHEN** 用户的 Registry catalog 损坏，而 `pack update --path <directory>` 指向已安装 Pack 的有效目录，即使内容与安装完全相同
- **THEN** MUST 只用显式目录取得并验证 Pack，不读 catalog、访问 Git 或联网；成功后详情为无路径目录快照，旧入口不再用于隐式更新，单项结果仍可读取 `data.pack.version`
