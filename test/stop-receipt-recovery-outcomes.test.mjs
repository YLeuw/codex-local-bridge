import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { QueueLifecycle } from '../src/queue-lifecycle.mjs';

const thread = 'synthetic-thread';
const queueId = 'synthetic_queue_request_123';
const stopId = 'synthetic_stop_request_1234';
const originalHead = 'original-accepted-head';
const settle = () => new Promise(setImmediate);

function storage(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stop-recovery-'));
  const file = path.join(directory, 'receipts.cbe');
  const cipher = new StorageCipher(crypto.randomBytes(32));
  t.after(() => {
    t.mock.restoreAll();
    const actual = fs.realpathSync(directory);
    assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('bridge-stop-recovery-'));
    fs.rmSync(actual, { recursive: true });
  });
  return { file, cipher, open: () => new Journal(file, { cipher, autoCompact: false }) };
}

async function accepted(journal, id = thread, requestId = queueId) {
  await journal.run(requestId, `send:${id}`, { mode: 'queue', text: 'Synthetic follow-up' },
    async () => ({ status: 'queued', threadId: id, queuedId: originalHead }));
}

async function failedStop(t, store, journal) {
  const append = fs.promises.appendFile.bind(fs.promises);
  let rejectNext = false, interrupts = 0;
  const mock = t.mock.method(fs.promises, 'appendFile', async (file, bytes, options) => {
    if (file === store.file && rejectNext) {
      rejectNext = false;
      throw Object.assign(new Error('Synthetic completion persistence failure'), { code: 'ENOSPC' });
    }
    return append(file, bytes, options);
  });
  await assert.rejects(journal.run(stopId, `stop:${thread}`, { turnId: 'original-turn' }, async () => {
    interrupts++;
    rejectNext = true;
    return { status: 'stop_requested', threadId: thread, turnId: 'original-turn' };
  }), error => error.code === 'delivery_unknown');
  mock.mock.restore();
  assert.equal(interrupts, 1);
  const reopened = store.open();
  assert.equal(reopened.entries.get(stopId).state, 'pending');
  assert.equal(reopened.entries.get(stopId).result, undefined);
  return reopened;
}

function consumer(t, ids = [thread], latest = { id: 'original-turn', status: 'completed' }) {
  const starts = [];
  const lifecycle = new QueueLifecycle({
    rpc: { request: async (method, params) => {
      if (method === 'thread/loaded/list') return { data: ids, nextCursor: null };
      if (method === 'thread/queue/list') return { data: [{ id: originalHead }] };
      if (method === 'thread/turns/list') return { data: [latest] };
      if (method === 'thread/queue/start') {
        starts.push({ threadId: params.threadId, queuedId: params.queuedSubmissionId });
        return { turn: { id: 'synthetic-follow-up' } };
      }
      throw new Error(`Unexpected fixture request ${method}`);
    } },
    config: {}, getEditorQueue: () => undefined, getEditorHosts: () => undefined,
    activeTurn: async () => null, attach: async () => {}, isDisposed: () => false,
    queueIdleMs: 100
  });
  t.after(() => lifecycle.dispose());
  return { lifecycle, starts };
}

async function advance(t) {
  await settle();
  t.mock.timers.tick(100);
  await settle();
}

