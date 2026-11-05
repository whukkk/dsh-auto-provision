/**
 * patch-layer tests — run with: node --test test/patch-layer.test.mjs
 *
 * Every test gets its own `mkdtemp` directory; nothing touches a real profile.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  PATCH_FILENAME,
  disableRow,
  enableRow,
  ensureInsertRow,
  isProtectedRow,
  readPatchState,
  removeInsertRow,
} from '../lib/patch-layer.js';

/** Fresh directory + the patch path inside it (file NOT created). */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-patch-layer-'));
  return { dir, patchPath: join(dir, PATCH_FILENAME) };
}

/** Write the starting content of a patch file. */
async function seed(patchPath, text) {
  await writeFile(patchPath, text, 'utf8');
}

async function readPatch(patchPath) {
  return readFile(patchPath, 'utf8');
}

/** No `.tmp-*` leftovers may survive a write. */
async function assertNoTempFiles(dir) {
  const leftovers = (await readdir(dir)).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, [], 'atomic write must not leave temp files behind');
}

/* -------------------------------------------------------------------------- */
/* 1. isProtectedRow                                                           */
/* -------------------------------------------------------------------------- */

test('isProtectedRow: host infrastructure is protected, plugins are not', () => {
  for (const name of [
    'cordis:include',
    'cordis',
    '@deepseek-ai/cordis-plugin-timer',
    '@deepseek-ai/dsh-host-loader',
    '@deepseek-ai/dsh-client-hmr',
    '@deepseek-ai/dsh-web-frontend',
    '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-credentials',
    '@deepseek-ai/dsh-session-persistence',
    '@deepseek-ai/dsh-storage',
    '@deepseek-ai/dsh-typert',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-agent',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-skill',
    '@deepseek-ai/dsh-api-remotes',
  ]) {
    assert.equal(isProtectedRow(name), true, `${name} must be protected`);
  }

  // A row id is usually the bare tail of a protected package.
  assert.equal(isProtectedRow('dsh-llm'), true);
  assert.equal(isProtectedRow('dsh-agent'), true);
  assert.equal(isProtectedRow('some-row', '@deepseek-ai/dsh-session'), true);

  // Ordinary third-party rows must stay toggleable.
  assert.equal(isProtectedRow('dshmarket'), false);
  assert.equal(isProtectedRow('mkt-foo', 'dshmarket'), false);
  assert.equal(isProtectedRow('billion-context', 'dsh-billion-context'), false);
  assert.equal(isProtectedRow(''), false);
  assert.equal(isProtectedRow(undefined), false);
});

/* -------------------------------------------------------------------------- */
/* 2. readPatchState — empty / placeholder / complex                            */
/* -------------------------------------------------------------------------- */

test('readPatchState: a missing file is an empty, valid state', async () => {
  const { patchPath } = await fixture();
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables, []);
  assert.deepEqual(state.forced, []);
  assert.deepEqual(state.inserts, []);
  assert.deepEqual(state.rows, []);
  assert.equal(state.exists, false);
});

test('readPatchState: an empty file is valid and needs a placeholder', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '');
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables, []);
  assert.equal(state.exists, true);
  assert.equal(state.needsPlaceholder, true);
});

test('readPatchState: `[]` placeholder parses as an empty list', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '[]\n');
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables, []);
  assert.deepEqual(state.inserts, []);
  assert.equal(state.needsPlaceholder, false);
});

test('readPatchState: comments-only file is valid but needs the placeholder back', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '# my profile\n# nothing custom yet\n');
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables, []);
  assert.equal(state.needsPlaceholder, true);
});

test('readPatchState: reads flags, quoted ids, config-heavy rows and inserts', async () => {
  const { patchPath } = await fixture();
  await seed(
    patchPath,
    [
      '# my profile patch layer',
      '',
      '- id: plain-row',
      '  disabled: true',
      '',
      '- id: quoted-row',
      '  disabled: false',
      '',
      '- id: "double-quoted"',
      '  disabled: true',
      '',
      '- id: configured-row',
      "  name: 'some-pkg'",
      '  disabled: false',
      '  config:',
      '    nested:',
      '      deep: [1, 2, 3]',
      '    list:',
      '      - a',
      '      - b',
      '',
      '- insert:',
      '    - id: inserted-a',
      "      name: 'pkg-a'",
      '      config: {}',
      '    - id: inserted-b',
      "      name: 'pkg-b'",
      '',
    ].join('\n'),
  );

  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables.sort(), ['double-quoted', 'plain-row']);
  assert.deepEqual(state.forced.sort(), ['configured-row', 'quoted-row']);
  assert.deepEqual(state.inserts.sort(), ['inserted-a', 'inserted-b']);

  const configured = state.rows.find((row) => row.id === 'configured-row');
  assert.equal(configured.disabled, false);
  assert.equal(configured.packageName, 'some-pkg');
  assert.equal(state.rows.find((row) => row.id === 'plain-row').disabled, true);
});

