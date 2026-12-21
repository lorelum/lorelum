# 优化 SKILL.md 的 `lore query` 指引：按独立风险边界拆查与读码后补查

本文件定义 Issue #350（优化共享 `SKILL.md` 的 `lore query` 拆分、触发时机与克制边界）的用户与 Agent 体验预期、具体交互示例、边界与非目标。可判定的对外行为契约见 [agent-integration spec](./specs/agent-integration/spec.md)。

## 目标、范围与非目标

- **目标**：消除跨宿主、跨模型普遍出现的“读源码前把所有关键词塞进 1 条大杂烩 `lore query`，随后读到新实现边界也不再补查”的检索退化现象；让 Agent 在面对多边界工程任务或源码暴露隐藏机制时，能够发出聚焦的单边界 `lore query` 并在读码后针对未覆盖风险边界补查，同时在单一简单任务中保持克制、不机械拆查或不必要地重复查询。
- **范围**：
  - 更新共享模板 `scripts/skill-guidance/content/skill.md.tmpl` 中 `## Find and read guidance` 的 `Unknown ID` 与查询时机/克制指引，并提供双边界示例；
  - 通过 `bun run skills:generate` 同步生成全部 8 个目标产物（`skills/lorelum/SKILL.md` 与 `plugins/{agy,claude,codex,cursor,omp,workbuddy,zcode}/lorelum/skills/lorelum/SKILL.md`）；
  - 更新 `scripts/skill-guidance/render.test.ts`、`docs/development/skill-guidance-fixtures.md` 与 `openspec/specs/agent-integration/spec.md`；
  - 基于 PR #357（`fix/issue-353-pack-catalog-budget`）的完整 Pack Catalog 基线，在至少两类真实宿主（如 Codex、Antigravity）上执行改前/改后对照验证并公开记录全部结果。
- **非目标**：
  - 不修改检索内核排序、Top-K 数量、`lore query` CLI 协议或 `--mode keyword` 规则；
  - 不修改 `SessionStart` / `compact` Pack Catalog 预算分配与 Hook 行为（由 Issue #353 / PR #357 负责）；
  - 不修改 `scripts/skill-guidance/profiles.ts` 中的 Skill `description` 触发语句、宿主目录能力差异或 `omp` 的 `{{todo}}` 协议；
  - 不在改动验证合入前修改对外站点文档（`apps/site/content/docs/`）。

## 正常路径与关键场景预期

### 场景 1：多独立风险边界任务（按边界拆查，避免大杂烩）

- **起点**：用户要求改造附件存储模块，需求同时涉及“远程下载限流/超时”和“本地并发安全写盘”；任务上下文已含 Pack Catalog，但没有直接匹配的单一 `Known ID`。
- **Agent 动作**：读取共享 `SKILL.md` 后，不把所有关键词拼成 1 条长查询，而是按独立风险边界分别发起聚焦查询，再对命中的候选 Practice 执行 `lore get <practice-id>`：

```sh
lore query "An outbound file download has no size limit or timeout and may stall workers. How should we bound remote fetches and retries?"
lore query "Concurrent writers update and replace local attachment files. How should we write files atomically and avoid partial reads?"
```

- **结果**：每条查询语义聚焦于单一机制，关键领域 Practice 进入前列并被完整读取，不被无关条目挤占。

### 场景 2：源码暴露未在需求中明说的新边界（先读码落地或读码后补查）

- **起点**：用户仅以业务口吻要求“修复插件重连与取消时的异常状态”或“支持商户 CSV 批量导入资产”，需求未提及源码中的 `this.generation` 代际变量或“CSV 允许传入本地文件路径”。
- **Agent 动作**：
  - 若需求只描述症状、看不清机制，Agent 可先阅读目标源码再发起首条 grounded `lore query`（在动笔改代码前完成检索）；
  - 若开局已基于业务需求查过一次（例如查流式导入背压与租户隔离），打开 `default-asset-import-strategy.ts` 发现用户输入可传本地路径后，不把开局查询当作终点，而是针对这个未被已读 Practice 覆盖的新边界补发 1 条聚焦查询：

