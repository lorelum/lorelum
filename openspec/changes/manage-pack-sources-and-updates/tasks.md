## 1. 名称、布局与已有安装

- [x] 1.1 在 Format 统一新 Pack 名称准入，CLI specifier、Pack 校验和安装边界复用；验证 `con`、`com1` 不可新装，`con-tools`、`p-tools` 可用。用含旧保留名的 Registry 和 v1 清单证明其他合法项不被整源/整库误拒，旧项仍可读取和移除。
- [x] 1.2 Engine 区分既有 v1 和新建 v2；所有 locator 生产者使用同一布局规则。用两个真实 Store 验证同名 Pack 的 install/list/get、资源打开、升级、移除与既有恢复；过渡 alpha 在旧 Store 内新增 Pack 也不偷偷切换布局。核对宿主消费返回值，不把 `p-` 当作去掉后即可拼目录的协议。
- [x] 1.3 实现 manifest 可选来源和单 Pack 提交。同 digest 的普通幂等安装不写；向明确的新入口更新到相同 artifact 时，取回的内容和 effectiveRevision 不动，来源持久化且再次执行不写。模拟终止后以现有 journal 收敛，不能出现新来源配旧的失败更新。

## 2. 检查、多来源与批量更新

- [x] 2.1 从已提交快照取名称、版本及可选来源，CLI 复用现有 registry selector、descriptor、release 解析与临时物化。用旧 CLI 安装，换新 CLI 后分别在官方与自定义 default 下直接更新；验证远端 SSH/HTTPS 保留、本地 alias 和 `--path` 不泄露路径、坏 catalog 不挡显式 URL/目录，详情离线可读。
- [x] 2.2 实现 `outdated`、单项及批次分派和结果 schema。让旧 CLI 预装多个 Pack，只换 CLI，不迁移、不补录，直接批量升版。覆盖无包不联网、检查只读 descriptor、稳定版只升不降、精确版是当次目标、已知目录项跳过，以及原单项 `.data.pack.version`/退出码不变。
- [x] 2.3 用三个目标验证中间来源失败、其余独立更新，报表和退出码对应实际提交；并发升级/移除期间不得用先前的候选降级、复活或覆盖已换源的 Pack。保留单包已提交但清理待办的成功语义；共享 Store 确实不可继续时才停止后续写入。
- [x] 2.4 用真实 TTY 走 `pack update -i` 的编号、多选、取消；普通批量及脚本从不等 stdin。核对 Help、`describe`、text/JSON（含混合成功/失败），以及选择期间某包不可用不会撤销已完成项。
- [x] 2.5 实现 `registry packs [source]`。从含乱序稳定版、预发布版和未安装 Pack 的 Registry 浏览，确认每包仅一个最高版本；检查本地 Git、显式 locator 与空源，不下载 release 或写 Store。

## 3. 一次性迁移与过渡 alpha 验收

- [x] 3.1 接入 `pack migrate`，默认及显式 Store 共用离线转换。用旧 CLI 实装合法名称与其 `p-` 前缀名称，带不同 Practice、二进制资源和版本；更新取得来源记录后，断开 Registry 执行迁移。核对 `current`、文件字节、digest、Practice 来源、effectiveRevision 和无重复索引通知；重复执行不变。
- [x] 3.2 用 v1 Store 的 pending journal、迁移移动中断和 SQLite 已提交但路径尚待收敛等断点，验证同一命令可恢复，读者不能把 A 的资源当成 B 的。覆盖 POSIX 相对和绝对链接、已存在的非受管目标、待移除的旧保留名和自选 Store；不以清空、强制重装或覆盖用户文件通过用例。
- [x] 3.3 在过渡 alpha 的正常 CLI 路径走通「先直接更新 → 自选迁移 → 从新 packRoot 打开资源 → 再更新」。同步站点中英文 Pack 操作与格式指南、CLI 维护契约和布局 ADR；在两份根 README 顶部与 release 手册标明 v1 和迁移命令的 beta 删除时点、迁移与跳版恢复路径，不修改发布流水线。
- [ ] 3.4 在原生 Windows 上执行 `bun test packages/engine/src/local-store/lifecycle/pack-layout-migration.test.ts`，验证实际 junction 重定位及断点恢复。macOS 上绝对链接失效后的重建不替代该项。

过渡版验收环境：macOS arm64，Bun 1.4.2。已发布的 `0.1.0-alpha.7` 在隔离 HOME/Store 安装 `foo` 和 `p-foo`；先用工作树 CLI 及本地编译的 `dist/lore` 分别原位更新，再移开本地 Git Registry 离线迁移。按两个新 `packRoot` 读回各自的二进制资源，重复迁移为 0。另一无来源记录的 v1 安装直接从 official 升到 `agentic-coding@0.9.1`，布局保持 v1。未使用待发布归档或原生 Windows 环境；最终制品演练见 [release 手册](../../../docs/development/release.md#pack-store-beta-cutover)。

## 4. beta 切除（不在过渡 alpha 提前删除）

- [ ] 4.1 在 beta 切换时删除旧布局读写、旧名兼容、迁移命令/恢复器、专属分派、CLI 帮助与临时测试。保留新名称准入、现有 Store 事务/通用格式版本错误、v2 的资源读取和目录冲突保护；维护者说明指向确实发布过、能做离线转换的最后一个 alpha，不在 beta 内保留移植版迁移器。
- [ ] 4.2 用最后过渡 alpha 生成的迁移结果和全新 Store 在 beta 分别走 list/get/update；旧格式直接交给 beta 时不改写，按文档用过渡 alpha 转换后即可继续。执行受影响测试和 `openspec validate manage-pack-sources-and-updates --strict`，分别记录过渡版与 beta 的验证结果。