for (const latestId of ['original-turn', 'later-native-turn']) {
  test(`unknown Stop after failed completion write blocks restart fallback despite ${latestId}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const store = storage(t), journal = store.open();
    await accepted(journal);
    const reopened = await failedStop(t, store, journal);
    const f = consumer(t, [thread], { id: latestId, status: 'completed' });
    await f.lifecycle.recoverQueues(reopened.entries.values());
    await advance(t);
    assert.deepEqual(f.starts, [], 'Unknown Stop is not superseded by a native completed-history observation');
    f.lifecycle.started(thread, 'observed-native-next');
    f.lifecycle.completed(thread, 'observed-native-next', 'completed');
    f.lifecycle.changed(thread);
    await advance(t);
    assert.deepEqual(f.starts, [], 'Native progress alone must not forget an unresolved explicit Stop');
  });
}

for (const status of ['completed', 'interrupted']) {
test(`a later confirmed explicit Queue resumes unknown Stop with latest native ${status}`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = storage(t), journal = store.open();
  await accepted(journal);
  const reopened = await failedStop(t, store, journal);
  await accepted(reopened, thread, 'synthetic_new_queue_request_123');
  const f = consumer(t, [thread], { id: 'original-turn', status });
  await f.lifecycle.recoverQueues(store.open().entries.values());
  await advance(t);
  assert.deepEqual(f.starts, [{ threadId: thread, queuedId: originalHead }]);
});
}

test('a later uncertain Queue cannot authorize resuming an earlier unknown Stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = storage(t), journal = store.open();
  await accepted(journal);
  const reopened = await failedStop(t, store, journal);
  await assert.rejects(reopened.run('synthetic_uncertain_queue_123', `send:${thread}`,
    { mode: 'queue', text: 'Synthetic uncertain follow-up' },
    async () => { throw new Error('Synthetic unknown Queue outcome'); }));
  const f = consumer(t);
  await f.lifecycle.recoverQueues(store.open().entries.values());
  await advance(t);
  assert.deepEqual(f.starts, [], 'Only a confirmed later Queue, not uncertain delivery, may supersede unknown Stop');
});

test('an uncertain Send receipt alone cannot adopt a pending native queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = storage(t), journal = store.open();
  await assert.rejects(journal.run(queueId, `send:${thread}`, { text: 'Synthetic unknown instruction' },
    async () => { throw new Error('Synthetic uncertain delivery'); }));
  const f = consumer(t);
  await f.lifecycle.recoverQueues(store.open().entries.values());
  f.lifecycle.started(thread, 'native-turn');
  f.lifecycle.completed(thread, 'native-turn', 'completed');
  await advance(t);
  assert.deepEqual(f.starts, [], 'Unknown Send is not proof that Bridge accepted that native queue');
});

test('unknown Stop blocks only its chat while another accepted chat progresses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const other = 'synthetic-other-thread', store = storage(t), journal = store.open();
  await accepted(journal);
  await accepted(journal, other, 'synthetic_other_queue_request_123');
  const reopened = await failedStop(t, store, journal), f = consumer(t, [thread, other]);
  await f.lifecycle.recoverQueues(reopened.entries.values());
  await advance(t);
  assert.deepEqual(f.starts, [{ threadId: other, queuedId: originalHead }]);
});

test('late completion of an older Queue cannot outrank newer unknown Stop requestedAt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = storage(t), journal = store.open();
  const fingerprint = crypto.createHash('sha256').update('synthetic-only').digest('hex');
  await journal.append({ id: stopId, operation: `stop:${thread}`, fingerprint, state: 'uncertain',
    requestedAt: '2026-01-01T00:00:02.000Z', at: '2026-01-01T00:00:03.000Z' });
  await journal.append({ id: queueId, operation: `send:${thread}`, fingerprint, state: 'complete',
    requestedAt: '2026-01-01T00:00:01.000Z', at: '2026-01-01T00:00:04.000Z',
    result: { status: 'queued', threadId: thread, queuedId: originalHead } });
  const f = consumer(t);
  await f.lifecycle.recoverQueues(store.open().entries.values());
  await advance(t);
  assert.deepEqual(f.starts, [], 'Request order, not file insertion or late completion order, determines Stop authority');
});

test('interrupted history and later interruption notifications cannot turn unknown Stop into an ordinary pause', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = storage(t), journal = store.open();
  await accepted(journal);
  const reopened = await failedStop(t, store, journal);
  const f = consumer(t, [thread], { id: 'observed-interruption', status: 'interrupted' });
  await f.lifecycle.recoverQueues(reopened.entries.values());
  f.lifecycle.started(thread, 'observed-native-next');
  f.lifecycle.completed(thread, 'observed-native-next', 'interrupted');
  f.lifecycle.started(thread, 'another-observed-turn');
  f.lifecycle.completed(thread, 'another-observed-turn', 'completed');
  f.lifecycle.changed(thread);
  await advance(t);
  assert.deepEqual(f.starts, [], 'Neither a recovered target nor a later interruption can replace unresolved Stop intent');
});
