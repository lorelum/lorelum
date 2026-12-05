## MODIFIED Requirements

### Requirement: Saved Registry selector precedence

`pack install`、`pack update` 和 `pack outdated` SHALL 接受显式 `--registry <alias|locator>`；update/outdated 只允许在点名时使用该选项。`official` 选择内置入口，单个 lowercase kebab-case token 按 alias 查找（不存在即 `registry.alias-not-found`），其他输入按既有远端 locator 规则解析；传输与凭据边界不变。未显式选源的新安装及无来源记录的旧安装 MUST 使用当前 default，未设则用 official；有记录的安装遵循 `pack-source-tracking`，目录快照遵循 `local-pack-directory-source`。一次性地址不加入用户 catalog；选定来源不可用、Pack 或 release 不存在时 MUST 报告实际错误，不跨源查找。

#### Scenario: Saved remote alias is selected explicitly
- **WHEN** 用户通过 `lore pack install team-pack --registry team` 安装 Pack
- **THEN** CLI MUST 从 team 解析 release；成功结果 MUST 标识 remote Registry、所选 alias 与 resolved Git source

#### Scenario: Default source is used without a flag
- **WHEN** 用户执行未指定 `--registry` 的新安装，或更新没有来源记录的已安装 Pack
- **THEN** CLI MUST 使用当前 default，未设时用 official，不得要求该旧安装补填来源

#### Scenario: Direct remote Git locator remains transient
- **WHEN** 用户以一次性远端 locator 安装或更新
- **THEN** 用户 Registry catalog 与 default MUST 不变

#### Scenario: Saved local Git Registry is selected by alias
- **WHEN** 用户通过本地 Git Registry alias 安装或更新
- **THEN** CLI MUST 从该 Registry 当前 `HEAD` 读取 descriptor，从同一本地 Git 对象库物化 release；结果、错误与 Store 不公开 worktree、`file:` locator 或临时路径，`packRoot` 仍指向所选 Store

#### Scenario: Unavailable selected source does not fallback
- **WHEN** 本次选定的 Registry 不可用或没有请求的 Pack
- **THEN** CLI MUST 给出实际失败，不再搜索其他 Registry

## ADDED Requirements

### Requirement: Update discovery does not install Packs

`pack outdated [names...]` SHALL 默认检查所选 Store 的全部安装；点名则只检查指定项。每项报告已装版本、可得的最高稳定版、本次实际选择的公开来源和 `available`、`current`、`manual` 或 `failed`。`current` 表示没有更高稳定版；`manual` 表示已知目录快照且本次未显式指定 Registry。检查只需已提交安装摘要和选定 Registry 的 descriptor；MUST NOT 物化 release（含本地 Git release）、读 Pack 正文/资源作审计、修改来源或安装、转换布局、启动 Backend 或模型。发现新版本身不算失败。

#### Scenario: An existing Pack is checked with the usual Registry
- **WHEN** 已安装 Pack 没有来源记录，当前 default 有更新
- **THEN** `lore pack outdated` MUST 报告该版本及本次选择的 default，而不是要求补录来源

#### Scenario: An empty Store does not need a Registry
- **WHEN** 空 Store 执行 `lore pack outdated`
- **THEN** MUST 返回空列表并退出 0，不联系 Registry

#### Scenario: 点名检查不触碰无关 Pack
- **WHEN** v1 Store 安装了来自两个独立来源的 Pack，用户只检查其中一个
- **THEN** MUST 只查询该目标的版本和来源；另一个来源离线不影响结果，Store 保持 v1，无 release 被物化

### Requirement: Bulk Pack update

无参数 `pack update` SHALL 不经预检命令或确认就更新全部可升级安装；`pack update <specifier...>` 支持多个目标。批次中无版本目标只有在新稳定版高于提交时的已装版本时才可替换；`@version` 选择当次精确版本（含指定旧版或预发布版），不持久 pin。原单 Pack 无版本命令仍解析最高稳定版，不改成批次的只升不降规则。相同目标去重，同名不同目标 MUST 在任何写入前作为调用错误拒绝。点名但未安装的目标 MUST 报错而非安装；已移除的安装不得因先前检查而复活。无来源记录不是跳过理由。

#### Scenario: Bulk update works immediately after a CLI upgrade
- **WHEN** 用户用之前的 CLI 装了多个 Pack，当前 default 有更高稳定版，随后只替换 CLI 并运行 `lore pack update`
- **THEN** MUST 直接更新这些 Pack，不要求迁移、预先检查、重装或回答来源提示

#### Scenario: Ordinary bulk update leaves current versions alone
- **WHEN** 已装版本等于或高于选定 Registry 的最高稳定版
- **THEN** 批次 MUST 报告 `unchanged`，不下载、不替换、不录入或改写来源；即使显式指定 Registry 也不能仅凭版本相同认定 artifact 相同