test('readPatchState: the LAST entry for an id has the final say', async () => {
  const { patchPath } = await fixture();
  await seed(
    patchPath,
    ['- id: dup-row', '  disabled: true', '', '- id: dup-row', '  disabled: false', ''].join('\n'),
  );
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables, []);
  assert.deepEqual(state.forced, ['dup-row']);
  assert.equal(state.rows.find((row) => row.id === 'dup-row').disabled, false);
});

/* -------------------------------------------------------------------------- */
/* 3. Illegal patch layers are refused, never repaired                          */
/* -------------------------------------------------------------------------- */

test('readPatchState: a top-level mapping is EPATCH_INVALID', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, 'loader:\n  entries: []\n');
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, false);
  assert.equal(state.code, 'EPATCH_INVALID');
  assert.match(state.reason, /顶层/u);
});

test('readPatchState: `[]` mixed with entries is EPATCH_INVALID', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '[]\n- id: foo\n  disabled: true\n');
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, false);
  assert.equal(state.code, 'EPATCH_INVALID');
});

test('mutations refuse an invalid file and leave it byte-identical', async () => {
  const { patchPath } = await fixture();
  const broken = '[]\n- id: foo\n  disabled: true\n';
  await seed(patchPath, broken);

  for (const result of [
    await disableRow(patchPath, 'foo'),
    await enableRow(patchPath, 'foo'),
    await ensureInsertRow(patchPath, 'new-row', 'new-pkg'),
    await removeInsertRow(patchPath, 'new-row'),
  ]) {
    assert.equal(result.ok, false, 'must not touch an invalid file');
    assert.equal(result.code, 'EPATCH_INVALID');
  }
  assert.equal(await readPatch(patchPath), broken, 'invalid file must never be rewritten');
});

/* -------------------------------------------------------------------------- */
/* 4. disableRow                                                               */
/* -------------------------------------------------------------------------- */

test('disableRow: appends a block to an empty file (no `[]` left dangling)', async () => {
  const { dir, patchPath } = await fixture();
  await seed(patchPath, '');
  const result = await disableRow(patchPath, 'my-row');
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);

  const text = await readPatch(patchPath);
  assert.equal(text, '- id: my-row\n  disabled: true\n');
  const state = await readPatchState(patchPath);
  assert.deepEqual(state.disables, ['my-row']);
  await assertNoTempFiles(dir);
});

test('disableRow: comments out the `[]` placeholder instead of appending after it', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '# profile patch layer\n[]\n');
  const result = await disableRow(patchPath, 'my-row');
  assert.equal(result.ok, true);

  const text = await readPatch(patchPath);
  assert.equal(text, '# profile patch layer\n# []\n- id: my-row\n  disabled: true\n');
  // Exactly one top-level array, no trailing stray `[]`.
  assert.equal(text.match(/^- /gmu).length, 1);
});

test('disableRow: is idempotent', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '- id: my-row\n  disabled: true\n');

  const second = await disableRow(patchPath, 'my-row');
  assert.equal(second.ok, true);
  assert.equal(second.changed, false);
  assert.equal(await readPatch(patchPath), '- id: my-row\n  disabled: true\n');

  // ... and also idempotent right after a fresh disable.
  const { patchPath: fresh } = await fixture();
  await disableRow(fresh, 'my-row');
  const once = await readPatch(fresh);
  const again = await disableRow(fresh, 'my-row');
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(await readPatch(fresh), once);
});

test('disableRow: flips an existing force-enable in place, no duplicate block', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '- id: my-row\n  disabled: false\n');
  const result = await disableRow(patchPath, 'my-row');
  assert.equal(result.ok, true);

  const text = await readPatch(patchPath);
  assert.equal(text, '- id: my-row\n  disabled: true\n');
  assert.equal(text.match(/^- id:/gmu).length, 1, 'must not duplicate the entry');
});

