## Context

这是实施方案，不是已发布的行为。现有调用链决定了三个不同的提交边界：

- CLI 的 `packages/cli/src/install/install-command.ts` 经 `selectRegistry`、descriptor loader、`resolveRegistryRelease`、物化和解码核对 release 的 name/version，然后调用 `LocalStore.install/upgrade`。目录输入直接解码；远端临时目录在 `finally` 清理。单项结果包含 `pack`、`packRoot`、`artifactDigest` 等；只有 install 拼接 `indexSync`。
- Engine 的 `local-store/lifecycle/install.ts` 在 `withStoreMutation` 内封存候选、计算 digest、与活动项对比。内容变更时写 operation journal，发布 artifact、manifest 和 `current`，事务提交 SQLite，再清 journal。`recovery.ts` 用 SQLite 的 `(generation, effectiveRevision)` 在 journal 的完整前后 manifest 中选一份恢复。不能用两次不相关的写分别记录内容和来源。
- `manifest-store.ts` 当前只认 `installed-packs.json.schemaVersion = 1`、`storageKey = "p-" + packName`；SQLite `active_packs` 的主键是 `pack_name`，另存 `storage_key`。`artifact-store.ts` 与 `current-locator.ts` 也硬编码了 `p-` 规则。后者在 POSIX 建指向同级 digest 的相对链接，在 Windows 建指向绝对路径的 junction。`open.ts` 用 manifest A/B、SQLite 快照及定位后的复核来绑定结果；正常读不拿 mutation lock。

## Goals / Non-Goals

过渡 alpha 将**升级 CLI**和**改变公开路径**分开：旧 Store 在 v1 上直接读、装、更新、卸载，新 Store 首次提交即用 v2。只有 `lore pack migrate` 改已有 Store 的布局。批次是若干次可独立成功的单项更新，不是跨包事务。来源是下次更新的入口，不是历史证明，也不是 Pack 内容。

不增加 Registry ID、来源数据库、后台更新器或新的锁服务；不更改 SQLite schema、Pack release 格式、Backend 协议或项目目录来源。不复制 Store，不为普通检查重新哈希所有 artifact。迁移只在过渡 alpha 提供。

## Decisions

### 1. Format 校验新名称，Store 按已提交版本解释旧名称

保留 `packages/format/src/schema/common.ts` 中的 kebab-case **词法**规则；在同一包定义可移植 Pack 名：在词法合法的前提下，仅排除完整名称 `con`、`prn`、`aux`、`nul`、`com1`…`com9`、`lpt1`…`lpt9`。`con-tools`、`com10`、`p-foo` 仍合法。`PackSchema` 的新输入、作者验证/发布和 install/upgrade 候选入口（包括 `--path`）用这一个规则；不对 Practice ID、Registry 自身的 name 或 catalog alias 加设备名限制。

词法解析历史数据不是接纳新 Pack。过渡 alpha 的 v1 manifest 及 journal 前后像按旧词法和精确旧 key 关系解码；已封存的 projection（`projection.ts`）和 v1 reindex 读 snapshot（`snapshot-codec.ts`/`rebuild.ts`）用来自该 manifest 的历史读取模式，仅放宽这条名字约束，仍核对其余格式、identity 和 digest。`pack remove` 按旧词法查活动项，不走新 candidate 门。历史 Registry descriptor 的 `RegistrySchema` 继续整体检查结构、重复和 release，只对**要引入的目标 Pack**执行可移植名检验：同一描述文件含 `con` 不会妨碍更新 `team-pack`；发布新条目不能借此发布 `con`。

