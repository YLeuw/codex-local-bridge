import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { ThreadStreams } from '../src/thread-streams.mjs';

const head = (text) => ({
  controlled: true,
  thread: { id: 'fixture' },
  historyView: 'full',
  items: text ? [{ item: { id: 'same', type: 'agentMessage', text } }] : []
});

for (const retire of ['unsubscribe', 'shutdown']) {
  test(
    'late ' + retire + ' cleanup cannot detach a new subscription to the same chat',
    async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const oldRead = Promise.withResolvers(),
        old = [],
        current = [];
      let revision = 0,
        reads = 0;
      const streams = new ThreadStreams({
        read: async () => (++reads === 1 ? oldRead.promise : head(reads === 2 ? '' : 'current')),
        revision: () => ++revision
      });
      t.after(() => streams.stop());
      const leave = streams.subscribe('fixture', (event) => old.push(event));
      if (retire === 'shutdown') streams.stop();
      else leave();
      const leaveCurrent = streams.subscribe('fixture', (event) => current.push(event));
      await settle();
      assert.equal(current.length, 1);
      assert.deepEqual(current[0].params.detail.items, []);
      oldRead.resolve(head('retired'));
      await settle();
      leave();
      streams.invalidate('fixture', 0);
      t.mock.timers.tick(1);
      await settle();
      assert.deepEqual(old, []);
      assert.equal(current.length, 2, 'the current viewer must still receive updates');
      assert.equal(current[1].params.detail.items[0].item.text, 'current');
      assert.equal(reads, 3);
      leaveCurrent();
      assert.equal(streams.watches.size, 0);
    }
  );
}

test('a repeated cleanup does not unregister a reused callback on a shared watch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let revision = 0;
  const streams = new ThreadStreams({
    read: async () => head('current'),
    revision: () => ++revision
  });
  t.after(() => streams.stop());
  const keep = streams.subscribe('fixture', () => {});
  await settle();
  const events = [];
  const send = (event) => events.push(event.revision);
  const old = streams.subscribe('fixture', send);
  old();
  const current = streams.subscribe('fixture', send);
  old();
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(events, [1, 1, 2]);
  current();
  keep();
  assert.equal(streams.watches.size, 0);
});

test('expired heads are read again and a fresh server revision can start at one with no rows', async (t) => {
  let stored = head('before'),
    reads = 0;
  function server() {
    let revision = 0;
    const streams = new ThreadStreams({
      read: async () => {
        reads++;
        return structuredClone(stored);
      },
      revision: () => ++revision
    });
    t.after(() => streams.stop());
    return streams;
  }
  async function observe(streams) {
    const events = [];
    const close = streams.subscribe('fixture', (event) => events.push(event));
    await settle();
    close();
    assert.equal(events.length, 1);
    assert.equal(events[0].method, 'bridge/threadSnapshot');
    return events[0];
  }
  const first = server();
  assert.equal((await observe(first)).params.detail.items[0].item.text, 'before');
  stored = head('after');
  assert.equal((await observe(first)).params.detail.items[0].item.text, 'after');
  stored = head('');
  const fresh = await observe(server());
  assert.equal(fresh.revision, 1);
  assert.deepEqual(fresh.params.detail.items, []);
  assert.equal(reads, 3);
});
