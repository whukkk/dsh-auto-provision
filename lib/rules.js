/**
 * lib/rules.js — 「任务 → 需要哪些能力」的纯判定器。
 *
 * 设计约束（CONTRACT.md §6）：
 * - 纯函数：零依赖（只用 JS 内置），不碰文件、不碰网络、不依赖其它 lib；
 * - 同一输入永远产出同一结果，不修改入参；
 * - 业务失败返回 Err（`{ok:false, code, reason}`），只有编程错误才 throw。
 *
 * 评分：
 * - `when.anyKeywords`   子串命中（大小写不敏感），每个命中 +1；
 * - `when.anyPatterns`   正则命中（编译时统一带 `i`），每个命中 +2；
 * - `when.workspaceGlobs` 命中当前 workspace 路径，不管命中几个 glob，该规则只 +2；
 * - `when.neverKeywords` 命中任一 → 整条规则被否决（优先级最高，先判否决后算分）；
 * - 规则级 `minScore`（默认 1）未达标不算命中。
 *
 * 返回按 score 降序；同一 `capability.id` 多次命中只保留最高分那一条。
 * 每条命中都带 `evidence`（到底哪些关键词/正则/glob 命中），供上层向用户解释
 * 「为什么装了它」。
 */

/** @typedef {{ok: true, ...any}} Ok */
/** @typedef {{ok: false, code: string, reason: string, detail?: any}} Err */

const SCORE_KEYWORD = 1;
const SCORE_PATTERN = 2;
const SCORE_GLOB = 2;
const DEFAULT_MIN_SCORE = 1;

/** 标记「本对象已经过 compileRules 编译」。用 Symbol 避免与用户字段撞名。 */
const COMPILED = Symbol('dsh-auto-provision.compiled');

/** 未编译规则（调用方直接把原始 config.rules 丢进 matchTask）的惰性编译缓存。 */
const matcherCache = new WeakMap();

/* ------------------------------------------------------------------ helpers */

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  return [value];
}

function toStrList(value) {
  const out = [];
  for (const item of toArray(value)) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

/** Windows 路径统一成正斜杠、小写，并去掉尾部多余分隔符，便于 glob 比较。 */
function normalizeWorkspacePath(value) {
  if (typeof value !== 'string') return '';
  let out = value.replace(/\\/g, '/').toLowerCase();
  out = out.replace(/\/+$/, '');
  return out;
}

/**
 * 把 glob 的「主体」翻译成正则源码。
 * 支持的子集：`**` → 任意字符（含 `/`）；`*` → 任意非 `/` 字符；其余字符一律字面量。
 * 刻意不实现 `?`、`[]`、`{}` —— 契约只要 `*` 与 `**`，少支持一点好过语义含糊。
 */
function globBody(glob) {
  const source = normalizeWorkspacePath(glob);
  let body = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '*') {
      if (source[i + 1] === '*') {
        body += '.*';
        i += 1;
      } else {
        body += '[^/]*';
      }
    } else if ('\\^$.|+()[]{}?'.includes(ch)) {
      body += `\\${ch}`;
    } else {
      body += ch;
    }
  }
  return body;
}

function compileGlob(glob) {
  const source = normalizeWorkspacePath(glob);
  const body = globBody(glob);
  return Object.freeze({
    source,
    // 整串匹配：用户写绝对路径或完整相对路径。
    full: new RegExp(`^${body}$`),
    // 路径边界后缀匹配：`proj` 能命中 `/work/proj`，`**/proj` 同理，对用户更宽容。
    suffix: new RegExp(`(?:^|/)${body}$`),
  });
}

function normalizeCapabilities(value) {
  const out = [];
  for (const item of toArray(value)) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id) out.push(Object.freeze({ id }));
      continue;
    }
    if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
      out.push(Object.freeze({ ...item, id: item.id.trim() }));
    }
    // 没有可用 id 的条目直接跳过：宁可少装，也不要装一个说不清是什么的东西。
  }
  return Object.freeze(out);
}

function compilePatterns(value) {
  const compiled = [];
  const rejected = [];
  for (const item of toArray(value)) {
    if (typeof item === 'string' && item.length > 0) {
      try {
        compiled.push(Object.freeze({ source: item, regex: new RegExp(item, 'i') }));
      } catch (err) {
        rejected.push({ pattern: item, reason: err && err.message ? err.message : String(err) });
      }
      continue;
    }
    if (item instanceof RegExp) {
      // 去掉 g/y：带状态的 lastIndex 会破坏纯函数性质。
      const flags = item.flags.replace(/[gy]/g, '');
      const normalizedFlags = flags.includes('i') ? flags : `${flags}i`;
      compiled.push(Object.freeze({ source: item.source, regex: new RegExp(item.source, normalizedFlags) }));
    }
  }
  return { compiled: Object.freeze(compiled), rejected };
}