| 所选 Store 的事实 | 创建/访问活动项时的规则 |
| --- | --- |
| 无 manifest、无已提交 SQLite 状态，且无待恢复 journal | 新 alpha 初始化为 v2。不以目录名或是否存在一个 SQLite 文件判断布局。 |
| `schemaVersion: 1` | 全 Store 的 key 必为 `p-${packName}`，包括之后的新安装；合法旧命令不迁移。已装保留名仍可 list/details、get 其 Practice 和源材料、remove；不得把一个保留名变成整个 Store 的打开错误。 |
| `schemaVersion: 2` | key 必为可移植 `packName` 原文，公开 `packs/<name>/current`；名为 `p-foo` 就用 `packs/p-foo/current`。 |
| 未支持版本、或已提交数据缺少 manifest | 分别报不支持或损坏；不猜布局、不当作空 Store。 |

`schemaVersion` 就是布局判别，不再加 `layout.json` 或第二份版本真相；CLI 结果中称 `layoutVersion`。由 Engine 的 manifest/key 函数负责 `storageKeyFor(version, name)` 以及反序列化时检查 **name 与 key 的精确对应**；不从目录名剥一层 `p-` 推断身份。artifact 路径、promotion/GC、current 创建/校验/移除、rebuild/reindex 和点读都使用该 manifest 的已校验 key；保留单路径段与 digest 的防越界校验。`syncCurrentPackLocators` 只修当前 manifest 声明的项，正常卸载及 journal 恢复只处理此次前后像中确已脱离活动集的 key；不得放宽旧正则后枚举整棵 `packs/`、删除陌生目录中的 `current`。`list`、`list --details`、get 各来源以及单项写入结果均从这个入口返回 `packRoot`。

### 2. 来源只存可重放的入口；显式纠正与内容变更共用一次提交

在 `InstalledPackManifestEntry` 增加可选 `updateSource`（v1/v2 都可有）。它只进 manifest 和 journal 的前后像，不进 SQLite active rows、sealed projection、索引、普通 list/get 或宿主 Catalog。

```ts
type PackUpdateSource =
  | { kind: "remote"; locator: string }       // 内置 "official" 或通过安全校验的远端 locator
  | { kind: "local-registry"; alias: string }
  | { kind: "directory" };
```

CLI 从**本次实际解析的** `RegistrySelection` 生成入口，不从命令行显示字段或 `repository.slug` 反推。远端 alias 解析成不依赖该 alias 的地址，保留 HTTPS/raw 与 SSH/SCP Git 的既有传输语义（同一个 GitHub slug 不代表传输相同）；内置 official 仍调用无 locator 的内置 loader。复用 Config/CLI 现有远端输入解析中的纯校验，抽出可由 manifest parser 与 CLI 共用的持久化 locator 校验：编码前与读取时都拒绝凭据、URL query/fragment、文件/本地路径等不安全输入；合法 SSH 用户不是密码。失败公开描述不回显未校验原值。本地 Git 只存 alias，复用时它必须仍指向本地 Git：重绑到另一个本地 worktree 可用，删除、失效或改绑远端则报该项来源错误，不改走 default。目录只存类别，绝不保存路径或扫描旧目录。

`install/pack-updates.ts` 实现一次选源：显式 `--registry` > 已保存入口 > 既有 `selectRegistry(undefined)`（当前 catalog default，否则 official）。已知 directory 未覆盖时不进入 Registry pipeline。旧记录没有字段并不表示出错：仍可升级，检查/报告可说 `official (default)`，离线 `pack list --details` 只能说未记录，不把 default 当历史。显式 `--path` 完全绕过 Registry。

让 `LocalStore.install/upgrade` 在现有 candidate/diagnostics 后接收这次验证的来源；upgrade 的内部意图区分「随内容记忆」与「显式单项纠正」。后者仅由 `pack update <一个目标> --registry X`（含精确版本）或 `pack update --path <dir>` 传入，不由 `install`、`outdated`、多项 `--registry` 或隐式 default 触发。目录操作按解码出的 Pack 身份更新已安装的同名项，不把未安装项变成 install。

