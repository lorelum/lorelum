## Context

本设计对应 #325 阶段 2（#341），建立在已合入 `main`（`f405620`）的阶段 1 底座（#348）之上。动机见 [proposal.md](./proposal.md)，用户可见行为与样例见 [product.md](./product.md)，行为契约见 [practice-trigger-policy spec](./specs/practice-trigger-policy/spec.md)。

### 现状核查（Observed）

- **阶段 1 触发查询与 LocalStore API**：
  - [packages/engine/src/triggers/query.ts](../../../packages/engine/src/triggers/query.ts) 的 `queryDeterministicTriggers()` 当前在合并 ProjectContext 后才返回候选（`matchCandidate()` 对同时声明 `events`+`paths` 为 `OR` 语义，且 Store 候选仅保留 `packNames[0]`）。
  - [packages/engine/src/local-store/lifecycle/local-store.ts](../../../packages/engine/src/local-store/lifecycle/local-store.ts) 暴露 `readTriggeredPractices(root)`、`readSnapshotIdentity(root)` 与 `readEffectivePracticesAtSnapshot(root, expected, ids)`（无 `readPractice()` 公开方法）。
- **配置与包依赖**：
  - [packages/config/package.json](../../../packages/config/package.json) 当前仅依赖 `js-yaml`，新增引用 `@lorelum/format/primitives` 时需显式声明 `"@lorelum/format": "workspace:*"`。
  - [packages/config/src/project.ts](../../../packages/config/src/project.ts) 白名单校验项目 `.lorelum/config.yaml`，天然拒绝未知的 `triggers` section。
- **会话目录与已读工作集**：
  - [packages/backend/package.json](../../../packages/backend/package.json) 依赖 `@lorelum/engine` 与 `@lorelum/config`（单向无环）。
  - [packages/backend/src/modules/sessions/service.ts](../../../packages/backend/src/modules/sessions/service.ts) 拥有会话目录路径 containment 校验与逐级 `checkDirectory()`；[packages/backend/src/modules/practice-hints/working-set.ts](../../../packages/backend/src/modules/practice-hints/working-set.ts) 拥有 `parsePersistedHint`、`parseState`、`readPrivateTextFile`、`loadSessionFilesFromDirectory`、`buildView`（严格先读 `hint-state.json` 再读 `practice-reads.jsonl`，并在 `activeById` 保留 `digest`）；[packages/backend/src/modules/practice-hints/service.ts](../../../packages/backend/src/modules/practice-hints/service.ts) 的追加写包含尾字节换行检查。
  - [packages/cli/src/practice-hints/hint-commands.ts](../../../packages/cli/src/practice-hints/hint-commands.ts) 的 `hint.clear` 在 CLI 本地调用 `clearHintWorkingSet()`。
- **CLI 注册与错误体系**：
  - [packages/cli/src/registry.ts](../../../packages/cli/src/registry.ts) 中 `--store-root` 无 `appliesTo`（由 `CommandDefinition.usesStoreRoot: true` 驱动）；仅 `--project-root` 与 `--no-project` 使用 `appliesTo`。
  - [packages/config/src/failure.ts](../../../packages/config/src/failure.ts) 的 `ConfigError.message` 包含文件路径与原始接收值；CLI 公开脱敏需基于结构化 `ConfigFailure` 构造消息。

## Goals / Non-Goals

**Goals:**
- 用**显式有限状态轴与确定性状态迁移表**（纯 TypeScript 判别联合类型 + 纯函数，不引入重型状态机库）取代隐式布尔组合，使每条候选的生命周期与每个边界裁决可穷举、可单测；
- 建立前置项目信任门禁（在 ProjectContext 合并前过滤未受信任层）、三重归属核验的 Git worktree 信任与嵌套仓库/submodule 隔离；
- 保证跨进程并发写入一致（会话级短锁）、Store 正文读取快照一致（`readEffectivePracticesAtSnapshot`）、JSONL 残缺尾行自愈与 `explain` 严格隐私脱敏；
- 保持 `Match → Evaluate → Dispatch` 三段清晰边界，为阶段 3/4 宿主 Hook 与未来 Bun TS/JS 规则引擎留出无返工接入点。

