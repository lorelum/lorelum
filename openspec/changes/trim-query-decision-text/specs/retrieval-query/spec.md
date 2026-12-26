# Spec Delta: retrieval-query

## MODIFIED Requirements

### Requirement: CLI query settings share an invocation document snapshot

单次 CLI 调用的 logging、query 控制项与所需的 semantic method 设置 SHALL 在需要读取配置时使用同一配置文档快照。不同消费者 MUST 仅验证自己使用的 section；显式参数优先级、无效输入在 Backend 连接前失败、keyword 离线及既有配置错误语义 MUST 保持。配置在该次读取之后发生的修改 SHALL 从下一次 CLI 调用生效，不得使一个调用混用两个配置版本。

#### Scenario: Keyword ignores unrelated semantic setting errors

- **WHEN** 显式 keyword query 消费的 `query.textFormat` 有效（或省略），而 semantic 专属配置（`query.retrievalMethod`、`query.maxWaitMs` 或 `query.minCoveragePercent`）非法
- **THEN** keyword SHALL 保持原离线行为并应用 `query.textFormat`，MUST 不因未使用的 semantic 配置失败，也不得连接 Backend 或加载模型
