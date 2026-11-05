/**
 * patch-layer — safe read/write of a DSH profile's **user patch layer**
 * (`$DSH_HOME/profiles/<name>/cordis.patch.yml`).
 *
 * DSH composes a profile from its bundle layers plus this patch layer, which is
 * a plain top-level YAML **array** of loader patch entries:
 *
 *   - id: some-row            # stop that loader row
 *     disabled: true
 *   - id: other-row           # force-enable a row a lower layer disabled
 *     disabled: false
 *   - insert:                 # add a loader row
 *       - id: my-row
 *         name: 'some-package'
 *         config: {}
 *
 * Two traps this module exists to avoid:
 *
 *  1. **The last word wins.** One row id may be referenced by several entries;
 *     the *later* entry has the final say. A write is only correct when the
 *     resulting file's LAST flag for that id is the one we want.
 *  2. **A comment-only file bricks the profile.** Once the template's `[]`
 *     placeholder is commented out and the last entry is removed, the file is
 *     no longer a top-level array and DSH refuses to boot that profile
 *     ("must be a top-level YAML array of loader patch entries"). Every
 *     removal therefore restores the `[]` placeholder.
 *
 * Deliberate design choices:
 *  - zero dependencies, `node:` builtins only — not even a YAML parser. A small
 *    line scanner for the dialect described above is enough, and it can tell
 *    "this is a patch array" apart from "this is broken".
 *  - no exceptions escape the five public operations; they return `Result`
 *    (`{ok:true,...}` / `{ok:false, code, reason}`) as CONTRACT §2 requires.
 *  - writes are serialized, atomic (temp file + rename), validated before the
 *    write and re-parsed after it; a failed re-parse rolls the file back.
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** Conventional filename inside a profile directory. */
export const PATCH_FILENAME = 'cordis.patch.yml';

/** Row ids we are willing to write: plain unquoted YAML scalars. */
const ROW_ID_RE = /^[A-Za-z0-9_.-]+$/u;

/** Top-level list entry (`- id: x`, `- insert:`, bare `-`). */
const ENTRY_START_RE = /^-[ \t]/u;

/** `- id: <scalar>` on an entry's first line. */
const ID_LINE_RE = /^-[ \t]+id:[ \t]*(.*)$/u;

/** `- insert: <rest>` on an entry's first line. */
const INSERT_LINE_RE = /^-[ \t]+insert:[ \t]*(.*)$/u;

/** The only indented flag shape the contract defines: exactly two spaces. */
const FLAG_LINE_RE = /^ {2}disabled:[ \t]*(true|false)[ \t]*$/u;

/** A row's `name:` key, two spaces in (a direct child of the entry). */
const NAME_LINE_RE = /^ {2}name:[ \t]*(.*)$/u;

/** One item of an `- insert:` block: `    - id: x`. */
const INSERT_ITEM_RE = /^([ \t]+)-[ \t]+id:[ \t]*(.*)$/u;