test('disableRow: beats a LATER force-enable by appending the final word', async () => {
  const { patchPath } = await fixture();
  await seed(
    patchPath,
    ['- id: my-row', '  disabled: true', '', '- id: my-row', '  disabled: false', ''].join('\n'),
  );

  const result = await disableRow(patchPath, 'my-row');
  assert.equal(result.ok, true);

  const state = await readPatchState(patchPath);
  assert.ok(state.disables.includes('my-row'), 'the file must end with disabled: true');
  assert.ok(!state.forced.includes('my-row'));
});

test('disableRow: keeps a config-heavy entry intact', async () => {
  const { patchPath } = await fixture();
  await seed(
    patchPath,
    ['- id: heavy-row', '  name: \'pkg\'', '  config:', '    a: 1', '    b: [1, 2]', ''].join('\n'),
  );
  const result = await disableRow(patchPath, 'heavy-row');
  assert.equal(result.ok, true);

  const text = await readPatch(patchPath);
  assert.match(text, /config:/u);
  assert.match(text, /a: 1/u);
  const state = await readPatchState(patchPath);
  assert.deepEqual(state.disables, ['heavy-row']);
  assert.equal(state.rows.find((row) => row.id === 'heavy-row').packageName, 'pkg');
});

test('disableRow: rejects ids with characters YAML cannot carry plainly', async () => {
  const { patchPath } = await fixture();
  for (const bad of ['has space', 'a:b', "quote'", '', 'line\nbreak']) {
    const result = await disableRow(patchPath, bad);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'EPATCH_INVALID');
  }
});

/* -------------------------------------------------------------------------- */
/* 5. Protected rows                                                           */
/* -------------------------------------------------------------------------- */

test('disableRow: refuses to disable host infrastructure rows', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '[]\n');

  const byId = await disableRow(patchPath, 'dsh-llm');
  assert.equal(byId.ok, false);
  assert.equal(byId.code, 'EPATCH_PROTECTED');

  const byPackage = await disableRow(patchPath, 'some-row', {
    packageName: '@deepseek-ai/dsh-session-persistence',
  });
  assert.equal(byPackage.ok, false);
  assert.equal(byPackage.code, 'EPATCH_PROTECTED');

  // A protected row already present in the file is refused too.
  const { patchPath: second } = await fixture();
  await seed(second, '- id: infra-row\n  name: \'@deepseek-ai/dsh-host-loader\'\n');
  const fromFile = await disableRow(second, 'infra-row');
  assert.equal(fromFile.ok, false);
  assert.equal(fromFile.code, 'EPATCH_PROTECTED');

  assert.equal(await readPatch(patchPath), '[]\n', 'refused writes must not touch the file');
});

/* -------------------------------------------------------------------------- */
/* 6. enableRow                                                                */
/* -------------------------------------------------------------------------- */

test('enableRow: removes the disable block and restores the `[]` placeholder', async () => {
  const { dir, patchPath } = await fixture();
  await seed(patchPath, '# profile patch layer\n# []\n- id: my-row\n  disabled: true\n');

  const result = await enableRow(patchPath, 'my-row');
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);

  const text = await readPatch(patchPath);
  // Back to a bootable file: comments + placeholder, no dangling entry.
  assert.equal(text, '# profile patch layer\n[]\n');
  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables, []);
  await assertNoTempFiles(dir);
});

test('enableRow: disable -> enable round trip returns to the original file', async () => {
  const { patchPath } = await fixture();
  const original = '# header\n[]\n';
  await seed(patchPath, original);

  assert.equal((await disableRow(patchPath, 'round-trip')).ok, true);
  assert.notEqual(await readPatch(patchPath), original);

  assert.equal((await enableRow(patchPath, 'round-trip')).ok, true);
  assert.equal(await readPatch(patchPath), original);
  assert.equal((await readPatchState(patchPath)).needsPlaceholder, false);
});

test('enableRow: comment-only leftovers get a fresh `[]` when nothing can be revived', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '# a hand-written header\n- id: my-row\n  disabled: true\n');

  const result = await enableRow(patchPath, 'my-row');
  assert.equal(result.ok, true);

  const text = await readPatch(patchPath);
  assert.equal(text, '# a hand-written header\n[]\n');
  assert.equal((await readPatchState(patchPath)).ok, true);
});

test('enableRow: is a no-op when the row is not disabled here', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '[]\n');
  const result = await enableRow(patchPath, 'untouched-row');
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(await readPatch(patchPath), '[]\n');
});