**Non-Goals:**
- 不修改任何宿主 Plugin `hooks.json` 或 `lore hook <host>` 响应（归阶段 3 #342、阶段 4 #343）；
- 不修改 `practice-reads.jsonl` 或 `hint-state.json` 格式，不升级 Backend HTTP `PROTOCOL_VERSION`；
- 不在本阶段做 monorepo 根目录向下多子包 `.lorelum/` 发现，也不引入自定义 TS/JS 规则加载器。

## Decisions

### 1. 显式状态机模型（规则唯一所有者：`packages/engine/src/triggers/state.ts`）

为了消除分散在多层 `if/else` 中的隐式状态，将整个求值域拆成 **3 条正交的显式状态轴 + 1 个终态联合类型**，全部用纯 TypeScript 类型与纯迁移函数表达：

#### 状态轴 A：单条 Practice 版本的已读工作集状态（`PracticeReadState`）
由 `practice-reads.jsonl` + `hint-state.json` 推导，按 `(practiceId, contentDigest)` 精确比对：

```ts
export type PracticeReadState = "unread" | "active-read" | "dropped";
```

| 外部事件 | 迁移结果 | 说明 |
| --- | --- | --- |
| 初始 / `lore hint clear` | `→ "unread"` | 清空活跃工作集与旧 drop 水位 |
| `lore get (id, digest)` | `→ "active-read"` | 即使此前为 `"dropped"`，重新读取后立即恢复 `"active-read"` |
| `lore hint drop id` | `"active-read" → "dropped"` | 进入 `droppedBeforeLine` 且不再在 `activeById` 中 |
| Pack 升级（`d1 → d2`） | 针对 `d2` 天然为 `"unread"` | 因为 `activeReadDigests.get(id) === d1 !== d2` |

#### 状态轴 B：当前上下文阶段的自动触发状态（`PracticePhaseTriggerState`）
由 `auto-triggers.jsonl` 中**最后一条有效 `type: "reset"` 之后**的同会话有效记录推导：

```ts
export type PracticePhaseTriggerState = "fresh" | "delivered";
```

| 外部事件 | 迁移结果 | 说明 |
| --- | --- | --- |
| 初始 / 新会话 | `"fresh"` | 阶段累计注入字数 `phaseInjectedChars = 0` |
| 自动送达一次（`hint` / `inject` / `gate`） | `"fresh" → "delivered"` | 记 `(practiceId, contentDigest)`；`inject` 累加 `phaseInjectedChars` |
| `lore hint clear` 追加 `reset("hint-clear")` | `→ "fresh"` | 重置阶段去重与 `phaseInjectedChars = 0`，历史审计保留 |
| 宿主压缩恢复追加 `reset("compact")`（阶段 3/4） | `→ "fresh"` | 重置阶段去重与 `phaseInjectedChars = 0`；已读工作集状态保持不变 |
| Pack 升级（`d1 → d2`） | 针对 `d2` 天然为 `"fresh"` | 按 `(practiceId, contentDigest)` 键匹配 |

#### 状态轴 C：会话审计可用性状态（`SessionAuditState`）

```ts
export type SessionAuditState = "absent" | "ready" | "unreadable" | "write-failed";
```

| `SessionAuditState` | `recordAudit` | 对 `"gate"` 的迁移 | 对 `"inject"` 的迁移 | `wouldGate` | `shouldGate` |
| --- | --- | --- | --- | --- | --- |
| `"absent"` | 任意 | 降级为 `"hint"`（`gate-fail-open`） | 保持 `"inject"`（按预算校验） | `false` | `false` |
| `"unreadable"` | 任意 | 降级为 `"hint"`（`gate-fail-open`） | 降级为 `"hint"`（`audit-unreadable`） | `false` | `false` |
| `"write-failed"` | `true` | 降级为 `"hint"`（`gate-fail-open`） | 保持已校验结果或降级（不阻断） | `false` | `false` |
| `"ready"` | `false`（`explain`） | 保持 `"gate"`（不写文件、不建锁） | 保持 `"inject"`（按预算校验） | 存在 `"gate"` 则 `true` | `false` |
| `"ready"` | `true`（真实执行） | 保持 `"gate"`（锁内追加成功） | 保持 `"inject"`（锁内追加成功） | 存在 `"gate"` 则 `true` | 存在 `"gate"` 则 `true` |

