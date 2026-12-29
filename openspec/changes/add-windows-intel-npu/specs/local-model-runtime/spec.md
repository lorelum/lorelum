# Spec Delta

## ADDED Requirements

### Requirement: 可选 Intel NPU 文档加速

Windows x64 在默认设备选择下、已安装可信组件且 Intel NPU 可用时 SHALL 自动准备文档加速，不要求手动配置或额外命令。模型状态 MUST 仅在混合能力已就绪时报告 `acceleration: intel-npu`。

#### Scenario: 默认安装或尚未准备
- **WHEN** 首次安装 Pack 需要文档推理且没有可用编译缓存
- **THEN** Windows MUST 用 CPU 完成本次构建，之后自动异步准备，不阻塞安装、不额外下载模型或组件、不调整线程数

#### Scenario: 不需要设备准备
- **WHEN** 强制 CPU、仅查看状态、仅推理查询文本或文档向量全部命中
- **THEN** 操作 MUST 不触发首次编译

#### Scenario: 准备与复用
- **WHEN** 支持的 Intel NPU 已完成自动准备，Backend 重启后再次需要文档编码
- **THEN** 运行时 SHALL 复用兼容的本地编译结果，不重复首次编译；查询仍由 CPU 执行，文档结果与输入一一对应且不截断

#### Scenario: 准备失败
- **WHEN** 设备、驱动或可选组件不可用，或本地编译失败
- **THEN** 运行时 MUST 保持 CPU 可用，不宣称已加速，不循环重试或阻止用户卸载模型

#### Scenario: 混合编码期间原生连接断开
- **WHEN** 混合请求尚未完成而原生连接先于进程退出通知断开
- **THEN** Backend MUST 在派发下一批前拒绝尚未执行的排队请求并回收失效进程，允许下一次构建重新加载 CPU；收到完整且匹配的设备错误响应时则 SHALL 保留健康的 CPU 进程
