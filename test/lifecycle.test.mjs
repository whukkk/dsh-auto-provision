import test from 'node:test';
import assert from 'node:assert/strict';

import { createLifecycle } from '../lib/lifecycle.js';

/* ----------------------------------------------------------- 假时钟与辅助 */

/**
 * 可注入的假时钟。测试绝不真等 graceMs。
 *
 * 注意：`advance` 只同步触发到期的回调；lifecycle 内部用 promise 链串行化，
 * 所以推进之后要用 `flush()` 让微任务跑完。
 */
function createClock(startAt = 1_000_000) {
  let now = startAt;
  let nextId = 1;
  const timers = new Map();

  const setTimeoutFn = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + ms, ms });
    return id;
  };
  const clearTimeoutFn = (id) => {
    timers.delete(id);
  };
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now) {
        timers.delete(id);
        timer.fn();
      }
    }
  };
  /** 只推进时间、不触发（用来断言「还没到期」）。 */

  return {
    now: () => now,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    advance,
    get pending() {
      return timers.size;
    },
    timers,
  };
}

/** 让 promise 链跑完（不依赖真实时间，只让出事件循环）。 */
async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function capability(id, kind = 'plugin') {
  return { id, kind, module: id, lifetime: 'ephemeral' };
}

/** 记录全部 effect 调用的可观测 lifecycle。 */
function setup(options = {}) {
  const clock = createClock();
  const acquired = [];
  const released = [];

  const lifecycle = createLifecycle({
    graceMs: options.graceMs ?? 5000,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onAcquire: async (cap, meta) => {
      acquired.push({ cap, meta });
      if (options.onAcquireImpl) return options.onAcquireImpl(cap, meta);
      return { ok: true, installed: true };
    },
    onRelease: async (lease, reason) => {
      released.push({ lease, reason });
      if (options.onReleaseImpl) return options.onReleaseImpl(lease, reason);
      return { ok: true };
    },
  });

  return { clock, lifecycle, acquired, released };
}

/* ------------------------------------------------------------ grace & 回收 */

test('noteTurnEnded：graceMs 到期后回收该 session 的全部 lease', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 5000 });

  await lifecycle.acquire('s1', capability('office'), '用户提到 excel');
  await lifecycle.acquire('s1', capability('office-xlsx'), '用户提到 xlsx');
  assert.equal(lifecycle.snapshot('s1').leases.length, 2);

  lifecycle.noteTurnEnded('s1');

  // 差一毫秒不回收。
  clock.advance(4999);
  await flush();
  assert.equal(lifecycle.snapshot('s1').leases.length, 2, '宽限期内不该回收');

  // 到期回收。
  clock.advance(1);
  await flush();

  assert.equal(lifecycle.snapshot('s1').leases.length, 0);
  assert.equal(released.length, 2);
  assert.deepEqual(
    released.map((r) => r.lease.capability.id).sort(),
    ['office', 'office-xlsx'],
  );
  assert.ok(
    released.every((r) => r.reason === 'grace-expired'),
    'reason 要说明是宽限到期',
  );
});

test('noteTurnStarted：宽限期内用户又说话了，计时器取消，不回收', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 5000 });

  await lifecycle.acquire('s1', capability('office'), 'why');
  lifecycle.noteTurnEnded('s1');
  clock.advance(3000);
  await flush();

  lifecycle.noteTurnStarted('s1');
  assert.equal(clock.pending, 0, 'noteTurnStarted 必须清掉计时器');

  // 原定到期点之后继续推进，仍然不回收。
  clock.advance(10_000);
  await flush();
  assert.equal(lifecycle.snapshot('s1').leases.length, 1);
  assert.equal(released.length, 0, '取消后绝不能触发 onRelease');
});

test('noteTurnEnded 重复调用 = 重置计时器（从最后一次起算）', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 5000 });

  await lifecycle.acquire('s1', capability('office'), 'why');

  lifecycle.noteTurnEnded('s1');
  clock.advance(4000);
  await flush();
  lifecycle.noteTurnEnded('s1'); // 重新起表
  assert.equal(clock.pending, 1, '旧计时器要被换掉，而不是叠两个');

  clock.advance(4000); // 距第一次 8000 > 5000，但距第二次只有 4000
  await flush();
  assert.equal(released.length, 0, '应按最后一次 noteTurnEnded 起算');

  clock.advance(1000);
  await flush();
  assert.equal(released.length, 1);
});

