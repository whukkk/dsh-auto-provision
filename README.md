# dsh-auto-provision

按任务自动准备能力：任务需要什么技能就装什么技能，需要什么插件就装什么插件；
**任务结束后插件自动停用，技能永久保留。**

> Task-scoped capability provisioning for DeepSeek Harness. Skills accumulate
> permanently; plugins are leased and switched off when the task ends.

---

## 它解决什么问题

DSH 的插件是全量加载的：装了 40 个插件，每次启动就是 40 个插件在跑；装了 100 个技能，
每轮对话的技能目录就有 100 条。于是两个常见的两难：

- **想要某项能力，但不想让它一直占着资源**——比如只在一个项目里用的 MCP 插件。
- **想要某个技能，但不想每次都要手动装**——技能这东西装一次就长期有用，
  只是「想不起去装」。

这个插件把两件事拆开处理：

| 类型 | 装上之后 | 任务结束 | 下次再用 |
| --- | --- | --- | --- |
| **技能 skill** | 复制进共享技能库，立即可见 | **保留** | 已经在库里，直接用 |
| **插件 plugin** | 装包 + 在补丁层启用 | **停用**（`disabled: true`） | 重新启用，秒级 |

技能是**资产**，越攒越多；插件是**租来的能力**，用完归还。

---

## 两条硬规则

1. **技能永不删除。** `release` 对技能是无操作，只记一行日志。
   设计上不存在「删掉用户技能」的代码路径。
2. **插件只停用，不卸载。** 任务结束时写的是 profile 补丁层的一条
   `- id: <rowId>` + `disabled: true`；`node_modules` 不动，
   `dsh.profile.bundles` 不动。所以重新启用是热生效的，不需要重装。

---

## 任务结束怎么判定

监听 `session/event`：

```
turn/start  ->  取消待执行的回收
turn/end + reason.kind === 'completed'  ->  起一个 graceMs 计时器
计时器到期  ->  回收该 session 的全部租约
```

**为什么要有宽限期**：一轮对话结束时不该立刻把能力卸掉——用户可能马上追问。
默认 5 秒内用户继续说话，租约就保留；超过 5 秒才真正回收。

**为什么只认 `completed`**：`aborted` / `error` 结束的轮次通常会立刻重试，
这时候把能力拆掉，重试反而缺东西。只有正常完成才算「任务做完了」。

---

## 技能为什么「装完立即可见」

这不是本插件的功劳，是 DSH 本来就有的能力，实测确认：

- `dsh-skill-filesystem` 用 chokidar 监听技能根目录（`depth: 1`，200ms 稳定阈值）
- 变化 → `queueMicrotask` → `invalidate()` → revision+1、清缓存、发 `skills/change`
- `dsh-tool-skill` 在**每个 `agent/pre-step`** 重算 `ctx.skills.snapshot()` 并比对 digest，
  变了就注入一条「技能目录已更新」的完整替换目录

还有一条更快的路径：DSH 的 `write` / `edit` 工具会触发 `fs/observed` → 直接
invalidate，**完全不等 watcher**。

结论：**复制完 SKILL.md，当前会话的下一次模型调用就能看到它，不用重启、不用新开会话。**

---

## 安装

### 方式一：作为 profile bundle（推荐）

```bash
# 在你的 DSH 安装目录下
dsh plugin --profile desktop add dsh-auto-provision
```

桌面端请用应用内的 **设置 → 插件** 安装，它管理的是 `profiles/desktop`。

### 方式二：手工挂载

把下面这段抄进 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`：

```yaml
- insert:
    - id: auto-provision
      name: 'dsh-auto-provision'
      config: {}