#### 候选求值终态（`TriggerCandidateOutcome`）与资格迁移表

每条候选最终落入互斥的二选一判别联合：

```ts
export type TriggerSkipReason =
  | "untrusted-project"
  | "policy-off"
  | "not-read-in-session"
  | "already-read"
  | "hint-dropped"
  | "already-triggered"
  | "turn-retry";

export type TriggerDowngradeReason =
  | "paths-no-gate"
  | "delivery-no-inject"
  | "budget"
  | "snapshot-changed"
  | "audit-unreadable"
  | "gate-fail-open";
```

资格过滤纯函数 `evaluateSessionEligibility(input)` 按下表执行（顺序确定、零歧义）：
1. 若 `signal.event === "before_delivery"` 且 `signal.isTurnRetry === true` → `skip("turn-retry")`；
2. 若 `signal.event === "before_delivery"` 且 `deliveryScope === "read-only"`：
   - 仅当 `readState === "active-read"` 继续，否则 → `skip("not-read-in-session")`（优先于 `gate`）；
3. 若 `signal.event !== "before_delivery"`：
   - `readState === "active-read"` → `skip("already-read")`；
   - `readState === "dropped"` 且 `mode !== "gate"` → `skip("hint-dropped")`；
4. 若 `signal.event === "before_delivery"` 且 `deliveryScope === "all"`：
   - `readState === "dropped"` 且 `mode !== "gate"` → `skip("hint-dropped")`；
5. 若 `phaseState === "delivered"` → `skip("already-triggered")`；
6. 否则进入预算与审计阶段。

### 2. 完整调用链与锁/快照边界

```text
Caller A: `lore trigger explain` (packages/cli/src/triggers/explain-command.ts, recordAudit=false)
Caller B: Future Stage 3/4 host hook adapter (recordAudit=true)
  │
  ▼
1. loadTriggerSettings()  [packages/config/src/triggers.ts]
   - 使用 @lorelum/format/primitives（PACK_NAME_REGEX / ID_REGEX），零 Zod
  │
  ▼
2. evaluateDeterministicTriggers(options)  [packages/engine/src/triggers/evaluate.ts]
   ├── 2.1 空信号与全关短路 isTriggerPolicyActiveForSignal(policy, signal)
   │       空信号或全策略不可能命中 → 立即返回空结果（零 SQLite / 零文件系统 / 零锁）
   ├── 2.2 构建项目信任解析器 createProjectTrustResolver(policy.trustedProjects) [trust.ts]
   ├── 2.3 候选匹配（锁外）queryDeterministicTriggersForEvaluation() [query.ts]
   │       - 解析 ProjectContext 时先按 layer 过滤信任状态：未受信任层不参与 base/packs/遮蔽合并，
   │         单独输出 untrustedProjectCandidates（供 explain 展示）与 untrustedShadowedIds（标记 storeReadRequiresNoProject）
   │       - LocalStore 通过 readTriggeredPracticesSnapshot() 在同一 SQLite 事务返回 { snapshot, practices }
   │       - 对 events+paths 应用 AND 语义，保留 Store 多源 packNames[]
   ├── 2.4 四层策略裁决 resolveCandidatePolicy() [policy.ts]
   │       - 按规范矩阵选第 3 层、解算多 Pack 覆盖与 before_delivery scope/降级
   ├── 2.5 初次只读加载会话状态 + 锁外惰性批量读取 inject 正文
   │       - 读取 practice-reads.jsonl + hint-state.json（activeReadDigests + effectivelyDroppedIds）
   │       - 只读读取 auto-triggers.jsonl（得出 SessionAuditState + 当前阶段已触发集 + phaseInjectedChars）
   │       - 仅对初次筛选后仍为 "inject" 的候选，通过 store.readEffectivePracticesAtSnapshot(root, snapshot, ids)
   │         批量读取 Store 正文（项目正文复用本次 ProjectContextSnapshot）；若发生 SnapshotMismatchError，
   │         有限重试 1 次（最多重新执行 2.3–2.5），仍失配则降级为 "hint"（snapshot-changed）
   ├── 2.6 分流执行：
   │       - 若 recordAudit === false（explain）：纯内存完成预算与状态裁决，不建目录、不建锁、不写文件
   │       - 若 recordAudit === true 且存在需送达候选：
   │         若会话无效或审计不可读 → 直接走 fail-open 表，不建锁、不写文件
   │         否则在会话目录获取短边界排他锁 `auto-triggers.lock`：
   │           (a) 锁内重读最新 auto-triggers.jsonl（确保看到并发进程刚写入的 gate/预算/reset）
   │           (b) 基于最新阶段状态重跑纯函数裁决（去重 + 预算降级 + 合并 gate）
   │           (c) 若仍有待送达条目：尾字节换行检查 + 单次追加所有记录
   │           (d) 释放锁；若加锁超时或写入失败 → fail-open（gate-fail-open, shouldGate=false）并记日志
   └── 返回 TriggerEvaluationResult（delivered / skipped / budget / auditState / wouldGate / shouldGate）
```