/* --------------------------------------------------------------- compileRule */

/**
 * @param {any} raw 单条规则（可能是用户手写的不完整对象）
 * @param {number} index 在原数组里的位置，用于生成兜底 id
 * @param {boolean} lenient true = 遇到非法正则跳过该 pattern（matchTask 兼容原始配置）；
 *                          false = 返回失败（compileRules 用它报 EUNSUPPORTED）
 * @returns {{ok:true, rule:object} | {ok:false, reason:string, detail:object}}
 */
function compileRule(raw, index, lenient) {
  const rule = raw && typeof raw === 'object' ? raw : {};
  const id =
    typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : `rule-${index}`;
  // 宽容：缺 when、when 是字符串/数组、when 里缺字段，统统当空处理，不抛。
  const when = rule.when && typeof rule.when === 'object' && !Array.isArray(rule.when) ? rule.when : {};

  const { compiled: patterns, rejected } = compilePatterns(when.anyPatterns);
  if (rejected.length > 0 && !lenient) {
    const bad = rejected[0];
    return {
      ok: false,
      reason: `规则 "${id}" 的正则 ${bad.pattern} 编译失败：${bad.reason}`,
      detail: { ruleId: id, pattern: bad.pattern, error: bad.reason },
    };
  }

  const minScore = Number.isFinite(rule.minScore) ? rule.minScore : DEFAULT_MIN_SCORE;

  const compiledRule = Object.freeze({
    [COMPILED]: true,
    id,
    index,
    minScore,
    capabilities: normalizeCapabilities(rule.capabilities),
    keywords: Object.freeze(toStrList(when.anyKeywords).map((s) => s.toLowerCase())),
    patterns,
    globs: Object.freeze(toStrList(when.workspaceGlobs).map(compileGlob)),
    neverKeywords: Object.freeze(toStrList(when.neverKeywords).map((s) => s.toLowerCase())),
    skippedPatterns: Object.freeze(rejected),
  });

  return { ok: true, rule: compiledRule };
}

/* --------------------------------------------------------------- compileRules */

/**
 * 把配置里的规则编译成可匹配器。
 *
 * 宽容策略（配置可能是用户手写的）：
 * - `config` 为空/非对象 → `Ok({rules: []})`；
 * - `config.rules` 不是数组 → `Ok({rules: []})`；
 * - 单条规则缺 `id` → 用 `rule-<index>` 兜底；
 * - 缺 `when` / 缺 `anyKeywords` / `capabilities` 为空数组 → 正常工作（只是永不命中或命中也无能力）。
 *
 * @param {any} config
 * @returns {{ok:true, rules:object[]} | Err}
 */
export function compileRules(config) {
  const source = config && typeof config === 'object' ? config : {};
  const rawRules = Array.isArray(source.rules) ? source.rules : [];
  const rules = [];

  for (let i = 0; i < rawRules.length; i += 1) {
    const result = compileRule(rawRules[i], i, false);
    if (!result.ok) {
      return {
        ok: false,
        code: 'EUNSUPPORTED',
        reason: result.reason,
        detail: result.detail,
      };
    }
    rules.push(result.rule);
  }

  return { ok: true, rules };
}

/* ----------------------------------------------------------------- toMatcher */

/** matchTask 既要吃 compileRules 的产物，也容忍直接丢原始规则进来。 */
function toMatcher(rule, index) {
  if (!rule || typeof rule !== 'object') return null;
  if (rule[COMPILED] === true) return rule;
  const cached = matcherCache.get(rule);
  if (cached) return cached;
  const built = compileRule(rule, index, true);
  const matcher = built.ok ? built.rule : null;
  if (matcher) matcherCache.set(rule, matcher);
  return matcher;
}

/* ------------------------------------------------------------------ evidence */

function cloneEvidence(evidence) {
  const out = {
    keywords: [...evidence.keywords],
    patterns: [...evidence.patterns],
    globs: [...evidence.globs],
  };
  if (evidence.neverKeywords && evidence.neverKeywords.length > 0) {
    out.neverKeywords = [...evidence.neverKeywords];
  }
  return out;
}

/* ------------------------------------------------------------------- matchTask */

/**
 * 给一条用户输入找出命中的规则。
 *
 * @param {object[]} rules compileRules 的产物；传原始规则数组也兼容（会惰性编译，非法正则跳过）
 * @param {string} text 用户这一轮说的话
 * @param {{workspaceId?:string, workspacePath?:string, workspace?:string}} [ctx]
 * @returns {{
 *   matches: Array<{ruleId:string, capability:object, score:number, evidence:object}>,
 *   conflicts: string[],   // 被 neverKeywords 否决的规则 id（解释「为什么没装」）
 *   suppressed: Array<{ruleId:string, reason:'vetoed'|'below-min-score', score:number, minScore:number, evidence:object}>,
 * }}
 */
