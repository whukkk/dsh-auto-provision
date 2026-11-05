import test from 'node:test';
import assert from 'node:assert/strict';

import { compileRules, matchTask } from '../lib/rules.js';

/* --------------------------------------------------------------- fixtures */

/** 契约 §8 示例里的那条规则，稍作扩展。 */
function officeConfig(overrides = {}) {
  return {
    rules: [
      {
        id: 'office-docs',
        when: {
          anyKeywords: ['excel', 'xlsx', '表格', 'ppt', 'word'],
          anyPatterns: ['\\b(docx|pptx)\\b'],
          workspaceGlobs: [],
          neverKeywords: ['别看表格'],
        },
        minScore: 1,
        capabilities: [
          { id: 'office', kind: 'skill', module: 'office', lifetime: 'persistent' },
          { id: 'office-xlsx', kind: 'skill', module: 'office-xlsx', lifetime: 'persistent' },
        ],
        ...overrides,
      },
    ],
  };
}

function compiled(config) {
  const result = compileRules(config);
  assert.equal(result.ok, true, `compileRules 应成功：${JSON.stringify(result)}`);
  return result.rules;
}

/* -------------------------------------------------------------- compileRules */

test('compileRules：空配置/非对象配置都返回空规则表，不抛', () => {
  for (const config of [undefined, null, {}, { rules: null }, { rules: 'nope' }, 42, 'x']) {
    const result = compileRules(config);
    assert.equal(result.ok, true);
    assert.deepEqual(result.rules, []);
  }
});

