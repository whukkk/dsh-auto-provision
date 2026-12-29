# DSH Auto Provision 0.2 行为契约

插件由 `cordis.patch.yml` 注册，入口为 `index.mjs` 的 `apply(ctx, config)`。模型工具接收参数对象，返回 JSON 字符串。成功为 `ok: true`，失败携带错误码或逐项结果。

## 工具

| 工具 | 输入和行为 |
| --- | --- |
| `provision_plan` | `task` 和可选 `workspace`。纯本地计算，返回 matches、evidence、suppressed、missingFromCatalog |
| `provision_search` | `query` 使用公开英文能力名，`kind` 为 skill 或 plugin。返回候选、来源、trusted、warnings 和可选 selected，不安装 |
| `provision_acquire` | `task` 或 `capabilities` 名称数组，可选 `kind`。dryRun 仅预览，实际安装建立会话租约 |
| `provision_release` | 提前回收当前会话，返回每个资源实际操作或跳过原因 |
| `provision_status` | 查看当前策略、租约、规则、目录和最近一次自动准备摘要 lastAutomatic |
| `provision_config` | action 为 get、set、reset。set 仅修改运行开关、宽限时间、额度、日志和清理策略。reset 仅恢复这些键 |
| `provision_install_skill`、`provision_install_plugin` | 兼容入口，channel 和 source 必须完全匹配已配置的 catalog。与 acquire 共用租约和清理策略 |

宿主会话 ID 优先于传入的 session 参数。旧版未鉴权 HTTP 配置写入入口已移除。目录、规则、信任列表和文件位置仅通过本地配置维护。

## 来源和完整性

目录明确指定的资源由本地配置授权。联网发现时，市场描述、下载量、仓库搜索排名、安装命令均无权授权包。GitHub 检索失败时仅在直接仓库或固定提交核验成功的情况下继续。远程技能文件按 Git blob ID 和大小验证，只取目标目录中普通文件，拒绝链接、路径穿越和大小写冲突。单技能最多 128 个文件、合计 8 MiB，单文件最多 2 MiB。未通过的副本不进入技能库。

## 生命周期

- 以会话及能力 ID 保证重复调用幂等。以技能目标或插件包名共享进程内资源，捕获第一次获取时的策略。最后一个使用者离开才执行回收。
- 技能删除前比对原始根目录、文件身份、名称、元数据及所有文件内容。已有、变更或无法确认的资源保留。
- 插件交由 DSH pluginManager 操作。只卸载本次新装、仍可移除且来源版本未变的包。宿主拒绝卸载时返回失败，不直接删除 node_modules。旧版 lib/install-plugin.js 中的直接装包函数仅保留为兼容模块，宿主入口不再调用它。
- 成功结束计时器排在进行中的安装之后。新轮次能取消已排队的回收。中断时保留租约。没有跨进程租约或崩溃恢复。

## 典型错误

| 代码 | 处理 |
| --- | --- |
| EDISABLED | 检查总开关、联网开关以及配置能否解析 |
| EUNTRUSTED | 查看搜索结果，人工核查后在本地指定来源 |
| EGITHUB | 检查网络、GitHub API 限流、提交与技能目录 |
| EMANAGER | 检查 DSH 插件管理器返回的原因和宿主兼容性 |
| EUNSUPPORTED | 检查原生服务、技能名称、格式或包来源 |
| EPRESERVED | 无法确认可安全删除，请检查原目录 |
| EBUDGET | 超出单次获取上限 |
