# CLI 文档

Lorelum CLI 的普通命令默认在 stdout 输出可读 text。`lore pack list`、`query`、`get` 的默认 text 是按当前决策用途精简后的视图，不保证逐字段呈现公开 `data`；这三个命令可用 `--verbose` 查看完整 data 的 text。传入 `--json` 时，stdout 输出完整 JSON envelope；成功包含 `command`、`ok: true` 和完整 `data`，失败包含 `command`、`ok: false` 和 `error: { code, message, resource? }`。`--json` 的内容不受 `--verbose` 影响。默认 text 失败写 stderr，并在同一结构化响应中显示 `diagnostics.traceId`；诊断和模型下载进度也写 stderr。[宿主 Hook 与 omp extension bridge](hook.md) 是集成 ABI 例外：它们分别输出宿主 Hook envelope 或 extension bridge 响应，不参与普通 format 协商。compatibility recovery policy 已移除；独立的 resource 资源故障详情与 diagnostics 仍保留。

普通命令正常成功退出码为 `0`，可见命令错误为 `2`。机器调用方必须传 `--json` 并按稳定的 `error.code` 处理结果，不解析 message 或 text；`error.message` 面向人解释原因及修正方向，text 与 JSON 使用同一消息。默认 `--help`（根、命令组与单命令）直接从 `CommandDefinition` 投影紧凑的可执行 shell 语法与选项，不构造完整 capability 协议树；`lore describe [command-id] --json` 与 root/leaf `--help --json` 保留完整机器发现和 `resultSchema`（分组无机器合同，`lore <group> --help --json` 返回 `usage.invalid`）；宿主 Hook ABI 使用各自的专门文档定义的输出。面向用户的完整命令速查由 `bun run cli-reference:generate` 自动同步到 [站点全部命令与参数速查](../../apps/site/content/docs/reference/commands.zh.mdx)。

命令按职责分组：

- [Backend 控制](backend.md)：启动、状态、停止本地 backend。
- [Model 生命周期](model.md)：准备、加载、状态、卸载 embedding 模型。
- [Semantic index](index.md)：查看、构建或替换当前 query context 的 semantic artifact。
- [Query](query.md)：默认使用本地 semantic query；`--mode keyword` 保留离线 keyword query。
- `lore logs` / `lore logs prune`：按 source、level 或 `traceId` 查看受管理的本机日志，或显式清理过期日志；不会启动 Backend/model 或扫描任意目录。
- `lore feedback draft`：从一个 `traceId` 或高级 input 生成仅保存在本机的反馈草稿；默认包含已留存的同 trace `error`、`warn`、`info` 调用链，`--include-logs debug` 才追加此前记录的 debug。任何外发仍须用户单独确认；只有 credential 或其他实际敏感材料需要额外审阅。
- `lore cache status` / `lore cache prune`：查看或显式清理用户级、可重建的 query cache；不会扫描或修改项目源文件。
- [Get](get.md)：读取一个已安装 Practice。
- `lore hint <list|clear|drop|pin|unpin>`：查看或整理单个宿主会话的已读 Practice 活跃工作集（默认读取宿主注入的 `LORELUM_HOST_KEY`/`LORELUM_HOST_SESSION_ID`，外部终端需成对传 `--host` 与 `--session`）。状态独立写入会话目录的 `hint-state.json`（行水位与最多 3 条置顶），不修改只追加的 `practice-reads.jsonl`，也不启动 Backend；缺少作用域返回 `hint.session-required`，置顶未读条目返回 `hint.not-found`，超出置顶上限返回 `hint.pin-limit`，写入失败返回 `hint.write-failed`。
- `lore reminder dismiss <编号>`：在提供明确提醒作用域的 Agent 命令工具中撤销一条待查项。成功返回 `{id, state: "dismissed"}`，不检索、不启动 Backend、不改计划；缺少有效作用域或编号不可操作时返回 `reminder.inactive`，本地写入失败返回 `reminder.write-failed`。
- [Pack catalog](list.md)：列出已安装 Pack 或其 Practice 目录。
- [Pack 生命周期与 Registry](packs.md)：区分 Registry 可安装列表、已安装项的版本检查、单包及批量更新、过渡 alpha 的显式 Store 布局转换。检查或批量更新的逐项报告有失败时保留 `data.items` 并退出 `1`。
- [宿主 Hooks 与 omp extension bridge](hook.md)：提供受限的 Installed Pack Catalog、shell 会话身份和宿主支持的已读候选提示；区分原生 Hook envelope 与 omp 的进程内 extension 协议。

使用 `lore --version` 查询 CLI 版本；`--help`、`--json`、`--debug` 和 `--log-level` 是全局选项。`--debug` 仅提升本次调用的持久本机日志到 debug；当调用进入 Backend 时，它只传给同一条 authenticated request 及关联 lifecycle，不改变 daemon 全局配置或其他调用的收集等级。`--log-level` 只控制 stderr 呈现。持续 debug 可在 `~/.lorelum/config.yaml` 设置 `logging.level: debug`。需要 Store 的命令支持 `--store-root <path>`；backend/model 命令不读取或修改 LocalStore，传入该选项不会改变它们的模型来源。`query`、`index` 与 cache 命令支持 `--cache-root <path>`，它只选择本次调用的用户级派生数据位置；未指定时默认使用 `~/.lorelum/cache`。

