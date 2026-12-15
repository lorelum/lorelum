## ADDED Requirements

### Requirement: Point read exposes optional deterministic triggers without changing legacy output

当目标 Practice 在规范化快照中声明了非空有效 `triggers` 时，`lore get`（含 `--json` 与 `--verbose`）SHALL 在返回的 `practice` 对象中包含对应的规范化 `triggers` 字段。当目标 Practice 未声明 `triggers` 或仅声明了空触发对象/空数组时，`lore get` MUST 省略 `practice.triggers` 键，使既有不含 `triggers` 的 Practice 输出与内容摘要保持完全不变。

#### Scenario: Getting a Practice with triggers includes triggers in JSON output

- **WHEN** 调用方对声明了 `triggers: { events: ["before_commit"] }` 的已安装 Practice 执行 `lore get <practice-id> --json`
- **THEN** 返回的 CLI v2 envelope MUST 通过结果 schema 校验，且 `data.practice.triggers` 等于 `{"events":["before_commit"]}`

#### Scenario: Getting a legacy Practice omits triggers

- **WHEN** 调用方对未声明 `triggers` 的已安装 Practice 执行 `lore get <practice-id> --json`
- **THEN** 返回的 `data.practice` MUST 不包含 `triggers` 键，且与本能力引入前的输出结构一致
