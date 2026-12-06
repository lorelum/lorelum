## Context

Motivation and user-facing behavior see [proposal.md](./proposal.md) and [product.md](./product.md)（对应 GitHub Issue #327）。

### 现状证据（Observed，2026-12-05 至 2026-12-06）

1. **真实会话数据观测（本机 `~/.lorelum/sessions/` 86 个历史会话抽样）**：
   - 存在跨度 8.9 天（69 次读取 / 63 条独立 Practice / 6 个 Pack）、18.9 天（后端规划切换为 React 开发）及 56.3 天（86 次读取）的超长单会话。
   - 在 1800 字符硬上限下，单档完整 `- {json}` 渲染（每条 ~280–320 字符）导致所有长会话最终只能展示 **5–6 条**；实测 9.2 天会话中最近 5 条里有 4 条为发 PR 礼仪，将仍在生效的核心后端 Practice 挤出窗口。
2. **现有代码与契约状态（Observed）**：
   - `packages/backend/src/modules/practice-hints/service.ts`：`readRecentHints()` 直接读取 `~/.lorelum/sessions/<hostKey>/<sessionId>/practice-reads.jsonl` 全文（几十 KB，无内存缓存），按行倒序去重返回最多 100 条 `ReadHint`（受 `MAX_RESPONSE_BYTES` 限制）。
   - `packages/backend/src/modules/practice-hints/model.ts`：`readHintSchema` 为 `z.strictObject({ id, digest, title, appliesWhen? })`，Backend HTTP 协议当前为 `PROTOCOL_VERSION = 5`。
   - `packages/cli/src/practice-hints/render.ts`：`renderReadHints()` 硬卡 `maxCharacters = 1800`，固定 3 行头部（~280 字符），每条固定输出 `- {"id":...,"title":...,"appliesWhen":...}`。
   - `packages/cli/src/hook/main-recovery.test.ts:189-198` 断言 `line.startsWith("- {")` 的完整条目必须是可 `JSON.parse` 的完整对象。
   - `packages/cli/src/help/navigation.ts` 与 `scripts/cli-reference/generate.ts`（#333 引入）：新增公共 CLI 命令组必须在 `navigation.ts` 登记分组摘要与根 Help 分区，并运行 `bun run cli-reference:generate` 同步双语参考文档（由 `cli-reference:check` 守护）。
   - `packages/backend/src/modules/sessions/README.md` 规定：同一会话目录下的其他特性应使用独立特性文件（如 `omp` 的 `reminders/`、`agy` 的 `compact-cursor.json`）。

## Goals / Non-Goals

**Goals:**

- 在不改写 `practice-reads.jsonl` 且不升级 Backend `PROTOCOL_VERSION` 的前提下，通过极简状态快照 `hint-state.json` 为所有支持会话关联的宿主提供统一的工作集管理（`clear` / `drop` / `pin` / `unpin` / `list`）。
- 通过两档分层渲染，在严格保持 1800 字符总上限和统一 `- {json}` 转义格式的前提下，让长对话默认保留约 9–11 条带可读标题的活跃候选。
- 复用一套唯一的 `working-set` 聚合规则（归属 `packages/backend/src/modules/practice-hints/working-set.ts`），确保 Backend `readRecentHints` 与离线 CLI `lore hint` 看到完全一致的工作集视图。

**Non-Goals:**

- 不使用字节偏移（byte offset）或第二份 JSONL 重放日志来管理 `practice-reads.jsonl`（该文件规模通常仅几 KB 至几十 KB，全量按行处理已足够快且逻辑更简单）。
- 不做按读取频次的黑盒启发式重排（保持 `pinned` 优先 + 最近倒序的可预测规则）。
- 不允许 `pin` 本会话从未 `lore get` 读过的 Practice ID（不查 Pack Store，避免绕过全文阅读）。
- 不修改 `SKILL.md` 去教模型主动删减已读约束，不引入桌面 GUI，不提前耦合 #325 的 Practice 语义触发字段。

