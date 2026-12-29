# Intel NPU 文档加速

在带可信组件的 Windows 或 Linux x64 安装上，照常执行 `lore pack install backend-engineering`。若需要编码，CPU 立即开始，设备准备好后可参与同一次构建的后续批次。首次编译可能耗时几十秒，小 Pack 可能全部由 CPU 完成。安装返回 `pending` 时仍用 `lore index operation <id>` 查看进度。

`lore model load` 可主动预热，不等待 NPU。普通查询、只读状态及完整向量缓存命中不会触发预热。卸载或空闲释放后保留兼容的本地编译缓存，不承诺每次恢复都免编译。

`lore model status --json` 只读。混合能力已就绪时示例节选：

```json
{"state":"ready","device":"cpu","acceleration":"intel-npu","dimensions":384}
```

`device` 是主设备，`acceleration` 不表示每条输入都用 NPU。驱动或准备失败时不显示加速字段，继续使用 CPU；固定模型或必需制品损坏仍按原错误处理。设置 `LORE_EMBED_DEVICE=cpu` 后重启 Backend 可禁用加速。

设备切换不重建已有索引。NPU 推理失败时，健康的 CPU 会补算未确认结果。不修改驱动或设备权限。整个进程失效、模型损坏或 CPU 编码失败仍按普通模型错误处理，已提交进度可供 `lore index build` 复用。