/** The empty-list placeholder that keeps a patch file bootable. */
const PLACEHOLDER_RE = /^\[[ \t]*\][ \t]*(?:#.*)?$/u;

/** A commented-out placeholder (`# []`) left behind by an earlier append. */
const COMMENTED_PLACEHOLDER_RE = /^[ \t]*#[ \t]*\[[ \t]*\][ \t]*$/u;

/**
 * Host infrastructure rows: disabling any of these breaks the chain the patch
 * layer itself runs on (transport, HMR, storage, settings, the agent loop), so
 * they refuse to toggle. Same family as dshmarket's `PROTECTED_MODULE_PATTERNS`,
 * kept local on purpose — this package does not depend on it.
 *
 * A bare row id is also checked with the `@deepseek-ai/` scope prepended, so
 * `dsh-llm` is protected exactly like `@deepseek-ai/dsh-llm`.
 */
const PROTECTED_PATTERNS = [
  /^cordis(?::|$)/u,
  /^@deepseek-ai\/cordis-plugin-/u,
  /^@deepseek-ai\/dsh-host-/u,
  /^@deepseek-ai\/dsh-client-/u,
  /^@deepseek-ai\/dsh-web(?:$|-)/u,
  /^@deepseek-ai\/dsh-settings/u,
  /^@deepseek-ai\/dsh-credentials/u,
  /^@deepseek-ai\/dsh-session/u,
  /^@deepseek-ai\/dsh-storage/u,
  /^@deepseek-ai\/dsh-typert/u,
  /^@deepseek-ai\/dsh-tools$/u,
  /^@deepseek-ai\/dsh-system-prompt$/u,
  /^@deepseek-ai\/dsh-agent/u,
  /^@deepseek-ai\/dsh-llm/u,
  /^@deepseek-ai\/dsh-skill/u,
  /^@deepseek-ai\/dsh-api-/u,
  /^@deepseek-ai\/dsh-persona$/u,
  /^@deepseek-ai\/dsh-scope$/u,
  /^@deepseek-ai\/dsh-launch-environment$/u,
  /^@deepseek-ai\/dsh-shell/u,
  /^@deepseek-ai\/dsh-subprocess/u,
  /^@deepseek-ai\/dsh-fs/u,
  /^@deepseek-ai\/dsh-sandbox/u,
  /^@deepseek-ai\/dsh-jobs/u,
  /^@deepseek-ai\/dsh-goal/u,
  /^@deepseek-ai\/dsh-workflow/u,
  /^@deepseek-ai\/dsh-subagent/u,
  /^@deepseek-ai\/dsh-workspace/u,
  /^@deepseek-ai\/dsh-user-approval$/u,
  /^@deepseek-ai\/dsh-user-questions$/u,
  /^@deepseek-ai\/dsh-commands$/u,
  /^@deepseek-ai\/dsh-hook/u,
  /^@deepseek-ai\/dsh-spill/u,
  /^@deepseek-ai\/dsh-guard/u,
  /^@deepseek-ai\/dsh-tool-call-timeout-policy$/u,
  /^@deepseek-ai\/dsh-repeat-tool-reminder$/u,
];

/* -------------------------------------------------------------------------- */
/* Result helpers (CONTRACT §2)                                                */
/* -------------------------------------------------------------------------- */

/** @returns {{ok: false, code: string, reason: string, detail?: any}} */
function fail(code, reason, detail) {
  return detail === undefined ? { ok: false, code, reason } : { ok: false, code, reason, detail };
}

/** @returns {{ok: true, ...any}} */
function success(extra) {
  return { ok: true, ...(extra ?? {}) };
}

function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/* -------------------------------------------------------------------------- */
/* Prototype pollution guard for the derived state                             */
/* -------------------------------------------------------------------------- */

/** Ids come from the file, so they must never become object prototype keys. */
const SAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeKey(id) {
  return typeof id === 'string' && id !== '' && !SAFE_OBJECT_KEYS.has(id);
}

/* -------------------------------------------------------------------------- */
/* Tiny YAML-subset line scanner                                               */
/* -------------------------------------------------------------------------- */

/** Split into raw lines that still carry their own `\n` / `\r\n`. */
function splitRawLines(text) {
  if (text === '') return [];
  return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

function stripEol(raw) {
  return raw.replace(/\r?\n$/u, '');
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Parse one YAML scalar as written in a patch file: plain, `'single'` or
 * `"double"` quoted, optionally followed by a comment.
 */
function parseScalar(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const quote = trimmed[0];
  if (quote === "'" || quote === '"') {
    const close = trimmed.indexOf(quote, 1);
    if (close === -1) return trimmed.slice(1);
    return trimmed.slice(1, close);
  }
  const withoutComment = trimmed.replace(/[ \t]+#.*$/u, '').trim();
  return withoutComment === '' ? null : withoutComment;
}

/** Items of an `- insert:` block, limited to the block's own list level. */
function findInsertItems(rawLines, entry) {
  const candidates = [];
  for (let index = entry.start + 1; index <= entry.end; index += 1) {
    const match = INSERT_ITEM_RE.exec(stripEol(rawLines[index]));
    if (match === null) continue;
    candidates.push({ index, indent: match[1].length, id: parseScalar(match[2]) });
  }
  if (candidates.length === 0) return [];
  const minIndent = Math.min(...candidates.map((item) => item.indent));
  const top = candidates.filter((item) => item.indent === minIndent);
  return top.map((item, position) => ({
    start: item.index,
    end: position + 1 < top.length ? top[position + 1].index - 1 : entry.end,
    id: item.id,
  }));
}

function collectInsertIds(rawLines, entry, firstLine) {
  const items = findInsertItems(rawLines, entry);
  if (items.length > 0) {
    return items.map((item) => item.id).filter((id) => typeof id === 'string' && id !== '');
  }
  // Flow style (`- insert: [{id: x, name: y}]`): pull the ids out by hand so a
  // duplicate insert is at least detected.
  const ids = [];
  const flowRe = /\bid:[ \t]*('[^']*'|"[^"]*"|[A-Za-z0-9_.-]+)/gu;
  let match;
  while ((match = flowRe.exec(firstLine)) !== null) {
    const id = parseScalar(match[1]);
    if (id !== null) ids.push(id);
  }
  return ids;
}

/** Annotate one top-level entry with the fields the operations care about. */
function describeEntry(rawLines, entry) {
  const firstLine = stripEol(rawLines[entry.start]);
  const isInsert = INSERT_LINE_RE.test(firstLine);
  const idMatch = isInsert ? null : ID_LINE_RE.exec(firstLine);
  const id = idMatch === null ? null : parseScalar(idMatch[1]);

  let flag = null;
  let packageName;
  for (const index of entry.content) {
    if (index === entry.start) continue;
    const body = stripEol(rawLines[index]);
    const flagMatch = FLAG_LINE_RE.exec(body);
    if (flagMatch !== null) {
      // Later duplicates inside one entry: the last one wins, same as YAML.
      flag = { index, value: flagMatch[1] };
      continue;
    }
    if (!isInsert && packageName === undefined) {
      const nameMatch = NAME_LINE_RE.exec(body);
      if (nameMatch !== null) packageName = parseScalar(nameMatch[1]) ?? undefined;
    }
  }

  return {
    kind: isInsert ? 'insert' : 'row',
    id,
    flag,
    packageName,
    insertIds: isInsert ? collectInsertIds(rawLines, entry, firstLine) : [],
    start: entry.start,
    end: entry.end,
    content: entry.content,
  };
}

/**
 * Scan a patch file. Accepts exactly the dialect CONTRACT §3 needs and rejects
 * everything else, so a broken file is never made worse by a write.
 *
 * Legal:  empty file, comments + `[]`, comments + entries, both in any order
 *         as long as `[]` stands alone.
 * Illegal: any top-level line that is not a list entry or the placeholder.
 */
function parsePatchText(text) {
  if (typeof text !== 'string') return fail('EPATCH_INVALID', '补丁层内容必须是字符串');
  const rawLines = splitRawLines(text);
  const entries = [];
  let current = null;
  let placeholderIndex = -1;
  let contentCount = 0;

  for (let index = 0; index < rawLines.length; index += 1) {
    const body = stripEol(rawLines[index]);
    const trimmed = body.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    contentCount += 1;

    const indent = body.length - body.trimStart().length;
    if (indent > 0) {
      if (current === null) {
        return fail(
          'EPATCH_INVALID',
          `第 ${index + 1} 行有缩进，但前面没有顶层条目（补丁层必须是顶层 YAML 数组）`,
        );
      }
      current.end = index;
      current.content.push(index);
      continue;
    }

    if (PLACEHOLDER_RE.test(trimmed)) {
      if (placeholderIndex !== -1 || entries.length > 0) {
        return fail('EPATCH_INVALID', `第 ${index + 1} 行：\`[]\` 占位必须独占整个文件`);
      }
      placeholderIndex = index;
      continue;
    }

    if (!ENTRY_START_RE.test(body) && !/^-$/u.test(body)) {
      return fail(
        'EPATCH_INVALID',
        `第 ${index + 1} 行不是顶层列表条目：${JSON.stringify(body)}`,
      );
    }
    if (placeholderIndex !== -1) {
      return fail('EPATCH_INVALID', `第 ${index + 1} 行：条目不能与 \`[]\` 占位混在一起`);
    }

    current = { start: index, end: index, content: [index] };
    entries.push(current);
  }

  return {
    ok: true,
    entries: entries.map((entry) => describeEntry(rawLines, entry)),
    rawLines,
    placeholderIndex,
    contentCount,
  };
}

/** Turn a parsed file into the shape `readPatchState` promises. */
function deriveState(parsed, exists) {
  const rows = new Map();
  const flags = new Map();
  const inserts = [];

  for (const entry of parsed.entries) {
    if (entry.kind === 'insert') {
      for (const id of entry.insertIds) {
        if (isSafeKey(id) && !inserts.includes(id)) inserts.push(id);
      }
      continue;
    }
    if (!isSafeKey(entry.id)) continue;
    const previous = rows.get(entry.id);
    const row = { id: entry.id };
    if (entry.packageName !== undefined) row.packageName = entry.packageName;
    else if (previous?.packageName !== undefined) row.packageName = previous.packageName;
    rows.set(entry.id, row);
    if (entry.flag !== null) flags.set(entry.id, entry.flag.value);
  }

  const disables = [];
  const forced = [];
  for (const [id, value] of flags) {
    (value === 'true' ? disables : forced).push(id);
  }
  for (const row of rows.values()) {
    if (flags.has(row.id)) row.disabled = flags.get(row.id) === 'true';
  }

  return {
    disables,
    forced,
    inserts,
    rows: [...rows.values()],
    exists,
    // A file that exists but holds no content needs its `[]` back before DSH
    // will boot the profile; the next write restores it.
    needsPlaceholder: exists && parsed.contentCount === 0,
  };
}

/* -------------------------------------------------------------------------- */
/* Protected rows                                                              */
/* -------------------------------------------------------------------------- */

function matchesProtectedName(name) {
  return PROTECTED_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * Is this loader row host infrastructure we must never switch off?
 * @param {string} rowId
 * @param {string} [packageName]
 * @returns {boolean}
 */
export function isProtectedRow(rowId, packageName) {
  for (const candidate of [packageName, rowId]) {
    if (typeof candidate !== 'string' || candidate === '') continue;
    if (matchesProtectedName(candidate)) return true;
    // Row ids are usually the bare package tail (`dsh-llm`), so test the
    // scoped form too before declaring the row safe.
    if (!candidate.includes('/') && matchesProtectedName(`@deepseek-ai/${candidate}`)) return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* File plumbing: serialized, atomic, verified                                 */
/* -------------------------------------------------------------------------- */

let queueTail = Promise.resolve();

/** Serialize every read-modify-write so concurrent toggles cannot interleave. */
function enqueue(task) {
  const run = queueTail.then(task, task);
  queueTail = run.then(() => undefined, () => undefined);
  return run;
}

async function readTextOrNull(patchPath) {
  try {
    return await readFile(patchPath, 'utf8');
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null;
    throw error;
  }
}

let tmpSequence = 0;

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Write through a temp file in the same directory, then rename over the target.
 * Windows `rename` replaces an existing file; a transient EPERM/EBUSY (virus
 * scanner, indexer) is retried a couple of times before giving up.
 */
async function atomicWriteFile(patchPath, contents) {
  const directory = dirname(patchPath);
  await mkdir(directory, { recursive: true });
  const tmpPath = join(directory, `${basename(patchPath)}.tmp-${process.pid}-${(tmpSequence += 1)}`);
  await writeFile(tmpPath, contents, 'utf8');
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(tmpPath, patchPath);
      return;
    } catch (error) {
      lastError = error;
      const code = error !== null && typeof error === 'object' ? error.code : undefined;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break;
      await delay(25 * (attempt + 1));
    }
  }
  await unlink(tmpPath).catch(() => undefined);
  throw lastError;
}

async function restoreOriginal(patchPath, original) {
  try {
    if (original === null) await unlink(patchPath);
    else await atomicWriteFile(patchPath, original);
  } catch {
    /* best effort: the caller already reports the verification failure */
  }
}

/**
 * The single funnel every mutation goes through.
 *
 * @param {string} patchPath
 * @param {(text: string, parsed: object, state: {exists: boolean}) => object} mutate
 * @param {(parsed: object) => boolean} [verify] semantic invariant after parse
 */
async function withPatchFile(patchPath, mutate, verify) {
  return enqueue(async () => {
    try {
      const original = await readTextOrNull(patchPath);
      const before = original ?? '';
      const parsedBefore = parsePatchText(before);
      if (!parsedBefore.ok) {
        return fail('EPATCH_INVALID', `补丁层文件不合法，已拒绝修改：${parsedBefore.reason}`);
      }

      let planned;
      try {
        planned = mutate(before, parsedBefore);
      } catch (error) {
        return fail('EIO', `补丁层修改失败：${messageOf(error)}`);
      }
      if (planned === null || typeof planned !== 'object' || planned.ok !== true) {
        return planned ?? fail('EIO', '补丁层修改没有返回结果');
      }

      const { text: nextText = before, ok: _ignored, ...extra } = planned;

      if (nextText === before) return success({ changed: false, ...extra });

      // 1. never write something our own scanner cannot read back
      const preCheck = parsePatchText(nextText);
      if (!preCheck.ok) {
        return fail('EPATCH_INVALID', `生成的补丁层不合法，已拒绝写入：${preCheck.reason}`);
      }
      if (typeof verify === 'function' && !verify(preCheck)) {
        return fail('EPATCH_INVALID', '生成的补丁层没有达到预期状态，已拒绝写入');
      }

      // 2. atomic replace
      try {
        await atomicWriteFile(patchPath, nextText);
      } catch (error) {
        return fail('EIO', `补丁层写入失败：${messageOf(error)}`);
      }

      // 3. re-read and re-verify; roll back when the file on disk disagrees
      let afterText = null;
      try {
        afterText = await readFile(patchPath, 'utf8');
      } catch {
        afterText = null;
      }
      const afterParsed = afterText === null ? null : parsePatchText(afterText);
      const afterOk =
        afterParsed !== null &&
        afterParsed.ok &&
        (typeof verify !== 'function' || verify(afterParsed));
      if (!afterOk) {
        await restoreOriginal(patchPath, original);
        return fail('EPATCH_INVALID', '写入后复验失败，已回滚原内容');
      }

      return success({ changed: true, ...extra });
    } catch (error) {
      return fail('EIO', `补丁层操作失败：${messageOf(error)}`);
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Text editing primitives                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Append a block of top-level entries, keeping the file a single YAML array.
 * The template's `[]` placeholder is commented out rather than appended to
 * (two top-level elements in one document is the classic hand-edit breakage).
 */
function appendEntryText(text, blockLines) {
  const eol = detectEol(text);
  const rawLines = splitRawLines(text);
  const contentIndexes = [];
  rawLines.forEach((raw, index) => {
    const trimmed = stripEol(raw).trim();
    if (trimmed !== '' && !trimmed.startsWith('#')) contentIndexes.push(index);
  });

  const rendered = blockLines.map((line) => `${line}${eol}`).join('');

  if (contentIndexes.length === 0) {
    // Empty file or comments only: keep the comments, append after them.
    let head = text;
    if (head !== '' && !head.endsWith('\n')) head += eol;
    return { ok: true, text: `${head}${rendered}` };
  }

  const onlyPlaceholder =
    contentIndexes.length === 1 &&
    PLACEHOLDER_RE.test(stripEol(rawLines[contentIndexes[0]]).trim());
  const working = rawLines.slice();
  if (onlyPlaceholder) {
    const index = contentIndexes[0];
    const body = stripEol(rawLines[index]);
    const tail = rawLines[index].slice(body.length);
    working[index] = `${body.replace(/\[[ \t]*\]/u, '# []')}${tail}`;
  }
  let head = working.join('');
  if (!head.endsWith('\n')) head += eol;
  return { ok: true, text: `${head}${rendered}` };
}

/**
 * Put the empty-list placeholder back when nothing else is left. Without it the
 * profile does not boot at all, so every removal ends here.
 */
function withPlaceholderRestored(text) {
  const rawLines = splitRawLines(text);
  const hasContent = rawLines.some((raw) => {
    const trimmed = stripEol(raw).trim();
    return trimmed !== '' && !trimmed.startsWith('#');
  });
  if (hasContent) return text;

  for (let index = 0; index < rawLines.length; index += 1) {
    const body = stripEol(rawLines[index]);
    if (COMMENTED_PLACEHOLDER_RE.test(body)) {
      const tail = rawLines[index].slice(body.length);
      rawLines[index] = `${body.replace(/^[ \t]*#[ \t]*(?=\[)/u, '')}${tail || '\n'}`;
      return rawLines.join('');
    }
  }

  const eol = detectEol(text);
  if (text === '') return `[]${eol}`;
  return text.endsWith('\n') ? `${text}[]${eol}` : `${text}${eol}[]${eol}`;
}

/** Replace a single `disabled: <value>` line in place, keeping its ending. */
function rewriteFlagLine(rawLines, flagIndex, value) {
  const body = stripEol(rawLines[flagIndex]);
  const tail = rawLines[flagIndex].slice(body.length);
  rawLines[flagIndex] = `${body.replace(/(disabled:[ \t]*)(true|false)/u, `$1${value}`)}${tail}`;
}

/** The patch entries that speak about `rowId` (`- id: <rowId>`). */
function rowEntriesFor(parsed, rowId) {
  return parsed.entries.filter((entry) => entry.kind === 'row' && entry.id === rowId);
}

/** The final say about a row: the flag of its last entry that carries one. */
function lastFlagEntry(entries) {
  const flagged = entries.filter((entry) => entry.flag !== null);
  return flagged.length === 0 ? null : flagged[flagged.length - 1];
}

/* -------------------------------------------------------------------------- */
/* Public state reader                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Read what the user patch layer currently says.
 * A missing file is "everything empty"; an unreadable-as-array file is an error.
 */
export async function readPatchState(patchPath) {
  return enqueue(async () => {
    try {
      const text = await readTextOrNull(patchPath);
      if (text === null) return success(deriveState(parsePatchText(''), false));
      const parsed = parsePatchText(text);
      if (!parsed.ok) return parsed;
      return success(deriveState(parsed, true));
    } catch (error) {
      return fail('EIO', `补丁层读取失败：${messageOf(error)}`);
    }
  });
}

/* -------------------------------------------------------------------------- */
/* disable / enable                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Stop one loader row (idempotent).
 *
 * The winning block is the row's LAST flagged entry, so that is the one we
 * flip; a row with no flag at all gets a fresh trailing block (appended last,
 * therefore with the final say).
 */
export async function disableRow(patchPath, rowId, opts) {
  const options = opts ?? {};
  if (typeof rowId !== 'string' || rowId === '') {
    return fail('EPATCH_INVALID', '行 id 必须是非空字符串');
  }
  if (!ROW_ID_RE.test(rowId)) {
    return fail('EPATCH_INVALID', `行 id 含特殊字符，不能写入补丁层：${JSON.stringify(rowId)}`);
  }

  return withPatchFile(
    patchPath,
    (text, parsed) => {
      const entries = rowEntriesFor(parsed, rowId);
      const packageName =
        typeof options.packageName === 'string' && options.packageName !== ''
          ? options.packageName
          : entries.find((entry) => entry.packageName !== undefined)?.packageName;
      if (isProtectedRow(rowId, packageName)) {
        return fail('EPATCH_PROTECTED', `拒绝停用宿主基础设施行：${packageName ?? rowId}`);
      }

      const last = lastFlagEntry(entries);
      if (last !== null && last.flag.value === 'true') return { ok: true, text };
      if (last !== null) {
        // Flip the final flag in place: no duplicate block, order preserved.
        const rawLines = splitRawLines(text);
        rewriteFlagLine(rawLines, last.flag.index, 'true');
        return { ok: true, text: rawLines.join('') };
      }
      const appended = appendEntryText(text, [`- id: ${rowId}`, '  disabled: true']);
      return appended.ok ? { ok: true, text: appended.text } : appended;
    },
    (parsed) => {
      const state = deriveState(parsed, true);
      return state.disables.includes(rowId) && !state.forced.includes(rowId);
    },
  );
}

/**
 * Start a loader row again: drop its `disabled: true` flags.
 *
 * `opts.force === true` writes `disabled: false` instead, for a row a LOWER
 * layer (bundle / home patch) holds down. This module cannot see the lower
 * layers, so the caller tells us — that is the only way "enable" can be honest.
 */
export async function enableRow(patchPath, rowId, opts) {
  const options = opts ?? {};
  if (typeof rowId !== 'string' || rowId === '') {
    return fail('EPATCH_INVALID', '行 id 必须是非空字符串');
  }
  if (!ROW_ID_RE.test(rowId)) {
    return fail('EPATCH_INVALID', `行 id 含特殊字符，不能写入补丁层：${JSON.stringify(rowId)}`);
  }
  const force = options.force === true;

  return withPatchFile(
    patchPath,
    (text, parsed) => {
      const entries = rowEntriesFor(parsed, rowId);
      const last = lastFlagEntry(entries);
      const rawLines = splitRawLines(text);

      if (force) {
        if (last !== null && last.flag.value === 'false') return { ok: true, text };
        if (last !== null) {
          rewriteFlagLine(rawLines, last.flag.index, 'false');
          return { ok: true, text: rawLines.join(''), forced: true };
        }
        const appended = appendEntryText(text, [`- id: ${rowId}`, '  disabled: false']);
        return appended.ok ? { ok: true, text: appended.text, forced: true } : appended;
      }

      // Rewrite our own decision away; a lower layer's default takes over again.
      const doomed = entries.filter((entry) => entry.flag !== null && entry.flag.value === 'true');
      if (doomed.length === 0) return { ok: true, text };

      const remove = new Set();
      for (const entry of doomed) {
        if (entry.content.length === 2) {
          // The block is exactly `- id: X` + `disabled: true`: take both lines.
          remove.add(entry.content[0]);
          remove.add(entry.content[1]);
        } else {
          // A longer entry (config, name, …) keeps everything but the flag.
          remove.add(entry.flag.index);
        }
      }
      const kept = rawLines.filter((_line, index) => !remove.has(index)).join('');
      return { ok: true, text: withPlaceholderRestored(kept) };
    },
    (parsed) => {
      const state = deriveState(parsed, true);
      return force ? state.forced.includes(rowId) : !state.disables.includes(rowId);
    },
  );
}

/* -------------------------------------------------------------------------- */
/* insert rows                                                                 */
/* -------------------------------------------------------------------------- */

/** JSON is a subset of YAML 1.2, so a flow mapping is a dependency-free config. */
function serializeConfig(config) {
  if (config === undefined || config === null) return '{}';
  try {
    const json = JSON.stringify(config);
    return typeof json === 'string' ? json : '{}';
  } catch {
    return '{}';
  }
}

/** Append (once) the `- insert:` block that adds a loader row. */
export async function ensureInsertRow(patchPath, rowId, packageName, config) {
  if (typeof rowId !== 'string' || rowId === '') {
    return fail('EPATCH_INVALID', '行 id 必须是非空字符串');
  }
  if (!ROW_ID_RE.test(rowId)) {
    return fail('EPATCH_INVALID', `行 id 含特殊字符，不能写入补丁层：${JSON.stringify(rowId)}`);
  }
  if (typeof packageName !== 'string' || packageName.trim() === '') {
    return fail('EPATCH_INVALID', '包名必须是非空字符串');
  }
  const safeName = packageName.replace(/'/gu, "''");

  return withPatchFile(
    patchPath,
    (text, parsed) => {
      const inserted = new Set(
        parsed.entries.flatMap((entry) => (entry.kind === 'insert' ? entry.insertIds : [])),
      );
      if (inserted.has(rowId)) return { ok: true, text, added: false };
      const existingRow = parsed.entries.some(
        (entry) => entry.kind === 'row' && entry.id === rowId,
      );
      if (existingRow) {
        // A disable/force row already names this id; adding an insert would
        // make two loader rows for one id. Report instead of guessing.
        return {
          ok: true,
          text,
          added: false,
          reason: `补丁层里已有同 id 的行条目，未重复插入：${rowId}`,
        };
      }
      const appended = appendEntryText(text, [
        '- insert:',
        `    - id: ${rowId}`,
        `      name: '${safeName}'`,
        `      config: ${serializeConfig(config)}`,
      ]);
      return appended.ok ? { ok: true, text: appended.text, added: true } : appended;
    },
    (parsed) => deriveState(parsed, true).inserts.includes(rowId),
  );
}

/** Remove the `- insert:` item this module added (uninstall only). */
export async function removeInsertRow(patchPath, rowId) {
  if (typeof rowId !== 'string' || rowId === '') {
    return fail('EPATCH_INVALID', '行 id 必须是非空字符串');
  }
  if (!ROW_ID_RE.test(rowId)) {
    return fail('EPATCH_INVALID', `行 id 含特殊字符，不能写入补丁层：${JSON.stringify(rowId)}`);
  }

  return withPatchFile(
    patchPath,
    (text, parsed) => {
      const targets = parsed.entries.filter(
        (entry) => entry.kind === 'insert' && entry.insertIds.includes(rowId),
      );
      if (targets.length === 0) return { ok: true, text, removed: false };

      const rawLines = splitRawLines(text);
      const remove = new Set();

      for (const entry of targets) {
        const items = findInsertItems(rawLines, entry);
        const doomed = items.filter((item) => item.id === rowId);
        if (doomed.length === 0) continue;
        const doomedLines = new Set();
        for (const item of doomed) {
          for (let index = item.start; index <= item.end; index += 1) {
            remove.add(index);
            doomedLines.add(index);
          }
        }
        // Nothing but the block header and this item left? Drop the block too,
        // otherwise an empty `- insert:` would linger in the file.
        const leftovers = entry.content.filter(
          (index) => index !== entry.start && !doomedLines.has(index),
        );
        if (leftovers.length === 0) {
          for (let index = entry.start; index <= entry.end; index += 1) remove.add(index);
        }
      }

      if (remove.size === 0) return { ok: true, text, removed: false };
      const kept = rawLines.filter((_line, index) => !remove.has(index)).join('');
      return { ok: true, text: withPlaceholderRestored(kept), removed: true };
    },
    (parsed) => !deriveState(parsed, true).inserts.includes(rowId),
  );
}