test('session 之间互相隔离：A 的计时器不会回收 B 的 lease', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 1000 });

  await lifecycle.acquire('s1', capability('a'), 'why');
  await lifecycle.acquire('s2', capability('b'), 'why');

  lifecycle.noteTurnEnded('s1');
  clock.advance(1000);
  await flush();

  assert.equal(lifecycle.snapshot('s1').leases.length, 0);
  assert.equal(lifecycle.snapshot('s2').leases.length, 1, 's2 从没结束对话，不该被回收');
  assert.deepEqual(
    released.map((r) => r.lease.sessionId),
    ['s1'],
  );
});

test('noteTurnEnded：没有 lease 的 session 到期后什么也不做', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 100 });

  lifecycle.noteTurnEnded('empty');
  clock.advance(100);
  await flush();

  assert.equal(released.length, 0);
  assert.equal(lifecycle.snapshot('empty').leases.length, 0);
});

/* ------------------------------------------------------------ acquire 幂等 */

test('acquire：同一 session 同一 capability.id 幂等，不重复调 onAcquire', async () => {
  const { lifecycle, acquired } = setup();

  const first = await lifecycle.acquire('s1', capability('office'), 'why');
  assert.equal(first.ok, true);
  assert.equal(first.created, true);

  const second = await lifecycle.acquire('s1', capability('office'), 'why again');
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(second.idempotent, true);
  assert.equal(first.lease.id, second.lease.id, '要返回同一个租约');

  assert.equal(acquired.length, 1, 'onAcquire 只能调一次');
  assert.equal(lifecycle.snapshot('s1').leases.length, 1);
});

test('acquire：并发连点两次也只装一次（串行化 + 幂等）', async () => {
  const { lifecycle, acquired } = setup({
    // 故意让 onAcquire 慢一点，制造并发窗口。
    onAcquireImpl: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return { ok: true };
    },
  });

  const [a, b] = await Promise.all([
    lifecycle.acquire('s1', capability('office'), 'why'),
    lifecycle.acquire('s1', capability('office'), 'why'),
  ]);

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.lease.id, b.lease.id);
  assert.equal(acquired.length, 1, '并发重复 acquire 不能装两次');
});

test('acquire：不同 session / 不同 capability 各自独立', async () => {
  const { lifecycle } = setup();

  await lifecycle.acquire('s1', capability('office'), 'why');
  await lifecycle.acquire('s1', capability('office-xlsx'), 'why');
  await lifecycle.acquire('s2', capability('office'), 'why');

  assert.equal(lifecycle.snapshot('s1').leases.length, 2);
  assert.equal(lifecycle.snapshot('s2').leases.length, 1);
});

test('acquire：onAcquire 返回 Err 时原样透出，且不产生 lease', async () => {
  const { lifecycle } = setup({
    onAcquireImpl: async () => ({ ok: false, code: 'EINSTALL_FAILED', reason: '网络超时' }),
  });

  const result = await lifecycle.acquire('s1', capability('office'), 'why');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EINSTALL_FAILED');
  assert.equal(result.reason, '网络超时');
  assert.equal(lifecycle.snapshot('s1').leases.length, 0, '失败不该留下租约');
});

test('acquire：onAcquire 抛异常时转成 Err，不把异常冒给调用方', async () => {
  const { lifecycle } = setup({
    onAcquireImpl: async () => {
      throw new Error('boom');
    },
  });

  const result = await lifecycle.acquire('s1', capability('office'), 'why');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EIO', '未带合法 code 的异常归 EIO');
  assert.match(result.reason, /boom/);
});

test('acquire：lease 形状含 id / sessionId / capability / acquiredAt / why', async () => {
  const { clock, lifecycle } = setup();

  const result = await lifecycle.acquire('s1', capability('office'), '用户提到 excel');
  const { lease } = result;

  assert.equal(typeof lease.id, 'string');
  assert.ok(lease.id.length > 0);
  assert.equal(lease.sessionId, 's1');
  assert.deepEqual(lease.capability, capability('office'));
  assert.equal(lease.acquiredAt, clock.now());
  assert.equal(lease.why, '用户提到 excel');
});

test('acquire：onAcquire 返回的附加信息（needsRestart）透传给上层', async () => {
  const { lifecycle } = setup({
    onAcquireImpl: async () => ({ ok: true, installed: true, needsRestart: true }),
  });

  const result = await lifecycle.acquire('s1', capability('office'), 'why');
  assert.equal(result.ok, true);
  assert.equal(result.needsRestart, true, '上层要如实上报是否需重启');
});

/* -------------------------------------------------------------- releaseAll */