#### Scenario: 发现候选后另一进程先升级
- **WHEN** 批次发现 `1.1.0` 后，该项先被另一进程升级到 `1.2.0`
- **THEN** 普通批次 MUST NOT 将它降回 `1.1.0`，也不得把旧候选来源写到新安装上

### Requirement: Batch reporting preserves existing single-Pack results

一个 specifier（含 `@version`）或 `--path` 的 `pack update` MUST 保持原单 Pack JSON、错误和退出规则；update 原始输入为零个或至少两个 specifier（即使去重后只剩一项），以及所有 `outdated` 调用，均 SHALL 返回逐项 `data.items`。结果按显式输入顺序或未点名时按安装名排序。批次 update 使用 `updated/unchanged/skipped/failed/not-attempted`；各项报告名称、状态、可得版本和本次选择的公开来源，失败附既有公开错误 code/message。独立错误 MUST 保留该项旧安装并继续其余项；共享 Store 无法安全继续时 MUST 保留已成功项并标明未尝试项。有 `failed` 或 `not-attempted` 退出 1，否则退出 0；调用错误或无法读取起始 Store 快照沿用 `ok:false`、退出 2。update 不新增 `indexSync`。

#### Scenario: Existing automation reads the same result
- **WHEN** 脚本继续使用 `lore pack update team-pack --json` 或 `lore pack update --path <directory> --json`
- **THEN** MUST 仍能直接读取原有的 `data.pack.version`，而不必改读 `data.items`

#### Scenario: A failed Pack does not block another one
- **WHEN** 批次中某项 Registry 或下载失败，而其他所选 Pack 可正常更新
- **THEN** 其他更新 MUST 完成，失败项继续可用，CLI MUST 报告全部结果并退出 1

#### Scenario: 共享 Store 不再可安全写入
- **WHEN** 首项已提交，第二项遇到不允许继续写入的 Store 错误
- **THEN** 首项成功保留，第二项为 `failed`，其余未开始项为 `not-attempted`；报告包含全部项并退出 1

### Requirement: Interactive selection is opt-in

`pack update -i` SHALL 只在终端接受，列出有更新的项并支持输入编号、`all`、或留空取消。只更新选中项；不得与名称、`--registry`、`--path` 或 `--json` 混用。普通批次 MUST NOT 等待用户回答。

#### Scenario: Cancelling does not change the Store
- **WHEN** 用户在交互选择时输入空行
- **THEN** 没有 Pack MUST 被更新，已遇到的检查错误仍须报告

#### Scenario: 终端只安装实际勾选的更新
- **WHEN** 终端列出有更新的 Pack 及前后版本，用户输入 `1,3` 或 `all`
- **THEN** MUST 只提交相应候选；未选项不得物化或改动，逐项错误仍反映在报告与退出码中

#### Scenario: 非终端不进入交互模式
- **WHEN** 脚本传 `-i`，或用户将 `-i` 与名字、`--registry`、`--path`、`--json` 任一混用
- **THEN** CLI MUST 在等待输入或修改安装前返回调用错误

### Requirement: Pack 名称与过渡 alpha 布局

Format 的新 Pack 名 SHALL 沿用现有单段 lowercase kebab-case 规则，并在所有平台拒绝整个名称精确等于 `con`、`prn`、`aux`、`nul`、`com1`–`com9`、`lpt1`–`lpt9` 的 Pack。该规则约束新 Pack 和安装目标，不是 Registry 自身名称、用户 alias 或 Practice ID 的新限制。不得改写用户给出的名字、添加人工前缀或禁用 `p-` 开头的合法名称。过渡 alpha 的新 Store SHALL 用 v2：`packs/<name>/current`。既有 v1 Store MUST 按其已提交布局读写 `packs/p-<name>/current`，包括新安装、原位更新及卸载；普通命令不得暗中转换、创建第二套入口或要求迁移、重装、补来源。

#### Scenario: 合法前缀是 identity 的一部分
- **WHEN** 新 Store 同时安装 `foo`、`p-foo`、`con-tools` 和 `com10`
- **THEN** 四个 Pack MUST 可按原名分别访问；前两者的公开根分别为 `packs/foo/current`、`packs/p-foo/current`，不能混用

#### Scenario: 在已有 v1 中继续安装和更新
- **WHEN** 旧 CLI 已安装 `team-pack`，换成过渡 alpha 后直接更新它并安装另一合法 Pack
- **THEN** 两项均 MUST 使用 v1 的 `packs/p-<name>/current`，原 `team-pack` 的公开根继续可读；不用先运行 migrate 或补来源

#### Scenario: 旧保留名可以安全取回
- **WHEN** v1 曾合法安装 `con`，用户在过渡 alpha 中按该安装的原名浏览、取回资源或卸载
- **THEN** MUST 仍能列出该 Pack、读取其 Practice 和 `packs/p-con/current` 下的资源，并按原名卸载；不能因这个旧条目导致整个 Store 无法打开。新安装 `con` 必须被拒绝，不得默默改名

