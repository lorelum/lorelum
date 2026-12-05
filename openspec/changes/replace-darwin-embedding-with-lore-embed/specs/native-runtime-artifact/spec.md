# native-runtime-artifact Delta Specification

## MODIFIED Requirements

### Requirement: Opt-in parent liveness for the native runtime

embedding native runtime SHALL 在 daemon 托管模式（stdio 二进制协议模式或携带 `LLAMA_PARENT_LIVENESS_STDIN=1`）下监视 stdin 管道，并在 owner 死亡导致 stdin EOF 时立即退出，以绕过无法推进的正常清理。未进入托管模式的直接调用（如 `--version`）MUST 不基于 stdin 状态静默退出，其退出码与输出 MUST 反映真实结果。

#### Scenario: Direct invocation is unaffected by stdin

- **WHEN** 以非托管方式直接调用 native runtime（如 `--version`），且 stdin 处于 EOF、无效句柄或打开管道任一状态
- **THEN** runtime MUST 正常执行该调用并产生相应输出，MUST 不以 exit 0 静默退出

#### Scenario: Daemon-owned runtime exits on owner death

- **WHEN** daemon 以托管模式拉起 runtime 并持有 stdin 管道，owner 死亡导致 stdin EOF
- **THEN** runtime MUST 立即退出，MUST 不执行可能无法推进的正常清理