## Protocol versions

普通 CLI envelope 当前为 version 2，Backend 内部协议为 version 5。普通命令验证实例身份并检查协议兼容性。握手与 build 归属见 [Backend 控制 API](../api/backend.md#identity)。

## Output formats

默认 text 是给人和 Agent 阅读的视图，不是可解析的协议。`pack list`、`query`、`get` 会隐藏当前决策不需要的字段；对这些命令传 `--verbose` 可在 text 中完整展开原有 data。传 `--json` 始终返回完整 envelope 和 data，且优先于 `--verbose`。其他命令按各自文档呈现 text；Help 和 version 可以采用更适合终端浏览的布局。

Agent 与 Skill 在普通检索中直接阅读默认 text，不要把 text 排版当作机器协议。人工需要核对完整字段时，对 `pack list`、`query` 或 `get` 使用 `--verbose`；脚本、CI 或其他程序调用方使用 `--json`，以读取完整 `data`、`error.code`、`sources[].packRoot`、coverage 或 operation ID：

```sh
lore query "verify the release" --json
lore get agentic-coding.testing.verify-before-publish --json
lore pack list --details --json
```

## 版本更新结果

带有效 `LORELUM_HOST_KEY` / `LORELUM_HOST_SESSION_ID` 的成功 semantic `query`、`get`、`list`、`pack.list` 调用可调度异步更新检查；`query --mode keyword` 保持离线，不参与 sidecar。text 响应在完整检索内容之后可附一次固定 Lorelum 提醒，要求 Agent 在任务完成后转告用户；该段不属于命令 `data`。JSON 仍严格遵循下面的原 envelope，不新增通知字段、不追加第二段输出，也不消费提醒记录。未绑定会话、Help/version/discovery、失败及管理命令不参与此入口。状态和冷却的内部所有权见[配置实现说明](../configuration/README.md#自动更新状态)；用户交互见[安装指南](../../apps/site/content/docs/installation.zh.mdx#agent-会话中的自动更新提示)。

`lore update [--channel stable|prerelease] [--apply] --json` 使用普通 CLI envelope，`command` 为 `update`。成功时的 `data` 包含 `currentVersion`、`channel`、`latestVersion`、`status`、`canApply` 和 `releaseNotesUrl`；没有匹配发行版时后两个版本/页面字段为 `null`。`status` 为 `available`、`current`、`ahead`、`no-release` 或 `updated`。只有 `--apply` 安装完成且从新的默认命令入口核对版本成功，才出现 `installedVersion`。

`currentVersion` 和 envelope 的 `toolVersion` 都描述发起命令的 CLI 进程；自更新成功时它们仍是旧版本。判断新安装版本应看 `data.installedVersion`，或另起一次 `lore --version`。`canApply` 表示当前入口是否由默认位置的官方 installer 管理。`--apply` 的安装进度写入 stderr，stdout 只输出一条最终 JSON envelope。

更新命令的错误码包括 `update.unavailable`、`update.unsupported-platform`、`update.apply-unsupported`、`update.apply-failed` 和 `update.verification-failed`。调用方应按 `error.code` 分支，不得将查询失败当作“已是最新版”，或把安装后核对失败当作更新成功。面向用户的路径和恢复步骤见[安装指南](../../apps/site/content/docs/installation.zh.mdx)。

## JSON envelope

示例：

```json
{
  "protocolVersion": 2,
  "toolVersion": "…",
  "command": "model.status",
  "diagnostics": {
    "traceId": "f47ac10b-58cc-4372-a567-0e02b2c3d479"
  },
  "ok": true,
  "data": {
    "state": "unloaded",
    "encodingId": "…",
    "device": "cpu",
    "dimensions": 384,
    "threads": 4
  }
}
```

普通命令失败只有一条面向人的 `error.message`，可纠正的错误会说明已知的选项或配置项及修正方向；已声明的枚举选项会指出参数及允许值，不回显被拒绝的原始输入。text 模式在 stderr 的 `error` 区块展示同一消息。未知异常使用安全通用文案，不暴露原始异常或敏感值。`protocolVersion` 保持 `2`；面向用户的示例见[站点 JSON envelope 说明](../../apps/site/content/docs/cli.mdx)。

`model load` 的 stdout 在任务最终完成前保持沉默；stderr 使用 `model: resolving`、`model: downloading 50% (attempt 1)`、`model: verifying` 和 `model: starting` 这样的文案，只输出发生变化的阶段、百分比或 attempt。被取消、下载失败或 native 启动失败在默认格式以 text error 返回，在 `--json` 格式以最终 failure envelope 返回；两者都不把 202 接受状态当作命令成功。

每个 `--json` CLI envelope 的 `diagnostics.traceId` 是该次调用的本机排障关联 ID；普通 text failure 也会在 stderr 中显示同一个 ID。它可用于 `lore logs --trace-id <traceId>` 或后续生成本地 feedback 草稿；它不是鉴权 token，也不会出现在宿主 Hook envelope 或 omp extension bridge 响应中。`--debug` 不改变 stdout 单行 JSON、progress 输出、已接受后台 operation 或退出码；`--log-level` 仍只控制 stderr。面向用户的排查顺序见[站点故障排查说明](../../apps/site/content/docs/troubleshooting.mdx)。