```

然后重启宿主。

---

## 配置

生效配置 = 内置默认 → `<DSH_HOME>/auto-provision/config.json` → 插件 config 块，
逐层深合并。**数组是替换不是拼接**：你自己写了 `rules`，就完全用你的。

改配置不需要重启：下一次 `getConfig()` 会重新读文件。

### 顶层字段

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。关掉后工具仍在，但 acquire 直接拒绝 |
| `autoAcquire` | `true` | 是否在用户消息进入时**自动**匹配并获取。关掉则只能显式调工具 |
| `graceMs` | `5000` | 任务结束后等多久回收 |
| `skillScope` | `""` | `""` = `$DSH_HOME/skills`（全局持久）；或传 workspace 路径装到 `<ws>/.dsh/skills` |
| `maxAcquirePerTurn` | `4` | 单轮最多自动装几个，防止一次话题触发一大片 |
| `profileDir` | 自动探测 | 补丁层所在的 profile 目录；探测不到时手工指定 |
| `announce` | `true` | 是否在日志里记录准备过程 |

### 规则

```jsonc
{
  "id": "office-documents",
  "description": "Word / Excel / PowerPoint / PDF 相关任务",
  "when": {
    "anyKeywords": ["excel", "表格", "pdf"],      // 子串命中，每个 +1
    "anyPatterns": ["\\b(docx|pptx|xlsx)\\b"],    // 正则命中，每个 +2
    "workspaceGlobs": ["**/reports/**"],          // workspace 路径命中，+2
    "neverKeywords": ["别看表格"]                  // 命中任一 → 整条否决
  },
  "minScore": 2,                                  // 低于阈值不算命中
  "capabilities": [
    { "id": "office", "kind": "skill", "lifetime": "persistent" },
    { "id": "office-xlsx", "kind": "skill" }
  ]
}
```

`neverKeywords` 是逃生舱，优先级最高——用户说「别看表格」时，即使同一句里
还有「excel」也不会触发。

匹配结果带**证据**：`provision_plan` 会告诉你哪个关键词、哪条正则、哪个 glob 命中了，
以及哪条规则因为否决词或分数不够被压掉。装了什么、为什么装，都能查。

### 能力目录

`catalog` 是「能力 id → 从哪来」的注册表，规则只引用 id：

```jsonc
{
  "catalog": {
    "office-xlsx": {
      "kind": "skill",
      "channel": "local",                       // local | npm | github
      "path": "{{DSH_BUNDLED_SKILL_DIR}}/office-xlsx"
    },
    "my-search-mcp": {
      "kind": "plugin",
      "channel": "npm",
      "package": "@scope/dsh-mcp-search",
      "rowId": "mcp-search"                     // 补丁层里的行 id
    }
  }
}
```

路径支持占位符：`{{DSH_HOME}}`、`{{AGENTS_HOME}}`、`{{DSH_BUNDLED_SKILL_DIR}}`、`~`。

---

## 工具

装好后模型可调用六个工具：

| 工具 | 作用 |
| --- | --- |
| `provision_plan` | **只看不装**：这个任务会准备什么，命中证据是什么 |
| `provision_acquire` | 按任务或按 id 获取能力，并挂到租约上 |
| `provision_release` | 立刻结束任务、停用插件（一般不用手动调） |
| `provision_status` | 当前租约、目录、规则一览 |
| `provision_config` | 读 / 改 / 重置配置 |
| `provision_install_skill` | 单独装一个技能，不建租约 |
| `provision_install_plugin` | 单独装一个插件 |

典型用法：

```
provision_plan    task: "帮我把这份 excel 转成 pdf"
                  → 命中 office-documents（excel+表格+pdf，score 6）
                  → 准备 office / office-xlsx / office-export-pdf

provision_acquire task: "帮我把这份 excel 转成 pdf"
                  → 复制三个技能进 $DSH_HOME/skills
                  → 当前会话下一次模型调用就能用
```

---

## 自动模式 vs 手动模式

**自动**（`autoAcquire: true`，默认）：用户发消息时，在 `agent/pre-step` 里匹配规则并
先一步把能力备好，模型不用记得调工具。

**手动**：设 `autoAcquire: false`，模型只在需要时显式调 `provision_acquire`。
适合你想先看清楚再装、或者关键词容易误命中的场景。

自动模式有 `maxAcquirePerTurn` 兜底，避免一句话触发装 20 个技能。

---

## Plugin 的启用/停用是怎么生效的

DSH 的 profile 是「bundle 层 + 用户补丁层」组合出来的，补丁层是顶层 YAML 数组：

```yaml
- id: mcp-search
  name: '@scope/dsh-mcp-search'
  disabled: true
