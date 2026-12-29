# Design: 原生 XLM-RoBERTa Cross-Encoder Reranker 引擎与 Stage-2 接入

## Context & Verified Ground Truth

本设计基于对当前 `origin/main`（已合入 PR #380 的 `QueryRerankerPort` 与 #381）及真实 `gpustack/bge-reranker-v2-m3-GGUF`（`bge-reranker-v2-m3-Q4_0.gguf`）GGUF 文件头的实测解析：

### 固定模型规格（实测 GGUF Header）

- **模型**：`BAAI/bge-reranker-v2-m3`（Apache-2.0），量化文件 `bge-reranker-v2-m3-Q4_0.gguf`
  - 大小：`422,156,704` bytes（~402.6 MiB）
  - SHA-256：`6d9e23b0765d4e250b697657ddaef1ca0b1fd7d150d910940eb35f673590e267`
- **GGUF 元数据**：
  - `general.architecture = "bert"`（568M，XLM-RoBERTa sequence-classification GGUF 映射）
  - `bert.block_count = 24`，`bert.embedding_length = 1024`，`bert.feed_forward_length = 4096`，`bert.attention.head_count = 16`（`head_dim = 64`），`bert.attention.layer_norm_epsilon = 1e-5`，`bert.attention.causal = false`，`bert.context_length = 8192`
  - 分词器：`tokenizer.ggml.model = "t5"`（SentencePiece Unigram），词表大小 `250,002`，含 `tokenizer.ggml.tokens`、`tokenizer.ggml.scores`（float32）、`tokenizer.ggml.token_type`、`tokenizer.ggml.precompiled_charsmap`（237,539 bytes XCDA 规范化表），`add_space_prefix = true`，`remove_extra_whitespaces = true`，`bos = 0` (`<s>`)、`pad = 1` (`<pad>`)、`eos = 2` (`</s>`)、`seperator = 2` (`</s>`)、`unk = 3` (`<unk>`)、`cls = 0`
- **张量布局与量化分布（393 个张量）**：
  - `token_embd.weight [1024, 250002]`：**`Q6_K`**（全模型唯一 `Q6_K` 张量，仅用于行查表，不参与 GEMM）
  - `position_embd.weight [1024, 8192]`：`F32`（`convert_hf_to_gguf.py` 已对齐 0-based 位置下标，实现阶段须逐 token 与参考实现核验）
  - `token_types.weight [1024]`：`F32`（1D，单 segment 偏置）
  - `token_embd_norm.{weight,bias} [1024]`：`F32`
  - 每层 `blk.{0..23}`：
    - `attn_q / attn_k / attn_v / attn_output`：`weight` 为 **`Q4_0`**、`bias` 为 `F32`
    - `attn_output_norm.{weight,bias}`：`F32`（Post-LN）
    - `ffn_up [1024, 4096]`、`ffn_down [4096, 1024]`：`weight` 为 **`Q4_0`**、`bias` 为 `F32`（激活函数为 GELU）
    - `layer_output_norm.{weight,bias}`：`F32`（Post-LN）
  - 分类打分头：
    - `cls.weight [1024, 1024]`（`Q4_0`）+ `cls.bias [1024]`（`F32`）→ `tanh`
    - `cls.output.weight [1024]`（`F32`）+ `cls.output.bias [1]`（`F32`）→ 标量 FP32 logit

---

## Architectural Decisions

### 1. 复用单一 `lore-model` 二进制 + 独立 Reranker 子进程

- **为什么不新造第二个可执行文件（如 `lore-rerank`）**：
  - `native/embed` 已经拥有跨 macOS / Linux / Windows 的完整构建、静态链接、签名信任锚（`manifest.json`）与发布归档链路；在 `lore-model` 中增加 `--mode rerank`（默认保持 `--mode embed`）可复用 100% 构建、签名、父进程保活（`_Exit(0)`）和 stdio 帧传输代码，零新增发布工件。
- **为什么在 Backend 中使用独立子进程托管 Reranker（而非塞进 Embedding 进程）**：
  1. **内存隔离与按需启动**：建索引/装包只启动 63 MiB Embedding 进程，绝不加载 403 MiB / 555 MiB RSS 的 Reranker；
  2. **独立 60 秒空闲回收**：Embedding 与 Reranker 各自按真实使用频率释放内存；
  3. **故障域隔离**：Reranker 超时、OOM 或崩溃只会触发本次查询无损退回 Stage-1 并回收 Reranker 子进程，绝不会连带杀死健康的 Embedding 进程或中断后台索引构建。

### 2. `native/embed` 核心扩展（XLM-RoBERTa + SentencePiece Unigram）

#### 2.1 GGUF 加载器与 `Q6_K` 行反量化（`core/gguf.h/.cpp`）

