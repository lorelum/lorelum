## ADDED Requirements

### Requirement: Dsh plugin identity and installation
dsh 侧 SHALL 只暴露一个 Lorelum 插件产物，source root 为 `plugins/dsh/lorelum/`，产品与 Skill 名称为 `lorelum`，Cordis 插件条目 id 为 `lorelum`。该产物 SHALL 是 dsh 原生插件包：`package.json` 声明 `type: "module"`、`dsh.bundle.patch` 指向包内 patch 文件、`engines.dsh` 声明受验收的 dsh 版本范围；插件入口 MUST 不需要安装期构建步骤，也 MUST NOT 声明运行时依赖，使 Git 子目录安装无需 dsh 的 build 授权。dsh 没有仓库级 marketplace registration，仓库 MUST NOT 为 dsh 新增 marketplace 文件，也 MUST NOT 在其他宿主的 registration 中引用 dsh 产物。

公开安装 SHALL 使用 dsh 原生插件管理：桌面版 Plugins 页面或 `dsh plugin --profile <name> add`，spec 为 `github:lorelum/lorelum#main&path:/plugins/dsh/lorelum`；本地 checkout 验收 SHALL 使用该目录的绝对路径。插件版本 SHALL 由 `plugins/dsh/lorelum/package.json` 的 `version` 独立管理，并在 release 版本工具中注册为独立 artifact。Lorelum MUST NOT 为本 change 发布 npm 包。

#### Scenario: Desktop user installs from the Git subdirectory
- **WHEN** 用户在 dsh 桌面版 Plugins 页面输入上述 Git spec 并确认安装
- **THEN** dsh SHALL 将 `lorelum` 安装到 `desktop` profile，新会话加载 `lorelum` 插件条目与 Skill

#### Scenario: Profiles are installed independently
- **WHEN** 用户只在 `desktop` profile 安装插件后运行 `dsh headless`
- **THEN** headless profile MUST NOT 加载该插件；用户在该 profile 另行安装后才生效

#### Scenario: Local checkout acceptance
- **WHEN** 维护者用 `plugins/dsh/lorelum` 的绝对路径执行 `dsh plugin --profile headless add`
- **THEN** dsh SHALL 安装同一产物，行为与 Git spec 安装一致

### Requirement: Dsh installation ownership
dsh 插件 SHALL 依赖用户独立安装的 `lore` CLI，MUST NOT 安装、升级或卸载 CLI、Pack、模型或 Backend 状态，MUST NOT 修改 dsh profile 配置、权限、沙箱、审批或账户设置。安装、更新与移除 SHALL 只使用 dsh 原生插件管理；移除插件后已安装 CLI、Pack 与 Backend 数据 MUST 保留。`agent.subagentPackCatalog` MUST 默认 false，由 CLI 读取，安装器 MUST NOT 修改用户 Lorelum 配置。

#### Scenario: Removing the dsh plugin preserves knowledge
- **WHEN** 用户通过 dsh Plugins 页面或 `dsh plugin --profile <name> remove lorelum` 移除插件
- **THEN** 该 profile 的新会话 MUST 不再加载 Lorelum 插件，CLI、Pack 与 Backend 数据 MUST 保持可用