### 3. 用户级配置 Schema（`packages/config/src/triggers.ts`）

- 在 [packages/config/package.json](../../../packages/config/package.json) 声明 `"@lorelum/format": "workspace:*"`，仅导入 `@lorelum/format/primitives`（保证配置解析与默认关闭的 Hook 快速路径不加载 Zod）。
- 精确约束：
  - `budget` 每项为 `[1, 100_000]` 正安全整数，字段名固定为 `maxCharsPerPractice`（`1800`）、`maxCharsPerEvaluation`（`2400`）、`maxCharsPerPhase`（`8000`）；
  - `packs` 键按 `PACK_NAME_REGEX` 校验（保留历史 Pack 名可配置性）；`practices` 键按 `ID_REGEX` 校验；
  - `trustedProjects` 每项为非空绝对路径，规范化后禁止等于文件系统根目录或当前 `homedir()`。
- 短路函数 `isTriggerPolicyActiveForSignal(policy, signal)` 精确公式：
  - 若 `!signal.event && (!signal.filePaths || signal.filePaths.length === 0)` → `false`；
  - 否则若 `policy.mode !== "off"` → `true`；
  - 否则若 `Object.values(policy.packs).some((m) => m !== "off")` 或 `Object.values(policy.practices).some((m) => m !== "off")` → `true`；
  - 否则检查信号对应第 3 层：
    - 若有 `signal.event`：`before_commit`/`before_push` 对应项存在且 `!== "off"`，或 `before_delivery` 为对象（非 `"off"`）→ `true`；
    - 若有非空 `signal.filePaths`：`policy.paths !== undefined && policy.paths !== "off"` → `true`；
  - 其余情况 → `false`。

### 4. 前置项目信任门禁与 Git Worktree 三重归属验真（`packages/engine/src/triggers/trust.ts` & `query.ts`）

- **前置 layer 过滤**：
  - 在 `packages/engine/src/project-context/resolver.ts` 增加仅供内部/触发查询使用的可选回调 `layerFilter?: (layerRootPath: string) => Promise<boolean> | boolean`（默认不传时行为 100% 不变）；
  - 当 `queryDeterministicTriggers()` 在触发求值模式传入 `trustResolver` 时：
    - 第一步用 `layerFilter` 仅保留受信任的 `.lorelum/` 层解析生效上下文（未受信任层绝不参与 `inherit`、`base`、`packs.*.enabled` 或 Practice 遮蔽）；
    - 若 `includeUntrustedDiagnostics: true`（供 `explain` 使用），另对被过滤掉的未受信任层单独读取其带 `triggers` 的候选作为 `untrustedProjectCandidates`，并收集未受信任层中与有效 Store 候选同 ID 的集合以标注 `storeReadRequiresNoProject: true`。
