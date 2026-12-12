import test from 'node:test';
import assert from 'node:assert/strict';
import { QueueLifecycle } from '../src/queue-lifecycle.mjs';

const threadId = 'synthetic-thread';
const receipt = {
  state: 'complete',
  operation: `send:${threadId}`,
  requestedAt: '2026-01-01T00:00:00.000Z',
  result: { status: 'queued', threadId, queuedId: 'accepted-entry' }
};
const stopReceipt = {
  state: 'complete',
  operation: `stop:${threadId}`,
  requestedAt: '2026-01-01T00:00:01.000Z',
  result: { status: 'stop_requested', threadId, turnId: 'stopped-turn' }
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fixture(t) {
  const starts = [],
    calls = [];
  let queueRead = async () => ({ data: [{ id: 'accepted-entry' }] });
  let historyRead = async () => ({ data: [{ id: 'previous-turn', status: 'completed' }] });
  let activeRead = async () => null;
  let loadedRead = async () => ({ data: [threadId], nextCursor: null });
  const lifecycle = new QueueLifecycle({
    rpc: {
      request: async (method, params) => {
        calls.push({ method, params });
        if (method === 'thread/loaded/list') return loadedRead();
        if (method === 'thread/queue/list') return queueRead();
        if (method === 'thread/turns/list') return historyRead();
        if (method === 'thread/queue/start') {
          starts.push(params.queuedSubmissionId);
          return { turn: { id: 'synthetic-next-turn' } };
        }
        throw new Error(`Unexpected fixture request: ${method}`);
      }
    },
    config: {},
    getEditorQueue: () => undefined,
    getEditorHosts: () => undefined,
    activeTurn: () => activeRead(),
    attach: async () => {},
    isDisposed: () => false,
    queueIdleMs: 100
  });
  t.after(() => lifecycle.dispose());
  return {
    lifecycle,
    starts,
    calls,
    queueRead(fn) {
      queueRead = fn;
    },
    historyRead(fn) {
      historyRead = fn;
    },
    activeRead(fn) {
      activeRead = fn;
    },
    loadedRead(fn) {
      loadedRead = fn;
    }
  };
}

const settle = () => new Promise(setImmediate);
async function elapse(t) {
  await settle();
  t.mock.timers.tick(100);
  await settle();
}

test('accepted durable intent survives an unreadable queue and a fresh lifecycle restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = fixture(t);
  first.queueRead(async () => {
    throw new Error('Synthetic read unavailable');
  });
  await first.lifecycle.recoverQueues([receipt]);
  await elapse(t);
  assert.deepEqual(first.starts, [], 'unknown native state must not start work');
  first.lifecycle.dispose();

  const replacement = fixture(t);
  await replacement.lifecycle.recoverQueues([receipt]);
  await elapse(t);
  assert.deepEqual(
    replacement.starts,
    ['accepted-entry'],
    'the original accepted identity remains actionable'
  );
  assert.equal(
    replacement.calls.some((call) => call.method === 'thread/queue/add'),
    false
  );
});

test('acknowledged Stop survives restart, late completion and queue-change events', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.historyRead(async () => ({ data: [{ id: 'stopped-turn', status: 'completed' }] }));
  await f.lifecycle.recoverQueues([receipt, stopReceipt]);
  f.lifecycle.completed(threadId, 'stopped-turn', 'completed');
  f.lifecycle.changed(threadId);
  await elapse(t);
  assert.deepEqual(f.starts, [], 'completion is not permission to undo acknowledged Stop');
});

test('Stop during an outstanding head read prevents late automatic dispatch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t),
    read = deferred(),
    entered = deferred();
  f.queueRead(() => {
    entered.resolve();
    return read.promise;
  });
  f.lifecycle.changed(threadId);
  await entered.promise;
  f.lifecycle.pauseQueue(threadId, 'stopped-turn');
  read.resolve({ data: [{ id: 'accepted-entry' }] });
  await elapse(t);
  assert.deepEqual(f.starts, []);
});

test('an old empty head read cannot erase a newly resumed accepted queue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t),
    read = deferred(),
    entered = deferred();
  let reads = 0;
  f.queueRead(() => {
    if (++reads === 1) {
      entered.resolve();
      return read.promise;
    }
    return Promise.resolve({ data: [{ id: 'fresh-entry' }] });
  });
  f.lifecycle.changed(threadId);
  await entered.promise;
  f.lifecycle.pauseQueue(threadId, 'stopped-turn');
  f.lifecycle.resumeQueue(threadId);
  f.lifecycle.changed(threadId);
  read.resolve({ data: [] });
  await elapse(t);
  assert.deepEqual(
    f.starts,
    ['fresh-entry'],
    'a stale empty snapshot must not discard newer Queue intent'
  );
});

test('a stale fallback head cannot execute after Stop and replacement Queue intent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t),
    read = deferred(),
    entered = deferred();
  let reads = 0;
  f.queueRead(() => {
    if (++reads === 1) {
      entered.resolve();
      return read.promise;
    }
    return Promise.resolve({ data: [{ id: 'fresh-entry' }] });
  });
  f.lifecycle.nativeFallbackThreads.add(threadId);
  f.lifecycle.changed(threadId);
  await entered.promise;
  f.lifecycle.pauseQueue(threadId, 'stopped-turn');
  f.lifecycle.resumeQueue(threadId);
  f.lifecycle.changed(threadId);
  read.resolve({ data: [{ id: 'obsolete-entry' }] });
  await elapse(t);
  assert.deepEqual(f.starts, ['fresh-entry'], 'only the authoritative new head may be dispatched');
});