test('releaseAll：单条失败不中断其余，结果逐条返回', async () => {
  const failing = new Set(['b']);
  const { lifecycle, released } = setup({
    onReleaseImpl: async (lease) => {
      if (failing.has(lease.capability.id)) {
        return { ok: false, code: 'EPATCH_PROTECTED', reason: `拒绝停用 ${lease.capability.id}` };
      }
      return { ok: true };
    },
  });

  await lifecycle.acquire('s1', capability('a'), 'why');
  await lifecycle.acquire('s1', capability('b'), 'why');
  await lifecycle.acquire('s1', capability('c'), 'why');

  const results = await lifecycle.releaseAll('s1', 'task-ended');

  assert.equal(results.length, 3, '三条都要有结果');
  assert.equal(results.filter((r) => r.ok).length, 2);
  const bad = results.filter((r) => !r.ok);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].code, 'EPATCH_PROTECTED');
  assert.equal(bad[0].capabilityId, 'b');

  assert.equal(released.length, 3, '失败也不能跳过后面的租约');
  assert.equal(lifecycle.snapshot('s1').leases.length, 0);
});

test('releaseAll：onRelease 抛异常也转成 Err，并继续回收后面的', async () => {
  const { lifecycle, released } = setup({
    onReleaseImpl: async (lease) => {
      if (lease.capability.id === 'a') throw new Error('磁盘炸了');
      return { ok: true };
    },
  });

  await lifecycle.acquire('s1', capability('a'), 'why');
  await lifecycle.acquire('s1', capability('b'), 'why');

  const results = await lifecycle.releaseAll('s1', 'bye');
  assert.equal(results.length, 2);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].code, 'EIO');
  assert.equal(results[1].ok, true);
  assert.equal(released.length, 2, '第一条抛了也要继续第二条');
});

test('releaseAll：reason 原样传给 onRelease', async () => {
  const { lifecycle, released } = setup();
  await lifecycle.acquire('s1', capability('office'), 'why');

  await lifecycle.releaseAll('s1', 'user-said-done');
  assert.equal(released[0].reason, 'user-said-done');
});

test('releaseAll：没有 lease 时返回空数组，不抛', async () => {
  const { lifecycle, released } = setup();
  assert.deepEqual(await lifecycle.releaseAll('never-seen', 'why'), []);
  assert.equal(released.length, 0);
});

test('releaseAll：回收后再次 noteTurnEnded 不会重复回收', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 100 });

  await lifecycle.acquire('s1', capability('office'), 'why');
  await lifecycle.releaseAll('s1', 'manual');

  lifecycle.noteTurnEnded('s1');
  clock.advance(100);
  await flush();

  assert.equal(released.length, 1, '租约已经没了，计时器到期不该再释放一次');
});

test('releaseAll：手动回收会取消已起表的宽限计时器', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 1000 });

  await lifecycle.acquire('s1', capability('office'), 'why');
  lifecycle.noteTurnEnded('s1');
  assert.equal(clock.pending, 1);

  await lifecycle.releaseAll('s1', 'manual');
  assert.equal(clock.pending, 0, '租约都没了，计时器应被取消');

  clock.advance(5000);
  await flush();
  assert.equal(released.length, 1, '不能因为旧计时器再释放一次');
});

/* ---------------------------------------------------------------- snapshot */

test('snapshot：返回租约副本，外部改动不影响内部状态', async () => {
  const { lifecycle } = setup();
  await lifecycle.acquire('s1', capability('office'), 'why');

  const snap = lifecycle.snapshot('s1');
  assert.equal(snap.leases.length, 1);

  snap.leases[0].capability.id = 'tampered';
  snap.leases[0].why = 'tampered';

  const again = lifecycle.snapshot('s1');
  assert.equal(again.leases[0].capability.id, 'office');
  assert.equal(again.leases[0].why, 'why');
});

test('snapshot：未知 session 返回空 leases', () => {
  const { lifecycle } = setup();
  assert.deepEqual(lifecycle.snapshot('nobody'), { leases: [] });
});

/* ------------------------------------------------------------ dispose 语义 */