- **信任判定与三重归属验真（`trust.ts`，零 `git` 子进程）**：
  - 辅助函数 `inspectGitBoundary(dir)` 从 `dir` 向上找最近的 `.git` 条目（或 bare 仓库 `HEAD` + `objects/`）：
    - 若 `.git` 为目录：返回 `{ kind: "repo", repoRoot, commonGitDir: realpath(.git) }`；
    - 若 `.git` 为普通文件：解析 `gitdir: <p>` 得到规范 `resolvedGitDir`，读取 `<resolvedGitDir>/commondir`（可选）与 `<resolvedGitDir>/gitdir`（可选），返回 `{ kind: "worktree-or-submodule", worktreeRoot, dotGitFile, resolvedGitDir, commonGitDir, backPointerGitFile }`；
    - 若沿途无 `.git`：返回 `{ kind: "none" }`。
  - 初始化 `createProjectTrustResolver(trustedProjects)` 时，对每个受信任目录计算其 `canonicalRoot` 及其 `gitBoundary`（若是普通仓库、bare 仓库或有效 worktree，收集其 `trustedCommonGitDirs`；若是普通非 Git 目录，记入 `trustedNonGitRoots`）。
  - 判断目标 `matchBasePath`（规范化为 `canonicalTarget`，`win32` 路径比对统一大小写归一）：
    1. 检查 `targetGit = inspectGitBoundary(canonicalTarget)`：
    2. 若 `targetGit.kind === "repo"`：仅当 `targetGit.commonGitDir` 属于 `trustedCommonGitDirs` 且（目标位于受信任仓库内或同根）时信任 → 自动覆盖主仓库和同仓 monorepo 子目录（`packages/api/.lorelum/`），同时天然拒绝嵌套在受信任目录下的独立 Git 仓库；
    3. 若 `targetGit.kind === "worktree-or-submodule"`：必须**同时满足**三条归属证明才信任：
       - `targetGit.commonGitDir` 命中某个 `trustedCommonGitDir`；
       - `dirname(targetGit.resolvedGitDir) === join(trustedCommonGitDir, "worktrees")`（证明管理记录物理归属于受信任仓库自身的 `worktrees/`，堵死外部 `/tmp` 伪造自洽目录与第三方 `.git/modules/` submodule）；
       - `targetGit.backPointerGitFile === targetGit.dotGitFile`（双向指回）；
       - 若以上不满足，但用户显式将这个独立子目录/submodule 自身路径写进了 `trustedProjects`（`isWithin(explicitSubmoduleRoot, canonicalTarget)` 且 `explicitSubmoduleRoot` 与 `targetGit.worktreeRoot` 相同），则按显式单独授权放行；
    4. 若 `targetGit.kind === "none"`：仅当 `canonicalTarget` 位于某个 `trustedNonGitRoots` 内时信任。

### 5. 共享会话底座抽离与跨进程审计协调（`packages/engine/src/sessions/` + `triggers/audit.ts`）

