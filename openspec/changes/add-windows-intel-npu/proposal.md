# Proposal

## Why

Windows 和 Linux x64 上新增 Pack 时，新文档仍需要 CPU 编码。让可用的 Intel NPU 分担这部分工作，不要求用户为了加速而重建已有索引。

## What Changes

- 增强构建在实际文档编码或用户主动加载模型时异步准备，不在普通查询和缓存命中路径启动编译。
- Native 在批次边界选择可用设备，限制 NPU 工作量。设备出错时由 CPU 补算，不创建第二套索引或调度队列。
- 复用固定 GGUF、分词器和编码身份，不要求安装 SDK、额外命令或下载第二份模型。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `local-model-runtime`：自动准备、实际设备状态和文档协同执行。
- `native-runtime-artifact`：可选 Windows/Linux x64 加速组件的来源与校验。
- `semantic-index`：数值兼容、向量复用及故障恢复。

## Impact

涉及 Native、Backend、模型状态、本地构建制品与双语说明。保持 CPU 线程、查询算法、Pack 格式、SQLite 表结构和 Apple 平台行为，不修改发布工作流。