test('failed history from an older recovery cannot pause a newer explicit Queue', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t),
    history = deferred(),
    entered = deferred();
  f.historyRead(() => {
    entered.resolve();
    return history.promise;
  });
  const recovering = f.lifecycle.recoverQueues([receipt]);
  await entered.promise;
  f.lifecycle.pauseQueue(threadId, 'stopped-turn');
  f.lifecycle.resumeQueue(threadId);
  f.lifecycle.changed(threadId);
  history.reject(new Error('Synthetic retired recovery read failure'));
  await recovering;
  await elapse(t);
  assert.deepEqual(
    f.starts,
    ['accepted-entry'],
    'retired recovery failure must not veto newer Queue intent'
  );
});

// The oracle has only two user decisions: Stop forbids follow-up, and a later
// explicit Queue permits the fresh head. It does not duplicate lifecycle maps.
for (const point of ['active-read', 'head-read', 'timer-active-read', 'timer-head-read']) {
  for (const resume of [false, true]) {
    for (const outcome of ['success', 'failure']) {
      test(`${point}: ${outcome} after Stop${resume ? ' then new Queue' : ''} respects latest intent`, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const f = fixture(t),
          gate = deferred(),
          entered = deferred();
        const timerPoint = point.startsWith('timer-');
        const activePoint = point.endsWith('active-read');
        const targetRead = timerPoint ? 2 : 1;
        let activeReads = 0,
          headReads = 0,
          replaced = false;
        f.activeRead(() => {
          if (activePoint && ++activeReads === targetRead) {
            entered.resolve();
            return gate.promise;
          }
          return Promise.resolve(null);
        });
        f.queueRead(() => {
          if (!activePoint && ++headReads === targetRead) {
            entered.resolve();
            return gate.promise;
          }
          return Promise.resolve({ data: [{ id: replaced ? 'fresh-entry' : 'old-entry' }] });
        });
        f.lifecycle.changed(threadId);
        if (timerPoint) await elapse(t);
        await entered.promise;
        f.lifecycle.pauseQueue(threadId, 'stopped-turn');
        replaced = true;
        if (resume) {
          f.lifecycle.resumeQueue(threadId);
          f.lifecycle.changed(threadId);
        }
        if (outcome === 'failure') gate.reject(new Error('Synthetic stale operation failure'));
        else gate.resolve(activePoint ? null : { data: [{ id: 'old-entry' }] });
        await elapse(t);
        assert.deepEqual(f.starts, resume ? ['fresh-entry'] : []);
      });
    }
  }
}

for (const loaded of [true, false]) {
  test(`old recovery queue read failure cannot pause newer intent (${loaded ? 'loaded' : 'unloaded'} owner)`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t),
      gate = deferred(),
      entered = deferred();
    f.loadedRead(async () => ({ data: loaded ? [threadId] : [], nextCursor: null }));
    let reads = 0;
    f.queueRead(() => {
      if (++reads === 1) {
        entered.resolve();
        return gate.promise;
      }
      return Promise.resolve({ data: [{ id: 'accepted-entry' }] });
    });
    const recovering = f.lifecycle.recoverQueues([receipt]);
    await entered.promise;
    f.lifecycle.pauseQueue(threadId, 'stopped-turn');
    f.lifecycle.resumeQueue(threadId);
    f.lifecycle.changed(threadId);
    gate.reject(new Error('Synthetic superseded queue snapshot failure'));
    await recovering;
    await elapse(t);
    assert.deepEqual(
      f.starts,
      ['accepted-entry'],
      'older failed snapshot cannot revoke newer explicit Queue'
    );
  });
}

test('a failed global loaded-thread snapshot cannot revoke newer explicit Queue intent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t),
    gate = deferred(),
    entered = deferred();
  f.loadedRead(() => {
    entered.resolve();
    return gate.promise;
  });
  const recovering = f.lifecycle.recoverQueues([receipt]);
  const rejected = assert.rejects(recovering, /Synthetic retired loaded snapshot/);
  await entered.promise;
  f.lifecycle.pauseQueue(threadId, 'stopped-turn');
  f.lifecycle.resumeQueue(threadId);
  f.lifecycle.changed(threadId);
  gate.reject(new Error('Synthetic retired loaded snapshot'));
  await rejected;
  await elapse(t);
  assert.deepEqual(
    f.starts,
    ['accepted-entry'],
    'a global recovery failure cannot override a newer user decision'
  );
});

for (const loaded of [true, false]) {
  for (const oldRows of [[], [{ id: 'obsolete-entry' }]]) {
    test(`late ${oldRows.length ? 'obsolete' : 'empty'} recovery snapshot preserves fresh Queue (${loaded ? 'loaded' : 'unloaded'} owner)`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const f = fixture(t),
        gate = deferred(),
        entered = deferred();
      f.loadedRead(async () => ({ data: loaded ? [threadId] : [], nextCursor: null }));
      let reads = 0;
      f.queueRead(() => {
        if (++reads === 1) {
          entered.resolve();
          return gate.promise;
        }
        return Promise.resolve({ data: [{ id: 'accepted-entry' }] });
      });
      const recovering = f.lifecycle.recoverQueues([receipt]);
      await entered.promise;
      f.lifecycle.pauseQueue(threadId, 'stopped-turn');
      f.lifecycle.resumeQueue(threadId);
      f.lifecycle.changed(threadId);
      gate.resolve({ data: oldRows });
      await recovering;
      await elapse(t);
      assert.deepEqual(
        f.starts,
        ['accepted-entry'],
        'stale recovery must neither erase fresh intent nor dispatch its obsolete row'
      );
    });
  }
}
