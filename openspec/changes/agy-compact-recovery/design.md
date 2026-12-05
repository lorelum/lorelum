## Context

Motivation and user-facing behavior see [proposal.md](./proposal.md) and [product.md](./product.md) (对应 GitHub Issue #316)。

### 实机观测证据（Observed，2026-12-04 至 2026-12-05，macOS arm64，`agy 1.5.23`，worktree 编译版 `./dist/lore` `e19269b`）

1. **`agy` 压缩与 `PreInvocation` 行为**：
   - `hooks.json` 仅支持 6 个事件，无原生 compact 事件；`SessionStart` 不在 `/compact` 或 `-r` 时重触发。
   - 每次压缩提交在 `transcriptPath`（实机指向 `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`）写入一条 JSONL 记录，含 `"type": "CHECKPOINT"` 与整数 `"step_index"`。
   - `PreInvocation` stdin 稳定携带 `hookEventName: "PreInvocation"`、`conversationId`、`rootConversationId`、`transcriptPath`、`initialNumSteps`、`invocationNum`。
   - 裸 `/compact` 后用户的下一轮输入触发 `PreInvocation` 时，`CHECKPOINT` 已落盘；`/compact <后续指令>` 首轮 `PreInvocation` 触发在 `CHECKPOINT` 落盘之前，需到下一次模型调用才可见。
2. **`PreInvocation` fail-open 与向后兼容**：
   - 实机测试 3 组对照：（a）返回 `{}`；（b）返回 `{"decision":"allow"}`（模拟尚未含 `PreInvocation` 分支的当前 `main` 编译版 CLI）；（c）进程非零退出 `exit 2`（模拟缺失 `lore` 或 `<= 0.1.0-alpha.7` 旧版 CLI）。三组对话均正常完成，transcript 步骤均为干净的 `['USER_INPUT', 'PLANNER_RESPONSE']`，无报错步骤。
3. **热路径性能基准（20 轮采样，macOS arm64）**：
   - 编译版 `./dist/lore hook agy` 空路径：直调中位数 **85.3ms**（P95 92.5ms）；经 `sh -c` 包装中位数 **89.6ms**（P95 109.4ms）；纯 `sh -c` 基线 2.9ms。
   - Bun 读取真实 1.98 MB `transcript_full.jsonl`：增量 8KB 读取 + `"CHECKPOINT"` 检查 **0.011ms**；整文件扫描 **0.83ms**。相对每次 2–15 秒的 LLM 调用，单次 ~90ms 同步开销可接受，无需引入外部脚本运行时。
4. **`sessions` 与 `practice-hints` 代码现状审计（Observed）**：
   - [packages/backend/src/modules/sessions/README.md](../../../packages/backend/src/modules/sessions/README.md#L3) 已明确会话级 feature 应在 `~/.lorelum/sessions/<hostKey>/<sessionId>/` 下存放各自独立文件（`omp` 的 `packages/cli/src/reminder/store.ts` 已遵循此约定，直接调用 `createSessionService()` 而不启动 Backend）。
   - `packages/backend/src/modules/sessions/model.ts:20`：`sessionIdSchema` 使用 `Buffer.from(value, "utf8").toString("utf8") === value` 做孤立代理对检测，每次校验都分配 `Buffer` 与新 `string`。
   - `packages/backend/src/modules/sessions/service.ts:120-143`：`ensureSessionDirectory` 每次调用串行执行 3 级 `mkdir` + 3 次 `lstat`；`existingSessionDirectory` 每次调用串行执行 3 次 `lstat`。
   - `packages/backend/src/modules/practice-hints/service.ts:64-79, 102-113`：`append` 与 `readFile` 在 `open(..., O_NOFOLLOW)` 前先调 `assertPrivateFile` 做一次 `lstat`，打开后又对 `file.stat()` 重复做完全相同的 4 项检查（双重 syscall 且存在 TOCTOU 窗口）。
   - `packages/backend/src/modules/practice-hints/service.ts:142`：`recordSuccessfulGet` 在入口已校验 `successfulGetReportSchema` 且 `sessions.resolve` 已校验 `session` 后，又对内部刚拼装的 `record` 重跑一遍 `persistedReadHintSchema.parse`。
   - `packages/backend/src/modules/practice-hints/service.ts:182`：`readRecentHints` 循环内每加入一条 hint 都执行 `Buffer.byteLength(JSON.stringify([...hints, hint]), "utf8")`，产生 O(n²) 拷贝与序列化。

## Goals / Non-Goals

**Goals:**

- 为 `agy` 主会话提供压缩后 Pack Catalog + 已读 Practice 候选自动恢复，复用 `readCatalogWithReadHints`（4000 字符总预算、候选 1800 上限）与既有 `~/.lorelum/sessions/agy/<conversationId>/` 会话目录。
- 保证普通未压缩会话零磁盘写入、零目录噪音；已压缩长对话的增量扫描保持 O(新增字节数) 且内存有界（64 KB 分块读取）。
- 清理 `sessions` 与 `practice-hints` 热路径上确认无收益的重复校验与双重 syscall，不削弱任何真实权限/符号链接/错误边界。

**Non-Goals:**

- 不改动 `packages/backend` 公开 HTTP 路由、`PROTOCOL_VERSION`（保持 `5`）或 `practice-reads.jsonl` 存储格式。
- 不删除 `sessions/service.ts` 中的 `routeToolEvent` / `windows`（公开 HTTP fallback 契约，不在本次热路径上）或 `runtime-state.ts` 中的 `assertPrivateFile`（另有 6 个运行期模块在用，不在本次范围内）。
- 不删除 `practice-hints/service.ts` 中 `append()` 的末尾 `\n` 校验（守护崩溃残缺行恢复，已有回归测试覆盖）。
- 不修改 Antigravity `PreToolUse`、子 Agent `SessionStart` 或 Windows shell 跳过策略。

## Decisions

### Decision 1: 压缩位点落盘在 `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json` 且仅在扫到 `CHECKPOINT` 时懒创建

- **选择**：复用 `@lorelum/backend/client` 导出的 `createSessionService`、`existingSessionDirectory`、`ensureSessionDirectory`，将位点文件保存在 `~/.lorelum/sessions/agy/<conversationId>/compact-cursor.json`，内容仅含两个整数：

  ```json
  { "offset": 123456, "lastCheckpointStep": 438 }
  ```

- **为什么不选 `PLUGIN_DATA`**：
  1. AGY 的 `PLUGIN_DATA` 按产品表面分裂（`antigravity-cli/plugin_data`、`antigravity/plugin_data`、`antigravity-ide/plugin_data`），且项目级 `.agents/plugins/lorelum/` 声明的插件不保证注入 `PLUGIN_DATA`；
  2. `packages/backend/src/modules/sessions/README.md` 已确立会话级特性共用 `~/.lorelum/sessions/<hostKey>/<sessionId>/` 的唯一归属（与 `practice-reads.jsonl` 和 `omp` 的 `reminders/` 同构），无需引入第二套存储根目录或双路径降级逻辑，且不启动 Backend。
- **为什么不选无状态倒读 + 匹配 `SYSTEM_MESSAGE` 去重**：
  1. 无状态倒读在从未压缩或压缩后又跑上百步的长对话里退化为每轮重扫大文件；
  2. 靠正文字符串匹配 `SYSTEM_MESSAGE` 易受对话内容误判；用 `step_index > lastCheckpointStep` 做事件 ID 幂等去重清晰且不受对话正文影响。
- **懒创建与写盘节流**：
  - 未压缩过的会话（无既有游标文件且扫描未发现 `CHECKPOINT`）：**完全不创建目录和文件**。
  - 已存在游标文件的会话：普通无新 `CHECKPOINT` 轮次不每次写盘；仅当发现新 `CHECKPOINT`（触发恢复）或未落盘尾部增量超过 `256 KiB`（实验起步阈值，可按需调整）时才原子更新游标（同目录临时文件 + `rename`，权限 `0o600`），把磁盘写入降到极低。

### Decision 2: 恢复与位点落盘的失败顺序（防无限重复注入）

- **选择**：严格按以下四步执行：
  1. `detectNewCheckpoint(session, transcriptPath)`：检查已有游标（如有）→ 64 KB 分块增量扫描完整行（以最后一个 `\n` 为界，避免切半行）→ 每块先用 `Buffer.includes('"CHECKPOINT"')` 预筛，仅命中块逐行安全 `JSON.parse` 取最大有效整数 `step_index`。
  2. 若 `maxCheckpointStep === undefined || maxCheckpointStep <= lastCheckpointStep`：按需推进 `offset`（仅已有游标且增量 ≥ 256 KiB 时 best-effort 更新），返回 `{}`。
  3. 调用共享 `readCatalogWithReadHints(services, session)`（Catalog 失败向上抛出走 `runHook` 降级 `{}`，此时**不更新位点**，待 Store 恢复后仍可重试；Backend/候选失败在 `readCatalogWithReadHints` 内部吞掉并保留完整 4000 字符 Catalog）。
  4. **先**原子写回 `compact-cursor.json`（更新 `offset` 与 `lastCheckpointStep`），写回成功**再**返回 `{"injectSteps":[{"systemMessage":{"systemMessage":context}}]}`。若写回失败，向上抛出由 `runHook` 记录 stderr 诊断并返回 `{}`，**绝不在无法落盘游标时继续返回 `injectSteps`**，避免后续每轮 `PreInvocation` 无限重复注入 4000 字符。

### Decision 3: `PreInvocation` 的子会话过滤、降级与 `hooks.json` 兜底

- **选择**：
  - `PreInvocation` 入口第一时间判断 `isSubagent`（`rootConversationId` 非空且不等于 `conversationId`），子会话直接返回 `{}`，不碰文件系统、不读配置、不查 Backend。
  - `agyEndpoint.fallback(payload)` 扩展为：`SessionStart` 或 `PreInvocation` 返回 `{}`；`PreToolUse` 及畸形 JSON（`payload === undefined`）保持返回 `{"decision":"allow"}`。
  - `plugins/agy/lorelum/hooks.json` 新增 `PreInvocation` 项，沿用与 `SessionStart` 一致的跨 shell `||` fail-open 包装命令：
    `lore hook agy || (command printf '%s\n' '{}' 2>/dev/null || powershell -NoProfile -Command "Write-Output '{}'")`

### Decision 4: `sessions` 与 `practice-hints` 去冗余方案（严格保留真边界）

- **`packages/backend/src/modules/sessions/model.ts`**：
  - 将 `Buffer.from(value, "utf8").toString("utf8") === value` 替换为零分配的孤立 UTF-16 代理对正则（兼容仓库当前 TS `lib` 目标）。
- **`packages/backend/src/modules/sessions/service.ts`**：
  - `existingSessionDirectory(sessions, session)`：先对目标会话目录执行单次 `checkDirectory(directory)`，不存在直接返回 `undefined`（1 次 `lstat` 短路）；存在时补检父级 `hostDirectory` 与 `sessionsDirectory` 防中间目录 symlink 重定向。
  - `ensureSessionDirectory(sessions, session)`：先走无 `mkdir` 的热路径校验（三级目录均已存在且权限合法时直接返回，省去常态 3 次 `mkdir`）；仅首次创建时建立三级 `0o700` 目录。
- **`packages/backend/src/modules/practice-hints/service.ts`**：
  - `append()` 与 `readFile()`：移除 `open(..., O_NOFOLLOW)` 之前冗余的 `await assertPrivateFile(path)`（改由内核 `O_NOFOLLOW` + 只读 `O_NONBLOCK` + 打开后 `file.stat()` 原子保证 `isFile`、`nlink === 1`、`uid`、`mode & 0o077`，并将 `ELOOP`/`EMLINK`/`EISDIR` 统一映射为 `backend.state-invalid`，少一次 `lstat` 且消除 TOCTOU）。
  - `recordSuccessfulGet()`：移除对内部刚构造对象重跑的 `persistedReadHintSchema.parse(...)`（入口 `successfulGetReportSchema` 与 `sessions.resolve` 已校验所有外部字段，直接构造强类型 `PersistedReadHint`）。
  - `readRecentHints()`：用增量字节计数 `responseBytes = 2`（`[]`）+ 每条 `Buffer.byteLength(JSON.stringify(hint), "utf8") + (hints.length > 0 ? 1 : 0)` 替换循环内 O(n²) 的 `Buffer.byteLength(JSON.stringify([...hints, hint]), "utf8")`。

---

## Code-Level Architecture

### 现状与目标调用链

- **现状**：
  - `agy`：`plugins/agy/lorelum/hooks.json`（仅 `SessionStart` + `PreToolUse`）→ `packages/cli/src/hook/command.ts` (`createHookEndpoint("agy")`) → `packages/cli/src/hook/hosts/agy.ts` (`createAgyEndpoint`)。
  - `practice-hints` 读写：`practiceHintController` → `practiceHintService` → `ensureSessionDirectory`/`existingSessionDirectory`（3 次 `lstat`）→ `assertPrivateFile`（第 4 次 `lstat`）→ `open(O_NOFOLLOW)` → `file.stat()`（第 5 次 `stat`）。
- **目标**：
  1. **主会话 `PreInvocation`**：AGY → `hooks.json` `PreInvocation` → `runHook` → `createAgyEndpoint.handle` → 判定主会话 + 校验 `sessionRefSchema` + `typeof transcriptPath === "string"` → `agyCompactCursor.check(session, transcriptPath)`（通过 `existingSessionDirectory` 1 次 `lstat` 查已有位点，分块增量扫 `transcriptPath`）→ 无新 `CHECKPOINT` 返回 `{}`；命中新 `CHECKPOINT` → `readCatalogWithReadHints(services, session)` → `agyCompactCursor.commit(session, nextCursor)`（`ensureSessionDirectory` + 原子写 `compact-cursor.json`）→ 返回 `{"injectSteps":[{"systemMessage":{"systemMessage":context}}]}`。
  2. **子会话 `PreInvocation`**：`createAgyEndpoint.handle` → `isSubagent === true` → 立即返回 `{}`（零文件 I/O）。
  3. **`practice-hints` 读写（瘦身后）**：`practiceHintController` → `practiceHintService` → `existingSessionDirectory` / `ensureSessionDirectory`（热路径 1 次 `lstat`）→ `open(O_NOFOLLOW)` → `file.stat()`（1 次 `fstat`）→ `readRecentHints` 增量字节累加。

### 拟议模块与关键接口

| 文件 | 变更类型 | 职责与不负责的内容 |
| --- | --- | --- |
| `packages/cli/src/hook/hosts/agy-compact-cursor.ts` | 新增 | 拥有 `transcriptPath` 分块增量扫描 `CHECKPOINT` 与 `compact-cursor.json` 读写/原子替换（复用 `createSessionService`）；不了解 Hook envelope，不读取 Catalog 或 Backend。 |
| `packages/cli/src/hook/hosts/agy-compact-cursor.test.ts` | 新增 | 覆盖无压缩不建文件、首次/二次压缩、文件截断重置、损坏 JSON 行跳过、跨 64 KB 块边界换行、超 256 KiB 尾部静默推进 `offset`、权限异常写盘失败等边界。 |
| `packages/cli/src/hook/hosts/agy.ts` | 修改 | 扩展 `AgyInput` 支持 `PreInvocation`，编排主/子分流、`readCatalogWithReadHints`、`commit` 先于返回及 `fallback` 返回 `{}`；通过可选 `compactTracker` 依赖注入便于单测（生产默认由 `command.ts` 组装）。 |
| `packages/cli/src/hook/command.ts` | 修改 | 为 `agy` 组装默认的 `createAgyCompactTracker()`（并在 `HookServiceOverrides` 支持测试覆写，不影响其他宿主）。 |
| `packages/cli/src/hook/hosts/agy.test.ts` & `packages/cli/integration/scenarios/hook-agy.ts` | 修改 | 增加 `PreInvocation` 正常恢复、重复轮次 `{}`、二次压缩、子会话 `{}`、Backend 离线保留 Catalog、位点写盘失败降级 `{}` 及真实进程级测试。 |
| `plugins/agy/lorelum/hooks.json` & `scripts/hooks-config.test.ts` | 修改 | 注册 `PreInvocation` fail-open 包装命令并补充配置单测；通过 `agy plugin validate --strict`。 |
| `packages/backend/src/modules/sessions/model.ts` & `service.ts` | 修改 | 孤立代理对正则替换 Buffer 往返；`existingSessionDirectory` 与 `ensureSessionDirectory` 热路径单次 `lstat`。 |
| `packages/backend/src/modules/practice-hints/service.ts` | 修改 | 移除双重 `assertPrivateFile`、移除内部重复 `persistedReadHintSchema.parse`、`readRecentHints` 改增量字节计数。 |
| `apps/site/content/docs/agent-setup*.mdx`、`agy*.mdx`、`docs/cli/hook.md`、`docs/development/plugins.md` | 修改 | 将 `agy` 主会话 compact 刷新更新为 `✓` 并在 `agy` 指南的日常使用说明中同步双语生效时机。 |

关键接口签名（位于 `packages/cli/src/hook/hosts/agy-compact-cursor.ts`）：

```ts
export interface AgyCompactCursor {
  readonly offset: number;
  readonly lastCheckpointStep: number;
}

export interface AgyCompactCheckResult {
  readonly needsRecovery: boolean;
  readonly nextCursor?: AgyCompactCursor;
}

export interface AgyCompactTracker {
  check(session: SessionRef, transcriptPath: string): Promise<AgyCompactCheckResult>;
  commit(session: SessionRef, cursor: AgyCompactCursor): Promise<void>;
}
```

`createAgyEndpoint` 在 `PreInvocation` 的调用逻辑：

```ts
const check = await services.compactTracker.check(session.data, transcriptPath);
if (!check.needsRecovery || check.nextCursor === undefined) return {};
const context = await readCatalogWithReadHints(services, session.data);
await services.compactTracker.commit(session.data, check.nextCursor);
return { injectSteps: [systemMessageStep(context)] };
```

### 维护演练

- **场景 A：未来 Antigravity 在 `hooks.json` 新增原生 `PostCompact` 或 `SessionStart(source=compact)`**：
  - 只需删除 `agy-compact-cursor.ts`、`hooks.json` 的 `PreInvocation` 条目，并在 `agy.ts` 把原生事件直接连到 `readCatalogWithReadHints`。`sessions/`、`practice-hints/`、Backend 与其他宿主零改动。
- **场景 B：某次 `PreInvocation` 时 `readCatalogWithReadHints` 成功但 `compact-cursor.json` 写盘因只读文件系统失败**：
  - `commit()` 抛错被 `runHook` 捕获 → stderr 记录 `lore hook agy degraded: ...` → `fallback` 对 `PreInvocation` 输出 `{}` 且退出码 `0` → 不阻塞用户对话，也不会陷入“每轮都注入 4000 字符”的死循环。

## Risks / Trade-offs

- **[Risk] Antigravity 未来修改内部 `transcript_full.jsonl` 的 `type: "CHECKPOINT"` 字段名或格式** → **Mitigation**：解析严格只读且容错降级，格式变化时仅退化为返回 `{}`（回到 v1 行为），绝不阻塞会话；一旦 AGY 提供原生 compact 事件即可整体替换。
- **[Risk] 每次模型调用前新增 ~90ms 进程启动开销（Windows 可能略高）** → **Mitigation**：已在 macOS 实测编译版为 85–90ms（相对数秒 LLM 调用可接受）；`hooks.json` 对 `PreInvocation` 做 fail-open 兜底；后续若 Windows 实测延迟过高，可按实测证据再评估优化或平台门槛。
- **[Risk] `/compact <后续指令>` 首轮响应滞后 1 步** → **Mitigation**：受限于 AGY 自身事件触发顺序，在 `agy` 双语指南的日常使用说明中清晰写出直接 `/compact` 与带后续指令的生效时机。
- **[Risk] 精简 `assertPrivateFile` 双重 `lstat` 后，不同文件系统错误码可能漂移** → **Mitigation**：对 `open(..., O_NOFOLLOW | O_NONBLOCK)` 返回的 `ELOOP`/`EMLINK`/`EISDIR` 统一映射为 `backend.state-invalid`，并对已存在会话目录继续校验父目录防中间 symlink 重定向，安全边界与错误语义零回退。

## Migration Plan

- **发布顺序与兼容**：
  - `lore` CLI 新增 `PreInvocation` 分支完全向后兼容旧版插件（旧版 `hooks.json` 不触发该事件）。
  - 新版 `plugins/agy/lorelum/hooks.json` 装在旧版 `lore` CLI 环境中时，实机已验证 `PreInvocation` 在 `exit 2` 与返回 `{"decision":"allow"}` 两种旧版行为下均 fail-open，不会阻塞现有会话。
- **回滚**：移除 `plugins/agy/lorelum/hooks.json` 的 `PreInvocation` 条目即可立即回退到 v1 行为，残留的 `compact-cursor.json` 为几十字节纯数字文件，无副作用。
