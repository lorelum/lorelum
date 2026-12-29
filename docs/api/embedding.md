# Embedding 模型 API

当前可观察合同见 [local model runtime OpenSpec](../../openspec/specs/local-model-runtime/spec.md)；本页说明 Backend HTTP adapter 的模型状态、准备和编码细节。

模型接口复用 backend 的本地认证边界。模型资源准备、native 启动和编码由同一个 service 管理；重复 load 不会创建第二个下载或 native 进程。

## ModelStatus

内部协议 7 起，Windows x64 增强包在 Intel NPU 文档加速就绪时额外返回 `acceleration: "intel-npu"`。`device` 与 `encodingId` 仍描述普通编码接口；混合索引使用单独的编码身份，不改变 HTTP 输入种类。混合推理失败的索引操作返回 `embedding.npu-failed`，不发布未完成索引，后续构建可使用 CPU。

成功响应包含：

```json
{
  "state": "loading",
  "encodingId": "…",
  "device": "cpu",
  "dimensions": 384,
  "threads": 4,
  "progress": {
    "phase": "downloading",
    "downloadedBytes": 33554432,
    "totalBytes": 66345216,
    "attempt": 1
  }
}
```

`state` 为 `unloaded`、`loading`、`ready`、`unloading` 或 `failed`。`device` 为当前运行时实际使用的执行设备（`metal` 或 `cpu`，未就绪或降级到纯 CPU 时为 `cpu`），`dimensions` 固定为 `384`。`threads` 是实际 native 配置；Lorelum 不把内部 context 或 batch 初始化参数作为用户可配置或新的输入准入上限。

`ready` 表示可接受编码，不承诺模型持续驻留；默认连续 60 秒无 native 工作后释放模型权重与临时缓冲区，进程继续运行。下一次编码自动重载，耗时计入既有请求 deadline；这是闲置内存回收，不降低编码峰值。完整语义以本页开头链接的 canonical spec 为准，用户操作说明见[站点 Model 命令](../../apps/site/content/docs/reference/model.zh.mdx)。

`progress` 只在加载期间出现，`phase` 为 `resolving`、`downloading`、`verifying` 或 `starting`。字节字段是数值；未知总大小时可以省略 `totalBytes`。状态响应不包含 URL、凭据、缓存路径或私有端口。`encodingId` 绑定模型身份、实现、pooling、normalization 和特殊 token 规则；threads、native 初始化参数与下载策略不改变它。

文件校验失败的 status 仍以 `error` 给出稳定 code，并附可选 `resource: { kind, file, check, expected?, actual? }`。`file` 是相对于 native target 的逻辑名称、`model.gguf` 或 `embedding.modelPath`，不包含绝对路径；预期和实际值仅用于大小或 digest 检查。native 安装失败使用 `embedding.native-resource-invalid`；模型文件失败使用 `embedding.resource-invalid`。

## Load

`POST /internal/v1/model/load`，body `{}`。

- 已经 `ready`：返回 `200` 和 ready status，不唤醒模型，也不阻止空闲回收。
- 新任务被接受或已有 loading 任务被复用：立即返回 `202` 和 loading status。
- `unloading`：返回 busy 错误。

202 只表示任务已接受。HTTP handler 不等待下载或 native startup；调用方应轮询 `GET /internal/v1/model/status`，直到 `ready` 或 `failed`。CLI 会执行这段轮询，并只在 stdout 输出最终 JSON envelope；每次进度更新写 stderr。

下载不设置整个任务的总时限。默认连接超时 30 秒，连接建立后 60 秒无字节增长视为 stalled，单次 load 最多尝试 3 次；native `startupTimeoutMs` 从文件准备完成后才开始。下载失败保留 `.part`，下一次 load 从实际长度继续。

## Status

`GET /internal/v1/model/status` 只读取内存状态，不触发下载、验证、启动、文件 hash 或空闲模型唤醒。内部模型/context 已释放时仍可返回 `ready`。加载失败时返回 `state: "failed"` 和允许的 `error` code；资源校验失败还返回 `resource`。成功的 status 不泄露本机路径。

## Unload

`POST /internal/v1/model/unload`，body `{}`。

卸载先切换到 `unloading` 并取消文件准备或 native startup，再等待共享任务和自建进程结束。取消不会删除 `.part`，也不会自动重试。只有确认资源已退出后才返回 `200`、`state: "unloaded"`；清理超时保持 `failed` 并阻止新的 load。

HTTP 客户端断开、CLI 停止等待不会取消共享加载任务；显式调用 unload 才是取消入口。backend stop 复用同一卸载路径和 shutdown deadline。

## Automatic preparation