| 锁内与已提交活动项比较 | 结果 |
| --- | --- |
| 内容替换或首次安装 | 由 `entryForCandidate` 用当前布局生成 entry，连同来源进入原 journal/内容提交。已有项的内部调用若没有传来源，不抹掉旧值。失败由同一恢复决策保留或完成整项。 |
| 已完整取得并验证，Engine 封存 digest 相同，显式单项纠正且入口不同或缺失 | 复用 `upgrade` journal：复制旧 entry **仅改来源**，发布目标 manifest；SQLite 事务只推进 metadata 的 `generation` 一次，再清 journal。不 promotion、不改 `installedAt`、digest、`current`、Practice、`effectiveRevision`、revision log/outbox；不发内容 hook 或 `indexSync`。返回原单项结构，`idempotent: false`、空 delta、原 packRoot/digest。 |
| 同 digest、同入口，或非显式同 digest | 返回已有内容的幂等成功 `idempotent: true`，不补来源、不改计数。未下载而跳过更不能纠正来源。 |

`installedPackEntriesEqual` 继续比较 SQLite 真实存的五个字段，不把可选来源加入行投影；manifest A/B 与 journal 比较则必须看见来源。用现有前后 tuple 区分仅 `generation` 不同的提交，不建 source-only journal 系统或单独的改源命令。Store 的完整快照身份仍用来防止过期结果发布；不伪造内容 revision 来取悦索引检查，也不在 metadata 提交里主动读写或构建索引。

### 3. 一次检查，多次单包提交

`registry.ts` 用既有 install services 组装命令；`create-program.ts` 只为声明了末项可变位置参数的命令展平 Commander 给的数组，保留**原始参数个数**。`install-command.ts` 保留 install，抽出「已选中 release → 物化/身份校验 → Store 提交 → 清理」供 update 共用；移除只会接收一个 specifier 的旧 update 工厂。`install/pack-updates.ts` 管单次调用的选源、descriptor 读取与稳定版比较；`update-command.ts`、`outdated-command.ts` 分别编排写与读。具体 release、材料、缓存都只活在该次命令内，不存在后台计划。

1. 先检查调用和目标，再 `resolveInvocationStorageRoot`，用 `LocalStore.readInstalledPackVersions(root)` 包装 `open.ts` 的 manifest A/B + SQLite tuple 一致快照，读取 name/version/可选来源，不用 `open()` 的全 artifact 审计。已有 journal 按现有恢复入口收敛。`pack list --details` 则给 `readInstalledPackDetails` 的**同一**验证快照附上来源摘要，不为此二次打开 Store。无参数遇空 Store 直接返回空列表；显式点名但未安装仍报该项失败。
2. 逐项解析 specifier；同一目标去重，同名不同目标在下载和任何更新前拒绝。按实际选择的同一入口在命令内缓存一次 descriptor（含失败；区分传输方式及本地 Git）；`resolveRegistryRelease` 选最高稳定版，`@version` 只选本次精确版本（可更低或预发布，不持久 pin）。`outdated` 到此为止；`-i` 展示同一批候选，不再查一次最新版本。
3. 批次未指定精确版本时，用当前 SemVer precedence（`Bun.semver.order`）先与所见已装版本比较，不更高就 `unchanged`，不下载、不改源。候选确定并不等于获准写入：物化/解码不持 Store 锁；交给 Engine 时将批次的「只升」条件一起传递。`installOrUpgrade` 在原 `withStoreMutation` 中，**在 staging 或任何写入前**看恢复后的同名项；若已被卸载报该项未安装，若当前版本已追平或更高就返回 `unchanged` 和真实当前版本，不写内容或来源。隐式选源的候选不可覆盖等待期间已改为另一入口的更新偏好：用该项当前来源与本次选源依据对照，若不再适用则报告该项须重新检查，不因无关 Pack 的 generation 改变而失败。显式精确版没有「只升」条件；旧单名称的无版本调用保持原来解析最高稳定版的行为。CLI 区分锁内跳过和实际 `InstallResult`，不把未安装或未提交的候选伪装成成功写入。
4. 每项结果及时收集；`finally` 清理 CLI 临时材料和 Engine 未消费的 staging，先前已提交的包不回滚。不持跨下载锁、不增批次锁。Registry/下载/校验/未安装属于逐项失败；Store busy、无法安全恢复等共享写错误才停止并将剩余项标成 `not-attempted`。被杀后不承诺输出报告，已提交的包依原 journal 收敛，重跑普通批次跳过已完成版。

