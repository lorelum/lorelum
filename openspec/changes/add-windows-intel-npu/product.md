# Windows Intel NPU 文档加速（提案）

Windows x64 用户照常安装 Pack，不用修改 YAML、运行 `model load` 或安装 Python。没有合适设备或安装包未提供可信组件时，继续使用 CPU，不自动下载组件。

```sh
lore pack install backend-engineering
```

未准备好时先用 CPU 完成本次索引。安装返回 `pending` 时仍用 `lore index operation <id>` 查看进度。首次实际编码文档后，支持的设备自动在后台准备加速，本机实验编译约 57 秒、缓存估算约 170 MiB。退出可中断准备，不因此重建刚完成的索引。后续新建索引可自动使用混合编码。首次切换时不同编码的向量不能直接共用，新增小 Pack 不保证更快。

`lore model status --json` 只读。混合能力已就绪时示例节选：

```json
{"state":"ready","device":"cpu","acceleration":"intel-npu","dimensions":384}
```

`device` 是主设备，`acceleration` 不表示每条输入都用 NPU。驱动或准备失败时不显示加速字段，继续使用 CPU；固定模型或必需制品损坏仍按原错误处理。设置 `LORE_EMBED_DEVICE=cpu` 后重启 Backend 可禁用加速。

Backend 重启或模型空闲释放后，查询仍可读取完整混合索引。新语料先用当前可用设备，不等待首次编译。若上次构建中断，`lore index build` 可接着已保存的混合进度构建；设备恢复失败时改用独立的 CPU 索引。加速尚未就绪时，`lore index rebuild` 可直接用 CPU 强制重建。

若运行中设备失效，提示 `Intel NPU indexing failed. Pack retained. Run lore index build to retry on CPU.` 不必重装 Pack 或删除缓存。本次 Backend 不再尝试加速，重启 Backend 后可重新尝试。