- **抽离无 Backend/Engine 运行时依赖的会话模块 `packages/config/src/sessions/`**（由 `@lorelum/engine` 的 `sessions/index.ts` 重导出，保证 `@lorelum/backend/client` 严格隔离 `@lorelum/engine` 依赖）：
  - `session-path.ts`：定义 `SessionRef`、`isHostKey`、`isValidSessionId`、`defaultSessionsDirectory`、`resolveSessionDirectory`、`checkPrivateDirectory`、`ensurePrivateDirectory`、`existingPrivateSessionDirectory`（纯 `node:fs/promises`，无 `BackendError` 依赖，抛出类型化 `SessionStorageError`）；
  - `hint-working-set.ts`：迁移 `parsePersistedHint`、`parseState`、`readPrivateTextFile`、`loadSessionFilesFromDirectory`、`buildView`（严格保留先读 `hint-state.json` 再读 `practice-reads.jsonl`、严格 reads 校验、宽松 state 回退、以及文件描述符在原子替换下的可读性）；额外导出 `loadSessionHintSnapshot(sessionsDir, session)` 返回 `{ activeReadDigests: ReadonlyMap<string, string>, droppedIds: ReadonlySet<string> }`，其中 `droppedIds` 明确排除已在 `activeById` 中的 ID（解决 `drop` 后重新 `lore get` 的恢复行为）；
  - `packages/backend/src/modules/sessions/service.ts` 与 `packages/backend/src/modules/practice-hints/working-set.ts` 改为委托 `@lorelum/engine` 并保留原有 `BackendError` 映射与写方法（`clear`/`drop`/`pin`/`unpin`），对外行为与测试 100% 保持不变。
- **`auto-triggers.jsonl` 读写、尾换行防护与会话短锁（`packages/engine/src/triggers/audit.ts`）**：
  - 统一导出 `appendTriggerResetIfExists(sessionsDir, session, reason)`（不再出现双接口名）；
  - 写入前在会话目录内使用原子创建锁文件 `auto-triggers.lock`（`O_CREAT | O_EXCL | O_WRONLY`，`0o600`，含过期陈旧锁清理与有界重试如 250ms 总预算，释放时 `unlink`），仅包裹“重读 → 终裁 → 尾字节检查补 `\n` → 追加写”的毫秒级临界区；
  - 读取时校验 `schemaVersion === 1`、`hostKey === session.hostKey`、`sessionId === session.sessionId`、`charsInjected` 为非负安全整数（非 `inject` 须为 `0`），跳过损坏行与无效 `reset`。
- **`lore hint clear` 部分成功处理**：
  - `hint.clear` 在 `clearHintWorkingSet()` 成功后，**无论 `clearedCount` 是否为 `0`**，均调用 `appendTriggerResetIfExists(sessionsDir, session, "hint-clear")`；
  - 若前者成功但后者失败，抛出独立错误消息（不走“No changes were applied”），如实告知用户已读工作集已清空、自动触发阶段重置失败及重试指引。

### 6. `lore trigger explain` 注册与脱敏 DTO（`packages/cli/src/triggers/explain-command.ts`）

- 命令注册遵循现有 [packages/cli/src/registry.ts](../../../packages/cli/src/registry.ts) 机制：
  - `name: "trigger.explain"`、`usesStoreRoot: true`、`exitCodes: [0, 2]`；
  - 仅将 `"trigger.explain"` 加入 `--project-root` 与 `--no-project` 的 `appliesTo`（不给 `--store-root` 加 `appliesTo`）；
  - `errorCodes: [...frameworkErrorCodes, "trigger.config-invalid", cliErrorCodes.storeBusy, cliErrorCodes.storeRecoveryRequired]`；
  - 复用 `resolveInvocationStorageRoot()`、`resolveProjectInvocationOptions()`、`invocation.readConfig`，将 `InvalidProjectRootError` 映射为 `usage.invalid`，并用 `parseSessionRef()` 实现可选会话解析（无会话不报错）。
- **独立脱敏 DTO**：
  - 逐字段组装响应对象，绝不直接序列化 Engine 原始匹配结果；
  - 输入信号路径转为相对工作区 POSIX 路径（落于工作区外的路径不回显，计入 `signal.outsideWorkspaceCount`）；
  - 项目命中保留 layer-relative 路径与 `layerDepth`，禁止输出 `matchBasePath`/`projectRootPath`/`layerRootPaths`；
  - `trigger.config-invalid` 经由专门函数把 `ConfigError.failure`（`ConfigFailure`）格式化为不含绝对路径与原始配置值的公开诊断消息。

### 维护演练

