## 1. 上游行为实测

- [x] 1.1 在独立 `lorelum-dev` profile 中核实安装、同包 bundle+插件、`engines.dsh`、会话 ID 形态、首次 assembly 读取与子 Agent 根会话解析，结果见 [verification.md](./verification.md)；design/spec 已按实测改为 `system-prompt/assemble` 懒加载与 `ctx.subagents.rootOf()`。

## 2. CLI 与 Backend

- [x] 2.1 Backend `hostKeySchema`、CLI `HOST_KEYS`、config `SESSION_HOST_KEYS` 加入 `dsh`；`sessionRefFromEnvironment` 增加 `DSH_SHELL=1` + `DSH_SESSION_ID` 后备（显式 `LORELUM_HOST_*` 优先），`session-ref.test.ts` 覆盖优先级、缺失/无效值与非 dsh 环境。
- [x] 2.2 抽出 `hook/hosts/extension-bridge.ts` 供 omp 与 dsh 共用，新增 `hosts/dsh.ts` 并注册 `dsh`（无 `shell`/reminder 事件，诊断前缀 `lore hook dsh degraded: `）；`dsh.test.ts` 覆盖 main Catalog、更新提醒、sub 默认 `{}`、opt-in、read-hints、拒绝事件与降级；omp 既有测试不变。

## 3. dsh 插件产物

- [x] 3.1 `plugins/dsh/lorelum/`（`package.json`、`cordis.patch.yml`、`lib/{index,context,bridge,skill}.js`、`locale/`、`assets/`、`README.md`）与 `lib/plugin.test.ts`（主/子/compact/失败/disposal/Skill/bridge）。
- [x] 3.2 `dsh` Skill profile 与生成产物、`--dsh` 版本选择器与测试、`plugin-layout.test.ts` 的 dsh 布局与零依赖断言。

## 4. 文档

- [x] 4.1 `apps/site/content/docs/dsh.mdx`/`dsh.zh.mdx`、`meta*.json`、`agent-setup*.mdx`（对比表与说明）、`configuration*.mdx`、`README.md`、`README.zh-CN.md`。
- [x] 4.2 `docs/cli/hook.md`、`docs/development/plugin-conventions.md`、`docs/development/plugins.md`、`plugins/README.md`。

## 5. 整体验收

- [x] 5.1 typecheck、lint、受影响测试（失败项均为 `main` 既有的 Windows 环境失败，见验证记录）。
- [ ] 5.2 `dsh` CLI 真实路径已全部通过（Catalog、Skill 加载、会话关联、spawn/fork 子 Agent 默认与 opt-in Catalog、进程内自动压缩恢复、CLI 缺失降级、Git 子目录 spec 安装与卸载、权限限制）；桌面 `desktop` profile 的 Plugins 页面 UI 安装待含 `lore hook dsh` 的 CLI 可被桌面解析后验证。