## Decisions

### Decision 1: 用独立状态快照 `hint-state.json` + 整数行数水位，不做字节 offset 也不混写 `practice-reads.jsonl`

- **选择**：在 `~/.lorelum/sessions/<hostKey>/<sessionId>/hint-state.json` 存单份 JSON 快照（`0o600` 原子 temp-file + `rename`）：

  ```json
  {
    "clearedBeforeLine": 42,
    "droppedBeforeLine": {
      "issue-pr-etiquette.pull-request.write-the-pr-body": 45
    },
    "pinned": ["backend-engineering.state.guard-current-generation-writes"]
  }
  ```

- **行数水位定义**：读取 `practice-reads.jsonl` 后按 `\n` 切分，若末元素为空字符串则弹出（即标准换行结尾文件的 0-based 行列表 `lines`），当前行数为 `lines.length`。
  - 第 `i` 行的记录只有在 `i >= effectiveClearedBeforeLine` 且 `i >= (effectiveDroppedBeforeLine[id] ?? 0)` 时才视为活跃。
  - 若 `lines.length < state.clearedBeforeLine`（例如外部重建了更短的 `practice-reads.jsonl`），将 `effectiveClearedBeforeLine` 归零、忽略超出 `lines.length` 的 `droppedBeforeLine` 水位，防止永久隐藏新文件记录。
- **为什么不选字节 offset 或第二份 JSONL**：
  - `practice-reads.jsonl` 体积很小（300 条读取约 250 KB，全量读 < 0.5ms），不需要为性能做字节偏移；
  - 相比 `readAt` 时间戳，行号水位 100% 确定性（避免同毫秒 `get` → `clear` → `get` 或时钟回拨导致的乱序），且单份 JSON 快照无需日志重放，`cat` 一眼可读。
- **为什么不混写进 `practice-reads.jsonl`**：
  - 保持 `practice-reads.jsonl` 为纯净只追加事实日志，旧版读取方不受影响，且离线 `lore hint` 命令写入 `hint-state.json` 不与 Backend 正在追加的 `practice-reads.jsonl` 争用同一文件。

### Decision 2: 共享唯一聚合模块，保持 Backend HTTP `PROTOCOL_VERSION = 5` 不变

- **选择**：在 `packages/backend/src/modules/practice-hints/working-set.ts` 集中拥有 `practice-reads.jsonl` 行解析、`hint-state.json` 读写/校验与工作集聚合函数，并经 `packages/backend/src/client/index.ts` 导出供 CLI 的 `lore hint` 命令直接调用。
- **HTTP 协议零破坏**：
  - Backend 的 `practiceHintService.readRecentHints()` 调用同一聚合函数后，返回按 `[...pinnedActive, ...recentActive]` 排序的 `ReadHint[]`（仍然符合现有严格 `readHintSchema`，无需新增 `pinned` 字段或 bump `PROTOCOL_VERSION`）。
  - `lore hint list` 直接在本地调用同一聚合函数拿到完整 `HintWorkingSetView`（含 `pinned` ID 列表、每条 `pinned: boolean`、`historicalReadCount`、`hiddenCount`），不依赖 Backend 是否运行。

### Decision 3: `lore hint` 命令面、作用域与 `pin` 上限规则