调用示意（新参数为内部合同，不是 CLI JSON）：`pack update foo bar` 快照见 `foo@1`，以其已存入口取得 `foo@2`，传 `upgrade(root, candidate, diagnostics, { source, mode: "higher-only", selectedFrom })`；等待时另一进程已装 `foo@3`，锁内返回未改 `3`。`pack update foo@2 --registry team` 则传显式单项意图，可按请求选 `2`，同 digest 也能修复入口。`outdated` 从不把检查结果传入 `upgrade`。

### 4. CLI 分派、输出与退出

`registry packs [source]` 使用 `selectRegistry`，按其结果读取一次远程或本地 Git descriptor。按名排序，每个 Pack 只取一次最高 SemVer，返回 `data = {registry: <descriptor name>, packs: [{name, version}, ...]}`。浏览列出实际最新发行版（可为预发布版），默认 install/update 仍按稳定版选择；二者共用 SemVer 比较，不共用发布渠道筛选策略。

| 调用（支持全局 `--store-root` 选择同一 Store） | 结果 |
| --- | --- |
| `lore pack update <name>[@version] [--registry X]`、`lore pack update --path ./draft` | 原单 Pack schema、`data.pack.version`、成功/失败退出规则不变。`--path` 不和位置参数、`--registry` 混用。 |
| `lore pack outdated [names...]` | `data.items`，`available/current/manual/failed`，可得的已装版本、最高稳定版、实际选择的公开来源。找到更新仍成功。不物化、不改来源、不启动 Backend/模型。 |
| `lore pack update`、`lore pack update foo bar@1.0.0` | `data.items`，`updated/unchanged/skipped/failed/not-attempted`。是否单项按**去重前**参数个数判定。`--registry` 仅适用于点名的 update/outdated；无参数更新跳过已知目录，点名该项且没有覆盖则给出 `pack update --path <directory>` 指引。 |
| `lore pack update -i` | 仅接受交互终端，不能与名称、`--registry`、`--path`、`--json` 混用。用 readline 列可更新项和版本，输入 `1,3` 或 `all`，空行取消不写；保留先前的检查错误。普通命令/脚本不等输入。 |
| `lore --store-root ./scratch pack migrate --json` | 仅过渡 alpha；在该 Store 原地离线操作，成功 `data = { "layoutVersion": 2, "migrated": N }`。不使用 catalog/default、不影响其他 Store。 |

报告顺序为显式输入顺序，否则按已安装名排序；仅包含可得版本、已知的安全来源以及逐项失败的公开 code/message。批量和检查：全成功或按规则跳过为 0；可报告的失败/未尝试为 1，保留 `items`；调用错误或起始快照不可读沿用 `ok:false` 和 2。Help、`describe`、可变参数、互斥选项、result schema 和退出码用同一命令声明，不能让手写 JSON 示例代替运行合同。

### 5. 显式 v1 → v2：用 SQLite 提交点分隔两轮目录 rename

迁移会改变 `packRoot`，不会改变 Pack 身份、版本、材料、安装时间或已记录来源。**不保留旧 `current` 别名**：例如 v1 `foo` 的 `packs/p-foo/current` 在 v2 可能属于真正叫 `p-foo` 的另一个 Pack。不仅是链接可能断，旧绝对路径还可能读到别人；显式迁移前让持有旧路径的脚本结束使用，成功后用 `pack list --details`/`get` 重取结果。正常 update 不要求停服务或运行 migrate。

