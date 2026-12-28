# 配置实现说明

此页面向维护者，说明全局配置包、初始化和 runtime 目录的实现边界。用户应在[配置指南](https://lorelum.com/zh/docs/configuration)查看可编辑字段、环境变量和恢复步骤；不要在本目录复制这些用户说明。

Lorelum 使用共享的 `~/.lorelum/config.yaml`。每个模块只读取自己负责的顶层 section；backend/embedding 在启动控制端只读取一次并把结果作为不可变快照传入 daemon，这两部分修改后需要重启 Backend。CLI 消费的 `query` 设置不是 daemon 快照，每次相关命令重新读取。

Agent 共用的 `agent` section 由 CLI 在宿主 Hook 或 extension bridge 调用时读取，不需要重启 Backend。各消费方独立校验自己负责的字段：`shellSessionInjection` 用于支持 shell 会话身份关联的 adapter，`subagentPackCatalog` 由 omp 与 Antigravity（`agy`）集成读取，其他宿主不受后者影响。CLI 不修改现有用户文件，集成边界见 [Host Hooks 与 omp extension bridge](../cli/hook.md)，配置用法见[用户配置指南](https://lorelum.com/zh/docs/configuration)。

`validate` section 由 `@lorelum/config` 的 `loadValidateSettings()` 独立读取（当前含可选布尔项 `validate.warnBroadTriggerPaths`，默认 `true`），项目级 `.lorelum/config.yaml` 支持同名字段并按 ProjectContext 父到子叠层覆盖且优先于用户级配置；仅在 `lore validate` 调用时生效，用户级配置非法时映射为 `validate.config-invalid`。

`triggers` section 仅存在于用户级 `~/.lorelum/config.yaml`，由 `@lorelum/config` 的 `loadTriggerSettings()` 独立读取（默认全 `off`），项目级 `.lorelum/config.yaml` 禁止声明该字段。策略求值由 `@lorelum/engine` 的 `evaluateDeterministicTriggers()` 纯离线执行（不启动 Backend），项目 `.lorelum/` 层在 ProjectContext 合并前通过 `trustedProjects` 与 Git worktree 三重归属验证过滤；真实送达审计写入 `~/.lorelum/sessions/<hostKey>/<sessionId>/auto-triggers.jsonl`（权限 `0600`，写路径使用会话短锁 `auto-triggers.lock`，不触碰 `practice-reads.jsonl`），并由 `lore hint clear` 追加 `reset` 分界线。`lore trigger explain` 强制 `recordAudit: false`，非法配置经 `ConfigFailure` 脱敏后映射为 `trigger.config-invalid`。

Registry source catalog 是 CLI 的另一条用户级状态边界：`~/.lorelum/registries.yaml` 由
`@lorelum/config` 的 Registry catalog store 所有，供 `lore registry` 与 Pack install/update
选择 named/default Registry。它不是 `config.yaml` 的 section，也不是 project `.lorelum/config.yaml`
或 LocalStore 数据；`--store-root` 不会改变它。catalog 只保存已校验的 remote Git locator 或
canonical local-Git worktree root，不保存 credentials。local worktree path 属于私有配置，CLI
的公开 result 不回显它。

Backend 配置优先级是：默认值 → YAML section → 允许的环境变量 → 内部测试注入。backend/embedding 的无效 section、未知字段、超出范围或违反大小限制会返回 `backend.config-invalid`，不会静默回退。Agent Hook 的无效配置仍由消费它的 Hook 边界按原有 no-op/continue 语义处理；这与 logging 的解析和回退相互独立。logging section 或 level 无效时，CLI/Hook 的日志等级 resolver 明确回退到 `info`（单次 `--debug` 的 effective level 仍为 `debug`），不改变业务结果；实现和日志所有权见[本机日志与排障](../development/diagnostic-logging.md)。

- [Embedding 配置实现](embedding.md)：模型路径、缓存、下载和 CPU 参数的运行时边界。

## Query 方法与前台预算

`query` 的检索方法、默认文本视图档位、等待和 partial coverage 策略属于用户级 `query` section：

```yaml
query:
  retrievalMethod: multi-view-vector
  textView: summary
  maxWaitMs: 3000
  minCoveragePercent: 0
```

`textView` 只接受 `summary`（默认，每条 ready 命中仅输出 `practiceId`、`appliesWhen` 及非默认 `severity`）、`id-only`（仅输出 `practiceId` 及非默认 `severity`）和 `full`（完整数据文本，等价于 `--verbose`）。`query.textView` 通过单次调用的共享配置快照读取，作用于默认 semantic query 与 `--mode keyword`，无需重启 Backend；semantic 路径通过 `loadQuerySettings()` 校验 `maxWaitMs`、`minCoveragePercent` 与 `textView`，离线 `--mode keyword` 路径通过 `loadQueryTextSettings()` 仅校验 `textView`（忽略未使用的 semantic 专属字段 `maxWaitMs`、`minCoveragePercent` 与 `retrievalMethod`）。非法值在连接 Backend 或执行 keyword 查询前映射为 `query.config-invalid`（不静默回退，且命令行参数非法仍优先返回 `usage.invalid`）。单次 `--verbose` 始终覆盖 `textView`；`--json` 不受 `textView` 或 `--verbose` 影响。`maxWaitMs` 是 `0` 到 `120000` 的整数毫秒；Backend 接受 query 后，它只限制当前命令观察 model preparation 和 index progress 的时间，operation 会在后台继续。它不是本地 Backend 启动、连接或 RPC 的 deadline，因此 `0` 表示不额外等待 progress，仍会安全提交或加入 operation，并返回 ready、`preparing` 或 `indexing`。`minCoveragePercent` 是 `0` 到 `100` 的整数百分比；只要已验证 current progress 达到该值，query 就可以返回带 `coverage: "partial"` 和完成/总数的成功结果。`--max-wait-ms`、`--min-coverage-percent` 覆盖一次命令，`--require-complete` 等价于 `100`，且不能与后者同时使用。

`retrievalMethod` 只接受 `multi-view-vector`（默认）和 `single-vector`；`simple`、`multi-view` 等旧名称不是 alias。普通 semantic query、`index status/build/rebuild` 与安装后的 `indexSync` 每次调用都读取该值。普通查询按方法选择请求排序：多视图用 `rrf60`，单向量用 `vector`。显式 `--mode multi-view-vector` 或 `--mode single-vector` 只为本次查询选择纯向量排序，跳过被覆盖的方法校验。等待和 coverage 仍由原 loader 校验。`ranking` 属于请求，不是 YAML 设置，也不参与向量 Profile 身份。`index operation <id>` 仍观察已接受 operation 的原目标。非法方法配置在消费边界映射为 `query.config-invalid`；Pack canonical commit 已成功时，同步失败只进入 `indexSync.failed`。离线 keyword 路径不消费或校验 semantic 方法值。

Backend HTTP 调用方可显式选择请求方法；省略时使用 `multi-view-vector`，不会读取 CLI YAML。具体 wire 位置见 [Query API](../api/query.md) 和 [index adapter](../api/backend.md#semantic-index)。方法名称与默认值的纯 catalog 由 `@lorelum/engine/vector-methods` 提供；配置 loader 不应为校验字符串加载 Engine persistence 或运行时实现。默认值不参与方法/Profile 身份：已有 single artifact 保留但不能当作 multi ready，首次使用默认方法可能需要独立构建；已有兼容 multi artifact 不会仅因默认值切换而重建。

配置文件和模型缓存独立于 LocalStore；`--store-root` 不改变它们。

## 首次运行与目录

无需预先创建配置。第一次显式执行 `lore backend start` 时，由 CLI 应用组装层调用全局初始化入口，初始化缺失的 `.lorelum/config.yaml`，写入可编辑的 backend/embedding 默认值，再启动服务。已有文件原样保留，包括注释、其他模块字段和用户权限；空文件继续使用默认值，损坏文件明确报错，不被覆盖。并发初始化不会互相覆盖。

全局根目录与 config.yaml 路径由独立的 `@lorelum/config` 包解析。backend 从根目录派生自己的运行目录和模型缓存：

```text
~/.lorelum/
├── config.yaml         # 共享用户配置，首次 start 创建
├── registries.yaml      # CLI-owned named/default Registry catalog（按需创建）
├── cache/               # 可删除、可重建的 query artifact 与共享向量
├── run/backend/        # 私有运行记录，由服务生命周期创建和清理
└── models/<sha256>/    # 模型缓存，首次使用时创建；停止服务后保留
```

配置文件创建为 0600，新目录为 0700。`help`、`describe`、`backend status/stop` 和 `model status` 不会为了读取默认值创建配置。基础包的根路径解析也供默认 LocalStore root 使用；显式 `--store-root` 仍只影响 Store。

Registry catalog 同样使用私有文件边界、严格 schema、bounded lock 和 atomic replacement。读取损坏
catalog 不等价于“没有 catalog”，因此 CLI 不会静默切回 `official`；CLI 将其映射为
`registry.catalog-invalid`。并发 mutation 在有限等待后以 `registry.catalog-busy` 失败，调用方可
重试。`registry list` 只读取 catalog，不为了展示 source 访问远端；用户操作与恢复见站点
[安装与管理 Pack](https://lorelum.com/zh/docs/packs)。

## 自动更新状态

CLI 的 `update/update-settings.ts` 独立读取用户级 `updates.autoCheck`，默认 true；无效配置或文档不可读只跳过自动 sidecar。关闭发生在更新状态 I/O 和 worker 调度之前；它不影响显式 `lore update`。用户设置与交互见[配置指南](https://lorelum.com/zh/docs/configuration#自动更新检查)。

`~/.lorelum/updates.json` 由 CLI update 模块所有，不属于 LocalStore、项目或 Backend，`--store-root` 不重定位它。检查状态按频道、平台和当前运行版本分区，成功间隔 1 小时，失败冷却 15 分钟；提醒记录按去除 build metadata 的当前版本／目标版本组合去重。新版本首次运行无需等待旧版本冷却，也不使用旧版本的缓存作为首次检查结果；不同版本进程不互相清空历史。

调度只在短事务领取额度后启动 stdio 隔离的 detached worker，普通进程不等待网络。worker 使用总 deadline 读取完整发行列表，只提交本次 reservation 的成功结果；它不领取提醒、不安装、不产生宿主输出。后续可投递入口才读取有效结果、准备固定文本并领取提醒记录。数据库繁忙、损坏、未知 schema 或不可写时跳过，不通过删库重建恢复空提醒历史。显式版本命令与自动状态完全分离，始终现查。原生 Hook 和 extension 的输出边界见 [Hook ABI](../cli/hook.md#自动版本提醒)。

## 派生 query cache

项目 `.lorelum/` 和 LocalStore 都是 canonical source；keyword artifact、semantic artifact、semantic progress 与共享 embedding vector 都只存在用户级 cache，默认位置为 `~/.lorelum/cache`。因此同一仓库开多个 worktree，或两个普通目录恰好解析出相同的 active Practice 语料时，可以复用同一个 artifact，而无需把 index 写进 Git 工作区或新增 `.gitignore`。

```text
~/.lorelum/cache/
├── semantic/v1/vector-cache.sqlite
└── query-artifacts/v1/
    ├── artifact-cache.sqlite
    └── artifacts/
        ├── keyword/<artifact-id>/active.sqlite
        └── semantic/<artifact-id>/{progress.sqlite,active.sqlite}
```

canonical corpus v2 只由排序后的 active `(practiceId, contentDigest)` 清单决定，与检索方法无关；semantic artifact ID 由版本化的 artifact namespace、本次方法文档投影对应的 Profile 和 corpus digest 生成，index 格式另行校验。Profile 仅包含 encoding 身份、维度、normalization 以及文档投影身份与版本（`documentProjectionId`、`documentProjectionVersion`），不含纯查询期拆句、打分或融合版本：文档投影不同的方法（如 `single-vector` 与 `multi-view-vector`）的 artifact 与 progress 互相隔离，共享同一文档投影的方法可复用同一 artifact；而 `vector-cache.sqlite` 按 `(encoding_id, dimensions, normalization, text_digest)` 纯文本寻址，在同一编码契约下跨方法与跨片段序号复用相同文本向量。身份不包含 Git、worktree、项目路径、branch、commit、mtime、Store path 或 source provenance。`projectRootId` 仅用于把同一目录、同一 Profile/cache scope 的连续编辑合并成最新 background target，不参与 artifact ID。

运行 `lore cache status` 可以查看 artifact、progress、共享 vector 和字节数；运行 `lore cache prune` 会显式清理未被 query/build 使用的派生数据。清理不改 `.lorelum`、Git metadata 或 LocalStore；下次 ProjectContext query 会从当前 canonical source 重建需要的部分。若某个 artifact 正在构建或被 partial query 读取，清理会跳过它而不是中断用户操作。

初始化文件不写机器绝对路径，包含固定版本的 Hugging Face 模型下载地址。未填写 URL 的已有配置也会使用默认来源；首次确实需要 embedding 的 semantic 操作会在缓存为空时自动开始下载并校验模型，不会长时间等待传输完成。安装目录仍需包含配套 native 资源。

## 包边界与直接读取

`@lorelum/config` 不依赖 backend、CLI 或 Engine。它处理全局路径、YAML 文档读取、幂等初始化以及
Registry catalog 的严格读写边界；catalog API 不访问 HTTP，也不需要 backend 正在运行。CLI、
LocalStore 和 backend 都可以直接依赖它，但只有 CLI 拥有 Registry source 选择和命令协议。

```ts
import { loadConfig, resolveLorelumPaths } from "@lorelum/config";

const paths = resolveLorelumPaths();
const document = await loadConfig();
// 消费方用自己的 schema 校验 document.cli / document.store 等已定义的 section。
```

上述包名导入用于已声明 workspace 依赖的模块。基础包不会新增尚未定义的 CLI/Store 设置。backend config loader 只读并解析 backend/embedding 字段，query loader 只读并解析 query 字段；即使某个 section 无效，其他消费者仍有各自的边界。YAML loader 负责安全的文档失败事实；只有解析器提供可靠位置时才保留行列。消费方从自己的 validator 补充来源、字段和实际约束，CLI 再把已知事实放进现有错误消息。内部事实不扩展公共 envelope，也不改变既有错误码。对用户的修复说明见[配置指南](https://lorelum.com/zh/docs/configuration#配置错误与-logging-回退)。

首次初始化的模块默认值在 CLI 的 `config/initialize.ts` 组装。当前只有 backend/embedding 默认字段，来自该模块导出的 defaults；默认值的所有权仍归消费方，文件初始化的所有权归全局 config。未来已实现的模块可在应用组装处加入自己的默认段，不需要修改基础包或访问 backend 服务。