export function matchTask(rules, text, ctx) {
  if (!Array.isArray(rules)) {
    throw new TypeError('matchTask(rules, text, ctx): rules 必须是数组');
  }

  let input = text;
  if (typeof input !== 'string') {
    if (input === undefined || input === null) input = '';
    else throw new TypeError('matchTask(rules, text, ctx): text 必须是字符串');
  }

  const haystack = input.toLowerCase();
  const context = ctx && typeof ctx === 'object' ? ctx : {};
  const workspacePath = normalizeWorkspacePath(
    firstString(context.workspaceId, context.workspacePath, context.workspace),
  );

  /** @type {Array<{ruleId:string, capability:object, score:number, evidence:object, ruleIndex:number}>} */
  const candidates = [];
  /** @type {string[]} */
  const conflicts = [];
  /** @type {Array<object>} */
  const suppressed = [];
  if (/(?:不要|不准|禁止|不用|别)(?:自动)?(?:安装|装插件|装技能|联网)|\b(?:do not|don't|never) (?:auto[- ]?)?install\b/i.test(input)) {
    return { matches: [], conflicts, suppressed: [{ reason: 'user-opt-out' }] };
  }
  // Explicit, public capability slugs also work when a user replaced all default rules.
  for (const m of haystack.matchAll(/\b(skill|plugin):([a-z0-9][a-z0-9-]{1,63})(?![a-z0-9_./-])/g)) {
    candidates.push({
      ruleId: 'explicit', capability: { id: m[2], kind: m[1] }, score: 100, ruleIndex: -1,
      evidence: { keywords: [m[0]], patterns: [], globs: [] },
    });
  }

  for (let i = 0; i < rules.length; i += 1) {
    const matcher = toMatcher(rules[i], i);
    if (!matcher) continue;

    const evidence = { keywords: [], patterns: [], globs: [] };

    // 否决优先级最高：命中 neverKeywords 就完全不参与评分，也不再往下算。
    const vetoes = matcher.neverKeywords.filter((kw) => haystack.includes(kw));
    if (vetoes.length > 0) {
      evidence.neverKeywords = vetoes;
      conflicts.push(matcher.id);
      suppressed.push({
        ruleId: matcher.id,
        reason: 'vetoed',
        score: 0,
        minScore: matcher.minScore,
        evidence: cloneEvidence(evidence),
      });
      continue;
    }

    let score = 0;

    for (const kw of matcher.keywords) {
      if (haystack.includes(kw)) {
        score += SCORE_KEYWORD;
        evidence.keywords.push(kw);
      }
    }

    for (const pattern of matcher.patterns) {
      pattern.regex.lastIndex = 0;
      if (pattern.regex.test(input)) {
        score += SCORE_PATTERN;
        evidence.patterns.push(pattern.source);
      }
    }

    if (workspacePath) {
      const globHits = matcher.globs
        .filter((glob) => glob.full.test(workspacePath) || glob.suffix.test(workspacePath))
        .map((glob) => glob.source);
      if (globHits.length > 0) {
        score += SCORE_GLOB;
        evidence.globs.push(...globHits);
      }
    }

    if (score < matcher.minScore) {
      // 只有「差点命中」才值得记下，纯 0 分的规则不制造噪音。
      if (score > 0) {
        suppressed.push({
          ruleId: matcher.id,
          reason: 'below-min-score',
          score,
          minScore: matcher.minScore,
          evidence: cloneEvidence(evidence),
        });
      }
      continue;
    }

    for (const capability of matcher.capabilities) {
      candidates.push({
        ruleId: matcher.id,
        capability: { ...capability },
        score,
        evidence: cloneEvidence(evidence),
        ruleIndex: matcher.index,
      });
    }
  }

  // 同一 capability.id 只保留最高分那一次命中；同分保留先出现的（规则顺序稳定）。
  const best = new Map();
  const order = [];
  for (const candidate of candidates) {
    const key = candidate.capability.id;
    const previous = best.get(key);
    if (!previous) {
      best.set(key, candidate);
      order.push(key);
    } else if (candidate.score > previous.score) {
      best.set(key, candidate);
    }
  }

  const matches = order
    .map((key) => best.get(key))
    .sort((a, b) => b.score - a.score || a.ruleIndex - b.ruleIndex)
    .map(({ ruleId, capability, score, evidence }) => ({ ruleId, capability, score, evidence }));

  return { matches, conflicts, suppressed };
}
