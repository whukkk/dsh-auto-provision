<h1 align="center">让 DSH 按需安装插件和技能</h1>

<p align="center">DSH Auto Provision 是一款开源的 DeepSeek Harness 插件。<br>
它根据任务描述自动查找并安装所需的插件和技能，用完后按你的设置保留或清理。</p>

<p align="center">
  <strong><a href="https://github.com/whukkk/dsh-auto-provision/releases/download/v0.2.0/dsh-auto-provision-0.2.0.tgz">下载插件</a></strong> ·
  <strong><a href="#安装与升级">安装指南</a></strong> ·
  <a href="#试用">使用示例</a> ·
  <a href="#设置">配置说明</a>
</p>

## 快速开始

[安装并启用插件](#安装与升级)后，在 DSH 里发一条消息。

> 用计算器算一下 (121 + 7) × 3。

这条消息会匹配计算器插件 `dsh-calc-tool`。如果还没安装，DSH Auto Provision 会先核对来源，再交给 DSH 安装。计算结果是 `384`。

按默认设置，任务完成后 5 秒内没有追问，临时启用的计算器就会停用。下次用到时，DSH 可以直接启用它。

## 用 DSH Auto Provision 能做什么

[自动匹配](#根据任务自动安装工具) · [手动指定](#试用) · [安装预览](#预览匹配结果) · [来源管理](#插件和技能从哪里找) · [任务清理](#设置任务结束后的清理方式)

### 根据任务自动安装工具

让 DSH 提取 PDF 里的表格，再整理成 Excel 文件。默认规则会匹配 `pdf` 和 `xlsx` 两个技能。已有的技能直接用，缺少的才会安装。

内置规则还覆盖网页开发、测试、浏览器自动化、代码审查和 MCP 服务开发。你可以按自己的工作习惯添加关键词、正则表达式、工作区路径或排除词。[查看默认规则](default-config.json) · [添加规则](#扩展规则和可信来源)

### 试用

知道工具的名字时，可以在对话里写 `skill:名称` 或 `plugin:名称`。

| 你想做什么 | 发给 DSH 的消息 |
| --- | --- |
| 指定技能 | 用 `skill:pdf` 提取报价单里的文字。 |
| 指定插件 | 用 `plugin:dsh-calc-tool` 验算这组算式。 |
| 本轮跳过自动安装 | 帮我分析这份 Excel 表格，不要自动安装。 |
| 查看安装状态 | 用 `provision_status` 看看这次用了哪些工具，哪些需要重启。 |

### 预览匹配结果

想先看看会装什么，可以让 DSH 用 `provision_config` 把 `autoAcquire` 设为 `false`。等设置生效后，再发下面这条消息。

> 用 provision_plan 看看，整理一份 Excel 销售报表会用到哪些技能？

预览只检查本地规则，能看到匹配的工具和触发规则的词。确认后，用 `provision_acquire` 安装选中的工具。把 `autoAcquire` 改回 `true` 即可恢复自动安装。[工具参数](CONTRACT.md#工具)

### 插件和技能从哪里找

如果你在本地 `catalog` 指定了安装路径或包名，插件会直接使用这个来源。没有指定来源或找不到本地文件时，才会联网查找。

| 查询顺序 | 去哪里找 | 查什么 |
| --- | --- | --- |
| 1 | DSH 市场 | DSH 插件索引和 dshmarket 社区目录 |
| 2 | GitHub | 搜索项目，核对仓库或指定提交。即使 DSH 市场已有结果，也会查这一步 |
| 3 | npm 和 skills.sh | 在 npm 查插件包和版本，在 skills.sh 查技能 |

搜索时只发送插件或技能名称，任务正文和附件不会发给这些网站。联网找到的结果必须在本地信任列表里并通过 GitHub 核验，才会自动安装。想只看候选项，可以用 `provision_search` 搜索公开英文名。

[配置可信来源](#扩展规则和可信来源) · [查看文件校验方式](CONTRACT.md#来源和完整性)

### 设置任务结束后的清理方式

经常用的技能可以留着，偶尔用一次的插件可以用完就关。两项设置可以分开改。

| 工具 | 默认设置 | 其他选择 |
| --- | --- | --- |
| 插件 | 停用，保留安装包 | 保持启用，或卸载本次新装的插件 |
| 技能 | 保留 | 删除本次新装且未修改的技能 |

同一个 DSH 实例里有多个会话共用工具时，等最后一个会话用完才会清理。原先已启用的插件会继续运行，原有的技能和安装后改过的技能也会保留。

<details>
<summary>让 DSH 在每次任务结束后卸载临时插件、删除临时技能</summary>

用下面的参数调用 `provision_config`。改动只对之后新启用或安装的工具生效。

```json
{
  "action": "set",
  "patch": { "pluginAfterTask": "uninstall", "skillAfterTask": "delete" }
}
```

</details>

## 安装与升级

需要 DSH 和 Node.js 22.5 或更高版本。安装和卸载插件包需要 DSH 提供 `pluginManager`。本版已在 DSH 0.2.2-rc.1 的独立 Web profile 中验证。

从 [GitHub Releases](https://github.com/whukkk/dsh-auto-provision/releases/tag/v0.2.0) 下载 `dsh-auto-provision-0.2.0.tgz`。

- **桌面版**　打开 DSH 的插件管理，选择刚下载的本地安装包。
- **Web 版**　在安装包所在目录打开 PowerShell，运行下面的命令。如果使用其他 profile，请把 `web` 换成对应名称。

```powershell
$pkg = (Resolve-Path .\dsh-auto-provision-0.2.0.tgz).Path
dsh plugin --profile web add $pkg --ignore-scripts
```

安装后确认插件已启用。如果 DSH 提示需要重启，请重启对应实例。已通过 bundle 安装的插件无需再手动添加同名配置行。

**从旧版升级**　先备份[配置文件](#设置)。升级后仍会沿用你自定义的 `rules`。如果想用新增的 PDF 或计算器规则，请把[默认配置](default-config.json)里对应的条目加到现有数组中。

[试用插件](#快速开始) · [修改设置](#设置) · [排查问题](#运行与排错)

## 设置

在对话中用 `provision_config` 调整自动安装和清理选项。要改安装目录、匹配规则或可信来源，请编辑 `$DSH_HOME/auto-provision/config.json`。没有设置 `DSH_HOME` 时，配置文件在 `~/.dsh/auto-provision/config.json`。

<details>
<summary>查看默认值和配置项</summary>

只需把想改的字段写进原文件。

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

| 字段 | 可选值或作用 |
| --- | --- |
| `enabled` | 总开关。关闭后仍可查看状态、修改设置或释放当前会话的工具 |
| `autoAcquire` | 是否自动匹配和安装。关闭后仍可手动搜索和安装 |
| `pluginAfterTask` | `disable` 停用，`keep` 保持启用，`uninstall` 卸载本次新装的插件。选 `uninstall` 时，原先已安装但未启用的插件会恢复停用 |
| `skillAfterTask` | `keep` 保留，`delete` 只删除这次新装且文件未变化的技能 |
| `graceMs` | 任务正常完成后等待的毫秒数。默认 5000，这段时间内追问可以接着用原来的工具 |
| `maxAcquirePerTurn` | 每次自动匹配或手动批量安装的数量上限。默认 4，最多 32 |
| `skillScope` | 留空时装到 `$DSH_HOME/skills`。填写工作区路径后装到该工作区的 `.dsh/skills` 目录 |
| `discovery.enabled` | 是否联网搜索。关闭后，安装指定的远程包仍可能联网。要禁止安装，请关闭 `enabled` |
| `discovery.timeoutMs` | 单次查询超时，默认 6000 毫秒 |

同一选项在多处设置时，profile 的插件配置优先，其次是用户 JSON，最后才用内置默认值。对象逐项合并，数组整体替换。配置文件损坏时会暂停安装，保留原文件。

</details>

### 扩展规则和可信来源

把“整理周报”设为关键词，把“不用周报插件”设为排除词。这样，遇到“帮我整理周报，这次不用周报插件”时，DSH 就会跳过这条规则。

<details>
<summary>查看周报规则和 GitHub、npm 来源配置示例</summary>

把示例规则追加到现有的 `rules` 数组里。包名、仓库名和提交 ID 都是示例，使用前请换成你核对过的值。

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

- **npm 插件**需要指定包名、确切版本和对应的 GitHub 仓库。
- **只在 GitHub 发布的插件**还要提供 40 位提交 ID。仓库根目录的 `package.json` 必须声明 DSH bundle，包名和版本也要与配置一致。
- **GitHub 技能**需要指定仓库和提交 ID。插件会在仓库根目录、`skills/<名称>`、`skills/.curated/<名称>` 或 `<名称>` 下查找 `SKILL.md`。

</details>

## 运行与排错

| 遇到的问题 | 建议检查 |
| --- | --- |
| 没匹配到工具，或装错了 | 关闭自动安装，用 `provision_plan` 查看触发的规则。也可以[直接指定工具](#试用) |
| 搜到了却没安装 | 查看 `provision_search` 返回的 `trusted` 和 `warnings`。GitHub 搜索限流时，插件仍会尝试直接核对指定仓库或提交 |
| 装好后暂时用不了 | 新工具可能到下次模型调用时才可用。若返回 `needsRestart: true`，请重启 DSH。没有原生插件管理器时，只能启停能确认归属的已有插件 |
| 任务结束后工具还在 | 检查清理设置和其他会话。只有 `turn/end` 的原因是 `completed` 才开始倒计时。任务中断或报错时会保留工具供重试 |
| 需要提前清理 | 调用 `provision_release`，或关闭并销毁当前会话。跨进程使用、程序崩溃或强制退出时，无法保证自动清理 |
| 需要退回旧版 | 先释放当前会话的工具，再禁用新版、重装旧版并恢复备份配置 |

日志位于 `$DSH_HOME/auto-provision/log.ndjson`。[查看错误码](CONTRACT.md#典型错误) · [了解清理时机](CONTRACT.md#生命周期)

## 社区与支持

在 [GitHub Issues](https://github.com/whukkk/dsh-auto-provision/issues) 提问或报告问题。请附上 DSH 版本、使用的 profile 和复现步骤。分享日志前，请先删去令牌、个人路径和其他私密信息。

[版本说明](https://github.com/whukkk/dsh-auto-provision/releases) · [工具文档](CONTRACT.md) · [默认配置](default-config.json)

## 参与贡献

项目使用 Node.js 和 ES 模块，没有运行时 npm 依赖。修改匹配规则、安装流程或清理逻辑时，请在 [test](test) 目录中补充对应的测试。

### 开发验证

在仓库根目录运行以下命令，检查测试、依赖和安装包。

```sh
npm ci --ignore-scripts
npm test
npm run test:isolated
npm audit
npm pack --ignore-scripts
```

## 安全

[默认配置](default-config.json)信任 `anthropics/skills` 和 `obra/superpowers` 各自的指定提交，以及 `yhy854/dsh-calc-tool` 对应的 npm 包 `dsh-calc-tool@0.1.0`。将对应的信任项设为 `null` 可以停用该来源。

固定版本和校验文件无法保证第三方代码运行时一定安全。安装前请检查权限和许可证。不要把账号令牌写入配置文件。

## 许可证

[MIT 许可证](LICENSE)
