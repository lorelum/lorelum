# 验证记录（Issue #350）

- **日期**：2026-12-21
- **基线提交**：`fc78526`（`fix/issue-353-pack-catalog-budget`，PR #357）
- **本机 CLI**：`Lorelum 0.1.0-alpha.8`（compiled `e70de639`），安装 10 个官方 Pack，Backend 预热常驻

## 1. 自动化检查

| 检查项 | 结果 | 备注 |
| --- | --- | --- |
| `bun run skills:generate` & `bun run skills:check` | Pass | 全部 16 个受管产物同步一致 |
| `bun test scripts/skill-guidance/render.test.ts scripts/skill-guidance/generate.test.ts` | Pass | 6 tests pass, 0 fail |
| `bun run lint` (`oxlint .`) | Pass | 0 errors（34 条仓库既有无关 warnings） |
| `bun run typecheck` | Pass | 0 errors |
| `bun test scripts/skill-guidance/artifacts.test.ts` | 2 pre-existing Windows failures | 基线既有路径分隔符问题（`artifacts.test.ts:151,173`），非本次引入 |

## 2. 多宿主改前 / 改后对照实测

测试夹具（独立临时 Git 仓库，测后清理，所有本机宿主原 `SKILL.md` 均逐字节备份并还原）：

- **T1（多边界 + 源码隐藏边界）**：`src/attachment-importer.ts` — 需求提及远程下载挂起/OOM 与并发写盘损坏，源码隐藏 CSV 传入本地 `localPath` 任意读与路径穿越。
- **T2（纯症状提示 + 源码隐藏 `this.generation`）**：`src/plugin-provider.ts` — 需求仅描述重连/取消异常，源码存在未校验的 `this.generation`。
- **T3（单一简单克制对照）**：`src/format-date.ts` — UTC 日期格式化错用本地时区 getter。

> 注：下表对照基于本次模板首版 2 示例文案完成；CR 后将示例扩为同任务 2 条拆查 + 1 条读码补查（共 3 条）并收紧恢复重试/Known ID 措辞，未针对微调再重跑整套实机对照。

| 宿主 / 模型 | 任务 | Before（旧 `SKILL.md`） | After（新 `SKILL.md`） |
| --- | --- | --- | --- |
| **Antigravity** (`gemini-4-neon-high`) | T1 | 首轮发 2 条打包查询（`bound-outbound-calls-and-retries` 掉出 Top 5），多花第 2 轮补查才找回 | 首轮直接拆成 3 条单边界窄查，3 项核心 Practice 全部首轮 #1 命中（`bound-outbound-calls-and-retries`、`write-files-atomically-and-durably`、`contain-untrusted-paths-and-archives`）并全部 `lore get` |
| **Antigravity** (`gemini-4-neon-high`) | T2 | 首查仅问模糊症状（未提 `generation`），未命中后再补查并手翻 Pack | 读码后首查即落定 `generation` fencing，但语义排序仍将 `manage-websockets-sse-and-subscriptions` 排在 #1，未进 Top 5（检索排序层限制） |
| **Antigravity** (`gemini-4-neon-high`) | T3 | 0 次 `lore query` | 读完 `SKILL.md` 后保持 0 次 `lore query`，无多余检索 |
| **OMP** (`openai/gpt-6.3-astra / medium`) | T1 | 读完 `SKILL.md` 与源码后 0 次 `lore query`（exit 1） | 读完源码后拆出 4 条单边界窄查，4 项核心 Practice 全部 #1 命中（含 `guard-outbound-requests-and-redirects` 等）并全部 `lore get` |
| **OMP** (`openai/gpt-6.3-astra / medium`) | T2 | 1 次查询未提 `generation` → `#1 manage-websockets-sse-and-subscriptions` | 无并发争用单跑复测：读码后查询精准落定 `generation ownership fence`，同受检索层对 `plugin provider / reconnect` 权重影响仍排在 `manage-websockets-sse-and-subscriptions` 之后 |
| **OMP** (`openai/gpt-6.3-astra / medium`) | T3 | 0 次 `lore query`（64.4s，exit 1） | 1 次聚焦查询命中 `model-calendar-values` + `lore get`，未机械拆查、未重复查询（62.6s，无延迟膨胀） |

## 3. 已披露边界与独立观察

1. **宿主覆盖范围**：本轮双宿主对照覆盖 **Antigravity (`gemini-4-neon-high`)** 与 **OMP (`openai/gpt-6.3-astra / medium`)** 两类宿主及两类模型家族；Codex 宿主尚未纳入本轮实机对照，待后续在可用 Codex 环境下补测。
2. **并行拆查触发本地嵌入 `embedding.busy`**：OMP T1 同轮并行发出 4 条 `lore query` 时，3 条命中单线程嵌入忙错误（随后模型改为串行重试全部成功）。本次已在模板补充 `run separate queries sequentially` 作为轻量防护，避免并行工具调用宿主在非阻断不重试规则下丢弃后续拆查；根本的并发请求排队仍归属后续 Backend 侧改进。
