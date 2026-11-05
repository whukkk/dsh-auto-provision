# dsh-auto-provision — 内部接口契约

> 所有模块必须按本文件实现。改契约必须先改这里，再改代码。

## 0. 术语

| 词 | 含义 |
| --- | --- |
| **capability（能力）** | 一个可被按需获取的单元，`kind` 为 `skill` 或 `plugin` |
| **acquire（获取）** | 把能力装到本机并使其对当前会话生效 |
| **enable / disable** | 让一个**已安装**插件在宿主的组合里生效 / 不生效（热开关） |
| **lease（租约）** | 一次 acquire 产生的记录，任务结束时按租约回收 |
| **ephemeral** | 任务结束即回收（插件 → disable；技能不回收，见下） |
| **persistent** | acquire 后一直保留 |

## 1. 铁律（违反即视为 bug）

1. **技能永不删除。** `release` 对 `kind: 'skill'` 是无操作（只记日志）。用户要求「skills 存在」。
2. **插件不卸载，只停用。** `release` 对 `kind: 'plugin'` 只写 `disabled: true`，不动 `node_modules`、不动 `dsh.profile.bundles`（bundle 行**只在首次安装时加一次**，之后不再改）。
3. **补丁层写入必须原子且可回滚。** 写 `cordis.patch.yml` 前先读全文解析；解析失败一律拒绝写入并返回 `{ok:false, reason}`，绝不「修一修再写」。
4. **绝不 disable 宿主基础设施行。** 见 §5 `PROTECTED_ROW` 正则。
5. **所有对外函数不抛异常，返回 `Result`。** 只有编程错误（参数类型错）才 throw。

## 2. Result 形状

```js
/** @typedef {{ok: true, ...any}} Ok */
/** @typedef {{ok: false, code: string, reason: string, detail?: any}} Err */
```

`code` 取值：`EPATCH_INVALID`、`EPATCH_PROTECTED`、`EINSTALL_FAILED`、`ESOURCE_UNRESOLVED`、`ENOTFOUND`、`EUNSUPPORTED`、`EIO`。

## 3. `lib/patch-layer.js`（负责人：teammate `patch-layer`）

纯函数 + 文件读写，**不依赖** cordis、不依赖其它 lib。

```js
export const PATCH_FILENAME = 'cordis.patch.yml'

/** 宿主基础设施行——禁止开关。返回 true 表示受保护。 */
export function isProtectedRow(rowId, packageName) // -> boolean

/**
 * 读补丁层状态（宽松解析，容忍注释/空文件）。
 * 文件不存在 = 全部为空。
 */
export async function readPatchState(patchPath)
// -> {ok:true, disables:string[], forced:string[], inserts:string[], rows:Array<{id:string, packageName?:string, disabled?:boolean}>}
// 解析失败 -> {ok:false, code:'EPATCH_INVALID', reason}

/** 停用一行（幂等）。已存在 disabled:true 则直接 ok。 */
export async function disableRow(patchPath, rowId, opts? /*{packageName?:string}*/)
// -> Ok | Err

/** 启用一行：删掉 disabled:true 块；若下层压着则写 disabled:false。 */
export async function enableRow(patchPath, rowId, opts?)
// -> Ok | Err

/** 追加一个 insert 块（安装新插件时用）。已存在同 id 则不重复插。 */
export async function ensureInsertRow(patchPath, rowId, packageName, config?)
// -> Ok<{added:boolean}> | Err

/** 删除本模块插入的 insert 行（仅卸载时用，release 不用它）。 */
export async function removeInsertRow(patchPath, rowId)
// -> Ok | Err
```

要求：
- 写入用「临时文件 + rename」原子替换。
- 所有写入串行化（模块内 promise 队列）。
- 写前 `parse` 校验，写后 `parse` 复验，复验失败回滚原内容。
- 文件为空/只剩注释时，**恢复占位 `[]`**（否则 profile 起不来）。

## 4. `lib/install-skill.js`（负责人：teammate `installers`）

```js
/**
 * @param {object} spec
 * @param {'local'|'npm'|'github'} spec.channel
 * @param {string} [spec.path]    local 渠道：源目录或 .md 文件
 * @param {string} [spec.package] npm/github 渠道：包名或 github:owner/repo#ref
 * @param {string} [spec.name]    期望的技能名
 * @param {string} [spec.scope]   目标根：'' = $DSH_HOME/skills（默认，持久）；或 '<workspace>' = <ws>/.dsh/skills
 * @param {boolean} [spec.overwrite]
 */
export async function installSkill(spec, deps)
// -> Ok<{name, targetPath, mode:'copy'|'link', scope, skillDir}> | Err

/** 只读：列出目标根下已装技能名。 */
export async function listInstalledSkills(scope, deps) // -> Ok<string[]>
```

规则：
- **默认落到 `$DSH_HOME/skills`**（全局持久，跨会话跨工作区可见）。不落到 `~/.agents/skills`（那是别的 agent 的目录，不写）。
- 目录式技能（含 `SKILL.md`）→ 复制整目录；扁平 `.md` → 复制单文件。
- frontmatter 校验：必须有 `name`（kebab-case，正则 `/^[a-z0-9][a-z0-9-]*$/`）与 `description`（≥ 10 字符）；不合法直接 `Err(EUNSUPPORTED)`，不落盘。
- 目标已存在且 `overwrite !== true` → `Ok({skipped:true})`。
- 写盘走「临时目录 → rename」，中途失败不留半个技能目录。
- **`npm`/`github` 渠道**：用 `pnpm` 在一个临时目录里 `pnpm add <spec> --dir <tmp>`（或 `npm pack` 更轻——自行选择并写清），把包内 `skills/` 或 `SKILL.md` 抽出后按上面的规则装。失败 → `Err(EINSTALL_FAILED)`。**不得**改动 profile 的 `package.json`。
- 所有网络/子进程操作要有超时（默认 180s，可用 `deps.timeoutMs` 覆盖）。

