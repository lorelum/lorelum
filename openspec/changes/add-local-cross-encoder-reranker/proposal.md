# Proposal: 扩展自研 `native/embed` 原生支持本地多语言 Cross-Encoder Reranker 并接入 Stage-2 精排

## Change Type

引入新的本地模型架构与查询期第二阶段精排能力（扩展自研 C++ 引擎 `native/embed` 原生支持 XLM-RoBERTa / BERT + SentencePiece Unigram 分词与序列分类打分头，以 `bge-reranker-v2-m3` Q4_0 作为固定本地精排模型接入 Phase 1 预留的 `QueryRerankerPort`），作为解决多 Pack 混装跨技术栈串台问题（Issue #377）的**第二阶段（收口阶段）**。

## Why

Phase 1（PR #380）通过加固 Stage-1 检索架构，将 11 个官方 Pack（229 条 Practice）32 题评测的 `MRR` 从 `0.880` 提升至 `0.917`、`Recall@15` 从 `96.4%` 提升至 `99.0%`（`Recall@20` 达 `100.0%`）、复现集跨栈污染率@5 从 `35.0%` 降至 `20.0%`，并保留了 `5/5` 背景词诱饵反例 Top-1。

但实测也已确认：97M 双塔编码器（`granite-embedding-97m-multilingual-r2`）独立编码查询与文档，在多 Pack 混装的跨栈/跨领域复现题上存在结构性精度上限（Top-5 仍残留约 `20.0%` 跨栈污染）。而在同一 32 题基准上的 4 模型实测表明，对 Stage-1 输出的高覆盖候选池（`Recall@15 = 99.0%`）引入本地多语言 Cross-Encoder `BAAI/bge-reranker-v2-m3`（Q4_0，Apache-2.0）进行 query-document 联合交叉注意力精排并配合 3:1 RRF 融合，可在不依赖任何技术栈词表与 `SKILL.md` 软触发的前提下，将跨栈污染率@5 进一步压至 `≤ 10.0%`，同时把 `All R@5` 推升至 `~92%`、`MRR` 推升至 `~0.93+`。

## What Changes

1. **扩展自研 `native/embed`（`lore-model`）原生支持 XLM-RoBERTa Cross-Encoder Reranker**：
   - 在 `core/gguf.h/.cpp` 扩展支持 `general.architecture = "bert"`（XLM-RoBERTa 序列分类布局，含 `position_embd`、`token_types`、`cls.weight/bias`、`cls.output.weight/bias`）及 `GgmlType::Q6_K` 行反量化（覆盖 `bge-reranker-v2-m3-Q4_0.gguf` 中唯一非 Q4_0/F32 的 `token_embd.weight` 张量）；
   - 新增 `core/spm_tokenizer.h/.cpp` 实现 SentencePiece Unigram（`tokenizer.ggml.model = "t5"`）Viterbi 分词、XCDA `precompiled_charsmap` 规范化及 XLM-RoBERTa 双段输入编码（`<s> + query + </s></s> + doc + </s>`）；
   - 新增 XLM-RoBERTa 推理后端（复用既有 x86-64 多指令集 `gemm_q8_q4_packed` AVX2/AVX-VNNI/AVX-512 与 macOS Accelerate/Metal 能力，外加末层 CLS 裁剪优化 `n_q = 1`）；
   - 沿用单一 `lore-model` 可执行文件与二进制 stdio 帧协议，新增 `--mode rerank` 与 `OP_RERANK` / `OP_SCORES` 帧，不引入额外外部可执行文件或第三方运行时依赖。
2. **固定本地 Reranker 模型管理与独立生命周期（`packages/backend`）**：
   - 固定采用 Apache-2.0 许可的 `bge-reranker-v2-m3-Q4_0.gguf`（`422,156,704` bytes，固定 SHA-256 校验与断点续传下载），与 Embedding 共用用户级模型缓存目录与校验机制；
   - 由独立受控 `lore-model --stdio --mode rerank` 子进程托管，拥有独立 60 秒空闲内存回收与有界并发排队，确保 Reranker 异常/超时绝不影响 Embedding 进程或正在进行的索引构建；
   - 新增可选用户配置段 `reranker`（`enabled`、`threads`、`timeoutMs`、`modelPath`、`download`），并在 `lore model status`（含可选 `reranker` 状态段）与 `lore model unload` 中提供可观测性与统一内存释放。
3. **非阻塞、无损降级的 Stage-2 精排接入（`packages/engine` & `packages/backend`）**：
   - 在 `packages/engine/src/query/rerank.ts` 补齐确定性 `blendRerankWithStage1`（3:1 RRF 轻量融合 + 确定性破同分），并在 `ContentAddressedSemanticRuntime` 的完整 `rrf60` 语义检索路径注入 `QueryRerankerPort`；
   - 当 Reranker 尚未下载、正在准备、禁用、超时或运行失败时，**绝不阻塞或让 `lore query` 报错**，而是按需触发一次后台准备并立即无损返回 Stage-1 结果；就绪后自动生效。
4. **端到端验证与双语文档**：
   - 使用 Phase 1 固化的 `packages/engine/benchmarks/multi-pack-retrieval.bench.ts` 在真实 11-Pack（229 条 Practice）32 题基准上对拍自研 C++ 引擎的 logit 一致性与端到端指标；
   - 实施验收完成后同步更新 `apps/site/content/docs/reference/model.mdx` / `model.zh.mdx` 及 `native/embedding/README.md`。

## Non-Goals

- **不改变 `lore query` 的 CLI 参数、退出码、JSON/text 结果结构、keyword 离线行为或已发布语义索引（`encodingId` / `profileId`）**。
- **不在 `lore pack install`、`lore index build/rebuild` 或 `--mode keyword` 路径加载 Reranker**（Reranker 仅服务于完整 `rrf60` 语义查询的 Top-K 精排）。
- **不引入硬编码技术栈/领域词表、Pack 白名单或 `SKILL.md` 软触发规则**。
- **不在本变更中引入 Windows/Linux CUDA GPU 后端或 `--pack <name>` 过滤**（两者均为独立正交变更）。
