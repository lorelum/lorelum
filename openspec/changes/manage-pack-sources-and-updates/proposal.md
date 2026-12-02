## Why

用户要知道哪些已安装 Pack 有新版，并一次更新选中的几个或全部，不应逐个回忆安装命令和来源。另一个问题是公开的 `packRoot` 使用了为绕开特殊名称而造的 `p-` 前缀；名称是否合法应由 Pack 名称规则决定，不应让每个正常名称、每个资源路径都为此改写。

## What Changes

- `lore registry packs [source]` 浏览选定 Registry 中**所有** Pack，不限已安装项。每个只列最高 SemVer（含预发布）；不物化 release、不访问 Store。
- 新增 `pack outdated [names...]`、无参数/多目标的 `pack update` 和自选的 `pack update -i`。批次按 Pack 单独提交，某个私有源不可用不拦住其他来源；原有单项及 `--path` 的 JSON 形状不变。
- 安装和更新记住可复用的 Registry 入口，或标为手动更新的目录快照。旧安装没记来源不是错误：显式 `--registry` 优先，否则沿用当前 default，未设则走 official。已知来源失败不偷偷换源。显式更新可纠正入口，即便新源提供的是同一份内容。
- **BREAKING（名称与公开路径）**：新布局为 `packs/<pack-name>/current`；新 Pack 在名称入口就排除不可跨平台使用的设备名，而不是一概加前缀。`p-tools` 仍是合法原名。`current` 的资源读取语义不变。
- 迁移与更新分开：过渡 alpha 新建 Store 用新布局，老 Store 可原地继续读、检查和更新。`lore pack migrate` 才切换已有 Store；beta 只支持新布局，跳版用户仍可用最后一个过渡 alpha 离线迁移。不会从当前 default 倒推历史来源。

## Capabilities

### New Capabilities

- `pack-source-tracking`：随正常安装和更新记住可复用的来源；无记录时沿用既有 default。

### Modified Capabilities

- `pack-management`：选源、更新检查、批量与交互、名称准入、Store 布局切换及公开 `packRoot`。`get` 和宿主继续消费 Engine 返回的当前资源根，不改变 `practice-read` 的内容、快照和恢复要求。
- `user-registry-sources`：default 对未记录来源的安装仍有效；不改变 catalog 格式和 alias 管理方式。
- `local-pack-directory-source`：记录目录快照类别以便批量更新跳过，不保存目录路径。

## Impact

涉及 Format 的 Pack 名称、Engine 的安装清单/目录/SQLite active 行与恢复、CLI 命令和公开资源路径的消费者。实施时同步双语 Pack 指南、CLI 契约以及 ADR 0007/0016 的受影响决策。先从[产品流程](product.md)看旧用户如何直接更新、何时需要迁移；[设计](design.md)说明提交与中断恢复，[任务](tasks.md)分开列出过渡版交付和 beta 删除项。

## Non-goals

不改变发布流程，不引入跨 Registry 搜索、跟踪本地工作目录、后台更新、批次级事务、永久旧路径别名，或为来源建立另一套账号/凭据系统。Registry 仍是 Lorelum 的描述文件和 Git release，不扩展成 npm 客户端。
