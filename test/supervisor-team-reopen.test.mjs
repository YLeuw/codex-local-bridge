import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeSupervisor } from '../src/chat-supervisor.mjs';
import { StorageCipher, writeProtectedFile, readProtectedFile } from '../src/protected-storage.mjs';

function fixture(t, { groups = [], freeMemory = () => 8 * 1024 ** 3 } = {}) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-reopen-'));
  t.after(() => {
    const real = fs.realpathSync(runtime);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('supervisor-reopen-'));
    fs.rmSync(real, { recursive: true, force: true });
  });
  const cipher = new StorageCipher(Buffer.alloc(32, 13)),
    calls = [];
  const file = path.join(runtime, 'supervisors.json');
  const seeded = groups.map((group) => ({ ...group, workspace: runtime }));
  if (seeded.length)
    writeProtectedFile(file, JSON.stringify({ version: 1, groups: seeded }), cipher);
  let created = 0;
  const service = {
    config: { workspaces: [runtime] },
    rpc: {
      request: async (method, body) => {
        calls.push({ method, body });
        assert.equal(method, 'thread/read', 'Reopening uses passive metadata only');
        return {
          thread: { id: body.threadId, cwd: runtime, archived: false, status: { type: 'idle' } }
        };
      }
    },
    create: async () => {
      calls.push({ method: 'create' });
      return { threadId: 'created_' + ++created, status: 'completed' };
    },
    send: async () => {
      throw Error('Reopening cannot send a prompt');
    },
    stop: async () => {
      throw Error('Reopening cannot stop a chat');
    }
  };
  const options = { runtime, cipher, service: () => service, freeMemory, allowLowMemory: false };
  const manager = new BridgeSupervisor(options);
  const create = (parentThreadId) =>
    manager.create({
      activation: 'bridge-supervisor',
      parentThreadId,
      workspace: runtime,
      workers: [
        { title: 'One', text: 'Synthetic task one' },
        { title: 'Two', text: 'Synthetic task two' }
      ]
    });
  return { manager, service, runtime, file, cipher, calls, create, options };
}

test('different parents may own concurrent teams without sharing their workers', async (t) => {
  const f = fixture(t);
  const results = await Promise.allSettled([f.create('parent_one'), f.create('parent_two')]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 2);
  assert.equal(f.calls.filter((call) => call.method === 'create').length, 4);
  const ids = results.flatMap((result) => result.value.workers.map((worker) => worker.threadId));
  assert.equal(new Set(ids).size, 4);
});

test('same parent still cannot create two ambiguous open teams', async (t) => {
  const f = fixture(t);
  const results = await Promise.allSettled([f.create('parent_one'), f.create('parent_one')]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.calls.filter((call) => call.method === 'create').length, 2);
});

test('worker recursion and memory admission remain guarded', async (t) => {
  const f = fixture(t),
    group = await f.create('parent_one');
  await assert.rejects(f.create(group.workers[0].threadId), /worker cannot create/i);
  const low = fixture(t, { freeMemory: () => 1 });
  await assert.rejects(low.create('parent_low'), (error) => error.code === 'supervisor_memory_low');
  assert.deepEqual(low.calls, []);
});

const closedGroup = () => ({
  parentThreadId: 'parent_one',
  createdAt: '2026-01-01T00:00:00.000Z',
  closed: true,
  workers: ['worker_one', 'worker_two'].map((threadId, index) => ({
    slot: index + 1,
    title: 'Known worker ' + index,
    threadId,
    turnId: 'old_turn_' + index,
    state: 'idle',
    lastReceipt: { requestId: 'original_request_' + index, status: 'complete' }
  }))
});
const reopenBody = (f) => ({
  activation: 'bridge-supervisor',
  workspace: f.runtime,
  workerThreadIds: ['worker_one', 'worker_two']
});