test('enableRow: drops only the disable flag of a config-heavy entry', async () => {
  const { patchPath } = await fixture();
  await seed(
    patchPath,
    ['- id: heavy-row', '  disabled: true', '  name: \'pkg\'', '  config:', '    a: 1', ''].join('\n'),
  );

  const result = await enableRow(patchPath, 'heavy-row');
  assert.equal(result.ok, true);

  const text = await readPatch(patchPath);
  assert.equal(text, '- id: heavy-row\n  name: \'pkg\'\n  config:\n    a: 1\n');
  const state = await readPatchState(patchPath);
  assert.deepEqual(state.disables, []);
  assert.equal(state.rows.find((row) => row.id === 'heavy-row').packageName, 'pkg');
});

test('enableRow: force writes `disabled: false` for a row a lower layer holds down', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '# []\n- id: my-row\n  disabled: true\n');

  const result = await enableRow(patchPath, 'my-row', { force: true });
  assert.equal(result.ok, true);

  const state = await readPatchState(patchPath);
  assert.deepEqual(state.forced, ['my-row']);
  assert.deepEqual(state.disables, []);
});

test('enableRow: removes every duplicate disable block', async () => {
  const { patchPath } = await fixture();
  await seed(
    patchPath,
    [
      '- id: dup',
      '  disabled: true',
      '',
      '- id: dup',
      '  disabled: true',
      "  name: 'pkg'",
      '',
    ].join('\n'),
  );

  const result = await enableRow(patchPath, 'dup');
  assert.equal(result.ok, true);
  const state = await readPatchState(patchPath);
  assert.deepEqual(state.disables, []);
  const text = await readPatch(patchPath);
  assert.ok(!/disabled: true/u.test(text));
});

/* -------------------------------------------------------------------------- */
/* 7. ensureInsertRow / removeInsertRow                                        */
/* -------------------------------------------------------------------------- */

test('ensureInsertRow: appends an insert block once, then reports added:false', async () => {
  const { dir, patchPath } = await fixture();
  await seed(patchPath, '# header\n[]\n');

  const first = await ensureInsertRow(patchPath, 'pkg-row', 'some-pkg', { a: 1 });
  assert.equal(first.ok, true);
  assert.equal(first.added, true);

  const text = await readPatch(patchPath);
  assert.equal(
    text,
    '# header\n# []\n- insert:\n    - id: pkg-row\n      name: \'some-pkg\'\n      config: {"a":1}\n',
  );

  const second = await ensureInsertRow(patchPath, 'pkg-row', 'some-pkg', { a: 1 });
  assert.equal(second.ok, true);
  assert.equal(second.added, false);
  assert.equal(await readPatch(patchPath), text, 'must not insert twice');

  const state = await readPatchState(patchPath);
  assert.deepEqual(state.inserts, ['pkg-row']);
  await assertNoTempFiles(dir);
});

test('ensureInsertRow: works with no config and with a default empty object', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '');
  const result = await ensureInsertRow(patchPath, 'no-config-row', 'plain-pkg');
  assert.equal(result.ok, true);
  const text = await readPatch(patchPath);
  assert.match(text, /config: \{\}/u);
});

test('ensureInsertRow: refuses a row id that already exists as a toggle row', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '- id: taken\n  disabled: true\n');
  const result = await ensureInsertRow(patchPath, 'taken', 'some-pkg');
  assert.equal(result.ok, true);
  assert.equal(result.added, false);
  assert.match(result.reason, /taken/u);
  assert.deepEqual((await readPatchState(patchPath)).inserts, []);
});

test('ensureInsertRow: rejects an empty package name', async () => {
  const { patchPath } = await fixture();
  const result = await ensureInsertRow(patchPath, 'row', '   ');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EPATCH_INVALID');
});

test('removeInsertRow: drops the item and the emptied insert block', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '# header\n[]\n');
  await ensureInsertRow(patchPath, 'gone-row', 'gone-pkg');

  const result = await removeInsertRow(patchPath, 'gone-row');
  assert.equal(result.ok, true);
  assert.equal(result.removed, true);

  const text = await readPatch(patchPath);
  assert.equal(text, '# header\n[]\n', 'block and placeholder must both end up right');
  assert.equal((await readPatchState(patchPath)).ok, true);
});

test('removeInsertRow: keeps sibling insert items of the same block', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '');
  await ensureInsertRow(patchPath, 'row-a', 'pkg-a');
  const withBoth = [
    await readPatch(patchPath),
    '    - id: row-b', // hand-added sibling in the same block
    "      name: 'pkg-b'",
    '      config: {}',
    '',
  ].join('\n');
  await seed(patchPath, withBoth);
  assert.deepEqual((await readPatchState(patchPath)).inserts, ['row-a', 'row-b']);

  const result = await removeInsertRow(patchPath, 'row-b');
  assert.equal(result.ok, true);
  const state = await readPatchState(patchPath);
  assert.deepEqual(state.inserts, ['row-a']);
  assert.match(await readPatch(patchPath), /row-a/u);
});

