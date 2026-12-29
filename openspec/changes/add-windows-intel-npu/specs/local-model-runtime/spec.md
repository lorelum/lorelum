# Spec Delta

## ADDED Requirements

### Requirement: 可选 Intel NPU 文档加速

Windows 和 Linux x64 在默认设备选择下、已安装可信组件且主设备为 CPU 时 SHALL 自动准备 Intel NPU 文档加速。模型状态 MUST 仅在设备已就绪时报告 `acceleration: intel-npu`。

#### Scenario: 首次准备或主动预热
- **WHEN** 首次实际编码文档或用户主动执行 `lore model load`
- **THEN** 运行时 SHALL 异步准备，不要求 CPU 等待，不额外下载模型或组件、不调整线程数；就绪后可参与同次构建后续批次

#### Scenario: 不需要设备准备
- **WHEN** 强制 CPU、仅查看状态、仅推理查询文本或文档向量全部命中
- **THEN** 操作 MUST 不触发首次编译

#### Scenario: 准备与复用
- **WHEN** 支持的 Intel NPU 已完成自动准备，Backend 重启后再次需要文档编码
- **THEN** 运行时 SHALL 复用兼容的本地编译结果，不重复首次编译；查询仍由 CPU 执行，文档结果与输入一一对应且不截断

#### Scenario: 准备失败
- **WHEN** 设备、驱动或可选组件不可用，或本地编译失败
- **THEN** 运行时 MUST 保持 CPU 可用，不宣称已加速，不循环重试或阻止用户卸载模型

#### Scenario: 运行中加速失败
- **WHEN** 原生进程仍健康但可选推理失败
- **THEN** 运行时 MUST 停用失败会话并由 CPU 补算；若原生连接中断或 CPU 失败，必须沿用原有模型错误恢复，不返回部分向量
