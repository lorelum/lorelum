# Design Notes: Fair Pack Catalog Budget

## 1. Host Budget Audit & Why `8_000` Characters

此前 `packages/cli/src/hook/pack-catalog.ts` 将 `DEFAULT_MAX_CHARACTERS` 设为 `4_000`，注释依据为 `plugins/codex/lorelum/hooks/hooks.json` 中的 `"additionalContextLimit": 5000`。但核对 Codex 源码（`codex-rs/hooks/src/output_spill.rs`）可知该字段单位是**近似 token**（非字符）：默认值 `2,500 tokens`（约 10,000 英文字符），配置值 `5,000 tokens`（约 20,000 英文字符）。

汇总当前全部受支持宿主的真实上限：

| 宿主 | 上限机制 | Catalog 8,000 字符 / 18,000 UTF-8 字节（含附加项）余量 |
| --- | --- | --- |
| Codex | `additionalContextLimit: 5000`（近似 token，按 `ceil(UTF-8 字节数 / 4)` 估算，对应 `20,000` UTF-8 字节） | 18,000 UTF-8 字节 + 最多 400 字全多字节更新提醒（1,202 字节）= `19,202 <= 20,000` 字节（≤ 4,801 tokens）；compact 恢复共享 18,000 字节（≤ 4,500 tokens），中英混排或全中文均不触发 spill |
| Claude Code | Hook `additionalContext` 上限 `10,000` 字符 | 8,000 + 402 更新提醒 = `8,402 <= 10,000`；compact 共享上限 `8,000 <= 10,000` |
| Antigravity (`agy`) | `injectSteps` `systemMessage` | 8,000 字符无宿主截断；compact 恢复共享 `8,000` |
| Oh-My-Pi (`omp`) | `MAX_CATALOG_CHARS` 同步调整为 `8_000`；`MAX_STDOUT_BYTES = 32_768` | 即使全 CJK 3 字节 UTF-8（~24 KB）加 JSON 封装仍低于 32 KB |
| WorkBuddy / ZCode / Cursor | 无 `additionalContextLimit` 字段，由 CLI `DEFAULT_MAX_CHARACTERS` 控制 | 共享 `8_000` 字符上限 |

选定 `8_000` 字符（而非更高值）的依据：

1. 当前 10 个官方 Pack 完整渲染为 `5,342` 字符，在普通启动（`8,000`）与满候选 compact 恢复（`8,000 - 1,802 = 6,198`）下都能零截断完整展示，且仍预留约 50% 的增长空间。
2. 叠加最多 `400` 字符自动更新提醒与 `\n\n` 后为 `8,402` 字符，在 Claude Code `10,000` 字符硬上限之下保持 ~1,600 字符安全余量，同时低于 Codex 未配置限额时的默认值（`2,500 tokens` ≈ 10,000 英文字符）。

## 2. Fair Allocation Algorithm (`renderPackCatalog`)

`packages/cli/src/hook/pack-catalog.ts` 采用两段式、确定性、无额外状态的 max-min fair（water-filling）分配：

1. **快速路径**：若所有去重排序后的 Pack 完整渲染加上 Header/Intro/Footer `<= maxCharacters`，直接返回完整输出（无截断提示）。
2. **极紧预算兜底**：
   - 若 `preservedContext = renderContext("", TRUNCATION_NOTE)` 自身已超过 `maxCharacters`，退回到 `truncate(MINIMAL_TRUNCATION_CONTEXT, maxCharacters, "\n[Catalog truncated]")`。
   - 计算 `bodyBudget = Math.max(0, maxCharacters - preservedContext.length - 2)`。
   - 若所有 Pack 仅名称行（`- <name>`）加条目间 `\n` 的总长度 `> bodyBudget`，按字典序依次纳入装得下的完整名称行（不切断名称）。
3. **Water-filling 公平配额分配**：
   - 先为全部 $N$ 个 Pack 预留必选名称行长度 `minLen[i]` 与 $N - 1$ 个条目分隔符 `\n`。
   - 对剩余预算 `remainingExtra`，计算每个 Pack 除名称行外还需的摘要字节数 `need[i] = fullLen[i] - minLen[i]`。
   - 循环将 `remainingExtra` 均分给所有尚未满足的 active Pack：需求小于等于均分的 Pack 取走精确 `need[i]` 并退出 active，未用余量自然流向更长的 Pack；当 `remainingExtra < active.length` 时按序补齐余数 1 字符并结束。
4. **单条目配额内渲染**：
   - 若 `extra[i] === need[i]`，直接使用完整渲染结果。
   - 否则在 `extra[i]` 字符内按以下顺序填入（均保留完整 `- <name>`）：
     - 若存在 `appliesTo` 且无 `description`，尽可能保留完整或安全截断的 `Stack scope` 行。
     - 若两者皆存在：优先完整保留 `Stack scope` 行，除非该行本身异常冗长（导致剩余空间不足以容纳最短有效 `Description` 行，且 `Stack scope` 自身超出合理占比），此时先为 `Stack scope` 分配上限再把主要空间留给 `Description`（优先保住入口 `lore get` 指令）。
     - `Description` 截断采用 `...` 后缀，优先在附近空白边界收尾（避免把英文词或 `lore get <id>` 切碎），并保护 UTF-16 代理对不被劈开。

## 3. OMP Bridge Versioning Trade-Off

`plugins/omp/lorelum/extensions/catalog.ts` 当前校验 `response.additionalContext.length > MAX_CATALOG_CHARS`，本次同步将 `MAX_CATALOG_CHARS` 从 `4_000` 调整为 `8_000`。

放弃引入请求侧 `maxCharacters` 或版本协商字段的原因：

- 旧版 CLI 的 `isOmpBridgeRequest` 使用严格字段白名单，新扩展若增加未知字段会触发旧 CLI 返回 `{}`，反而扩大回退逻辑复杂度；
- CLI 与 OMP 插件同源发布，升级 OMP 插件即可恢复匹配；在短暂跨版本混用窗口内，旧扩展已有明确非阻塞诊断且不阻断会话，无需为过渡兼容增加长期协议状态。