## 5. `lib/install-plugin.js`（负责人：teammate `installers`）

```js
/**
 * @param {object} spec
 * @param {'npm'|'github'} spec.channel
 * @param {string} spec.package
 * @param {string} spec.rowId     补丁层里的行 id（kebab-case）
 * @param {object} [spec.config]  插到 patch 里的 config
 */
export async function installPlugin(spec, deps)
// -> Ok<{rowId, packageName, installed:boolean, needsRestart:boolean}> | Err

export async function isPluginInstalled(profileDir, packageName) // -> boolean
```

规则：
- 安装 = 在 profile 目录跑 pnpm（`deps.runPnpm` 注入，便于测试 mock）。
- 安装成功后 **必须** 调 `patch-layer.ensureInsertRow(profileDir/cordis.patch.yml, rowId, packageName, config)`，并**同时**把包名加进 profile `package.json` 的 `dsh.profile.bundles`（只在首次加）。
- 返回值里 `needsRestart`：桌面端新装插件需要重启才进组合（HMR 只管已存在的行）；已装过的插件 enable/disable 不需要重启。**如实上报，不要猜「热加载好了」**。

## 6. `lib/rules.js`（负责人：teammate `engine`）

```js
/** 把配置里的规则编译成可匹配器。 */
export function compileRules(config) // -> {ok:true, rules: CompiledRule[]} | Err

/**
 * 给一条用户输入找出命中的规则。
 * @returns {{matches: Array<{ruleId, capability, score}>, conflicts: string[]}}
 */
export function matchTask(rules, text, ctx /*{workspaceId?:string}*/)
```

匹配语义：
- 规则 `when.anyKeywords: string[]` —— 大小写不敏感子串命中；每个命中 +1 分。
- 规则 `when.anyPatterns: string[]` —— 正则源码，命中 +2 分。
- 规则 `when.workspaceGlobs: string[]` —— 命中当前 workspace 路径 +2 分。
- 规则 `when.neverKeywords: string[]` —— 命中任一则整条规则**否决**。
- `minScore`（规则级，默认 1）：分数未达标不算命中。
- 返回按 score 降序；同一 `capability.id` 多次命中只保留最高分。
- 正则编译失败 → `Err(EUNSUPPORTED)`，带上是哪条规则。

## 7. `lib/lifecycle.js`（负责人：teammate `engine`）

```js
/**
 * 生命周期状态机。纯逻辑，注入 effects。
 * @param {object} deps
 * @param {(cap) => Promise<Result>} deps.onAcquire
 * @param {(lease, reason) => Promise<Result>} deps.onRelease
 * @param {number} deps.graceMs
 * @param {()=>number} deps.now
 */
export function createLifecycle(deps)
// -> {
//   noteTurnEnded(sessionId, opts?): void,   // 启动/重置宽限计时器
//   noteTurnStarted(sessionId): void,        // 取消计时器
//   acquire(sessionId, capability, why): Promise<Result>,
//   releaseAll(sessionId, reason): Promise<Result[]>,
//   snapshot(sessionId): {leases: Lease[]},
//   dispose(): Promise<void>,
// }
```

语义：
- `noteTurnStarted` 取消该 session 的回收计时器。
- `noteTurnEnded` 在 `graceMs` 后回收该 session 的全部 lease；期间若 `noteTurnStarted` 则取消。
- 同一 session 同一 capability 重复 acquire → 幂等，不重复装。
- `releaseAll` 单条失败不中断其余，结果数组逐条返回。
- **技能 lease 的 release 也走 `onRelease`**，由上层决定 no-op 并记日志（保持状态机不关心 kind）。

## 8. `lib/config.js`（负责人：Lead）

配置落盘：`$DSH_HOME/auto-provision/config.json`，与内置默认合并。

```jsonc
{
  "version": 1,
  "enabled": true,
  "graceMs": 5000,
  "autoAcquire": true,
  "skillScope": "",            // '' = $DSH_HOME/skills
  "rules": [
    {
      "id": "office-docs",
      "when": {
        "anyKeywords": ["excel", "xlsx", "表格", "ppt", "word"],
        "anyPatterns": ["\\b(docx|pptx)\\b"],
        "workspaceGlobs": [],
        "neverKeywords": ["别看表格"]
      },
      "minScore": 1,
      "capabilities": [
        { "id": "office", "kind": "skill", "module": "office", "lifetime": "persistent" },
        { "id": "office-xlsx", "kind": "skill", "module": "office-xlsx", "lifetime": "persistent" }
      ]
    }
  ],
  "catalog": {
    "office": { "kind": "skill", "channel": "local", "path": "~/.agents/skills/office" }
  }
}
```

`catalog` 是「能力 id → 从哪来」的注册表；规则只引用 id。

## 9. 文件所有权（写作用域，不要越界）

| 文件 | 负责人 |
| --- | --- |
| `CONTRACT.md`、`index.mjs`、`lib/config.js`、`lib/tools.js`、`lib/routes.js`、`README*.md`、`package.json`、`cordis.patch.yml` | Lead |
| `lib/patch-layer.js`、`test/patch-layer.test.mjs` | patch-layer |
| `lib/install-skill.js`、`lib/install-plugin.js`、`test/install.test.mjs` | installers |
| `lib/rules.js`、`lib/lifecycle.js`、`test/rules.test.mjs`、`test/lifecycle.test.mjs` | engine |

任何人不要改别人的文件。需要改契约先告诉 Lead。
