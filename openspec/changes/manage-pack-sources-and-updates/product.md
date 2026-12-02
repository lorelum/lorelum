# Pack 更新、来源与 Store 目录切换

## 已有用户：升级后直接更新

过渡 alpha 把「更新 Pack」和「更换磁盘上的 Pack 路径」当作两个操作。只升级 CLI、不迁移 Store，原有 `packRoot` 仍可用；原来这样更新的用户继续执行：

```sh
lore pack update agentic-coding
```

不需要迁移、重装、先运行 `outdated` 或回答来源提示。没有来源记录时，仍按原来规则使用当前 default，未设则用 official。对原来就需要指定团队来源的安装，原命令也不变：

```sh
lore pack update team-guidelines --registry team
```

成功替换内容时记住本次实际来源；显式用 `--registry team` 更新并核实内容相同，也记住 team，下次不用再传。失败不改来源。仅检查版本、或按 default 发现无需更新，不把 default 冒充成历史来源。若这个 Registry 没有该 Pack，命令说明查的是哪个源；用户可以点名正确的源重试，不用重新安装。

## 日常：选一个、选多个，或都更新

```sh
lore pack outdated
lore pack update
lore pack update agentic-coding team-guidelines
lore pack update -i
```

`outdated` 和无参数更新也处理没记录来源的旧安装，同样使用当前 default。批次的普通目标只选比已安装版本高的稳定版；版本持平或已装版本更高就不下载。原有单 Pack 命令仍解析所选 Registry 的最高稳定版，可继续靠 `name@version` 明确选择一次版本（包括旧版或预发布版，不是长期 pin）。批量也支持多个明确的 `name@version` 目标。

例如只想看团队 Pack，不连其他源，可以运行 `lore pack outdated team-guidelines`。示意输出：

```text
Available  team-guidelines  1.1.0 -> 1.2.0  [team]
```

`outdated` 列出已装版本、可查到的最高稳定版和这次使用的来源，例如旧安装显示 `official (default)`，不把缺少历史信息当成错误。目录快照显示 `manual`，用原来的 `lore pack update --path ./draft-pack`；不需要登记目录。检查不下载 Pack、不更换安装、不启动 Backend；没有 Pack 就直接返回空结果。

`-i` 只用于终端，列出编号和版本，输入 `1,3` 或 `all`，空行退出。普通命令和脚本不进入这个询问流程。进程被打断时，已完成的 Pack 保留，重跑普通批次会跳过已完成版本。

## 默认源变化或单项失败

想看一个源有什么，而不是本机装了什么，用 `lore registry packs official`。也可传保存的 alias、远端 locator，或省略以查看 default。每个 Pack 只列最新版本（包括预发布）；要安装列出的预发布版，显式传 `name@version`。`registry list` 仍是列来源，`pack list` 仍是列本机安装。

用同一个 Store 管理多个来源，不必来回切换 default。例如先登记团队 Registry，再安装一次：

```sh
lore registry add team ssh://git@git.example.com/platform/team-packs.git
lore pack install team-guidelines --registry team
lore registry set-default official
lore pack update team-guidelines             # 仍从原团队 Registry 更新
lore pack list --details                     # 离线看已记住的来源
```

远端安装记住当次使用的 Registry 地址和传输方式；即使删除当时的远端 alias 仍可更新。本地 Git Registry 的路径只留在用户 catalog，Store 记 alias；重新登记到另一个本地 Git 目录后可以继续。若 alias 已删除或改成远端类型，报告这个 Pack 的来源不可用，不跟随同名远端。用户可恢复该本地 alias，或用 `lore pack update <name> --registry <source>` 明确换源。即使两处内容相同也能完成这次纠正，不虚报内容升级；无需先删包。

本地有两种用法。`lore registry add local-team --path ./team-registry` 登记的是有 release 的 **Git Registry**；用 `lore pack install team-pack --registry local-team` 安装后，批次能查版本。`lore pack install --path ./draft-pack` 复制的则是 **Pack 目录快照**，不订阅工作目录；批次跳过，点名更新时提示用 `--path`。旧安装没留下类别，不猜它是不是快照，用户仍可用原命令更新。

一次性远端 URL 不需要先登记 alias，也不改变 default。用户 catalog 损坏时，仍可直接用受支持的远端 URL 或从目录更新；真正需要 default/alias 的项才报告 catalog 错误。

```text
Updated agentic-coding  0.2.0 -> 0.3.0  [official (default)]
Failed  team-guidelines — team Registry is unavailable; kept 1.1.0
Skipped draft-pack — directory snapshot; use lore pack update --path <directory>
```

