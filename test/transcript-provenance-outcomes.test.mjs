import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeService } from '../src/service.mjs';
import { LiveState } from '../public/live-state.js';

const threadId = 'thread';
const text = 'Continue the synthetic example';
const prompt = (clientId, value = text) => ({
  type: 'userMessage',
  id: 'item-' + clientId,
  clientId,
  content: [{ type: 'text', text: value }]
});
const settle = () => new Promise(setImmediate);

function fixture(t, reads, options) {
  const rpc = new EventEmitter();
  rpc.epoch = 1;
  // Record before returning, including unexpected calls swallowed by background observers.
  const mutations = [];
  rpc.request = async (method, params) => {
    if (Object.hasOwn(reads, method)) return reads[method](params);
    mutations.push({ method, params });
    if (method === 'thread/queue/start') return { turn: { id: 'next' } };
    throw Error('Unexpected mutation: ' + method);
  };
  const service = new BridgeService(rpc, { workspaces: [] }, options);
  t.after(() => service.dispose());
  const notify = (method, params = {}) =>
    rpc.emit('notification', { method, params: { threadId, ...params } });
  return { service, notify, mutations };
}

test('live echoes and overlapping history advance observation but only a native queue head starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queued = {
    id: 'submission',
    clientUserMessageId: 'native',
    input: prompt('native').content
  };
  let head = queued;
  const cursors = [];
  const { service, notify, mutations } = fixture(t, {
    'thread/read': () => ({ thread: { id: threadId, status: { type: 'idle' } } }),
    'thread/queue/list': () => ({ data: head ? [head] : [], nextCursor: null }),
    'thread/items/list': ({ cursor }) => {
      cursors.push(cursor);
      return cursor
        ? { data: [{ item: prompt('older') }], nextCursor: null }
        : { data: [{ item: prompt('echo', 'stale copy') }], nextCursor: 'earlier' };
    }
  });
  const live = new LiveState();
  const frames = [];
  service.on('event', ({ method, params }) => {
    if (method === 'item/completed')
      frames.push({
        method,
        params: { ...params, item: service.publicItem(threadId, params.item) }
      });
  });
  const first = await service.history(threadId);
  notify('item/completed', { item: prompt('echo') });
  const frame = { ...frames[0], streamId: 'stream', revision: 5 };
  assert.equal(live.event(frame), true);
  assert.equal(live.event(frame), false);
  assert.equal(live.event({ ...frame, revision: 3 }), false);
  notify('item/completed', { item: prompt('echo') });
  live.event({ ...frames[1], streamId: 'stream', revision: 6 });
  const project = (page) => page.items.map(({ item }) => service.publicItem(threadId, item));
  live.snapshot(project(first), 4);
  assert.equal(live.items.size, 1);
  assert.equal([...live.items.values()][0].content[0].text, text);
  const older = await service.history(threadId, first.nextCursor);
  live.prepend(project(older), 4);
  assert.deepEqual(cursors, [undefined, 'earlier']);
  assert.equal(older.nextCursor, null);
  assert.deepEqual(
    [...live.items.values()].map((item) => item.clientId),
    ['older', 'echo']
  );
  assert.equal(live.revision, 6);

  const idleMinute = async () => {
    await settle();
    t.mock.timers.tick(60000);
    await settle();
  };
  await idleMinute();
  assert.deepEqual(mutations, []);
  notify('thread/queue/changed');
  notify('thread/queue/changed');
  notify('item/completed', { item: prompt('echo') });
  await idleMinute();
  const expected = [
    { method: 'thread/queue/start', params: { threadId, queuedSubmissionId: queued.id } }
  ];
  assert.deepEqual(mutations, expected);
  head = null;
  notify('item/completed', { item: prompt('native') });
  notify('thread/queue/changed');
  notify('thread/status/changed', { status: { type: 'idle' } });
  await idleMinute();
  assert.deepEqual(mutations, expected);
});

test('a filtered saved prompt consumes its bytes and the next append appears exactly once', async (t) => {
  const path = join(tmpdir(), 'bridge-provenance-' + randomUUID() + '.jsonl');
  const line = (client_id, message) =>
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', client_id, message } }) +
    '\n';
  const initial = line('first', text);
  await writeFile(path, initial, { flag: 'wx' });
  t.after(() => unlink(path));
  const { service, mutations } = fixture(t, {
    'thread/queue/list': () => ({ data: [], nextCursor: null }),
    'thread/goal/get': () => ({ goal: null })
  });
  const first = await service.readSaved({ thread: { id: threadId, path } });
  assert.deepEqual(
    first.items.map(({ item }) => item.clientId),
    ['first']
  );
  const hidden = line('internal', '<codex_internal_context>é</codex_internal_context>');
  await appendFile(path, hidden);
  const filtered = await service.readSaved(first);
  assert.deepEqual(filtered.items, []);
  assert.equal(
    service.savedQuestions.files.get(threadId).offset,
    Buffer.byteLength(initial + hidden)
  );
  await appendFile(path, line('later', text));
  const later = await service.readSaved(filtered);
  assert.deepEqual(
    later.items.map(({ item }) => item.clientId),
    ['later']
  );
  assert.deepEqual((await service.readSaved(later)).items, []);
  assert.deepEqual(mutations, []);
});

test('a delivered native identity on a later backfill page prevents fallback resubmission', async (t) => {
  const row = { id: 'native', text, pausedReason: 'Native queue failed' };
  const cursors = [];
  const { service, mutations } = fixture(
    t,
    {
      'thread/queue/list': () => ({ data: [], nextCursor: null }),
      'thread/turns/list': ({ cursor }) => {
        cursors.push(cursor);
        return cursor
          ? { data: [{ items: [prompt(row.id)] }], nextCursor: null }
          : { data: [{ items: [prompt('different')] }], nextCursor: 'older' };
      }
    },
    { editorQueue: { failed: async () => [row] } }
  );
  assert.deepEqual(await service.fallbackNative(threadId, row), {
    threadId,
    status: 'already_delivered'
  });
  assert.deepEqual(cursors, [undefined, 'older']);
  assert.deepEqual(mutations, []);
});