```

- `disabled: true` → 该 loader 行不加载
- `disabled: false` → 强制启用下层已经停用的行

profile 配置文件的 watcher（HMR）约 1 秒内重新组合，**已存在的行**开关不需要重启。
补丁层在启动时也会重新应用，所以选择能跨重启保留。

### 三个已知陷阱，本插件都处理了

1. **同一行 id 可以出现多次，文件靠后的条目赢。** 所以 `enableRow` 不光删 `disabled: true`
   块，还会检查后面有没有另一条把它压住；有就补一条 `disabled: false`。
2. **文件只剩注释会让 profile 起不来。** DSH 要求顶层是 YAML 数组，
   所以清理干净的最后一刻会补回 `[]` 占位。
3. **宿主基础设施行不能碰。** `@deepseek-ai/dsh-tool`、`dsh-agent`、
   `cordis-plugin-*` 之类关掉会把宿主自己弄死；这些行一律拒绝写入并返回 `EPATCH_PROTECTED`。

另外：**新装的插件需要重启**才能进组合（HMR 只管已经存在的行）。
这一点 `install_plugin` 会如实返回 `needsRestart: true`，不会假装热加载好了。

---

## 安全边界

| 操作 | 会不会做 |
| --- | --- |
| 删除技能 | **不会**，代码里没有这条路径 |
| 卸载插件 | 不会（只停用） |
| 改 `node_modules` | 只在安装时新增，不删 |
| 改 `dsh.profile.bundles` | 只在首次安装时追加一次 |
| 停用宿主基础设施行 | **不会**，直接拒绝 |
| 在补丁层非法时硬写 | **不会**，解析失败就整体拒绝 |
| 装来源不明的技能 | 只在 `catalog` 里显式列出的来源 |

---

## 状态与日志

- 配置：`<DSH_HOME>/auto-provision/config.json`
- 日志：`<DSH_HOME>/auto-provision/log.ndjson`（每次 acquire / release / 配置变更一行）

```bash
tail -f ~/.dsh/auto-provision/log.ndjson
```

---

## 限制

- **已装插件的开关不需要重启**：profile 配置文件的 watcher（HMR）约 1 秒内重新组合，
  Desktop 与 `dsh web` 都走同一个 `runProfile`。但**首次安装**若改变了 bundle 组合，
  该次可能仍需重启才能把新行加载进来；`install_plugin` 会如实返回 `needsRestart: true`。
- **`turn/end` 只有 `completed` 才回收。** DSH 记录了 7 种结束原因（completed / aborted /
  blocked / error / max-tokens / interrupted / forked）。其余 6 种都意味着这轮被中途打断、
  通常会立刻重试或由 steering 继续，此时拆掉能力会让重试缺工具，所以租约保留到下一次
  正常完成或会话销毁。
- **npm / github 渠道需要 pnpm 和网络**，超时 180 秒。
- **技能名字必须 kebab-case。** 不合法的技能 DSH 会静默丢弃，所以本插件在写盘前就拒绝。

---

## 开发

```bash
cd dsh-auto-provision
npm test
```

`npm test` 走 Node 的进程内测试隔离（`--experimental-test-isolation=none`），
在禁止创建子进程的沙箱里也能跑。普通环境可以用 `npm run test:isolated`
走标准的每文件子进程隔离，结果一致：**133 个测试全绿**。

调研报告（含 DSH 内部 API 的逐行证据）：

- [docs/research-plugin-lifecycle.md](../docs/research-plugin-lifecycle.md) — 事件总线、
  热开关、安装通道、最小插件骨架
- [docs/research-skills.md](../docs/research-skills.md) — 技能发现优先级、
  运行期刷新链、下载渠道实测

接口契约见 [CONTRACT.md](CONTRACT.md)。

## License

MIT
