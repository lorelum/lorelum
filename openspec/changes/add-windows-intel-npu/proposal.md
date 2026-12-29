# Proposal

## Why

Windows 上新增 Pack 时，即使共享向量缓存能复用旧内容，新增的长文档仍需 CPU 编码。拟引入可选 Intel NPU 文档加速，缩短索引发布时间，不改变其他机器的默认路径。

## What Changes

- 默认自动识别随安装提供的可信组件及 Intel NPU。未就绪时先用 CPU，完成文档构建后异步准备，不要求配置或额外命令，不自动下载组件。保留 `LORE_EMBED_DEVICE=cpu`。
- Windows x64 从已验证的同一份 GGUF 构建并缓存静态图；文档按真实 Token 长度固定分流，查询和其他文本使用现有 CPU 路径。
- 混合编码使用独立编码身份。准备失败不阻塞 CPU；运行中失败不发布混合残缺索引，不撤销 Pack 安装。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `local-model-runtime`：自动准备、实际设备状态和文档协同执行。
- `native-runtime-artifact`：可选 Windows 加速组件的来源与校验。
- `semantic-index`：混合编码的索引隔离和故障恢复。

## Impact

涉及 Windows native、Backend、模型状态、构建制品与双语使用说明。保持现有 CPU 线程、查询算法、Pack 格式、SQLite 表结构和非 Windows 行为。需核对 OpenVINO 依赖许可和体积，不修改发布工作流。