过渡 alpha 在 `local-store/lifecycle` 增加 `migratePackLayout(root)`；CLI 只传选定 root、呈现数量/错误。流程使用与所有 writer 相同的 `.lock`，不叠加第二把锁。`operations/<uuid>.json` 增加 **仅 alpha** 识别的 `migrate-layout` 类型；仍用同一 journal 写入器和两份完整 manifest。旧/新 key、digest、槽路径从经验证的一一对应 entry 和 operation UUID 导出，不接受任意绝对搬移路径。操作私有槽放在 `packs/` 同一文件系统、不可能是合法 Pack 名的 `.migrate-<uuid>/` 下。只需目录项 rename 和这一份记录，无需复制 artifact、逐包进度文件或持久双写。

1. **准备。** 迁移只处理已有 Store。取锁前检查目标有 manifest 或 Store SQLite 文件；两者都不存在就报错，不创建目录或数据库。锁内先恢复已有操作，再核对 manifest、SQLite tuple 及 active rows；若已 v2，返回 `migrated: 0`，不改 generation。已初始化但没有活动项的 Store 不从目录推断旧 Pack；已落盘的 v1 空 manifest（tuple `(0,0)`、无 SQL metadata）可照常发布 v2，计数为零。不能把其他缺失的 metadata 当成空。迁移预检所有**活动项**的可移植名、受管源目录/活动 digest 是真实目录、现有 `current` 是可恢复的派生链接、涉及的目标是否可用（`lstat`，不跟随目录软链/junction）。检查目标时，活动旧 key 是**将腾空**的合法占位；未被活动项占用的普通空目录也可安全复用（旧 remove 就可能留下它）。其他已存在的文件、链接或非空陌生目录不覆盖、不合并。无需遍历 Store 根、哈希正文、解码所有 Practice、读取 Registry 或打开索引。
2. **隔离旧名字。** 生成目标 manifest：版本 2，`generation + 1`、相同 `effectiveRevision`，除 key 外活动项原样保留。先原子发布 journal，再在空私有工作目录给每项用其完整 Pack 名作槽；逐一 `rename(packs/<oldKey>, slot/<name>)`。搬整个已注册的容器，连同尚存的内容保留其字节，不在里面递归删垃圾。此步**不写任何新 key**、不把 `current` 当成源材料。以 `foo`、`p-foo` 为例，先把 `p-foo` 和 `p-p-foo` 分别放进槽 `foo` 和 `p-foo`，发布顺序此后就无关紧要。
3. **唯一提交点。** 全部源目录已在槽内后，沿现有 repository 增加小事务：按 `pack_name` 更新这批 `active_packs.storage_key`，更新/初始化 `local_store_metadata.installed_packs_generation` 为目标 tuple；不删 active 行（有外键级联），不读写 Practice 表、revision log/outbox。这个 SQLite 事务的成功与否即决定恢复方向。`installed-packs.json` 在此时仍是 v1，因此 tuple 不一致的中间状态绝不作为正常双介质快照返回。
4. **发布新路径。** 逐一 `rename(slot/<name>, packs/<newKey>)`。若目标是预检允许的普通空目录，先非递归 `rmdir`；任何新出现的非空占位都不覆盖。目标 `current` 由 manifest 重新校准：POSIX 的相对链接可复用；Windows 必须在最终位置对**该项**的预期 digest `realpath` 复核并按需重建绝对 junction，不能沿搬过来的旧 junction 寻找 artifact。对非链接的 `current` 拒绝覆盖。全部 locator 可用后原子发布 v2 manifest，移除空操作目录，最后清 journal，再释放锁，返回已转换活动项数。清理只用非递归移除已知空目录；不改其他 Store、catalog 或内容索引。