test('removeInsertRow: is a no-op when the row is absent', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '[]\n');
  const result = await removeInsertRow(patchPath, 'never-inserted');
  assert.equal(result.ok, true);
  assert.equal(result.removed, false);
  assert.equal(await readPatch(patchPath), '[]\n');
});

/* -------------------------------------------------------------------------- */
/* 8. Atomicity, ordering, concurrency                                         */
/* -------------------------------------------------------------------------- */

test('concurrent disables are serialized: no lost update, no interleaving', async () => {
  const { dir, patchPath } = await fixture();
  await seed(patchPath, '# header\n[]\n');

  const ids = ['row-1', 'row-2', 'row-3', 'row-4', 'row-5', 'row-6'];
  const results = await Promise.all(ids.map((id) => disableRow(patchPath, id)));
  for (const result of results) assert.equal(result.ok, true);

  const state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.disables.sort(), ids);
  await assertNoTempFiles(dir);
});

test('a failed rename target directory is reported as EIO, not thrown', async () => {
  const { dir } = await fixture();
  // A directory where the patch file should be: reading yields a non-ENOENT
  // error path and writing cannot succeed — the module must answer, not throw.
  const asDirectory = join(dir, PATCH_FILENAME);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(asDirectory);

  const result = await readPatchState(asDirectory);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EIO');

  const disabled = await disableRow(asDirectory, 'my-row');
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'EIO');
});

test('CRLF files keep their line endings', async () => {
  const { patchPath } = await fixture();
  await seed(patchPath, '# header\r\n[]\r\n');
  const result = await disableRow(patchPath, 'crlf-row');
  assert.equal(result.ok, true);
  const text = await readPatch(patchPath);
  assert.equal(text, '# header\r\n# []\r\n- id: crlf-row\r\n  disabled: true\r\n');
  assert.equal((await readPatchState(patchPath)).disables.includes('crlf-row'), true);
});

/* -------------------------------------------------------------------------- */
/* 9. End-to-end lifecycle of the module's own promises                        */
/* -------------------------------------------------------------------------- */

test('a full install/toggle/release cycle always leaves a bootable file', async () => {
  const { dir, patchPath } = await fixture();
  await seed(patchPath, '# profile patch layer\n[]\n');

  // install
  assert.equal((await ensureInsertRow(patchPath, 'cool-plugin', '@me/cool-plugin', { level: 2 })).added, true);
  // release (ephemeral plugin → disable, never uninstall)
  assert.equal((await disableRow(patchPath, 'cool-plugin')).ok, true);
  let state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.inserts, ['cool-plugin']);
  assert.deepEqual(state.disables, ['cool-plugin']);

  // re-acquire
  assert.equal((await enableRow(patchPath, 'cool-plugin')).ok, true);
  state = await readPatchState(patchPath);
  assert.deepEqual(state.disables, []);
  assert.deepEqual(state.inserts, ['cool-plugin']);

  // uninstall
  assert.equal((await removeInsertRow(patchPath, 'cool-plugin')).ok, true);
  state = await readPatchState(patchPath);
  assert.equal(state.ok, true);
  assert.deepEqual(state.inserts, []);
  assert.deepEqual(state.disables, []);

  // Nothing left but the header: the file must still be a top-level array.
  const text = await readPatch(patchPath);
  assert.equal(text, '# profile patch layer\n[]\n');
  await assertNoTempFiles(dir);
});

test('reads never mutate the file', async () => {
  const { dir } = await fixture();
  const patchPath = join(dir, PATCH_FILENAME);
  const content = '# only a comment\n';
  await seed(patchPath, content);
  await readPatchState(patchPath);
  await readPatchState(patchPath);
  assert.equal(await readPatch(patchPath), content);
  // The reader does not create the file either.
  const missing = join(dir, 'nope.yml');
  await readPatchState(missing);
  assert.deepEqual((await readdir(dir)).sort(), [PATCH_FILENAME]);

  await rm(dir, { recursive: true, force: true });
});

test('PATCH_FILENAME is the conventional profile filename', () => {
  assert.equal(PATCH_FILENAME, 'cordis.patch.yml');
});