- **命令名**：两级单数资源名词 `lore hint <list|clear|drop|pin|unpin>`，与 `lore pack`、`lore registry`、`lore reminder` 保持一致，避免 `lore session clear` 与 `compact-cursor.json`/`reminders/` 语义混淆，并把 `lore session` 留给未来整会话级管理。
- **Help 导航**：在 `packages/cli/src/help/navigation.ts` 中新增 `groupSummaries.hint = "Manage active session read-Practice hints"`，并收入 `advanced` 分组（不挤占 `start-here` 与日常高频 `knowledge` 入口），同时注册 `--host` / `--session` 成对约束与示例。
- **作用域严格校验**：
  - 显式传 `--host` 或 `--session` 时必须成对提供（缺其一直接报 `hint.session-required`），并通过 `sessionRefSchema` 校验（非法值报 `cli.invalid-invocation`）。
  - 均未提供时读取 `environment.LORELUM_HOST_KEY` 与 `environment.LORELUM_HOST_SESSION_ID`（优先使用 `CommandInvocation` 注入的 `environment`，方便单测隔离，默认 `process.env`）；均缺失时报 `hint.session-required`，绝不猜最近会话。
- **各子命令语义**：
  - `hint.list`：只读，若会话目录或 `practice-reads.jsonl` 不存在，返回空列表（退出码 `0`），不建目录。
  - `hint.clear`：若无 `practice-reads.jsonl` 且无 `hint-state.json`，直接幂等返回 `clearedCount: 0`（不建空目录）；否则原子写入 `{ clearedBeforeLine: lines.length, droppedBeforeLine: {}, pinned: [] }`。
  - `hint.drop <practice-id>`：若该 ID 当前不在活跃集中，幂等返回 `changed: false`（不建空目录）；否则原子更新 `droppedBeforeLine[id] = lines.length` 并从 `pinned` 中移除该 ID。
  - `hint.pin <practice-id>`：仅允许钉住当前活跃集中存在的 ID（否则返回 `hint.not-found`）；已置顶则幂等返回 `changed: false`；若当前有效 `pinned` 数量已达 `MAX_PINNED_HINTS = 3`，返回 `hint.pin-limit`；否则追加到 `pinned` 并原子写回。
  - `hint.unpin <practice-id>`：若不在 `pinned` 中幂等返回 `changed: false`；否则移除并原子写回（不隐藏该 Practice，仍留在普通活跃集中）。

### Decision 4: `renderReadHints` 两档分层渲染（前 3 条完整 + 剩余 `id + title`）

- **选择**：在 `packages/cli/src/practice-hints/render.ts` 保持 `maxCharacters = 1800` 与原有 3 行头部不变：
  1. 先计算全量按 `- {"id":...,"title":...,"appliesWhen":...}` 渲染是否放得进 1800 字符；若全部放得下，直接全部输出完整条目（短对话输出与现状逐字节一致）。
  2. 若全量完整格式超过 1800 字符：
     - **第一档（完整条目）**：依次加入最多 `MAX_DETAILED_HINTS = 3` 条完整 `- {"id":...,"title":...,"appliesWhen":...}` 条目（每条仍检查不超过 1800 字符上限）；恰好对齐 `MAX_PINNED_HINTS = 3`，保证全部置顶条目（或最近 3 条普通读取）均享有完整 `appliesWhen` 展示。
     - **第二档（紧凑 `id + title` 条目）**：对剩余未展示的活跃候选，用剩余字符预算依次追加 `- {"id":...,"title":...}`（省略 `appliesWhen`，`title` 同样截取 100 字符并通过 `JSON.stringify` 安全转义换行与引号），直至下一条放不下为止。
- **为什么选 `id + title` 而不是纯 ID**：纯 ID 虽然单条更短，但部分 Practice 的标题携带关键语义信息，保留 `title` 更利于模型判断是否需要 `lore get`；同时所有条目保持统一 `- {json}` 行格式与转义安全性，实测在常见长度下仍可在 1800 字符内展示约 9–11 条（较现状翻倍）。
- **测试同步**：更新 `packages/cli/src/hook/main-recovery.test.ts:189-198` 对两档 `- {json}` 行的断言，验证前 3 条含完整 `appliesWhen`、后续紧凑行省略 `appliesWhen` 且每条仍保留完整 `id` 与 `title`。

---

## Code-Level Architecture

### 现状与目标调用链