```sh
lore query "Merchant CSV imports accept local file paths before copying assets. How should we contain untrusted paths and symlinks?"
```

- **结果**：新暴露的高风险实现边界被及时补查并命中对应 Practice（如路径隔离或代际防陈旧写），再由 `lore get` 完整阅读后用于实现与测试。

### 场景 3：命中 Catalog 中的 `Known ID` 入口（直读优先，不冲突）

- **起点**：在 PR #357 修复后，Catalog 完整呈现 `product-first-spec` 或 `code-review` 的入口 `lore get <practice-id>` 指令，当前任务匹配该入口。
- **Agent 动作**：仍按 `Known ID` 规则先直接执行 `lore get <practice-id>`（跳过首轮 `lore query` 与 `lore pack list --details`）。仅在后续进入源码或设计细节、出现入口 Practice 未覆盖的独立高风险边界时，才按上述规则发聚焦 `lore query`。
- **结果**：入口 Pack 触发率与直读纪律不受影响，且与拆查/补查规则平滑衔接。

### 场景 4：单一简单任务或常规编辑/测试循环（保持克制）

- **起点**：用户要求修复单一明确边界的问题（如单个字段映射错误、小范围文案修改或补充明确单测），不涉及多组独立高风险机制。
- **Agent 动作**：无重大工程决策时不触发 `lore query`；确有单一明确决策时最多发起 1 条聚焦查询，不为了形式拆成多条，也不在每次编辑文件或运行测试时重复查询。
- **结果**：不引入无意义的多次检索、额外延迟或上下文膨胀。

## 失败与退化边界

| 场景 | 可见结果与约束 | 恢复与保留 |
| --- | --- | --- |
| 改码任务先读源码后容易忘查 | 模板明确约束“先读目标源码以落定问题后，在实现前执行查询”，评测覆盖弱/强模型是否出现漏查退化 | 若实测出现漏查回归，先收紧模板措辞再重新评测，不静默放行 |
| 长对话（30–60 轮）跨多个阶段 | 采用按“每个独立未覆盖风险边界最多 1 次”的边界约束，而非全局硬上限数字，避免后半段合法新边界被误拦 | 后续新阶段遇到新边界仍可正常补查；已覆盖边界不重复查询 |
| `lore query` 返回 `preparing`/`indexing` 或阻断错误 | 沿用现有恢复路径与 `references/semantic-query-recovery.md`，不自动退回 `--mode keyword` | 恢复就绪后重试原聚焦查询 |
| 修改模板后未重新生成宿主 Skill | `bun run skills:check` 与 `bun test` 立即失败并指出漂移文件 | 运行 `bun run skills:generate` 同步全部 8 个目标并一起提交 |

## 默认值、归属与不变契约

- **默认值与配置**：不新增用户配置项、环境变量或 CLI 参数；新指引对所有 8 个生成的 Skill 目标默认生效。
- **归属**：`scripts/skill-guidance/content/skill.md.tmpl` 是共享查询指引的唯一源码；`scripts/skill-guidance/profiles.ts` 仅保留宿主原生 `description`、Catalog 可见性策略与 `omp` 的 `{{todo}}` 协议。
- **不变契约**：
  - `Known ID` 直读优先级（跳过 `lore query` 与 `lore pack list --details`）不变；
  - 使用任何 Practice 前必须 `lore get <practice-id>` 读取全文的规则不变；
  - 8 个目标共用同一份 `references/semantic-query-recovery.md`，普通 6 目标（`generic`、`claude`、`codex`、`cursor`、`workbuddy`、`zcode`）除 `description` 外保持正文完全一致；
  - 模板增幅保持精简（约增加 4–6 行），不导致 `SKILL.md` 显著膨胀。
