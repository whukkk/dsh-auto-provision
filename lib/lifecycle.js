/**
 * lib/lifecycle.js — 租约 + 宽限回收状态机（CONTRACT.md §7）。
 *
 * 为什么要有宽限期：一轮对话结束时马上卸工具，用户一追问又得重装。所以
 * `noteTurnEnded` 只是**起表**，`graceMs` 内没有新的 `noteTurnStarted` 才真正回收。
 *
 * 纯逻辑约束：
 * - 不碰文件、不碰网络、不依赖其它 lib；
 * - 所有副作用（onAcquire / onRelease / now / setTimeout / clearTimeout）由 deps 注入，
 *   测试用假时钟即可，不必真等 graceMs；
 * - 业务失败返回 Err，只有参数类型错误才 throw；
 * - `dispose()` 之后任何调用都不抛、不起计时器。
 */

/** @typedef {{ok: true, ...any}} Ok */
/** @typedef {{ok: false, code: string, reason: string, detail?: any}} Err */

/** 契约 §2 的 code 白名单；注入的 effect 抛出带 code 的错误时只认这些。 */
const RESULT_CODES = new Set([
  'EPATCH_INVALID',
  'EPATCH_PROTECTED',
  'EINSTALL_FAILED',
  'ESOURCE_UNRESOLVED',
  'ENOTFOUND',
  'EUNSUPPORTED',
  'EIO',
]);

const DEFAULT_GRACE_MS = 5000;

function asFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampGrace(value) {
  const n = asFiniteNumber(value);
  if (n === undefined) return DEFAULT_GRACE_MS;
  return n < 0 ? 0 : n;
}

function failureCode(err) {
  const code = err && typeof err.code === 'string' ? err.code : undefined;
  return code && RESULT_CODES.has(code) ? code : 'EIO';
}

function failureReason(err, fallback) {
  if (err && typeof err.reason === 'string' && err.reason) return err.reason;
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return fallback;
}

/** 把注入的 onAcquire/onRelease 返回（或抛出）的东西统一成 Result。 */
function normalizeEffectResult(value, fallbackReason) {
  if (value === undefined || value === null) {
    // 宽容：effect 没返回东西就当成功。契约要求返回 Result，但漏写不该炸掉会话。
    return { ok: true };
  }
  if (typeof value === 'object' && value.ok === false) {
    return {
      ok: false,
      code: typeof value.code === 'string' && value.code ? value.code : 'EIO',
      reason: typeof value.reason === 'string' && value.reason ? value.reason : fallbackReason,
      detail: value.detail,
    };
  }
  if (typeof value === 'object' && value.ok === true) return { ...value, ok: true };
  // 返回了别的东西（字符串、布尔）——当作成功，但把原值挂上，别悄悄吞掉。
  return { ok: true, value };
}

function captureThrown(err, fallbackReason) {
  return {
    ok: false,
    code: failureCode(err),
    reason: failureReason(err, fallbackReason),
    detail: err,
  };
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId 必须是非空字符串');
  }
}

function validateCapability(capability) {
  if (!capability || typeof capability !== 'object' || Array.isArray(capability)) {
    throw new TypeError('capability 必须是对象');
  }
  if (typeof capability.id !== 'string' || capability.id.length === 0) {
    throw new TypeError('capability.id 必须是非空字符串');
  }
}

/**
 * 生命周期状态机。纯逻辑，注入 effects。
 *
 * @param {object} deps
 * @param {(cap: object, meta: {sessionId: string, why: string}) => Promise<Ok|Err>} [deps.onAcquire]
 * @param {(lease: object, reason: string) => Promise<Ok|Err>} [deps.onRelease]
 * @param {number} [deps.graceMs=5000]
 * @param {() => number} [deps.now]
 * @param {(fn: Function, ms: number) => any} [deps.setTimeout]
 * @param {(id: any) => void} [deps.clearTimeout]
 */