test('compileRules：正则编译失败返回 Err(EUNSUPPORTED)，reason 带上规则 id 与该 pattern', () => {
  const result = compileRules({
    rules: [
      {
        id: 'broken-rule',
        when: { anyPatterns: ['[unclosed'] },
        capabilities: [{ id: 'office', kind: 'skill' }],
      },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'EUNSUPPORTED');
  assert.match(result.reason, /broken-rule/, 'reason 必须指明是哪条规则');
  assert.ok(result.reason.includes('[unclosed'), 'reason 必须带上那条 pattern');
  assert.equal(result.detail.ruleId, 'broken-rule');
  assert.equal(result.detail.pattern, '[unclosed');
});

test('compileRules：宽容处理不完整规则（缺 when / 缺 anyKeywords / capabilities 为空）', () => {
  const result = compileRules({
    rules: [
      { id: 'no-when', capabilities: [{ id: 'a', kind: 'skill' }] },
      // 这条正则用不会出现在测试输入里的源码，确保它是 0 分（不污染断言）。
      { id: 'no-keywords', when: { anyPatterns: ['\\bzzz\\b'] }, capabilities: [{ id: 'b', kind: 'skill' }] },
      {
        id: 'no-caps',
        when: { anyKeywords: ['excel'] },
        capabilities: [],
      },
      { when: { anyKeywords: ['y'] }, capabilities: [{ id: 'c', kind: 'skill' }] },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.rules.length, 4);
  assert.equal(result.rules[3].id, 'rule-3', '缺 id 时用 rule-<index> 兜底');

  // 这三条都正常参与匹配，不抛。
  const out = matchTask(result.rules, 'excel y', {});
  assert.equal(out.conflicts.length, 0);
  // 只有 rule-3 有 capability，no-caps 命中了但没能力可给 → 不产生 match。
  assert.deepEqual(
    out.matches.map((m) => m.capability.id),
    ['c'],
  );
});

/* ------------------------------------------------------------------ scoring */

test('matchTask：多个关键词累加，每个 +1', () => {
  const rules = compiled(officeConfig());

  const one = matchTask(rules, '帮我看看 excel', {});
  assert.equal(one.matches.length, 2, 'office 与 office-xlsx 两条能力都给');
  assert.equal(one.matches[0].score, 1);
  assert.deepEqual(one.matches[0].evidence.keywords, ['excel']);

  const three = matchTask(rules, 'excel 和 xlsx 表格都要处理', {});
  assert.equal(three.matches[0].score, 3);
  assert.deepEqual(three.matches[0].evidence.keywords, ['excel', 'xlsx', '表格']);
});

test('matchTask：关键词大小写不敏感', () => {
  const rules = compiled(officeConfig());
  const out = matchTask(rules, 'EXCEL 大表 PPT', {});
  assert.equal(out.matches[0].score, 2);
  assert.deepEqual(out.matches[0].evidence.keywords, ['excel', 'ppt']);
});

test('matchTask：正则命中每个 +2，evidence 带上命中的正则源码', () => {
  const rules = compiled(officeConfig());
  const out = matchTask(rules, 'convert report.DOCX please', {});
  assert.equal(out.matches[0].score, 2, '只有正则命中');
  assert.deepEqual(out.matches[0].evidence.patterns, ['\\b(docx|pptx)\\b']);
  assert.deepEqual(out.matches[0].evidence.keywords, []);
});

test('matchTask：关键词与正则叠加计分', () => {
  const rules = compiled(officeConfig());
  const out = matchTask(rules, 'excel 导出的 report.DOCX', {});
  assert.equal(out.matches[0].score, 3, '1 (excel) + 2 (正则)');
});

test('matchTask：workspaceGlobs 命中 +2，且 glob 无论命中几个都只加一次 2 分', () => {
  const rules = compiled({
    rules: [
      {
        id: 'glob-rule',
        when: { anyKeywords: ['build'], workspaceGlobs: ['**/proj-*', '**/proj-a'] },
        capabilities: [{ id: 'git-helper', kind: 'plugin' }],
      },
    ],
  });

  // 两条 glob 都命中同一路径，但分数只加一次 2。
  const globOnly = matchTask(rules, 'nothing here', { workspaceId: 'E:\\work\\proj-a' });
  assert.equal(globOnly.matches.length, 1, 'Windows 反斜杠路径也要能命中');
  assert.equal(globOnly.matches[0].score, 2, '关键词没命中，只有 glob 的 2 分');
  assert.deepEqual(globOnly.matches[0].evidence.globs, ['**/proj-*', '**/proj-a']);

  // 关键词 1 + glob 2 = 3
  const both = matchTask(rules, 'build it', { workspaceId: 'E:\\work\\proj-a' });
  assert.equal(both.matches[0].score, 3);
});

test('matchTask：workspaceGlobs 语义（* 不跨分隔符、** 跨、大小写不敏感、Windows 路径）', () => {
  const rules = compiled({
    rules: [
      {
        id: 'g',
        when: { workspaceGlobs: ['**/proj-a'] },
        capabilities: [{ id: 'cap', kind: 'skill' }],
      },
    ],
  });

  const cases = [
    ['E:\\Users\\me\\proj-a', true],
    ['E:\\Users\\me\\PROJ-A', true, '大小写不敏感'],
    ['/home/me/proj-a', true],
    ['/home/me/proj-a/sub', false, '**/proj-a 不该命中子目录'],
    ['/home/me/proj-b', false],
  ];

  for (const [workspaceId, expected, note] of cases) {
    const out = matchTask(rules, '', { workspaceId });
    assert.equal(out.matches.length > 0, expected, `${workspaceId} → ${expected} ${note || ''}`);
  }

  // `*` 不跨分隔符：`proj-*` 命中 proj-a，但不命中 proj/a
  const starRules = compiled({
    rules: [
      {
        id: 'star',
        when: { workspaceGlobs: ['**/proj-*'] },
        capabilities: [{ id: 'cap', kind: 'skill' }],
      },
    ],
  });
  assert.equal(matchTask(starRules, '', { workspaceId: '/w/proj-a' }).matches.length, 1);
  assert.equal(matchTask(starRules, '', { workspaceId: '/w/proj/sub' }).matches.length, 0);
});

test('matchTask：没有 workspace 上下文时 glob 不参与计分，不抛', () => {
  const rules = compiled({
    rules: [
      {
        id: 'g',
        when: { workspaceGlobs: ['**/proj-a'] },
        capabilities: [{ id: 'cap', kind: 'skill' }],
      },
    ],
  });
  assert.deepEqual(matchTask(rules, 'anything', {}).matches, []);
  assert.deepEqual(matchTask(rules, 'anything').matches, []);
});

/* ------------------------------------------------------------------- vetoes */

test('matchTask：neverKeywords 否决整条规则——即使同时命中了关键词也装不了', () => {
  const rules = compiled(officeConfig());
  const out = matchTask(rules, 'excel 表格 别看表格 我就问个问题', {});

  assert.deepEqual(out.matches, [], '否认词优先级最高，一条能力都不该给');
  assert.deepEqual(out.conflicts, ['office-docs'], '要能解释「为什么没装」');
  assert.deepEqual(out.suppressed[0].evidence.neverKeywords, ['别看表格']);
});

test('matchTask：否决只作用于本规则，不牵连其它规则', () => {
  const rules = compiled({
    rules: [
      {
        id: 'with-veto',
        when: { anyKeywords: ['excel'], neverKeywords: ['别看表格'] },
        capabilities: [{ id: 'office', kind: 'skill' }],
      },
      {
        id: 'no-veto',
        when: { anyKeywords: ['excel'] },
        capabilities: [{ id: 'data-tool', kind: 'plugin' }],
      },
    ],
  });

  const out = matchTask(rules, 'excel 别看表格', {});
  assert.deepEqual(out.conflicts, ['with-veto']);
  assert.deepEqual(
    out.matches.map((m) => m.capability.id),
    ['data-tool'],
  );
});

test('matchTask：neverKeywords 大小写不敏感', () => {
  const rules = compiled(officeConfig());
  assert.deepEqual(matchTask(rules, 'excel 别看表格'.toUpperCase(), {}).conflicts, ['office-docs']);
});

/* ----------------------------------------------------------------- minScore */

test('matchTask：规则级 minScore 过滤，未达标不算命中', () => {
  const rules = compiled(
    officeConfig({ minScore: 3, capabilities: [{ id: 'office', kind: 'skill' }] }),
  );

  const below = matchTask(rules, 'excel', {});
  assert.deepEqual(below.matches, []);
  assert.equal(below.suppressed[0].reason, 'below-min-score');
  assert.equal(below.suppressed[0].score, 1);
  assert.equal(below.suppressed[0].minScore, 3);

  const met = matchTask(rules, 'excel xlsx 表格', {});
  assert.equal(met.matches.length, 1);
  assert.equal(met.matches[0].score, 3);
});

test('matchTask：minScore 默认 1，零命中规则不产生噪音记录', () => {
  const rules = compiled(officeConfig());
  const out = matchTask(rules, '完全无关的一句话', {});
  assert.deepEqual(out.matches, []);
  assert.deepEqual(out.suppressed, [], '0 分规则不该出现在 suppressed 里制造噪音');
});

/* ------------------------------------------------------------- dedupe & order */

test('matchTask：同一 capability.id 多次命中只保留最高分那一次', () => {
  const rules = compiled({
    rules: [
      {
        id: 'weak',
        when: { anyKeywords: ['excel'] }, // 命中后 1 分
        capabilities: [{ id: 'office', kind: 'skill' }],
      },
      {
        id: 'strong',
        when: { anyKeywords: ['excel', 'xlsx'], anyPatterns: ['\\.docx$'] }, // 4 分
        capabilities: [{ id: 'office', kind: 'skill' }],
      },
    ],
  });

  const out = matchTask(rules, 'excel xlsx file.docx', {});
  assert.equal(out.matches.length, 1, '同 id 必须合并成一条');
  assert.equal(out.matches[0].score, 4);
  assert.equal(out.matches[0].ruleId, 'strong');
  assert.deepEqual(out.matches[0].evidence.keywords, ['excel', 'xlsx']);
});

test('matchTask：按 score 降序返回；同分保持规则顺序稳定', () => {
  const rules = compiled({
    rules: [
      {
        id: 'low',
        when: { anyKeywords: ['excel'] },
        capabilities: [{ id: 'low-cap', kind: 'skill' }],
      },
      {
        id: 'high',
        when: { anyKeywords: ['excel', 'xlsx', '表格'] },
        capabilities: [{ id: 'high-cap', kind: 'skill' }],
      },
      {
        id: 'tie',
        when: { anyKeywords: ['excel'] },
        capabilities: [{ id: 'tie-cap', kind: 'skill' }],
      },
    ],
  });

  const out = matchTask(rules, 'excel xlsx 表格', {});
  assert.deepEqual(
    out.matches.map((m) => m.capability.id),
    ['high-cap', 'low-cap', 'tie-cap'],
  );
  assert.deepEqual(
    out.matches.map((m) => m.score),
    [3, 1, 1],
  );
});

test('matchTask：capability 的其它字段原样带出（上层要据此安装）', () => {
  const rules = compiled(officeConfig());
  const [first] = matchTask(rules, 'excel', {}).matches;
  assert.deepEqual(first.capability, {
    id: 'office',
    kind: 'skill',
    module: 'office',
    lifetime: 'persistent',
  });
});

/* -------------------------------------------------------- purity & tolerance */

test('matchTask：纯函数——入参不被修改，同样输入两次结果相同', () => {
  const config = officeConfig();
  const before = JSON.stringify(config);
  const rules = compiled(config);
  assert.equal(JSON.stringify(config), before, 'compileRules 不得改写用户配置');

  const a = matchTask(rules, 'excel xlsx', { workspaceId: '/w/x' });
  const b = matchTask(rules, 'excel xlsx', { workspaceId: '/w/x' });
  assert.deepEqual(a, b);
});

test('matchTask：直接吃原始（未编译）规则数组也能工作，非法正则跳过而不炸', () => {
  const raw = [
    {
      id: 'raw',
      when: { anyKeywords: ['excel'], anyPatterns: ['[bad', '\\bxlsx\\b'] },
      capabilities: [{ id: 'office', kind: 'skill' }],
    },
  ];

  const out = matchTask(raw, 'excel and xlsx', {});
  assert.equal(out.matches.length, 1);
  assert.equal(out.matches[0].score, 3, '1 (excel) + 2 (合法的那条正则)');
  assert.deepEqual(out.matches[0].evidence.patterns, ['\\bxlsx\\b']);
});

test('matchTask：编程错误才 throw（rules 非数组 / text 非字符串）', () => {
  assert.throws(() => matchTask('nope', 'x', {}), TypeError);
  assert.throws(() => matchTask([], 123, {}), TypeError);
  // 但 text 为 undefined/null 视为空串，业务上不炸。
  assert.deepEqual(matchTask([], undefined, {}), { matches: [], conflicts: [], suppressed: [] });
});

test('matchTask：规则数组里有 null/垃圾条目时跳过，不抛', () => {
  const rules = compiled({
    rules: [
      null,
      42,
      { id: 'ok', when: { anyKeywords: ['excel'] }, capabilities: [{ id: 'cap', kind: 'skill' }] },
      {
        id: 'bad-cap',
        when: { anyKeywords: ['excel'] },
        capabilities: [null, {}, 42, [], { id: 'good', kind: 'plugin' }],
      },
    ],
  });

  const out = matchTask(rules, 'excel', {});
  assert.deepEqual(
    out.matches.map((m) => m.capability.id),
    ['cap', 'good'],
    '没有 id 的能力条目直接跳过，不要把 undefined 装进去',
  );
});

test('matchTask：capabilities 里写裸字符串时按 id 接受（手写配置的宽容路径）', () => {
  const rules = compiled({
    rules: [
      { id: 's', when: { anyKeywords: ['excel'] }, capabilities: ['office'] },
    ],
  });
  const out = matchTask(rules, 'excel', {});
  assert.deepEqual(out.matches.map((m) => m.capability.id), ['office']);
});
