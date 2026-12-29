# Spec Delta

## ADDED Requirements

### Requirement: Intel NPU 与现有文档编码兼容

对固定 GGUF 的兼容执行实现，索引 MUST 保持原有 Encoding ID、Profile 和向量缓存。不同计算设备可产生浮点舍入差异，但不得改变有效输入、分词、池化、维度、归一化或结果对应关系。

#### Scenario: 设备在构建中加入或退出
- **WHEN** 文档批次间设备就绪或失败
- **THEN** 系统 MUST 继续同一目标，复用已提交进度，不因设备变化重建索引或发布部分批次

#### Scenario: 跨设备增量与续建
- **WHEN** 已有 CPU 或协同编码的向量，重启、切换到 CPU 或分次安装 Pack
- **THEN** 系统 MUST 仅计算缓存缺失的输入，完整缓存重建不发起文档推理；不得将旧实验版独立身份的制品改名复用