#### Scenario: 合法旧 descriptor 中的保留名不阻断同源其他 Pack
- **WHEN** 原可接受的 Registry descriptor 同时列有 `con` 和 `team-pack`，用户检查或批量更新该源的已装 Pack
- **THEN** 过渡 alpha MUST 正常为 `team-pack` 检查版本或升级；不得把 `con` 当作整个 descriptor 损坏。其余结构及 release 校验不变，真正损坏的 descriptor 仍返回原错误

### Requirement: 公开 Pack 根可定位当前安装的资源

每个返回 Store `packRoot` 的接口 SHALL 返回该 Store 已提交布局中的当前可读根，而非 Registry、本地输入目录或猜出的目录；`pack list <name>` 与 `get` 的每个 Store source 均适用。`get` MUST 保持 `practice-read` 的一致且有界 point read：只读目标，不以布局变更为由审计同 Pack 的其他资源或其他 Pack。缺失或陈旧的派生 `current` 链接按 active manifest 修复；非链接占位不得覆盖。项目逻辑来源不变。

#### Scenario: 使用公开结果读取相对资源
- **WHEN** 用户在迁移前后分别通过 list 或 get 取得有 `resource:references/guide.md` 的已安装 Pack 的 `packRoot`
- **THEN** 用当次返回的根和 `references/guide.md` MUST 能读取同一份已提交资源；多个 Store source 各自有根。调用方必须重新取得迁移后的根，不可缓存或剥前缀推算：旧绝对路径可能已属于另一个合法 Pack

### Requirement: 过渡 alpha 显式离线迁移所选 Store

`lore pack migrate` SHALL 仅在所选 Store 内原地将 v1 转为 v2，支持全局 `--store-root`；不接触其他 Store、项目、Registry catalog、网络或 Backend，不重新取得或改写 Pack 内容，不推断或回填来源。成功后 manifest、已安装名称/版本、artifact、Practice 与资源 MUST 一致，原 digest、来源（含无记录）和 `effectiveRevision` 不变，不触发索引更新。MUST 使用 v2 的实际目录和 `current`，不保留旧路径兼容链接。成功 JSON 的 `data` SHALL 为 `{ "layoutVersion": 2, "migrated": N }`，`N` 为本次转换的已安装 Pack 数；已是 v2 时返回 0，不重复修改。

#### Scenario: 错误路径不会创建 Store
- **WHEN** 迁移目标不存在，或所选目录没有 Pack Store 的清单和数据库
- **THEN** 命令 MUST 以 `usage.invalid` 退出 2，指出所选路径并提示指定已有 Store；不得创建目录、锁或 SQLite 文件，也不得以 `migrated: 0` 报告成功

#### Scenario: 合法路径重叠不是未知冲突
- **WHEN** `lore --store-root ./scratch pack migrate --json` 离线迁移一个同时安装 `foo`、`p-foo` 的 v1 Store
- **THEN** MUST 返回 `data: {"layoutVersion":2,"migrated":2}`；原 `packs/p-foo` 是 `foo` 的已知旧目录，不是未知占位。迁移后分别按两个原名读取各自原有资源；另一 Store 不变，再执行同一命令返回 `migrated: 0`

#### Scenario: 保留名与真实占位可恢复且不丢数据
- **WHEN** v1 已装 Pack 的原名不能作 v2 目录，或迁移涉及的位置有不属本次迁移的文件、目录或链接
- **THEN** MUST 在不覆盖、删除、合并或重命名用户数据的前提下停止，说明具体 Pack 或冲突位置，以及如何在 alpha 备份后卸载保留名 Pack 或移走未知占位再重试；不得报告迁移成功。与目标无关的其他路径不得清理或阻塞迁移

#### Scenario: 中断与并发读取不返回错配的根
- **WHEN** 迁移遇到并发写入、进程退出，或读者跨越布局切换
- **THEN** 可恢复时 MUST 收敛到一个完整已提交布局，否则报告既有忙碌/恢复错误；不得返回混合布局的内容或把另一 Pack 当作目标。恢复后可重新执行 migrate，无需重新下载

### Requirement: beta 只支持当前布局

beta SHALL 移除 alpha 的 v1 读写、布局转换及 `pack migrate` 命令；它只使用 v2，不自动迁移。beta 打开未迁移的 v1 时 MUST 与其他不支持版本使用同一种 unsupported-version 错误，不探测或改写旧 Pack，不保留 v1 专用运行时指引。升级文档 SHALL 指明最后一个提供转换的过渡 alpha 版本，以及如何用它在原 Store 运行 `lore pack migrate` 后切回 beta。

#### Scenario: 跳过过渡版的用户可离线恢复升级
- **WHEN** 用户直接用 beta 打开 v1 Store
- **THEN** beta MUST 保留原数据并返回一般不支持版本错误；按升级文档用最后一个过渡 alpha 离线迁移后，beta MUST 能读回同一组 Pack 和资源