- 新增 `ModelArch { MODERN_BERT, BERT_RERANKER }` 与 `BertRerankHParams`（或统一扩展 `GgufModel` 支持按 `general.architecture` 分流校验）：
  - `"modern-bert"` 保持既有逻辑与严格校验零改动；
  - `"bert"`（且存在 `cls.weight` 与 `cls.output.weight`）解析 `bert.*` 超参数、`tokenizer.ggml.model`、`tokenizer.ggml.scores`、`tokenizer.ggml.precompiled_charsmap`、`tokenizer.ggml.seperator_token_id`、`tokenizer.ggml.unknown_token_id`、`tokenizer.ggml.cls_token_id`，并校验 24 层 Post-LN BERT + 分类头张量形状。
- 在 `GgmlType` 中新增 `Q6_K = 14`（`BlockQ6_K` 固定 210 字节对应 256 元素：`ql[128] + qh[64] + scales[16] + d[2]`），仅实现 `dequant_row_q6_k` 用于 `token_embd.weight` 查表与 `dequantize_to_f32`（不涉及 GEMM）。

#### 2.2 SentencePiece Unigram 分词器（`core/spm_tokenizer.h/.cpp`）

- 实现兼容 `llama.cpp` (`LLAMA_VOCAB_TYPE_SPM` / `t5`) 与 HuggingFace `XLMRobertaTokenizer` 的无依赖 C++20 分词器：
  1. **XCDA 规范化**：解析 `tokenizer.ggml.precompiled_charsmap`（Double-Array Trie + normalized string pool）做与 SentencePiece 完全一致的 NFKC/全角/空白规范化，并处理 `remove_extra_whitespaces` 与 `add_space_prefix`（空格替换为 `▁` U+2581）；
  2. **Trie + Viterbi 动态规划**：用前缀 Trie 存储 250,002 个词元及其 `scores[id]`，对规范化后的 UTF-8 字符串按字节/码点运行线性时间 Viterbi 最优切分，未登录字符回退 `<unk>`（id `3`）；
  3. **XLM-RoBERTa 句对拼接与安全截断**：
     - 拼接格式：`[bos(0)] + query_tokens + [eos(2), sep(2)] + doc_tokens + [eos(2)]`；
     - 默认 `max_context = 512`（远大于 Practice card 的 120–260 tokens，且把二次方注意力工作区牢牢压在 ~16 MB 内）；
     - 超过 `max_context` 时优先保全 `query_tokens`（最多占 `max_context / 2 - 4`），优先截断 `doc_tokens` 尾部，绝不因长卡片导致 `LORE_EMBED_ERR_CONTEXT` 而放弃精排。

#### 2.3 XLM-RoBERTa 推理执行器（x86-64 CPU + macOS Accelerate / Metal）

- **通用前向图（每对 `(query, doc)` 输出 1 个 FP32 logit）**：
  - Embedding + Position + TokenType + `token_embd_norm`（带 bias 的 LayerNorm）；
  - 层 `0..22`（Post-LN Transformer Block）：
    - 合并或顺序投影 `Q, K, V`（复用 `Q8_0 × Q4_0` 打包量化 GEMM `gemm_q8_q4_packed` + bias）；
    - 16 头双向多头注意力（`head_dim = 64`，`scale = 1/8 = 0.125`，无 RoPE，无因果掩码）；
    - `attn_output` + 残差 + `attn_output_norm`；
    - `ffn_up`（`1024 -> 4096`）+ 精确 GELU（`0.5 * x * (1 + erf(x / sqrt(2)))`）+ `ffn_down`（`4096 -> 1024`）+ 残差 + `layer_output_norm`；
  - **末层 `l = 23` CLS 裁剪优化**：分类头仅消费位置 `0`（`<s>`），因此第 23 层只对 `q = 0` 计算 `Q[0]`、`attn_out[0]`、`FFN[0]` 与 `layer_output_norm[0]`，零误差省去末层约 95% 的线性与 FFN 计算；
  - **分类头**：`h = tanh(cls.weight @ x[0] + cls.bias)` → `logit = dot(h, cls.output.weight) + cls.output.bias[0]`。
- **跨平台后端分工**：
  - **`win32-x64` / `linux-x64`**：新增 `backends/cpu_x64/rerank_x64_backend.cpp`，直接复用 `dispatch.h` 的 `pack_q4_0_weights` / `quantize_a_q8_0` / `gemm_q8_q4_packed` / `sgemm_packed` / `softmax_inplace` 及 `cpu::QueryPool`；对一个 query 的 `K` 条候选按 LPT（长序列优先）在线程池并行执行，避免单序列多线程同步开销；
  - **`darwin-arm64`**：新增 `backends/cpu/rerank_accelerate_backend.cpp`（Accelerate `cblas_sgemm` + 多候选并发）及 `backends/metal/rerank_metal_backend.mm`（Metal FP16 `MPSMatrixMultiplication` + 双向 Attention，沿用既有 Metal 管线与自动 CPU 回落）。

