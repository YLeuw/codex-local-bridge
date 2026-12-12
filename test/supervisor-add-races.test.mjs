import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeSupervisor } from '../src/chat-supervisor.mjs';
import { StorageCipher, writeProtectedFile, readProtectedFile } from '../src/protected-storage.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-add-races-'));
  t.after(() => {
    t.mock.restoreAll();
    const real = fs.realpathSync(runtime);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('supervisor-add-races-'));
    fs.rmSync(real, { recursive: true, force: true });
  });
  const cipher = new StorageCipher(Buffer.alloc(32, 19)),
    file = path.join(runtime, 'supervisors.json');
  writeProtectedFile(
    file,
    JSON.stringify({
      version: 1,
      groups: [
        {
          parentThreadId: 'parent',
          workspace: runtime,
          closed: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          workers: [
            {
              slot: 1,
              title: 'Existing',
              threadId: 'old_worker',
              turnId: 'old_turn',
              state: 'running',
              pendingTask: { text: 'Existing synthetic task', requestId: 'old_request' }
            }
          ]
        }
      ]
    }),
    cipher
  );
  const calls = [];
  let count = 0,
    onEvent;
  const service = {
    config: { workspaces: [runtime] },
    rpc: {
      epoch: 1,
      async request(method, body) {
        calls.push({ method, body });
        assert.equal(method, 'thread/read');
        return { thread: { id: body.threadId, cwd: runtime, archived: false } };
      }
    },
    async create(body, { onCreated }) {
      const threadId = 'added_' + ++count;
      calls.push({ method: 'create', body, threadId });
      onCreated(threadId);
      return { threadId, turnId: 'first_turn_' + count, status: 'completed' };
    }
  };
  let current = service;
  const options = {
    runtime,
    cipher,
    service: () => current,
    freeMemory: () => 8 * 1024 ** 3,
    emit: (event) => onEvent?.(event)
  };
  const manager = new BridgeSupervisor(options);
  return {
    manager,
    service,
    calls,
    file,
    cipher,
    options,
    replace(value) {
      current = value;
    },
    onEvent(fn) {
      onEvent = fn;
    },
    saved() {
      return JSON.parse(readProtectedFile(file, cipher)).groups[0];
    }
  };
}
const body = (count) => ({
  activation: 'bridge-supervisor',
  workers: Array.from({ length: count }, (_, n) => ({
    title: 'Additional ' + n,
    text: 'Synthetic new task ' + n
  }))
});

for (const [phase, failAt] of [
  ['reservation', 1],
  ['onCreated', 3],
  ['completion', 4]
]) {
  test(
    'add storage failure at ' + phase + ' never creates the remaining reserved workers',
    async (t) => {
      const f = fixture(t),
        original = fs.renameSync.bind(fs),
        old = structuredClone(f.manager.group('parent').workers[0]);
      let writes = 0;
      t.mock.method(fs, 'renameSync', (from, to) => {
        if (to === f.file && ++writes === failAt)
          throw Object.assign(Error('Synthetic storage failure'), { code: 'EIO' });
        return original(from, to);
      });
      await assert.rejects(f.manager.add('parent', body(2)));
      assert.equal(
        f.calls.filter((c) => c.method === 'create').length,
        phase === 'reservation' ? 0 : 1
      );
      assert.deepEqual(f.manager.group('parent').workers[0], old);
      const before = f.calls.length;
      await assert.rejects(f.manager.add('parent', body(1)), /storage needs repair/i);
      assert.equal(f.calls.length, before);
      if (phase !== 'reservation') {
        const saved = f.saved();
        assert.equal(saved.workers[1].threadId, 'added_1');
        assert.equal(saved.workers[1].state, 'uncertain');
        assert.equal(saved.workers[2].state, 'reserved');
        assert.equal(saved.workers[2].threadId, null);
        const restored = new BridgeSupervisor(f.options);
        assert.equal(restored.group('parent').workers[1].state, 'uncertain');
        assert.equal(f.calls.length, before, 'Restoring delivery knowledge creates no chat');
      }
    }
  );
}