test('explicit reopen reuses exact closed workers while another parent remains open', async (t) => {
  const other = {
    ...closedGroup(),
    parentThreadId: 'parent_other',
    closed: false,
    workers: [{ slot: 1, title: 'Foreign', threadId: 'foreign_worker', state: 'idle' }]
  };
  const f = fixture(t, { groups: [closedGroup(), other] });
  const before = structuredClone(f.manager.groups);
  const reopened = await f.manager.reopen('parent_one', {
    ...reopenBody(f),
    workerThreadIds: ['worker_two', 'worker_one']
  });
  assert.equal(reopened.closed, false);
  assert.deepEqual(
    reopened.workers.map((w) => w.threadId),
    ['worker_one', 'worker_two']
  );
  assert.deepEqual(f.manager.groups[0].workers, before[0].workers);
  assert.deepEqual(f.manager.groups[1], before[1]);
  assert.deepEqual(
    f.calls.map((call) => call.method),
    Array(3).fill('thread/read')
  );
  assert.deepEqual(
    f.calls.map((call) => call.body.threadId),
    ['parent_one', 'worker_one', 'worker_two']
  );
  assert.ok(f.calls.every((call) => call.body.includeTurns === false));
  const saved = JSON.parse(readProtectedFile(f.file, f.cipher));
  assert.equal(saved.groups[0].closed, false);
  assert.deepEqual(saved.groups[0].workers, before[0].workers);
  const restarted = new BridgeSupervisor(f.options);
  assert.equal(restarted.group('parent_one').workers[0].threadId, 'worker_one');
  assert.equal(restarted.group('parent_other').workers[0].threadId, 'foreign_worker');
});

for (const variant of [
  'missing activation',
  'unknown worker',
  'duplicate worker',
  'foreign workspace',
  'missing worker'
]) {
  test('reopen refuses ' + variant + ' without opening or creating any chat', async (t) => {
    const f = fixture(t, { groups: [closedGroup()] }),
      body = reopenBody(f);
    if (variant === 'missing activation') delete body.activation;
    if (variant === 'unknown worker') body.workerThreadIds[1] = 'foreign_worker';
    if (variant === 'duplicate worker') body.workerThreadIds[1] = body.workerThreadIds[0];
    if (variant === 'foreign workspace') body.workspace = path.dirname(f.runtime);
    if (variant === 'missing worker') body.workerThreadIds.pop();
    await assert.rejects(f.manager.reopen('parent_one', body));
    assert.equal(f.manager.groups[0].closed, true);
    assert.equal(f.calls.length, 0);
  });
}

test('same parent open group and foreign open worker ownership prevent reopening', async (t) => {
  for (const conflict of ['parent', 'worker']) {
    const other = {
      ...closedGroup(),
      parentThreadId: conflict === 'parent' ? 'parent_one' : 'parent_other',
      closed: false,
      workers: [
        {
          slot: 1,
          title: 'Other',
          threadId: conflict === 'worker' ? 'worker_one' : 'foreign_worker',
          state: 'idle'
        }
      ]
    };
    const f = fixture(t, { groups: [closedGroup(), other] });
    await assert.rejects(f.manager.reopen('parent_one', reopenBody(f)));
    assert.equal(f.manager.groups[0].closed, true);
    assert.deepEqual(f.calls, []);
  }
});

test('workers cannot reopen a nested team', async (t) => {
  const nested = { ...closedGroup(), parentThreadId: 'foreign_worker' };
  const outer = {
    ...closedGroup(),
    parentThreadId: 'parent_other',
    workers: [{ threadId: 'foreign_worker', state: 'idle' }]
  };
  const f = fixture(t, { groups: [nested, outer] });
  await assert.rejects(f.manager.reopen('foreign_worker', reopenBody(f)), /worker cannot/i);
  assert.equal(f.manager.groups[0].closed, true);
  assert.deepEqual(f.calls, []);
});