`POST /internal/v1/model/prepare`，body `{}`，供按需 semantic query、index build/rebuild 和 install-driven index 使用。它立即开始或加入一次 daemon 持有的 configured preparation：先校验随 CLI 安装的 native artifact，缓存缺失时再下载或续传 `.part`，完整模型文件在使用前校验。HTTP handler 不等待传输完成；native 缺失时不会先传输模型。

接受或加入同一准备时返回 `202`：

```json
{
  "preparationId": "<uuid>",
  "status": {
    "state": "loading",
    "encodingId": "…",
    "device": "cpu",
    "dimensions": 384,
    "threads": 4
  }
}
```

`GET /internal/v1/model/preparations/:preparationId` 只轮询该次准备。成功时返回 `200` 与 `ready` status；下载、校验或 native 启动失败时 status 为 `failed` 并附稳定 error code。自动请求和显式 `model load` 共享同一 preparation；显式 load 只是持续等待并呈现进度。unload 或 daemon 重启使旧 `preparationId` 失效，返回 `embedding.preparation-expired`。

## Embeddings

`POST /internal/v1/embeddings`，body：

```json
{
  "kind": "query",
  "inputs": ["原文保持不变。", "code example"]
}
```

`kind` 为 `query` 或 `document`；一次最多 64 条，每条必须非空。输入使用同一个 native tokenizer 和编码路径处理；Lorelum 不提供用户可配置的 token 上限，也不做 trim 或静默截断，超过 runtime 容量时显式报错拒绝。

成功 `200`（示意，向量数必须与输入数相同；每行省略 383 个数值）：

```text
{
  "encodingId": "…",
  "vectors": [
    [0.0123, … 383 more numeric values …],
    [0.0042, … 383 more numeric values …]
  ]
}
```

向量必须与输入数量一致、维度 384、有限且 L2 范数接近 1。模型未 ready 返回 `embedding.not-loaded`；模型处于 `loading`/`unloading` 或并发等待队列已满（默认上限 32）时返回 `embedding.busy`。

Backend 通过二进制 framed `stdin/stdout` 管道（`lore-model --stdio`）将整组 inputs 交给一次 native 批量编码请求，而不是逐条调用。native 在同一请求内独立编码每条序列（不拼接原文、不跨输入共享 attention，也不静默截断）；返回向量数量不符或出现非法向量（维度异常、非有限值、非单位长度）时整次请求失败，不返回部分结果。底层 native 管道保持单请求在途执行，服务入口通过有界队列串行调度 `ready` 状态下的并发编码请求，并优先放行前台 `query`（高于后台 `document` 批次，同类内 FIFO）。排队等待计入该请求的总超时预算；在排队阶段超时或 HTTP 客户端取消时只移出队列并返回 `embedding.deadline-exceeded`，不会回收健康的 native 进程。

x64 native runtime 每条输入最多支持 4096 个 token（含特殊 token），由 native tokenizer 对完整输入计数。超限返回 `embedding.input-too-long`，消息给出实际 token 数和容量，不回显输入。模型保持 ready；缩短该条输入后可以直接重试，无需重新加载。

量化 CPU kernel 的结果可能随 batch 形状出现小幅数值差异；相同 `encodingId` 不承诺跨 batch 或线程配置逐位相同。验证必须区分输入关联、独立语义、数值偏差和实际检索质量，不能只凭维度与归一化正确就宣称检索结果无损。

## Download errors

下载相关错误 code 为：

- `embedding.download-unavailable`：运行配置中没有可用下载来源（防御性错误；正常配置已内置固定 Hugging Face 来源）。
- `embedding.download-failed`：永久 HTTP、权限、空间或其他不可重试失败。
- `embedding.download-stalled`：连接建立后超过 stall timeout 没有字节增长。
- `embedding.download-range-unsupported`：续传所需的 Range 合同不成立。

摘要不匹配、来源变更或 Range 偏移错误不会自动丢弃已有 `.part`；需要显式清理对应的 `${cacheDirectory}/${sha256}/model.gguf.part` 后重新下载，不要删除 cache directory 下的其他模型或文件。`download.enabled: false` 且缓存缺失时返回 `embedding.not-configured`。

## HTTP 错误映射

- `400`：JSON、字段或空白输入校验失败，或单条输入超出 runtime token 容量（`backend.invalid-request`、`embedding.input-invalid`、`embedding.input-too-long`）。
- `401`：缺少或错误的 Bearer credential（`backend.unauthorized`）。
- `403`：请求带 `Origin`（`backend.unauthorized`）。
- `503`：模型 busy、未加载、下载/资源/native 失败或 backend 尚未可用；HTTP body 中返回对应稳定 error code。