test('dispose：清空所有计时器；之后任何调用安全无害', async () => {
  const { clock, lifecycle, released, acquired } = setup({ graceMs: 1000 });

  await lifecycle.acquire('s1', capability('office'), 'why');
  await lifecycle.acquire('s2', capability('office'), 'why');
  lifecycle.noteTurnEnded('s1');
  lifecycle.noteTurnEnded('s2');

  await lifecycle.dispose();
  assert.equal(clock.pending, 0, 'dispose 必须清掉全部计时器');

  // 计时器已清，推进时间不会触发回收。
  clock.advance(60_000);
  await flush();
  assert.equal(released.length, 0);

  // 之后的调用不抛。
  assert.doesNotThrow(() => lifecycle.noteTurnEnded('s1'));
  assert.doesNotThrow(() => lifecycle.noteTurnStarted('s1'));
  assert.equal(clock.pending, 0, 'dispose 之后不能再起计时器');

  const late = await lifecycle.acquire('s1', capability('other'), 'why');
  assert.equal(late.ok, false);
  assert.equal(late.code, 'EUNSUPPORTED');
  assert.equal(acquired.length, 2, 'dispose 后不该再调 onAcquire');

  assert.deepEqual(await lifecycle.releaseAll('s1', 'why'), []);
  assert.deepEqual(lifecycle.snapshot('s1').leases.length, 1, '快照仍可读');

  await assert.doesNotReject(lifecycle.dispose(), '重复 dispose 要幂等');
});

/* ------------------------------------------------------------ 参数与配置 */

test('createLifecycle：默认 graceMs=5000，缺省 effect 不炸', async () => {
  const clock = createClock();
  const lifecycle = createLifecycle({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const acquired = await lifecycle.acquire('s1', capability('office'), 'why');
  assert.equal(acquired.ok, true, '没注入 onAcquire 也要能工作');

  lifecycle.noteTurnEnded('s1');
  clock.advance(4999);
  await flush();
  assert.equal(lifecycle.snapshot('s1').leases.length, 1);

  clock.advance(1);
  await flush();
  assert.equal(lifecycle.snapshot('s1').leases.length, 0);
});

test('createLifecycle：graceMs=0 立即到期', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 0 });
  await lifecycle.acquire('s1', capability('office'), 'why');

  lifecycle.noteTurnEnded('s1');
  clock.advance(0);
  await flush();

  assert.equal(released.length, 1);
});

test('noteTurnEnded：opts.graceMs 可按轮次覆盖，负数夹到 0', async () => {
  const { clock, lifecycle, released } = setup({ graceMs: 5000 });
  await lifecycle.acquire('s1', capability('office'), 'why');

  lifecycle.noteTurnEnded('s1', { graceMs: 200 });
  clock.advance(200);
  await flush();
  assert.equal(released.length, 1, 'opts.graceMs 要生效');

  await lifecycle.acquire('s2', capability('office'), 'why');
  lifecycle.noteTurnEnded('s2', { graceMs: -100 });
  clock.advance(0);
  await flush();
  assert.equal(released.length, 2, '负数夹到 0，立即回收');
});

test('编程错误才 throw：sessionId / capability 类型不对', async () => {
  const { lifecycle } = setup();

  assert.throws(() => lifecycle.noteTurnEnded(''), TypeError);
  assert.throws(() => lifecycle.noteTurnStarted(null), TypeError);
  assert.throws(() => lifecycle.snapshot(undefined), TypeError);
  await assert.rejects(lifecycle.acquire('', capability('x'), 'why'), TypeError);
  await assert.rejects(lifecycle.acquire('s1', null, 'why'), TypeError);
  await assert.rejects(lifecycle.acquire('s1', { kind: 'skill' }, 'why'), TypeError);
  await assert.rejects(lifecycle.releaseAll(42, 'why'), TypeError);
});

test('createLifecycle：deps 类型不对直接 throw', () => {
  assert.throws(() => createLifecycle({ onAcquire: 'nope' }), TypeError);
  assert.throws(() => createLifecycle({ onRelease: 42 }), TypeError);
  assert.throws(() => createLifecycle({ now: 'nope' }), TypeError);
  assert.throws(() => createLifecycle({ setTimeout: 1 }), TypeError);
});

test('an expired timer waits for in-flight acquisition and releases it', async () => {
  let done
  const wait = new Promise(resolve => { done = resolve })
  const { lifecycle, clock, released } = setup({ onAcquireImpl: () => wait })
  const pending = lifecycle.acquire('x', capability('slow'))
  await flush()
  lifecycle.noteTurnEnded('x')
  clock.advance(5001)
  done({ ok: true })
  await pending
  await flush()
  assert.equal(released.length, 1)
})

test('new turn cancels queued release during another acquisition', async () => {
  const { lifecycle, clock, released } = setup()
  await lifecycle.acquire('x', capability('saved'))
  lifecycle.noteTurnEnded('x')
  clock.advance(5001)
  lifecycle.noteTurnStarted('x')
  await flush()
  assert.equal(released.length, 0)
})