for (const problem of [
  'uncertain',
  'sending',
  'creating',
  'starting',
  'reserved',
  'queued',
  'pendingTask',
  'waitingForInput'
]) {
  test('reopen preserves and refuses ' + problem + ' delivery state', async (t) => {
    const group = closedGroup();
    if (problem === 'pendingTask')
      group.workers[0].pendingTask = { text: 'Kept task', requestId: 'kept_original_request' };
    else if (problem === 'waitingForInput') group.workers[0].waitingForInput = true;
    else group.workers[0].state = problem;
    const f = fixture(t, { groups: [group] }),
      before = structuredClone(f.manager.groups);
    await assert.rejects(f.manager.reopen('parent_one', reopenBody(f)));
    assert.deepEqual(f.manager.groups, before);
    assert.deepEqual(f.calls, []);
  });
}

for (const problem of ['wrong id', 'wrong cwd', 'missing cwd', 'archived', 'read error']) {
  test('passive metadata ' + problem + ' refuses reopening unchanged', async (t) => {
    const f = fixture(t, { groups: [closedGroup()] }),
      before = structuredClone(f.manager.groups);
    f.service.rpc.request = async (method, body) => {
      f.calls.push({ method, body });
      if (body.threadId === 'worker_one') {
        if (problem === 'read error') throw Error('Synthetic metadata failure');
        return {
          thread: {
            id: problem === 'wrong id' ? 'foreign' : body.threadId,
            ...(problem === 'missing cwd'
              ? {}
              : { cwd: problem === 'wrong cwd' ? path.dirname(f.runtime) : f.runtime }),
            archived: problem === 'archived'
          }
        };
      }
      return { thread: { id: body.threadId, cwd: f.runtime } };
    };
    await assert.rejects(f.manager.reopen('parent_one', reopenBody(f)));
    assert.deepEqual(f.manager.groups, before);
    assert.ok(f.calls.every((call) => call.method === 'thread/read'));
  });
}

test('reopening retains memory admission and ignores a browser waiver', async (t) => {
  const f = fixture(t, { groups: [closedGroup()], freeMemory: () => 1 });
  await assert.rejects(
    f.manager.reopen('parent_one', { ...reopenBody(f), allowLowMemory: true }),
    (error) => error.code === 'supervisor_memory_low'
  );
  assert.equal(f.manager.groups[0].closed, true);
  assert.deepEqual(f.calls, []);
});

test('service replacement during passive metadata cannot open the old group', async (t) => {
  const f = fixture(t, { groups: [closedGroup()] });
  const replacement = { ...f.service };
  f.service.rpc.request = async (_method, body) => {
    f.manager.service = () => replacement;
    return { thread: { id: body.threadId, cwd: f.runtime } };
  };
  await assert.rejects(f.manager.reopen('parent_one', reopenBody(f)));
  assert.equal(f.manager.groups[0].closed, true);
});

test('storage failure keeps membership closed and blocks subsequent actions', async (t) => {
  const f = fixture(t, { groups: [closedGroup()] });
  const destination = path.join(f.runtime, 'not-a-state-file');
  fs.mkdirSync(destination);
  f.manager.file = destination;
  await assert.rejects(
    f.manager.reopen('parent_one', reopenBody(f)),
    (error) => error.status === 503
  );
  assert.equal(f.manager.groups[0].closed, true);
  assert.equal(JSON.parse(readProtectedFile(f.file, f.cipher)).groups[0].closed, true);
  const reads = f.calls.length;
  await assert.rejects(f.manager.reopen('parent_one', reopenBody(f)), /storage needs repair/i);
  assert.equal(f.calls.length, reads);
});

test('concurrent attempts cannot reopen the same closed group twice', async (t) => {
  const f = fixture(t, { groups: [closedGroup()] });
  const results = await Promise.allSettled([
    f.manager.reopen('parent_one', reopenBody(f)),
    f.manager.reopen('parent_one', reopenBody(f))
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(
    f.manager.groups.filter((group) => !group.closed && group.parentThreadId === 'parent_one')
      .length,
    1
  );
  assert.equal(f.calls.length, 3);
});