#### 2.4 C ABI 与 Stdio 帧协议扩展

- `native/embed/include/lore_embed.h` 新增：
  - `lore_rerank_engine` 不透明句柄与 `lore_rerank_open` / `lore_rerank_close` / `lore_rerank_active_device` / `lore_rerank_max_context` / `lore_rerank_score_batch(engine, query, query_len, docs, doc_lens, doc_count, out_scores, err_buf, err_buf_size)` / `lore_rerank_tokenize_pair`（对拍单测用）。
- `native/embed/cli/protocol.h` & `main.cpp`：
  - CLI 参数新增 `--mode embed|rerank`（省略时默认 `embed`，完全向后兼容）；
  - 新增帧操作码：
    - `OP_RERANK = 7`：`[req_id:u32][query_len:u32][query_utf8][count:u32]([doc_len:u32][doc_utf8])*`（`1 <= count <= 64`）；
    - `OP_SCORES = 8`：`[req_id:u32][count:u32][float32[count]]`（要求全部为有限浮点数）。
  - 复用 `OP_READY`（`[device_code:u8][dims_or_1:u32][max_context:u32]`）、`OP_PING/PONG`、`OP_ERROR` 与 60 秒 `--idle-sleep-s` 自动回收。

### 3. Engine 3:1 RRF 融合与 Backend Reranker 服务接入

- **Engine（`packages/engine/src/query/rerank.ts`）**：
  - 保留 Phase 1 已验证的 `QueryRerankerPort`、`RerankCandidate`、`formatRerankCard`、`resolveRerankedSelection`；
  - 新增纯函数 `blendRerankWithStage1(candidates, rawScores, { rerankWeight = 3, stage1Weight = 1, k = 60 })`：
    1. 先按 `rawScores` 降序（同分按 `stage1Rank` 升序）得到每个候选的 0-based `rerankRank`；
    2. 计算融合分 `rerankWeight / (k + rerankRank) + stage1Weight / (k + stage1Rank)`；
    3. 按融合分降序排序，破同分依次按 `rawScore` 降序 → `stage1Rank` 升序 → `practiceId` 无 locale 字典序升序，返回 `RerankResultItem[]`。
- **Backend Reranker Service（`packages/backend/src/modules/reranker/`）**：
  - 复用与 `embedding` 对称的资源准备、固定 SHA-256 校验与断点续传下载器（`prepareModel` 直接参数化 `artifact` 与缓存路径，不复制下载逻辑！）；
  - 独立管理 `lore-model --stdio --mode rerank` 子进程生命周期：
    - **非阻塞准备触发**：查询期调用 `tryRerank(request, signal)` 时：
      - 若 `enabled === false` 或 `candidates.length <= 1`：立即返回 `[]`（零开销走 Stage-1）；
      - 若 `state === "unloaded"`：当 `download.enabled` 或已存在缓存/显式 `modelPath` 时，异步触发 `beginLoad()`（每个 daemon 生命周期内对同一失败不反复刷重试，直到显式 `lore model load` 恢复），本次查询立即返回 `[]`；
      - 若 `state === "loading" | "unloading" | "failed"`：立即返回 `[]`；
      - 若 `state === "ready"`：在 `Math.min(reranker.timeoutMs, remainingCallerBudget)` 内入队执行 `OP_RERANK`；成功则调用 `blendRerankWithStage1` 返回排序后的 `RerankResultItem[]`；超时、队列满或子进程异常时记录结构化告警日志并回收故障子进程，向 Engine 返回 `[]` 实现无损退回 Stage-1。
  - **在 `ContentAddressedSemanticRuntime.queryTarget` 接入**：
    - 仅对**完整 `rrf60` 语义查询**（`policy.ranking === "rrf60"` 且 `complete` 路径）传入 `rerankOptions: { reranker, candidateWidth }`；
    - `candidateWidth` 锁定为 `15`（真机 11-Pack 32 题基准实测对比 `K=12` vs `K=15`：`K=15` 将 `Repro Contam@5` 从 `20.0%` 降至 `10.0%`、`All R@5` 升至 `93.2%`、`Symptom R@5` 升至 `93.3%`，显著优于 `K=12` 的 `15.0%` / `90.6%` / `83.3%`）；
    - `partial` 路径、`ranking === "vector"`、空语料均不调用 Reranker。

### 4. 配置、可观测性与协议版本

