import test from 'node:test';
import assert from 'node:assert/strict';
import { QueueLifecycle } from '../src/queue-lifecycle.mjs';

const settle = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(t, { epochFor = true, epoch = true, stableHead = false } = {}) {
  let owner = 'A',
    block,
    reads = 0;
  const starts = [],
    calls = [];
  const rpc = {
    ...(epoch ? { epoch: 1 } : {}),
    ...(epochFor ? { epochFor: () => owner } : {}),
    async request(method, params) {
      calls.push({ method, owner });
      if (method === 'thread/queue/list') {
        const row = {
          id: stableHead ? 'persisted-head' : `head-${owner}`,
          clientUserMessageId: `client-${owner}`
        };
        reads++;
        if (block?.kind === 'head') {
          const gate = block;
          block = undefined;
          gate.entered.resolve();
          await gate.release.promise;
        }
        return { data: [row] };
      }
      if (method === 'thread/queue/start') {
        starts.push({ owner, id: params.queuedSubmissionId });
        return {};
      }
      throw Error(`Unexpected fixture request: ${method}`);
    }
  };
  const queue = new QueueLifecycle({
    rpc,
    config: {},
    getEditorQueue: () => undefined,
    getEditorHosts: () => undefined,
    async activeTurn() {
      if (block?.kind === 'active') {
        const gate = block;
        block = undefined;
        gate.entered.resolve();
        await gate.release.promise;
      }
      return null;
    },
    attach: async () => {
      throw Error('Observation must not attach a writer');
    },
    isDisposed: () => false,
    queueIdleMs: 1000
  });
  t.after(() => queue.dispose());
  queue.waitingQueues.add('thread');
  queue.acceptedQueueThreads.add('thread');
  return {
    queue,
    rpc,
    starts,
    calls,
    get reads() {
      return reads;
    },
    replace() {
      owner = 'B';
      if (epoch && !epochFor) rpc.epoch++;
    },
    hold(kind) {
      block = { kind, entered: deferred(), release: deferred() };
      return block;
    }
  };
}

for (const stage of ['active', 'head']) {
  test(`an append waiting on ${stage} across expiry retains the original idle grace`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t, { stableHead: true });
    f.queue.changed('thread');
    await settle();
    t.mock.timers.tick(999);
    const gate = f.hold(stage);
    f.queue.resumeQueue('thread');
    f.queue.changed('thread');
    await gate.entered.promise;
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(f.starts, []);
    gate.release.resolve();
    await settle();
    assert.deepEqual(f.starts, [{ owner: 'A', id: 'persisted-head' }]);
  });
}

test('later arrivals cannot postpone fallback for an unchanged idle head', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { stableHead: true });
  f.queue.changed('thread');
  await settle();
  for (const elapsed of [400, 400, 199]) {
    t.mock.timers.tick(elapsed);
    f.queue.resumeQueue('thread');
    f.queue.changed('thread');
    await settle();
    assert.deepEqual(f.starts, []);
  }
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(f.starts, [{ owner: 'A', id: 'persisted-head' }]);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(f.starts.length, 1);
});

for (const stage of [
  'initial active',
  'initial head',
  'deadline active',
  'deadline head',
  'before deadline'
]) {
  test(`owner replacement during ${stage} cannot start a stale observed queue`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t);
    const immediate = stage.startsWith('initial');
    if (immediate) f.queue.nativeFallbackThreads.add('thread');
    let gate;
    if (immediate) gate = f.hold(stage.endsWith('active') ? 'active' : 'head');
    f.queue.advanceQueue('thread');
    if (gate) await gate.entered.promise;
    else {
      await settle();
      assert.equal(f.queue.queueTimers.size, 1);
      if (stage !== 'before deadline') {
        gate = f.hold(stage.endsWith('active') ? 'active' : 'head');
        t.mock.timers.tick(1000);
        await gate.entered.promise;
      }
    }
    f.replace();
    if (gate) gate.release.resolve();
    else t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(
      f.starts,
      [],
      'owner B must not execute work authorized by owner A observations'
    );
    assert.ok(
      f.queue.acceptedQueueThreads.has('thread'),
      'replacement must retain accepted durable intent'
    );
    f.queue.nativeFallbackThreads.add('thread');
    f.queue.changed('thread');
    await settle();
    assert.deepEqual(
      f.starts,
      [{ owner: 'B', id: 'head-B' }],
      'a fresh event must re-read and use the new owner head'
    );
  });
}

test('per-thread epoch takes precedence over unrelated fallback epoch changes', async (t) => {
  const f = fixture(t),
    gate = f.hold('head');
  f.queue.nativeFallbackThreads.add('thread');
  f.queue.advanceQueue('thread');
  await gate.entered.promise;
  f.rpc.epoch++;
  gate.release.resolve();
  await settle();
  assert.deepEqual(f.starts, [{ owner: 'A', id: 'head-A' }]);
});

test('fallback epoch fences replacement when per-thread epoch is unavailable', async (t) => {
  const f = fixture(t, { epochFor: false }),
    gate = f.hold('head');
  f.queue.nativeFallbackThreads.add('thread');
  f.queue.advanceQueue('thread');
  await gate.entered.promise;
  f.replace();
  gate.release.resolve();
  await settle();
  assert.deepEqual(f.starts, []);
});

test('legacy ports without epoch metadata retain ordinary queue activation', async (t) => {
  const f = fixture(t, { epochFor: false, epoch: false });
  f.queue.nativeFallbackThreads.add('thread');
  f.queue.advanceQueue('thread');
  await settle();
  assert.deepEqual(f.starts, [{ owner: 'A', id: 'head-A' }]);
});

for (const freshBeforeOldDeadline of [true, false]) {
  test(`persistent queue identity gets a fresh owner grace period when changed arrives ${freshBeforeOldDeadline ? 'before' : 'after'} the old deadline`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t, { stableHead: true });
    f.queue.advanceQueue('thread');
    await settle();
    assert.equal(f.queue.queueTimers.size, 1);
    t.mock.timers.tick(500);
    f.replace();
    if (!freshBeforeOldDeadline) {
      t.mock.timers.tick(500);
      await settle();
      assert.deepEqual(
        f.starts,
        [],
        'old owner deadline must not activate a persistent ID on its replacement'
      );
    }
    f.queue.changed('thread');
    await settle();
    assert.ok(f.queue.acceptedQueueThreads.has('thread'));
    // Both owners see the same persisted row. Its identity alone cannot reuse A's deadline.
    t.mock.timers.tick(freshBeforeOldDeadline ? 500 : 999);
    await settle();
    assert.deepEqual(
      f.starts,
      [],
      'replacement owner must receive the full native-consumer grace period'
    );
    t.mock.timers.tick(freshBeforeOldDeadline ? 499 : 0);
    await settle();
    assert.deepEqual(f.starts, []);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(f.starts, [{ owner: 'B', id: 'persisted-head' }]);
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(f.starts.length, 1, 'retired timer must not cause another activation');
  });
}