搬移单位是 manifest 已认领的活动目录，不是其相邻的任意文件。目录内除活动 digest 和 `current` 外的已有内容（例如旧 GC 遗留的 artifact 或用户放入的文件）随容器原样搬移并可随回滚归位；不跟随里面的链接、不为移动而读取文件正文、不把这些内容宣布为活动 artifact。`current` 本身例外，因为发布时需要替换它：预检若发现实文件/实目录占了 `current`，在写迁移 journal 前报告该路径，原封不动；恢复时也不以“修链接”为由删除它。对不属于活动容器的陌生占位则根本不搬。日常 locator 修复仍是原有调用，删除资格只来自本次卸载或 journal 两侧实际受管项的差集；不会为了这次迁移给其他目录新增清理或预检。

**中断如何收敛。** 在 `recovery.ts` 按 journal 类型先分派布局恢复，再走一般的 locator 同步；不能先让旧 `runStoreRecovery` 用缺失的旧路径修 `current`。读取 journal 的前后像要验证确为同一活动集的 1→2 转换、generation 相邻、其余内容相同。锁内只需检查 SQLite tuple：

| SQLite | 路径状态与可重复执行的动作 |
| --- | --- |
| 旧 tuple（含允许的从未提交空状态） | 新 key 尚未发布。对每个活动项，其目录只能在旧 key 或专用槽之一；槽内的搬回旧 key，未搬的原样保留。恢复旧 locator，确认旧 manifest 后清操作目录及 journal。 |
| 目标 tuple | 所有旧 key 已腾空。对每个活动项，其受管内容只能在槽或新 key；槽中尚存的继续发布（普通空目标是上文的例外），已发布的按该项 digest 核对。全部可读后完成 v2 locator、manifest、清理。即使上一次恢复在一半退出仍走同一方向。 |
| 两者都不是、实际位置缺失/矛盾、未知数据阻塞 | 保留 journal、槽和已有资料，报告所选 Store、相关 Pack 和待处理路径。不得猜测后删目录，也不得让 `reindex` 的通用 fallback 清 journal/重建数据库以掩盖布局未收敛。排除占位/文件占用后，在同一 root 用过渡 alpha 重新运行。 |

在任何移动前若发现旧保留名（如 `con`），**不开始迁移**：列出该 Pack 和现有 v1 `packRoot`，可在原布局继续读；先从旧 `current` 复制要保留的材料到 Store 外，用合法名重新发布/安装或选择不保留，再 `lore pack remove con`，重试 migrate。目标 `packs/foo` 有陌生资料则准确指出哪个目标被占，先自行备份/移开再重试；不要建议清空 Store、删除 journal、在库内手改 `pack.yaml`。Windows 打开句柄导致 rename 失败时同样保留 journal，释放对应句柄再恢复；不全局探测或强停进程。

**访问和并发。** 旧/新 writer 使用同一 root 锁，进入时重读布局。先完成的 v1 写入一起迁；排在后面的新 writer 按 v2 写。进程退出后复用已有 stale-lock 回收。迁移 journal 使用旧 CLI 不认识的类型（其 parser 也不能接受 v2 后像），所以即使锁主已死，旧 writer 也不能把半搬完的目录按 v1 恢复；完成后的 v2 manifest 同样拒绝旧 writer。alpha 的恢复型读、写、reindex 及历史 SQLite baseline reset 在任何破坏性回退/清 journal 前都必须先识别未完的迁移。重新运行 migrate 对已收敛 v2 报 `2/0`。

读者不靠新增的读锁或逐次探测迁移状态来获得一致性。分三段看：① SQL 仍是旧 tuple 时，槽不会作为公开路径，且**没有任何旧路径会被另一身份复用**。未搬的旧 locator 核对 manifest 指定的 digest 后仍只可能指向原包；已搬的缺失，不能改沿新 key 查找。新 alpha 沿已有 journal 恢复/并发重试路径收敛或报 busy；过渡前的旧 reader 可能拒读，这是维护窗口内的允许结果。② 开始复用旧路径前 SQLite 已整体切换，磁盘 manifest 仍是 v1，此时即使某个 pathname 已重新存在，A/B + SQL tuple 也不允许把它作为 v1 的结果；跨界点读定位后的快照复核同理。③ 所有新 locator 就位且核对完才发布 v2 manifest；只有这时新 reader 才能返回 v2 快照，旧 reader 无法解析该版本。因而正常成功的读取可线性化到旧或新快照，而不是另一 Pack 的路径。**已经返回的 pathname 不是租约**：读完后迁移可立即开始，使其消失或改属他包，包括恰在步骤①返回的结果。持续直接打开该路径的消费者要在显式迁移窗口停用旧值，结束后重新查询；不能靠改造旧二进制或常驻别名保证缓存值继续有效。