- **场景 A（阶段 3 接入宿主 `before_commit` / `before_push` / `before_delivery`）**：宿主适配器按各自事件收集规范化 `filePaths`（由阶段 3 为 commit / push / delivery 分别定义来源），构造 `TriggerSignal` 调用 `evaluateDeterministicTriggers({ ..., recordAudit: true })`，根据 `delivered` 与 `shouldGate` 翻译成宿主输出，零配置/信任/锁/去重代码重复。
- **场景 B（阶段 3/4 接入压缩重置）**：各宿主已有 compact 恢复入口调用一行 `appendTriggerResetIfExists(sessionsDir, session, "compact")`，与 `hint-clear` 共用同一锁和状态迁移表。
- **场景 C（未来扩展：Bun 运行时跨平台 TS/JS 规则引擎 / 自定义生命周期 Hook）**：由于本阶段维持了 `Match → Evaluate（显式状态机 + 信任/去重/预算/审计）→ Dispatch` 的清晰边界，未来新增显式授权的 TS/JS 生命周期规则执行器时，可直接产出标准化候选接入同一套状态与审计管线，且代码执行信任边界与声明式 `triggers` 彻底隔离。

## Risks / Trade-offs

- **[Risk] 会话短锁在极端异常退出后残留 `auto-triggers.lock`** → **Mitigation**：锁文件写入 `{ pid, createdAt }` 并设短陈旧阈值（如 5 秒）与有限重试窗口（250ms）；即使拿锁失败也会 fail-open（`gate-fail-open`），绝不卡死宿主 Hook。
- **[Risk] 抽离 `working-set` 与 `sessions` 基础逻辑影响 Backend 现有行为** → **Mitigation**：完整保留 `packages/backend/src/modules/sessions/service.test.ts`、`working-set.test.ts` 与 `packages/cli/src/practice-hints/hint-commands.test.ts` 全套回归验证，覆盖原子替换 FD 与顺序读测试。
- **[Risk] Windows 平台路径大小写、盘符与 bare/worktree 相对路径差异** → **Mitigation**：`trust.ts` 统一使用 `realpath` + `path.resolve`，在 `win32` 做大小写归一比对，并在单测中用临时目录覆盖相对 `commondir`、符号链接与伪造 `.git` 文件。
- **[Risk] `budget` 起步实验值（`1800 / 2400 / 8000`）偏紧或偏松** → **Mitigation**：明确标为实验起步值、全部可配置，阶段 3 实机收集 `auto-triggers.jsonl` 的 `downgradedReason: "budget"` 数据后再校准。

## Migration Plan

- **既有用户与旧会话**：无破坏性变更。默认配置下求值器零 I/O 短路；旧会话无 `auto-triggers.jsonl` 时不创建目录、审计或锁文件；`practice-reads.jsonl` 与 `hint-state.json` 格式不变。
- **回滚**：阶段 2 未接入任何宿主 Hook，回滚零迁移成本；已生成的 `auto-triggers.jsonl` 可安全忽略或删除。

## Deferred Work

- **阶段 3（#342）**：首批宿主 Hook 接入 `before_delivery`（含 #324 Antigravity `Stop`）与 `before_commit` / `before_push`（为不同事件分别定义准确的 Git 改动文件清单收集方式），在已有 compact 恢复点调用 `appendTriggerResetIfExists(..., "compact")`，以及官方 Pack 首批 `triggers` 标注。
- **阶段 4（#343）**：各宿主文件编辑工具事件适配与 `paths` 实机接入。
- **多子包根目录自动发现**：从 monorepo 根目录执行时自动按文件路径向下发现并合并多个子包 `.lorelum/`（需独立设计跨子包同 ID 冲突、预算与 `gate` 合并规则）。
- **未来扩展（等待阶段 3/4 实测证据后独立提案）**：基于 Bun runtime 的跨平台（含 Windows）TS/JS 自定义规则引擎与用户可编程生命周期 Hook 层，独立于声明式 `triggers` 建立显式代码执行信任门禁。
