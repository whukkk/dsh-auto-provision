# DSH Auto Provision

让 DeepSeek Harness 按任务准备插件和技能。比如发出「提取这份 PDF 的内容，用计算器验算总数」，插件会匹配 `pdf` 技能和 `dsh-calc-tool` 插件，复用已有能力，缺少时从可信来源安装。

| 任务结束后 | 默认 | 其他选择 |
| --- | --- | --- |
| 插件 | 停用，保留安装包 | 保持启用、卸载本次新装的包 |
| 技能 | 保留 | 删除本次新装且未修改的技能 |

清理会等到同一宿主里最后一个使用者释放。已经启用的插件、原有技能、使用中修改过的技能不会被自动删除。

## 安装与升级

需要 Node.js 22.5+ 及 DSH。本版在 DSH 0.2.2-rc.1 的独立 Web profile 上做过安装与卸载验证。新装插件和整包卸载需要宿主提供 `pluginManager`。本项目没有运行时 npm 依赖。

1. 登录有仓库访问权的 GitHub 账号，从 [v0.2.0 发布页](https://github.com/whukkk/dsh-auto-provision/releases/tag/v0.2.0) 下载 `dsh-auto-provision-0.2.0.tgz`。
2. Desktop 在应用的插件管理里选择本地安装包。Web 用户在下载目录运行下面的 PowerShell 命令。使用其他 profile 时替换 `web`。
3. 检查插件已启用。若宿主显示需要重启，重启对应的 DSH 实例。

```powershell
$pkg = (Resolve-Path .\dsh-auto-provision-0.2.0.tgz).Path
dsh plugin --profile web add $pkg --ignore-scripts
```

升级前备份原配置。已自定义 `rules` 的用户会继续使用自己的规则。要使用新增的文档和计算器规则，请从 [默认配置](default-config.json) 合并需要的条目，也可以在对话中直接点名能力。如果同一个插件已作为 bundle 安装，请勿再次手工插入同名行。

## 试用

开启后可以直接对 DSH 说以下几句话。

- 「先关闭自动获取，保留手动工具。」下一轮再说「用 provision_plan 预览分析 Excel 数据需要什么。」预览后可重新打开自动获取。
- 「请用 skill:pdf 提取报价单里的文本。」
- 「请用 plugin:dsh-calc-tool 验算这组算式。」
- 「用 provision_status 查看本轮准备了什么，有没有需要重启的插件。」
- 「把任务结束后的插件策略设为卸载，技能策略设为删除。用 provision_config 保存。」

也可以直接让模型用下面的参数调用 `provision_config`。

```json
{
  "action": "set",
  "patch": { "pluginAfterTask": "uninstall", "skillAfterTask": "delete" }
}
```

## 设置

配置文件位于 `$DSH_HOME/auto-provision/config.json`。未指定 `DSH_HOME` 时使用用户目录下的 `.dsh`。也可以将下列内容合并到原 JSON 文件。

```json
{
  "enabled": true,
  "autoAcquire": true,
  "pluginAfterTask": "disable",
  "skillAfterTask": "keep",
  "graceMs": 5000,
  "maxAcquirePerTurn": 4
}
```

| 字段 | 说明 |
| --- | --- |
| `pluginAfterTask` | `disable` 停用，`keep` 保持启用，`uninstall` 卸载本次安装的插件。原来已安装但停用的包在卸载策略下恢复停用 |
| `skillAfterTask` | `keep` 保留，`delete` 仅删除本次新增且文件指纹未变化的副本 |
| `enabled` | 总开关。关闭后仍可查看状态、调整设置、释放已有任务 |
| `autoAcquire` | 是否在用户消息进入时自动匹配。关闭时仍可手动搜索和安装 |
| `graceMs` | 正常完成后等待毫秒数，期间继续追问可沿用当前资源 |
| `maxAcquirePerTurn` | 一次自动匹配或一次批量获取调用的数量上限，默认 4，最大 32 |
| `skillScope` | 留空安装到 `$DSH_HOME/skills`，本地配置工作区路径可改到该目录的 `.dsh/skills` |
| `discovery.enabled` | 关闭自动联网查找。要完全禁止安装，请关闭 `enabled`。直接配置的远程包仍可能联网 |
| `discovery.timeoutMs` | 单次查询超时，默认 6000 毫秒 |

配置优先级依次为内置默认、用户 JSON、profile 的插件 config。后者优先，对象合并，数组整体替换。清理策略在首次获取资源时确定，后续修改适用于新获取的资源。配置损坏时暂停安装，避免覆盖原文件。

## 如何找到合适的能力

1. 用本地规则匹配用户消息。支持关键词、正则、工作区路径和排除词。也可写 `skill:名称` 或 `plugin:名称`。包含「不要自动安装」等明确拒绝词时跳过匹配。未匹配的任务可点名能力或扩展规则。
2. 优先复用技能目录里的副本或本地 `catalog` 明确指定的来源。已有目录条目代表用户预先指定的安装路径或包，直接使用。未指定来源或本地源缺失时进入联网发现。
3. 依次查 DSH 市场、GitHub、外部市场。DSH 支持宿主索引和 dshmarket 社区目录。即使第一步命中，仍查询 GitHub。外部插件源为 npm，技能源为 skills.sh。自动匹配只发送能力名，查询不会上传任务正文和附件。
4. 只有本地信任列表匹配且 GitHub 核验成功的发现结果可以自动安装。其他结果供查看。GitHub 搜索限流时仍会尝试直接核对指定仓库或提交。网络失败可在搜索结果的 `warnings` 和日志中查看。

内置信任项为固定提交的 `anthropics/skills`、`obra/superpowers`，以及 `yhy854/dsh-calc-tool` 对应的 npm 包 `dsh-calc-tool@0.1.0`。详情见 [default-config.json](default-config.json)。使用第三方插件或技能前请评估其权限和许可证。版本固定和文件校验无法保证第三方代码行为安全。

### 扩展规则和可信来源

在本地配置中合并需要的字段。下方示例中的仓库与提交是占位值。新增规则应追加到原有数组中。

```json
{
  "rules": [
    {
      "id": "report",
      "when": { "anyKeywords": ["整理周报"], "neverKeywords": ["不用周报插件"] },
      "capabilities": [{ "id": "dsh-report", "kind": "plugin" }]
    }
  ],
  "discovery": {
    "trustedPlugins": {
      "dsh-report@1.2.3": "owner/dsh-report",
      "dsh-git-only@1.0.0": "owner/repo#0123456789abcdef0123456789abcdef01234567"
    },
    "trustedSkills": {
      "owner/skills": "0123456789abcdef0123456789abcdef01234567"
    }
  }
}
```

npm 插件用包名和精确版本，GitHub 独有的插件还需加 40 位提交 ID，仓库根目录的 package.json 必须匹配包名、版本和 DSH bundle。GitHub 技能支持仓库根目录、`skills/<名称>`、`skills/.curated/<名称>` 或 `<名称>` 下的 SKILL.md。把对应信任项的值设成 `null` 可关闭该内置来源。请勿将账号令牌放入配置。

## 运行与排错

- 默认匹配文档、网页开发、测试、浏览器自动化、代码审查、MCP 开发和计算器等场景。没有匹配的任务可以让模型调用 `provision_search` 查询公开英文名称，再用 `provision_acquire` 指定能力。
- `turn/end` 的原因是 `completed` 时开始倒计时。中断、错误保留资源供重试，会话销毁或 `provision_release` 会立即释放。跨进程、进程崩溃或强制退出后的自动回收没有保证。
- 新安装的工具可能在下一次模型调用时才可见。宿主不支持热加载时会报告 `needsRestart`。缺少原生插件管理器时仅允许切换能确认归属的已有行。
- 日志位于 `$DSH_HOME/auto-provision/log.ndjson`。若发现匹配异常，先关闭自动获取，再用 `provision_plan` 查看命中证据。回退时先释放任务，禁用新版并重新安装此前的包，恢复备份配置。
- [工具和行为契约](CONTRACT.md) · [MIT 许可证](LICENSE)

## 开发验证

```sh
npm ci --ignore-scripts
npm test
npm run test:isolated
npm audit
npm pack --ignore-scripts
```
