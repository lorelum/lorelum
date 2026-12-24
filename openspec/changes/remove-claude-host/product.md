# 移除 Claude Code 官方宿主集成的产品说明（#358）

本文件定义 `remove-claude-host` 变更对外可见的产品边界、失败语义与非目标。

## 对外状态

- 官方原生集成宿主调整为 6 个：**Antigravity (`agy`)**、**Codex (`codex`)**、**Cursor (`cursor`)**、**Oh-My-Pi (`omp`)**、**WorkBuddy (`workbuddy`)**、**ZCode (`zcode`)**，加通用 Skill。
- 仓库不再提供 `.claude-plugin/marketplace.json`、`plugins/claude/lorelum/` 或官网 Claude Code 指南页。

## 失败与兼容性语义

| 场景 | 可见结果 | 既有数据 |
| --- | --- | --- |
| 旧版 Claude 插件或用户运行 `lore hook claude` | CLI 返回标准非零用法错误（退出码 `2`），不执行 Hook 路径 | 已安装的 Pack Store、索引与配置保持完好 |
| CLI 命令显式传入 `--host claude` | 参数校验直接拒绝并提示合法取值集合 | 不写入脏 session 目录 |
| 向 Backend 会话接口提交 `hostKey: "claude"` | Backend 参数校验拒绝，不静默回退 | 不影响其他宿主会话状态 |
| 运行 `bun run release:version --claude ...` | 脚本按未知选项报错退出 | 不修改任何版本清单 |

## 非目标

- 不改动根 `LICENSE` 或官网 `robots.txt`（见 #359）。
- 不新增 CI No-Claude 门禁或修改 PR 模板（见 #360）。
- 不重写 Git 提交历史（见 #361）。
- 不改动其余 6 个宿主的既有功能契约。