- **现状**：
  - 写入：`lore get` → Backend `POST /practice-hints/reads` → `practice-hints/service.ts` 追加 `practice-reads.jsonl`。
  - 读取：Host Hook → Backend `GET /practice-hints/sessions` → `practice-hints/service.ts` 全量倒序去重读 `practice-reads.jsonl` → CLI `renderReadHints()` 单档截取（~5 条）。
- **目标**：
  1. **读取链路（所有宿主自动受益）**：Host Hook → Backend `readRecentHints()` → `working-set.ts#loadHintWorkingSet()`（读 `practice-reads.jsonl` + 可选 `hint-state.json` → 应用行水位过滤与 `pinned` 置顶 → 返回有序 `ReadHint[]`）→ CLI `renderReadHints()`（1800 字符内两档渲染：前 3 条完整 + 剩余 `id + title`）。
  2. **离线管理链路（`lore hint`）**：`lore hint <subcommand>` → `packages/cli/src/practice-hints/hint-commands.ts`（解析并校验作用域）→ `working-set.ts`（`loadHintWorkingSet` / `clearHintWorkingSet` / `dropHintFromWorkingSet` / `pinHintInWorkingSet` / `unpinHintInWorkingSet`，直接复用 `createSessionService` 读写本地会话目录，不启动 Backend）→ 标准 CLI v2 text/JSON 输出。

### 拟议模块与关键接口

| 文件 | 变更类型 | 职责与不负责的内容 |
| --- | --- | --- |
| `packages/backend/src/modules/practice-hints/working-set.ts` | 新增 | 唯一拥有 `practice-reads.jsonl` 行解析、`hint-state.json` 校验/原子写回与工作集过滤/置顶/变更原语；不了解 CLI 参数、HTTP 路由或渲染文案。 |
| `packages/backend/src/modules/practice-hints/working-set.test.ts` | 新增 | 覆盖空会话、`clear` + 重新 `get`、`drop` + 取消置顶 + 重新 `get`、`pin` 上限 3 条 / 未读报错 / 幂等、`unpin`、损坏 `hint-state.json` 回退、截断文件自愈与私有权限 `0600`。 |
| `packages/backend/src/modules/practice-hints/service.ts` & `service.test.ts` | 修改 | `readRecentHints()` 改调 `loadHintWorkingSet()` 复用同一聚合逻辑（保留既有 `maxRecentHints = 100`、`MAX_RESPONSE_BYTES` 限制与错误映射）；补充工作集过滤与置顶集成测试。 |
| `packages/backend/src/client/index.ts` | 修改 | 导出 `working-set.ts` 的类型与操作函数供 CLI 直接复用。 |
| `packages/cli/src/practice-hints/render.ts` & `render.test.ts` | 修改 | 实现 1800 字符两档渲染（短会话不变，长会话前 3 条完整 + 剩余 `id + title`），补充短会话、长会话扩容、极端超长 ID 边界测试。 |
| `packages/cli/src/practice-hints/hint-commands.ts` & `hint-commands.test.ts` | 新增 | 定义 `hint.list`、`hint.clear`、`hint.drop`、`hint.pin`、`hint.unpin` 五个 `CommandDefinition`、作用域解析、text renderer 与错误映射；覆盖环境变量/显式参数/缺失作用域/各操作与 `--json` schema 校验。 |
| `packages/cli/src/registry.ts`、`packages/cli/src/help/navigation.ts`、`packages/cli/src/registry.test.ts` | 修改 | 注册 `createHintCommands()` 与 `hint` Help 导航元数据，更新 `registry.test.ts`。 |
| `apps/site/content/docs/reference/commands*.mdx`、`agent-setup*.mdx`、`docs/cli/README.md` | 修改 | 运行 `bun run cli-reference:generate` 同步命令参考，并在 `agent-setup*.mdx` 与 `docs/cli/README.md` 补充简洁用户说明与 CLI 索引。 |

