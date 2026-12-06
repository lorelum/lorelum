# 本机日志与排障

Lorelum 的本机日志用于复盘 CLI、Backend、Hook 与 native runtime 的一次调用链。它不是 telemetry、上传通道、HTTP logs API 或自动 Issue 创建器；日志只留在用户设备，是否把任何内容带出设备由用户在 feedback 或公开提交前另行决定。

## 开发者接入

所有包从 `@lorelum/log` 导入。不要新增全局事件 union、字段注册表或单字段预算；message 是稳定、可搜索的字符串，context 是本机 JSON 调试上下文。

```ts
import { createLogger } from "@lorelum/log";

const log = createLogger({ source: "backend.query", sinks: [sink] }).with({ traceId });

log.debug("query.requested", { query, mode });
log.info("query.completed", { durationMs, resultCount, operationId });
log.error("query.failed", { route: "query", status: 503 }, error);
```

`traceId` 串起一次用户可理解的调用；`requestId`、`operationId`、`preparationId`、`nativeRunId` 是链路中的原子节点。它们是可选 context，不是记录日志的前置条件。没有 trace 的 daemon startup、cleanup 或开发调试也应正常记录。

logger 会自动排除明确的 credential key 和 Bearer-like 值：Authorization、Cookie、token、private key、probe credential 等不能由 logger 自动写入。不要扫描环境、config、完整 HTTP header/body 或仓库来补日志。除此之外，调用方明确写入的 query、Practice、路径、模型路径、native 输出或 Error 会作为本机调试内容保留；不要把“本机记录”误称为“已适合公开”。

日志入口创建并限制 `LogRecord`；受控 sink 的 `write` 与 `serializeLogRecord` 消费规范记录，不再重新脱敏、规范化或做完整 schema 检查。直接向 sink 写事件的调用者先使用 `createLogRecord(input)`；普通业务优先使用上面的 logger。保留入口的 transport byte bound 与 sink 的私有路径、编码、I/O 责任，不为减少编码增加持久标记或另一套事件类型。

普通 CLI 业务命令保留一条 `cli.command.completed` 生命周期摘要（`--help`/`--version` 默认不落盘，`--debug` 时记录）；失败的 error/stack 作为独立 `command.failed` 证据，不用完成摘要取代。Hook 先读 stdin 解析真实 `event` 与 `sessionId`：默认 `info` 级别下高频无操作事件（返回 `{}`）不落盘，仅在产生实际动作、发生降级或开启 `--debug` / `logging.level: debug` 时记录 `hook.completed` / `hook.degraded`。`serializeError` 会沿 `.cause` 链有界序列化根因，Backend `PrivateJsonlSink` 也会对超大单条记录做有界截断；因此 Engine、Backend、CLI 在跨层转译错误（含 `CliError`、`invalidInvocationError`、`BackendError`、`StoreRecoveryRequiredError` 等）时必须传递 `{ cause }`，不得吞掉底层异常，对非致命降级（如批量更新单项失败、项目 Pack 加载跳过、Hook 配置回退）及子进程（如 omp extension subprocess）失败也应保留根因或有界 stderr 以便排查，同时保持面向用户的 `error.message` 简短安全。`collectTraceLogs` 单次扫描受管文件，分别保存 direct 与全局 relation 有界窗口，沿匿名原子关系收集 shared lifecycle；不得先截断全局窗口再寻找 direct，或穿越另一 trace 的 context。

## 文件、等级与查看

用户级根目录是 `~/.lorelum/logs/`：

- 绑定会话的 Hook 与 CLI：`sessions/<host>/<sessionId>.jsonl`（同一场对话的 Hook 与 CLI 命令按时间顺序聚在同一个文件里，方便端到端排查）
- 未绑定会话的独立 CLI：`cli/<date>.jsonl`
- 无法解析会话 ID 的异常 Hook：`hooks/<host>/<date>.jsonl`
- Backend：`backend/current.jsonl` 和有限轮转文件

单条 JSONL 记录以 `O_APPEND` 原子追加到对应会话文件或按天文件，避免单次调用产生大量碎文件冲刷保留上限；Backend 是长驻进程，使用轮转文件。自动创建的文件应为当前用户私有。普通写入、rotation、flush 或 cleanup I/O 故障只禁用对应 sink，不能改变已经完成的 query/index/model/Hook 结果；不安全的目标路径仍必须失败，不能写到未知位置。

用户和开发者不要直接依赖 JSONL 行结构。使用 CLI：

```sh
lore logs --trace-id <traceId> --limit 100
lore logs --source hook.codex --level debug
lore logs prune
```