- **用户配置 `~/.lorelum/config.yaml`（新增可选 `reranker` section，校验规则对齐 `embedding`）**：
  ```yaml
  reranker:
    enabled: true # 默认 true
    threads: 4 # 1..64，默认 4
    timeoutMs: 8000 # 100..60000，单次查询精排预算，默认 8000
    modelPath: /abs/path # 可选，显式本地 GGUF（仍须通过固定大小与 SHA-256 校验）
    cacheDirectory: /abs/dir # 可选，默认 ~/.lorelum/models
    download:
      enabled: true
      url: https://huggingface.co/gpustack/bge-reranker-v2-m3-GGUF/resolve/<pinned-commit>/bge-reranker-v2-m3-Q4_0.gguf
      connectTimeoutSeconds: 30
      stallTimeoutSeconds: 60
      maxAttempts: 3
  ```
- **状态可观测与协议兼容**：
  - `modelStatusSchema`（`lore model status`）增加可选 `reranker` 字段（`enabled`, `state: "disabled" | "unloaded" | "loading" | "ready" | "unloading" | "failed"`, `device`, `threads`, `progress?`, `error?`, `resource?`）；
  - `lore model load` 加载 Embedding 后，若 `reranker.enabled` 同步确保 Reranker 准备完成（显式等待入口，方便离线预热与失败恢复）；
  - `lore model unload` 与 `daemon.shutdown` 同时等待并卸载 Embedding 与 Reranker 子进程；
  - 因 `modelStatusResultSchema` 新增可选字段且 `RuntimeRecord` 携带 `reranker` 配置快照，将 Backend 内部协议 `PROTOCOL_VERSION` 从 `6` 递增为 `7`（沿用既有 `backend.protocol-mismatch` 明确提示升级重启）。

---

## Verification Plan & Gates

1. **Tokenizer & Logit 数值对拍门禁（C++ `lore-model --mode rerank` vs 参考实现）**：
   - 使用固定 `bge-reranker-v2-m3-Q4_0.gguf`，对中英文短/长查询与 Practice 卡片对拍 `lore_rerank_tokenize_pair` token IDs（与参考 SentencePiece/llama.cpp 一致）及 `lore_rerank_score_batch` 原始 logit：验证 32 题 × Top-12 的 logit 误差 `< 1e-2` 且 Top-5 排序与参考模型一致（Kendall tau / Top-5 重合率对拍）。
2. **真实 11-Pack（229 条 Practice）32 题端到端验收**：
   - 使用 Phase 1 的 `packages/engine/benchmarks/multi-pack-retrieval.bench.ts` 对比 `Stage-1 only` vs `Stage-1 + lore-model --mode rerank`（对比 `K=12` 与 `K=15`）：
     - **复现集跨栈污染率@5**：从 `20.0%` 压至 **`≤ 10.0%`**；
     - **全集 `All R@5 ≥ 91%`**、**`MRR ≥ 0.93`**；
     - **背景词诱饵反例 Top-1**：保持 **`5/5`**；
     - 记录本机 CPU（4 线程）p50/p95 单次精排延迟与峰值 RSS。
3. **非阻塞与故障隔离验收**：
   - 未下载模型 / 正在下载 / 下载失败 / `reranker.enabled: false` / 精排超时 / Reranker 子进程异常退出 6 种故障下，`lore query` 全部返回 `exit code 0` 且与 Stage-1 结果完全一致，Embedding 进程保持健康不重启；
   - 60 秒空闲回收确认 Reranker 内存释放且下次查询自动唤醒；`lore model unload` 确认双进程全部退出。
4. **全量工程检查与文档**：
   - `bun run build:native` + `scripts/native/test-parent-liveness.ts`（覆盖 `--mode embed` 与 `--mode rerank`）+ manifest 两阶段更新；
   - `bun test`、`bun run typecheck`、`bun run lint`、`oxfmt`；
   - 更新 `apps/site/content/docs/reference/model.mdx`、`model.zh.mdx`、`apps/site/content/docs/reference/config.mdx`（如有）及 `native/embedding/README.md`。

## Risks / Trade-offs

- **CPU 精排延迟（~1.5–2.3s）**：在无 GPU 加速的 x86-64 CPU 上，24 层 568M XLM-RoBERTa 对 12 条 180-token 卡片打分约需 1.5–2.3s；通过末层 CLS 裁剪、多候选线程池 LPT 并行、512 token 上限以及 `reranker.enabled: false` 配置开关，把质量收益与延迟选择权透明交给用户（未来若叠加 GPU 后端可进一步压至 < 100 ms）。
- **首次 403 MiB 下载体积**：通过“非阻塞后台下载 + 未就绪即无损返回 Stage-1”彻底避免首条查询被 403 MiB 下载卡死。
- **SentencePiece XCDA 规范化实现复杂度**：必须完整实现 `precompiled_charsmap` Double-Array Trie 解析（约 150 行 C++，无外部库依赖），并通过中英文、全角字符、代码标识符、标点混合用例与参考分词器逐 token 对拍，绝不用简陋空格切分糊弄。