for (const change of ['service', 'epoch']) {
  test(
    'replacement of ' + change + ' during parent metadata cannot reserve or create workers',
    async (t) => {
      const f = fixture(t),
        entered = deferred(),
        release = deferred(),
        before = fs.readFileSync(f.file);
      f.service.rpc.request = async (_method, params) => {
        entered.resolve();
        await release.promise;
        return { thread: { id: params.threadId, cwd: f.manager.group('parent').workspace } };
      };
      const pending = f.manager.add('parent', body(1));
      const rejected = assert.rejects(pending);
      await entered.promise;
      if (change === 'service') f.replace({ ...f.service });
      else f.service.rpc.epoch++;
      release.resolve();
      await rejected;
      assert.equal(f.manager.group('parent').workers.length, 1);
      assert.equal(f.calls.filter((c) => c.method === 'create').length, 0);
      assert.deepEqual(fs.readFileSync(f.file), before);
    }
  );
}

test('service replacement between additions leaves the completed worker and remaining reservation intact', async (t) => {
  const f = fixture(t),
    replacement = { ...f.service };
  f.onEvent((event) => {
    if (event.params.group.workers[1]?.state === 'idle') f.replace(replacement);
  });
  await assert.rejects(
    f.manager.add('parent', body(2)),
    (error) => error.code === 'delivery_unknown'
  );
  assert.equal(f.calls.filter((c) => c.method === 'create').length, 1);
  const saved = f.saved();
  assert.equal(saved.workers[1].threadId, 'added_1');
  assert.equal(saved.workers[1].state, 'idle');
  assert.equal(saved.workers[2].state, 'reserved');
  assert.equal(saved.workers[2].threadId, null);
});

test('existing worker progress during metadata is preserved without replacing its pending task', async (t) => {
  const f = fixture(t),
    old = f.manager.group('parent').workers[0],
    pendingTask = structuredClone(old.pendingTask);
  f.service.rpc.request = async (_method, params) => {
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: 'old_worker', turn: { id: 'later_old_turn' } }
    });
    return { thread: { id: params.threadId, cwd: f.manager.group('parent').workspace } };
  };
  await f.manager.add('parent', body(1));
  assert.equal(f.manager.group('parent').workers[0], old);
  assert.equal(old.turnId, 'later_old_turn');
  assert.equal(old.state, 'running');
  assert.deepEqual(old.pendingTask, pendingTask);
});

test('fast new-worker completion stays idle after the initial create returns', async (t) => {
  const f = fixture(t);
  f.service.create = async (_body, { onCreated }) => {
    onCreated('new_worker');
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: 'new_worker', turn: { id: 'first_turn' } }
    });
    f.manager.observe({
      method: 'turn/completed',
      params: { threadId: 'new_worker', turn: { id: 'first_turn', status: 'completed' } }
    });
    return { threadId: 'new_worker', turnId: 'first_turn', status: 'running' };
  };
  const result = await f.manager.add('parent', body(1));
  assert.equal(result.workers[1].state, 'idle');
  assert.equal(result.workers[1].turnId, 'first_turn');
});

test('late initial create result cannot overwrite a newer active worker turn', async (t) => {
  const f = fixture(t);
  f.service.create = async (_body, { onCreated }) => {
    onCreated('new_worker');
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: 'new_worker', turn: { id: 'first_turn' } }
    });
    f.manager.observe({
      method: 'turn/completed',
      params: { threadId: 'new_worker', turn: { id: 'first_turn', status: 'completed' } }
    });
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: 'new_worker', turn: { id: 'newer_turn' } }
    });
    return { threadId: 'new_worker', turnId: 'first_turn', status: 'running' };
  };
  const result = await f.manager.add('parent', body(1));
  assert.equal(result.workers[1].state, 'running');
  assert.equal(result.workers[1].activeTurnId, 'newer_turn');
  assert.equal(
    result.workers[1].turnId,
    'newer_turn',
    'The original creation response cannot retarget controls to an older turn'
  );
});