读取不会启动 Backend/model、下载、query 或修改 Store。遇到损坏、轮转或缺失文件时，它会返回部分记录以及 `missingEvidence`，不会把其他 trace 的内容当成匹配结果。`lore logs prune` 只清理 Lorelum 管理且已超过保留范围的日志文件。用户从普通 text failure 的 `diagnostics.traceId` 开始排查时，应按[站点故障排查说明](../../apps/site/content/docs/troubleshooting.mdx)操作；本文不重复用户侧步骤。

## Debug 模式与 Hook

默认持久等级是 `info`。发行版有两种开启详细记录的方式：

```sh
lore --debug query "why did this fail?"
```

或在 `~/.lorelum/config.yaml` 中设置：

```yaml
logging:
  level: debug
```

前者只作用于这一次调用；当它进入 Backend 时，detail 也只会传给同一条 authenticated request 及其关联 request、operation、preparation 和 native lifecycle，不会改写 daemon 的全局等级或影响并发调用。后者适合由宿主自动执行的 Hook 和长期复现。`--debug` 不跳过持久 logging 配置的解析；它只把本次 CLI/Hook invocation 的 effective level 提升到 `debug`。既有 `--log-level` 仍然只控制普通 stderr 日志呈现，不能替代这两个收集开关。Hook 在 debug 下可以记录 payload handling、解析、Catalog 渲染和 degraded 原因，但 stdout 必须仍是原宿主 ABI；畸形的非结构化 payload 只记录大小，不原样落盘。

### Logging 配置回退

CLI/Hook runtime 总是解析 `logging` section。缺少该 section 或使用 `logging: {}` 都是正常默认路径；结构或 level 无效时，resolver 返回 `info` fallback 与可选的单次 `--debug` effective level。已知配置失败保留安全的 typed fact；未知读取失败只说明 logging settings 无法应用，不从异常中推断 YAML、字段或位置。runtime 写入普通 `logging.level-fallback` warning，并在 flush 时输出一条有界 stderr 提示。`--log-level error` 不会隐藏该提示，JSON stdout 和现有 error envelope 不变。

CLI catch 只在终止错误携带与 logging fallback 相同的文件文档事实时抑制重复 stderr 提示；setting failure、无关业务错误或未知失败仍分别呈现。这个去重只属于本次 `run()`，不持久化；本机 warning 不会因此删除。sink 不可用仍由既有 sink-failure 提示表达，不得声称 fallback 记录已保存。站点[配置指南](../../apps/site/content/docs/configuration.mdx)描述用户可见行为。

Backend daemon 使用同一 logging resolver；其 startup warning 标记 `source=backend` 并关联当前 `instanceId`，没有启动 CLI/Hook 的 trace。detached 子进程不转发 stderr，所以不承诺 daemon 的 fallback 有现场提示或能通过 `lore logs --trace-id` 找到；按 Backend source 读取实际留存记录。不要把 `logging.level-fallback` 当作 debug evidence，或改写既有 `missingEvidence`、`debug-records-not-found` 词义。

## Feedback 的日志选择

`lore feedback draft --trace-id ...` 默认保留同 trace 的完整 `error`、`warn`、`info` 调用链，以及由 correlation IDs 安全关联的匿名 lifecycle records。它保留普通 query、Practice、结果、路径、原生输出、自由 context、原始 correlation IDs 与已序列化的 Error stack；只有明确 credential 会在日志写入时自动排除。diagnostic facts 仍保留为摘要，不取代完整记录。

```sh
lore feedback draft --trace-id <traceId> --kind bug --include-logs debug
```

`--include-logs info` 与默认选择等价；debug 模式只读取**已经记录**的同 trace 日志，无法补回过去没有开启的 debug，且会在没有任何 debug record 时返回 `debug-records-not-found`。本机 artifact 不因普通 query、结果或路径而要求确认；但上传、创建/更新 Issue 等外发动作必须取得用户明确授权。只有 evidence 实际含 credential 或可识别敏感材料时，才建议审阅、删减或改走私发/工单。若没有足够证据，应建议用 `--debug` 或 `logging.level: debug` 重新复现，而不是猜测日志内容。

## 发行版 stack

`build:cli`、`build:cli-only`、release staging 和 release archive 都显式使用 inline source map，并禁用 minify。这样发行版遇到未处理异常、或 logger 序列化 Error stack 时，位置仍应还原到原始 TypeScript 文件、行和列，而不是 `$bunfs` 或中间 bundle。`scripts/release/compile-cli.test.ts` 会实际运行两种 binary 编译路径（包括 Windows-compatible Bun CLI compiler），以受控异常验证这一合同；以后即使有人提议开启 minify，也必须先保持该验证通过。
