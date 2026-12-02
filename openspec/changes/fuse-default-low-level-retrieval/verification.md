# 完整构建验收

下述千题验收记录来自实现工作树。该工作树同时包含放宽查询文本长度限制的开发改动。独立融合 PR 继承主分支原有的 4,096 码点上限，冻结集有 115 题超过此上限。评审该 PR 时应区分融合算法验证和公开 CLI 的输入范围。

在 Windows x64、Bun 1.4.4 上构建了当前工作树。`bun run build:native` 准备了 native build `f3bb047350fab044432a7439fa1ccf0b692dcf1dda3b14bba49442c042768163`。`bun run build:cli` 生成带相邻 native 运行时的 `dist/release/win32-x64/lore.exe`。编译版本报告 build `ababd891d07a`、revision `88cda2c89642`、dirty、CLI envelope 2、Backend protocol 5。通过 `backend start --current-build` 选择该 Backend，`backend status` 确认 `sameBuild`。

## 真实查询

验收使用独立复制的 Store 和派生缓存。冻结的 9 个 Pack 合计 1,115 条，语料摘要为 `a308203afc52595c15a693756551bb4df3e30c79e48bbb2465927959f7cfe68c`，多视图 Profile 为 `08c6a32724d8df8e7529da2f7c8ecfee0c21c9a35a027f0fe2dbe848d93faad4`。默认查询的前五条、显式 semantic 的第一条、纯多视图和独立 keyword 的前五十条分别与冻结参考顺序一致。显式 single-vector 返回完整的纯单向量结果。初次默认查询前，缓存中只有向量成品。首次需要创建内容寻址关键词索引的默认查询耗时 1,748 ms，包含进程启动、建词索引、检索和输出。

## 自动化验证

- `bun test packages/engine/src/query packages/engine/src/project-context` 通过 188 个测试。当前平台跳过两个 Windows 条件用例。
- `bun test packages/backend/src/client/client.test.ts packages/backend/src/modules/query packages/backend/src/protocol packages/cli/src/query packages/cli/src/backend/error.test.ts` 通过 135 个测试。
- Engine、Backend、CLI 的包级 `typecheck` 全部通过。修正测试断言中的数组类型后，`bun test packages/engine/src/query/store.integration.test.ts` 通过全部五个测试。
- `openspec validate fuse-default-low-level-retrieval --strict` 通过。

## 1,000 道原题的有序名单

从新编译的 CLI 逐题运行默认查询，指定隔离 Store/cache、`--no-project --require-complete --top-k 50 --json`。1,000 道原题最终全部返回 `coverage: complete`、`ranking: rrf60` 和冻结 Profile，50,000 个位置上的 Practice ID 与预期逐项一致。

首轮有 999 题一次通过。`pytest-dev/pytest#15146` 的题面以 `-c/--config-file` 开头，验收脚本漏传位置参数分隔符，CLI 将题面解析成选项并返回 `usage.invalid`。补上 `--` 后一次并行试查遇到 `embedding.busy`，批量完成后以同一原文串行补测通过。每题取一次成功请求的墙钟时间，暖态 p50 为 1,223 ms，p95 为 1,911 ms。首建后的关键词 SQLite 成品在批跑前后的大小、修改时间和 SHA-256 均一致。