export function createLifecycle(deps = {}) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('createLifecycle(deps): deps 必须是对象');
  }

  const onAcquire = deps.onAcquire === undefined ? async () => ({ ok: true }) : deps.onAcquire;
  const onRelease = deps.onRelease === undefined ? async () => ({ ok: true }) : deps.onRelease;
  if (typeof onAcquire !== 'function') throw new TypeError('deps.onAcquire 必须是函数');
  if (typeof onRelease !== 'function') throw new TypeError('deps.onRelease 必须是函数');
  if (deps.now !== undefined && typeof deps.now !== 'function') {
    throw new TypeError('deps.now 必须是函数');
  }
  if (deps.setTimeout !== undefined && typeof deps.setTimeout !== 'function') {
    throw new TypeError('deps.setTimeout 必须是函数');
  }
  if (deps.clearTimeout !== undefined && typeof deps.clearTimeout !== 'function') {
    throw new TypeError('deps.clearTimeout 必须是函数');
  }

  // Read lazily: the host can change `graceMs` at runtime, and a value captured
  // here would make the next turn keep using the stale grace window.
  const graceMsOf = () => clampGrace(
    typeof deps.graceMs === 'function' ? deps.graceMs() : deps.graceMs,
  );
  const now = deps.now || (() => Date.now());
  const setTimeoutFn = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn = deps.clearTimeout || ((id) => clearTimeout(id));

  /** @type {Map<string, SessionState>} */
  const sessions = new Map();
  let leaseSequence = 0;
  let disposed = false;

  /**
   * @typedef {{
   *   leases: Map<string, object>,
   *   timerId: any,
   *   timerAt: number|null,
   *   chain: Promise<any>,
   * }} SessionState
   */

  function sessionState(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { leases: new Map(), timerId: null, timerAt: null, chain: Promise.resolve() };
      sessions.set(sessionId, state);
    }
    return state;
  }

  /** 同一 session 的操作串行执行，避免「连点两下 acquire 装两次」和重复回收。 */
  function serialize(state, task) {
    const run = state.chain.then(task, task);
    state.chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  function cancelTimer(state) {
    if (state.timerId !== null) {
      clearTimeoutFn(state.timerId);
      state.timerId = null;
      state.timerAt = null;
    }
  }

  function makeLease(sessionId, capability, why) {
    leaseSequence += 1;
    return Object.freeze({
      id: `lease-${leaseSequence}`,
      sessionId,
      capability: { ...capability },
      acquiredAt: now(),
      why: typeof why === 'string' ? why : '',
      seq: leaseSequence,
    });
  }

  /** 真正的回收（已被 serialize 包裹）。timer 与 releaseAll 共用。 */
  async function releaseAllInner(state, sessionId, reason, meta) {
    const leases = [...state.leases.values()];
    // 先清空表：即使某条 onRelease 抛了，这条租约也不再算「活着」。
    state.leases.clear();
    cancelTimer(state);

    const results = [];
    for (const lease of leases) {
      try {
        const outcome = normalizeEffectResult(
          await onRelease(lease, reason),
          `释放 ${lease.capability.id} 失败`,
        );
        if (outcome.ok) {
          results.push({ ...outcome, ok: true, leaseId: lease.id, capabilityId: lease.capability.id });
        } else {
          results.push({
            ok: false,
            code: outcome.code,
            reason: outcome.reason,
            detail: outcome.detail,
            leaseId: lease.id,
            capabilityId: lease.capability.id,
          });
        }
      } catch (err) {
        // 单条失败绝不能中断其余租约的回收。
        results.push({
          ...captureThrown(err, `释放 ${lease.capability.id} 时抛出异常`),
          leaseId: lease.id,
          capabilityId: lease.capability.id,
        });
      }
    }

    if (meta && typeof meta === 'object') meta.results = results;
    return results;
  }

  function fireGraceTimer(sessionId) {
    if (disposed) return;
    const state = sessions.get(sessionId);
    if (!state) return;
    if (state.leases.size === 0) {
      state.timerId = null;
      state.timerAt = null;
      return;
    }
    serialize(state, async () => {
      // 计时器已经触发并清掉了，这里再取消一次是幂等的（防御外部提前 clear）。
      state.timerId = null;
      state.timerAt = null;
      await releaseAllInner(state, sessionId, 'grace-expired');
    }).catch(() => {
      // 回收是尽力而为；异常已经逐条记在 releaseAll 的返回值里，这里无处可报。
    });
  }

  /* ------------------------------------------------------------------ public */

  /** 一轮对话结束：起（或重置）宽限计时器。 */
  function noteTurnEnded(sessionId, opts) {
    validateSessionId(sessionId);
    if (disposed) return;

    let graceMs = graceMsOf();
    if (typeof opts === 'number') graceMs = clampGrace(opts);
    else if (opts && typeof opts === 'object' && opts.graceMs !== undefined) {
      graceMs = clampGrace(opts.graceMs);
    }

    const state = sessionState(sessionId);
    cancelTimer(state);
    state.timerId = setTimeoutFn(() => fireGraceTimer(sessionId), graceMs);
    state.timerAt = now() + graceMs;
    return state.timerAt;
  }

  /** 用户又说话了：取消回收计时器。 */
  function noteTurnStarted(sessionId) {
    validateSessionId(sessionId);
    if (disposed) return;
    const state = sessions.get(sessionId);
    if (state) cancelTimer(state);
  }

  /**
   * 获取一个能力。同一 session 同一 capability.id 幂等：直接返回已有租约，不再调 onAcquire。
   * @returns {Promise<Ok<{lease: object, created: boolean}> | Err>}
   */
  async function acquire(sessionId, capability, why) {
    validateSessionId(sessionId);
    validateCapability(capability);
    if (disposed) {
      return { ok: false, code: 'EUNSUPPORTED', reason: 'lifecycle 已 dispose，不再接受 acquire' };
    }

    const state = sessionState(sessionId);
    return serialize(state, async () => {
      if (disposed) {
        return { ok: false, code: 'EUNSUPPORTED', reason: 'lifecycle 已 dispose，不再接受 acquire' };
      }
      const existing = state.leases.get(capability.id);
      if (existing) {
        return { ok: true, lease: existing, created: false, idempotent: true };
      }

      let outcome;
      try {
        outcome = normalizeEffectResult(
          await onAcquire(capability, { sessionId, why: typeof why === 'string' ? why : '' }),
          `获取能力 ${capability.id} 失败`,
        );
      } catch (err) {
        return captureThrown(err, `获取能力 ${capability.id} 时抛出异常`);
      }
      if (!outcome.ok) return outcome;

      const lease = makeLease(sessionId, capability, why);
      state.leases.set(capability.id, lease);
      // onAcquire 顺带返回的信息（例如 installed/needsRestart）原样透出，别丢。
      const extra = { ...outcome };
      delete extra.ok;
      return { ok: true, lease, created: true, idempotent: false, ...extra };
    });
  }

  /**
   * 回收该 session 的全部租约。单条失败不中断其余，结果逐条返回。
   * @returns {Promise<Result[]>}
   */
  async function releaseAll(sessionId, reason) {
    validateSessionId(sessionId);
    if (disposed) return [];
    const state = sessionState(sessionId);
    return serialize(state, () => releaseAllInner(state, sessionId, reason));
  }

  function snapshot(sessionId) {
    validateSessionId(sessionId);
    const state = sessions.get(sessionId);
    if (!state) return { leases: [] };
    return {
      leases: [...state.leases.values()].map((lease) => ({
        ...lease,
        capability: { ...lease.capability },
      })),
    };
  }

  /** 清空所有计时器；之后任何调用安全无害（不抛、不再起表）。 */
  async function dispose() {
    if (disposed) return;
    disposed = true;
    for (const state of sessions.values()) cancelTimer(state);
    // 等正在跑的 effect 收尾，避免测试里出现悬挂的 Promise；失败也不报。
    await Promise.allSettled([...sessions.values()].map((state) => state.chain));
  }

  return {
    noteTurnEnded,
    noteTurnStarted,
    acquire,
    releaseAll,
    snapshot,
    dispose,
    /** 只读诊断：该 session 当前是否有未触发的宽限计时器。不在契约里，测试用。 */
    hasPendingTimer(sessionId) {
      const state = sessions.get(sessionId);
      return Boolean(state && state.timerId !== null);
    },
  };
}