关键类型与函数签名（位于 `packages/backend/src/modules/practice-hints/working-set.ts`）：

```ts
export const MAX_PINNED_HINTS = 3;

export interface HintWorkingSetState {
  readonly clearedBeforeLine: number;
  readonly droppedBeforeLine: Readonly<Record<string, number>>;
  readonly pinned: readonly string[];
}

export interface WorkingSetHintItem extends ReadHint {
  readonly pinned: boolean;
}

export interface HintWorkingSetView {
  readonly items: readonly WorkingSetHintItem[]; // pinned first, then recent active
  readonly pinned: readonly string[];
  readonly historicalReadCount: number;
  readonly hiddenCount: number;
  readonly lineCount: number;
}

export async function loadHintWorkingSet(
  sessions: SessionService,
  session: SessionRef,
): Promise<HintWorkingSetView>;

export async function clearHintWorkingSet(
  sessions: SessionService,
  session: SessionRef,
): Promise<{ readonly clearedCount: number; readonly clearedBeforeLine: number }>;

export async function dropHintFromWorkingSet(
  sessions: SessionService,
  session: SessionRef,
  practiceId: string,
): Promise<{ readonly id: string; readonly changed: boolean; readonly unpinned: boolean }>;

export async function pinHintInWorkingSet(
  sessions: SessionService,
  session: SessionRef,
  practiceId: string,
): Promise<{ readonly id: string; readonly changed: boolean; readonly pinnedCount: number }>;

export async function unpinHintInWorkingSet(
  sessions: SessionService,
  session: SessionRef,
  practiceId: string,
): Promise<{ readonly id: string; readonly changed: boolean; readonly pinnedCount: number }>;
```

### 维护演练

- **场景 A：未来 #325 为 Practice 引入语义触发节点，需要按节点筛选 `readRecentHints`**：
  - 筛选规则只需加在 `working-set.ts`（或消费 `loadHintWorkingSet` 输出的调用侧），`hint-state.json`、`lore hint` 命令面与两档渲染器均无需改动。
- **场景 B：未来 Lorelum Desktop 需要可视化展示并勾选/清空某会话已读候选**：
  - Desktop 可直接复用 `loadHintWorkingSet` 与 4 个变更原语（或调用 `lore hint ... --host ... --session ... --json`），数据结构与错误码完全稳定。

## Risks / Trade-offs

- **[Risk] 连续并发运行两条 `lore hint pin` / `drop` 命令可能产生后写覆盖前写** → **Mitigation**：`lore hint` 为用户显式低频交互操作，采用原子 temp-file + `rename` 保证文件绝不损坏（不额外引入文件锁状态机）；单会话串行使用下无竞态。
- **[Risk] `pin` 的条目被固定放在最前，若用户长期忘记 `unpin` 3 条超长条目，会占用前 3 个完整槽位** → **Mitigation**：硬限 `MAX_PINNED_HINTS = 3` 确保剩余预算仍可通过紧凑 `id + title` 展示多条最近普通读取；用户随时可通过 `lore hint list` 一眼看到 `[pinned]` 标记并用 `unpin` 或 `clear` 清理。
- **[Risk] 两档渲染后，第 4 条往后的候选省略了 `appliesWhen`** → **Mitigation**：保留完整 `id` 与可读 `title`（已远胜原单档方案下被直接截断丢失），模型判断可能相关时可直接 `lore get <id>` 读全文。

## Migration Plan

- **完全向后兼容**：现有所有会话目录均无 `hint-state.json`，读取侧遇到缺失文件直接按 `{ clearedBeforeLine: 0, droppedBeforeLine: {}, pinned: [] }` 处理；`practice-reads.jsonl` 与 Backend HTTP 协议 `PROTOCOL_VERSION = 5` 零改动。
- **回滚**：删除会话目录中的 `hint-state.json` 即可瞬间恢复纯历史读取行为，不影响任何已记录的 `practice-reads.jsonl`。
