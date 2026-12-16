import test from 'node:test';
import assert from 'node:assert/strict';
import { QueueLifecycle } from '../src/queue-lifecycle.mjs';

const id = 'thread';
const receipt = {
  state: 'complete',
  operation: 'send:thread',
  ownerDigest: 'original',
  result: { threadId: id, status: 'queued', queuedId: 'owned' }
};
const head = {
  data: Array.from({ length: 50 }, (_, i) => ({ id: 'other-' + i })),
  nextCursor: 'tail'
};
const tail = { data: [{ id: 'owned' }] };
const settle = () => new Promise(setImmediate);

for (const state of ['complete', 'pending', 'uncertain']) {
  test('passive page recovery after a different turn with ' + state + ' Stop', async (t) => {
    const f = setup(t, { loaded: false });
    const stop = {
      state,
      operation: 'stop:thread',
      requestedAt: '2026-01-01T00:00:02.000Z',
      result: state === 'complete' ? { status: 'stop_requested', threadId: id, turnId: 'old' } : undefined
    };
    await f.lifecycle.recoverQueues([
      { ...receipt, requestedAt: '2026-01-01T00:00:01.000Z' },
      stop
    ]);
    f.promote();
    await f.tick();
    assert.deepEqual(f.starts, state === 'complete' ? ['owned'] : []);
    assert.deepEqual(f.attachments, []);
  });
}

test('a repeating loaded-thread cursor cannot hang recovery or authorize a passive fallback', async (t) => {
  const f = setup(t);
  let pages = 0;
  const original = f.rpc.request;
  f.rpc.request = async (method, params) => {
    if (method !== 'thread/loaded/list') return original(method, params);
    if (++pages > 3) throw Error('test read bound');
    return { data: [], nextCursor: 'again' };
  };
  await assert.rejects(f.lifecycle.recoverQueues([receipt]), /continuation/i);
  assert.equal(pages, 2);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.attachments, []);
});

function setup(t, { loaded = true, read = async () => tail } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let current = 'other-0';
  const starts = [],
    reads = [],
    attachments = [],
    events = [];
  const rpc = {
    epoch: 1,
    async beginDelivery(thread, { expectedOwner }) {
      assert.equal(thread, id);
      assert.equal(expectedOwner, 'original');
      return (action) => action();
    },
    async request(method, p) {
      if (method === 'thread/loaded/list') return { data: loaded ? [id] : [] };
      if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'completed' }] };
      if (method === 'thread/queue/list') {
        if (p.limit === 1) return { data: [{ id: current }] };
        reads.push(p.cursor);
        if (reads.length > 5) throw Error('unbounded reads');
        return p.cursor ? read() : head;
      }
      if (method === 'thread/queue/start') {
        starts.push(p.queuedSubmissionId);
        return {};
      }
      throw Error('unexpected operation');
    }
  };
  const lifecycle = new QueueLifecycle({
    rpc,
    config: {},
    getEditorQueue: () => undefined,
    getEditorHosts: () => undefined,
    activeTurn: async () => null,
    attach: async (thread) => attachments.push(thread),
    isDisposed: () => false,
    queueIdleMs: 5
  });
  lifecycle.on('event', (e) => events.push(e));
  t.after(() => lifecycle.dispose());
  return {
    rpc,
    lifecycle,
    starts,
    reads,
    attachments,
    events,
    async tick() {
      await settle();
      t.mock.timers.tick(5);
      await settle();
    },
    promote() {
      current = 'owned';
      lifecycle.idle(id);
    }
  };
}

for (const loaded of [true, false]) {
  test('recovery observes an accepted row after 50 unrelated rows, loaded=' + loaded, async (t) => {
    const f = setup(t, { loaded });
    await f.lifecycle.recoverQueues([receipt]);
    await f.tick();
    assert.deepEqual(f.starts, [], 'the receipt cannot start an unrelated head');
    f.promote();
    await f.tick();
    assert.deepEqual(f.starts, ['owned']);
    assert.deepEqual(f.reads, [undefined, 'tail']);
    assert.deepEqual(f.attachments, loaded ? [id] : []);
  });
}
test('a repeating queue cursor defers only once and never attaches', async (t) => {
  const f = setup(t, { read: async () => head });
  await f.lifecycle.recoverQueues([receipt]);
  assert.deepEqual(f.reads, [undefined, 'tail']);
  assert.deepEqual(f.attachments, []);
  assert.equal(f.events.filter((e) => e.method === 'bridge/queueDeferred').length, 1);
});
for (const reason of ['owner', 'stop', 'dispose']) {
  test('a late second page cannot revive recovery after ' + reason, async (t) => {
    const held = Promise.withResolvers();
    const f = setup(t, { read: () => held.promise });
    const pending = f.lifecycle.recoverQueues([receipt]);
    await settle();
    assert.deepEqual(f.reads, [undefined, 'tail']);
    if (reason === 'owner') f.rpc.epoch++;
    if (reason === 'stop') f.lifecycle.pauseQueue(id, 'turn');
    if (reason === 'dispose') f.lifecycle.dispose();
    held.resolve(tail);
    await pending;
    f.promote();
    await f.tick();
    assert.deepEqual(f.attachments, []);
    assert.deepEqual(f.starts, []);
  });
}