单项失败不撤销已成功的 Pack，也不拦住后续可独立执行的项。只有 Store 本身无法继续写时才停止，并说明哪些没做。不要求为批次停服务、重建索引或改 Store 目录。

若 CLI 已不能识别某个保存的入口，`pack list --details` 显示 `unavailable`，不会打印可能含凭据的原地址。即使这样，仍能读取该 Pack 和同库其他内容。只需在下次更新这一个 Pack 时用 `--registry` 或 `--path` 指定可用入口，不需要手工改清单或全库恢复。

## 脚本：原单项结果不换形状

`lore pack update <name> --json`、`lore pack update <name>@<version> --json` 和 `lore pack update --path <directory> --json` 保留单 Pack `data`，例如脚本仍可直接访问 `data.pack.version`。无参数或多名称更新，以及 `outdated`，才使用逐项报告。例如多名称更新的 `data`：

```json
{
  "items": [
    {
      "name": "agentic-coding",
      "status": "updated",
      "previousVersion": "0.2.0",
      "version": "0.3.0",
      "source": "official (default)"
    },
    {
      "name": "team-guidelines",
      "status": "failed",
      "previousVersion": "1.1.0",
      "source": "team",
      "error": {
        "code": "registry.unavailable",
        "message": "The Registry is unavailable."
      }
    }
  ]
}
```

报告包含失败或未尝试项时退出 `1`；调用错误或开始前无法读取 Store 时沿用 `ok:false` 和退出 `2`。有可用更新不是检查失败。旧单 Pack 命令的退出规则不变。

## 公开目录：新安装用原名，老安装自己决定何时切换

新 Store 安装 `tools`，`pack list tools` 和 `get` 返回的资源根以 `packs/tools/current` 结尾；安装名为 `p-tools` 的另一个 Pack，则返回 `packs/p-tools/current`。字面上的 `p-` 没有特殊含义。`con` 这样的设备名不能作为新 Pack 名，作者在校验 Pack 时就能发现；`con-tools` 不受影响。

老 Store 在过渡 alpha 继续用原来整套目录。更新、新增 Pack、运行 `outdated` 或 `get` 都不是用户同意搬目录，不会触发搬迁。想切换时，在不再用旧 CLI 操作该 Store 的时段运行：

```sh
lore pack migrate                         # 默认 Store，无需网络
lore pack list tools                      # 重新取得 tools 的 packRoot
lore --store-root ./scratch pack migrate  # 只迁移指定 Store
```

例如有两个 Pack 的旧 Store 迁移成功时，JSON 的 `data` 为 `{"layoutVersion":2,"migrated":2}`；在已转换的 Store 再运行，`migrated` 为 `0`。不必逐包重装或重建索引；Pack 内容、已保存的来源和查询结果都保留。**不要沿用迁移前收藏的绝对路径**：旧 `tools` 的路径恰好可能成为新 `p-tools` 的路径。重新运行 `pack list <name>` 或 `get` 拿资源根，不靠拼名字或残留链接找文件。

| 遇到什么 | 用户得到什么、怎么继续 |
|---|---|
| 指定的路径不存在或不是 Pack Store | 报错并指出所选路径，不创建目录或数据库。用 `--store-root` 指向已有 Store 后重试。 |
| 老 Store 同时装了 `tools` 和 `p-tools` | 工具按各自的安装记录搬迁，不让用户手工排序或暂时卸载其中一个。迁移后各自的 `current` 仍指向各自的资源。 |
| 原来就装有 `con`，或目标位置放着程序不拥有的对象 | 迁移说明具体 Pack 或占位路径，不覆盖对象、不擅改 Pack 身份。旧布局仍可使用。准备迁移时，可先从旧 `packRoot` 保存需要的资源，再用 `lore pack remove con` 移除旧项；要继续使用该 Pack，可安装作者提供的合法名版本。占位则由用户移走后重跑。其他正常 Pack 的更新不以解决此问题为前提。 |
| 迁移中断 | 使用同一过渡 alpha 重跑 `lore pack migrate`，工具依据上次提交恢复，不要求手工改 SQLite、删除 Store 或重下 Pack。正在使用 Store 的进程不能取得一致状态时，沿用已有忙碌/恢复提示。 |
| 直接从旧 alpha 升到 beta | beta 不改写无法读取的旧格式。用最后提供 `pack migrate` 的过渡 alpha 对同一 `--store-root` 完成一次转换，再用 beta。迁移后的 Store 不支持用只懂旧布局的 CLI 写入。 |
