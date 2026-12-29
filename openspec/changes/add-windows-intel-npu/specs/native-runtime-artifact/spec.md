# Spec Delta

## ADDED Requirements

### Requirement: 可选加速制品的信任边界

Windows 与 Linux x64 标准安装 MUST 能独立运行，不要求安装额外 SDK、Python 或第二份模型。Intel NPU 加速 SHALL 仅使用与当前构建及平台匹配且通过完整性验证的可选组件和同一固定模型。

#### Scenario: 组件缺失或被替换
- **WHEN** 自动选择设备时安装包未提供匹配组件或组件完整性校验失败
- **THEN** 运行时 MUST 不加载该组件，不从 PATH 或工作目录寻找替代文件，且仍可使用已验证的标准 CPU 运行时

#### Scenario: 必需制品无效
- **WHEN** 标准原生运行时或固定模型的校验失败
- **THEN** 操作 MUST 保留原有资源错误，不得用可选加速或已有编译缓存绕过校验