### 6. 发布与删除边界

- **过渡 alpha：** 保留按版本分派的 v1 名称/manifest/journal/历史 snapshot 读写、key 与 locator、一次性迁移恢复和命令；新 Store 默认 v2。不迁移、不补来源也能直接执行旧单项命令或新批次。降回过渡前 CLI **只对尚为 v1 的布局**适用：它重写 manifest 时可能丢掉不认识的 `updateSource`；新版此后照常按显式源/default/official 选源，不承诺混用版本保住偏好。
- **最后一个过渡 alpha：** 发布说明记录实际发布版本和可安装的制品；给出 `lore --store-root <root> pack migrate --json`、保留材料/处理占位、重取 `packRoot` 的步骤。建议在使用 beta 前完成并确认 `layoutVersion: 2`；不能用旧二进制对 v2 `reindex` 或重新初始化。
- **beta：** 一次删除 `pack migrate` 的命令注册、Help/describe/schema、Engine facade、`migrate-layout` 写入和恢复、私有槽算法、v1 parser/历史 snapshot 模式、`p-` key 生成/分派与 alpha 专属实现测试。只保留原名布局、通用 manifest/operation 不支持版本判断、普通 journal 恢复和 v2 行为测试；不能把删除的分支换成 v1 专用探测/报错/修复向导。未知版本须在初始化、reset 或 reindex 副作用前被拒绝；用户文档给出最后一版过渡 alpha 的安装、完成迁移再回 beta 的路径。保留可移植 Pack 名和兼容历史 Registry descriptor 的规则，它们不是 v1 Store 适配器。

## Risks / Trade-offs

- 用 SQL 提交点分隔两轮 rename，比「按名字逐个去前缀」多一次廉价的目录项移动，换来 `foo`/`p-foo` 共存和在**任意一次进程退出**后只选一个恢复方向。SQLite 事务不能覆盖文件系统，故一般 journal 的“只重写 manifest”不足；也没有理由为此复制 Store、永久双写、审计全部历史 digest 或给健康读加锁。
- 来源缺失时不搜索其他 Registry。正确结果是报告这次实际选源，允许用显式单项把入口改对，而不是因为不知历史就阻止更新。没有下载的批次跳过项不表示用户验证过新入口。

## Acceptance

以旧 CLI 的真实安装作起点：换 alpha 后不准备 Store 就能单项/批次更新；先观察旧 `packRoot` 仍可用，再显式迁移并以返回的新路径取同一份材料。迁移演练至少覆盖相邻 `p-` 名称、卸载遗留空目录、未知占位、保留名及同源其他正常 Pack、Windows junction、备用 root、两轮 rename/SQLite 提交/发布 manifest 与清 journal 前后的进程退出，以及旧 writer 与新 writer 的先后次序。分别比较 manifest、active rows、内容/来源、计数和实际打开的材料，不用目录名或一句“迁移成功”代替。

来源更新验收同时检查显式同 digest 修复后的**下一次**隐式访问、普通 no-op、失败恢复、跨类别纠正和旧单项 JSON；用并发单项把批次已选目标抢先升高/卸载，检查无降级或复活。结构审查确认布局只由 manifest 解释、未扫描未管理目录清 locator、无第二写入协议。后续实施清单见 [tasks.md](tasks.md)；此方案不代表已实现或已运行这些验收。
