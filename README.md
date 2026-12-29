<h1 align="center">让 DSH 按需安装插件和技能</h1>

<p align="center">DSH Auto Provision 是一款开源的 DeepSeek Harness 插件。<br>
它根据任务描述自动查找并安装所需的插件和技能，用完后按你的设置保留或清理。</p>

<p align="center">
  <strong><a href="https://github.com/whukkk/dsh-auto-provision/releases/download/v0.2.0/dsh-auto-provision-0.2.0.tgz">下载插件</a></strong> ·
  <strong><a href="#安装与升级">安装指南</a></strong> ·
  <a href="#试用">使用示例</a> ·
  <a href="#设置">配置说明</a>
</p>

## 用 DSH Auto Provision 能做什么

### 根据任务自动安装工具

直接描述任务，或在对话里指定插件和技能的名称。DSH Auto Provision 优先使用本地已有的工具，缺少时依次查询 DSH 市场、GitHub 和外部市场（npm、skills.sh），只从可信来源自动安装。你也可以[自定义匹配规则和可信来源](#扩展规则和可信来源)。

### 先看匹配结果，再决定装什么

关闭自动安装后，用 `provision_plan` 预览任务会匹配哪些插件和技能。安装后，用 `provision_status` 查看当前会话正在使用的工具，以及哪些插件需要重启才能生效。

### 设置任务结束后的清理方式

插件和技能可以分开设置。如果同一个 DSH 实例里还有其他会话在使用某个工具，清理会等到最后一个会话用完。

| 任务结束后 | 默认 | 其他选择 |
| --- | --- | --- |
| 插件 | 停用，保留安装包 | 保持启用，或卸载这次新装的插件 |
| 技能 | 保留 | 删除本次新装且未修改的技能 |

任务开始前已启用的插件会继续运行。原有的技能和安装后修改过的技能都会保留。

## 安装与升级

需要 Node.js 22.5 或更高版本和 DSH。安装新插件或卸载整个插件包时，DSH 需要提供 `pluginManager`。本项目没有运行时 npm 依赖。安装和卸载已在 DSH 0.2.2-rc.1 的独立 Web profile 中验证。

1. 从 [v0.2.0 发布页](https://github.com/whukkk/dsh-auto-provision/releases/tag/v0.2.0) 下载 `dsh-auto-provision-0.2.0.tgz`。
2. 如果用的是桌面版，打开插件管理，选择刚下载的安装包。Web 版用户可以在下载目录运行下面的 PowerShell 命令。如果用的是其他 profile，把 `web` 换成对应的名称。
3. 确认插件已启用。若 DSH 提示需要重启，按提示重启即可。

```powershell
$pkg = (Resolve-Path .\dsh-auto-provision-0.2.0.tgz).Path
dsh plugin --profile web add $pkg --ignore-scripts
```

升级前请备份配置。如果你改过 `rules`，升级后仍会沿用原来的规则。要使用新增的 PDF 和计算器规则，可以从[默认配置](default-config.json)里复制到自己的规则列表中，也可以直接在对话里指定插件和技能的名字。

如果已通过 bundle 安装，请勿再手动添加同名插件行。

## 试用

想先看看会装什么？先对 DSH 说“关掉自动安装，保留手动安装”。等设置生效后，再发一句“用 provision_plan 看看分析 Excel 表格需要哪些工具”。看完可以重新打开自动安装。

也可以直接在对话里指定工具、查看状态或修改设置。

- “用 skill:pdf 提取报价单里的文字。”
- “用 plugin:dsh-calc-tool 帮我验算这几道题。”
- “用 provision_status 查一下刚才装了什么，哪些插件需要重启才能用？”
- “以后任务做完就卸载临时装的插件，删掉临时装的技能。用 provision_config 保存这个设置。”

最后一条对应的 `provision_config` 参数如下。

```json
{
  "action": "set",
  "patch": { "pluginAfterTask": "uninstall", "skillAfterTask": "delete" }
}
```

## 设置

如果习惯直接改配置，打开 `$DSH_HOME/auto-provision/config.json`。没设过 `DSH_HOME` 的话，就在用户目录下的 `.dsh` 里找。下面是常用选项的默认值，挑需要改的几项写进原文件即可。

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
| `pluginAfterTask` | `disable` 停用，`keep` 保持启用，`uninstall` 卸载这次新装的插件。选 `uninstall` 时，原先处于停用状态的插件会恢复停用 |
| `skillAfterTask` | `keep` 保留，`delete` 只删除这次新装且文件未变动的技能 |
| `enabled` | 总开关。关掉后仍能查状态、改设置，也能让当前会话提前清理用过的插件和技能 |
| `autoAcquire` | 收到消息时是否自动匹配并安装。关掉后仍可手动搜索和安装 |
| `graceMs` | 任务正常结束后等多久再清理，单位为毫秒。默认等 5 秒，这期间继续追问可以接着用刚才的工具 |
| `maxAcquirePerTurn` | 每次自动匹配或手动批量安装时，最多处理多少个插件和技能。默认 4 个，最多 32 个 |
| `skillScope` | 留空时装到 `$DSH_HOME/skills`。填入工作区路径后，装到该工作区的 `.dsh/skills` 目录 |
| `discovery.enabled` | 是否联网搜索。关闭后，安装配置中指定的远程包仍会用到网络。要完全禁止安装，请关掉 `enabled` |
| `discovery.timeoutMs` | 单次查询超时，默认 6000 毫秒 |

同一项设置写了多次时，profile 里的插件 config 优先，其次是用户 JSON，最后才用内置默认值。对象会逐项合并，数组会整组替换。比如你自己写了 `rules`，就只会用这组规则。

清理方式在第一次用到插件或技能时就定了。中途改设置，只影响之后新用到的插件和技能。如果配置文件损坏，插件会暂停安装，保留原文件。

## 如何找到合适的能力

插件先在本地检查你的消息。规则可以用关键词、正则表达式、工作区路径和排除词。如果你写了“不要自动安装”，这一轮就跳过匹配。没匹配到时，可以补一条规则，或直接写 `skill:名称` 或 `plugin:名称`。

本地已有的技能会直接使用。如果你在 `catalog` 里指定了安装路径或包名，插件会按这个设置安装。没有指定来源，或找不到指定的本地文件时，才会联网搜索。

联网搜索从 DSH 市场开始，范围包括 DSH 自己的索引和 dshmarket 社区目录。即使市场里已经找到了，也会再查 GitHub。最后去 npm 找插件，去 skills.sh 找技能。搜索时只发送插件或技能的名称，不会把任务正文和附件发给这些网站。

网上搜到的结果，只有列在本地信任列表里、又通过 GitHub 核验的才会自动安装，其余只列出来供你查看。如果 GitHub 限制了搜索次数，插件还会尝试直接查指定仓库或提交。查询失败时，可以看搜索结果里的 `warnings` 和日志。

[默认配置](default-config.json)信任 `anthropics/skills` 和 `obra/superpowers` 各自的指定提交，以及 `yhy854/dsh-calc-tool` 对应的 npm 包 `dsh-calc-tool@0.1.0`。固定版本、核对文件都无法保证第三方代码运行时一定安全。使用前请检查它需要的权限和许可证。

### 扩展规则和可信来源

下面以“整理周报”为例。把新规则加到现有的 `rules` 数组里，再把示例中的仓库名和提交 ID 换成你核对过的值。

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

npm 插件要写明包名和确切版本。如果插件只在 GitHub 上发布，还要填入 40 位提交 ID。仓库根目录的 package.json 必须声明 DSH bundle，包名和版本也要与配置一致。

从 GitHub 安装技能时，插件会查找仓库根目录、`skills/<名称>`、`skills/.curated/<名称>` 或 `<名称>` 下的 SKILL.md。

如果不想再信任某个内置来源，把对应的值设为 `null` 即可。请勿将账号令牌写进配置文件。

## 运行与排错

- **没找到需要的工具？** 默认规则涵盖文档处理、网页开发、测试、浏览器自动化、代码审查、MCP 开发和计算器。其他任务可以让模型用 `provision_search` 搜索插件或技能的公开英文名，再用 `provision_acquire` 指定要安装的那一个。
- **任务结束了，插件还开着？** 只有 `turn/end` 的结束原因是 `completed` 时才开始倒计时。任务中断或报错时，工具会留下来供重试。会话销毁或调用 `provision_release` 时，当前会话会立即释放工具。跨进程使用、程序崩溃或强制退出时，无法保证自动清理。
- **装好了却用不了？** 新工具可能要到模型下次调用时才可见。看到 `needsRestart` 提示时，请重启 DSH。如果 DSH 没有原生插件管理器，只能启停已有插件，且配置行必须能对应到具体的包。
- **装错了插件？** 先关掉自动安装，用 `provision_plan` 查是哪条规则匹配了这段话。日志在 `$DSH_HOME/auto-provision/log.ndjson`。如需回退，先释放当前会话的工具，再禁用新版、重装旧版并恢复备份配置。
- [工具和行为契约](CONTRACT.md) · [MIT 许可证](LICENSE)

## 开发验证

```sh
npm ci --ignore-scripts
npm test
npm run test:isolated
npm audit
npm pack --ignore-scripts
```
