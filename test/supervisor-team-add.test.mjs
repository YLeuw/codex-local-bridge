import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeSupervisor } from '../src/chat-supervisor.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';

const parent = 'synthetic_parent';
const task = (title = 'Additional task') => ({
  title,
  text: `Synthetic literal task ${title} $() ☃`
});
const addBody = (...workers) => ({ activation: 'bridge-supervisor', workers });

async function fixture(t, count = 2) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-team-add-'));
  t.after(() => {
    const actual = fs.realpathSync(runtime);
    assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('supervisor-team-add-'));
    fs.rmSync(actual, { recursive: true, force: true });
  });
  const calls = [],
    events = [];
  let created = 0,
    available = 4 * 1024 ** 3,
    manager;
  const service = {
    config: { workspaces: [runtime] },
    rpc: {
      request: async (method, body) => {
        calls.push({ kind: 'rpc', method, body: structuredClone(body) });
        if (method === 'thread/read')
          return {
            thread: { id: body.threadId, cwd: runtime, archived: false, status: { type: 'active' } }
          };
        if (method === 'thread/turns/list') {
          const worker = manager
            .group(parent)
            .workers.find((row) => row.threadId === body.threadId);
          return { data: [{ id: worker.turnId, status: 'inProgress' }] };
        }
        throw Error(`Unexpected native mutation: ${method}`);
      }
    },
    create: async (body, options = {}) => {
      const threadId = `synthetic_child_${++created}`,
        turnId = `synthetic_turn_${created}`;
      calls.push({ kind: 'create', body: structuredClone(body) });
      options.onCreated?.(threadId);
      return { threadId, turnId, status: 'inProgress' };
    },
    send: async () => {
      throw Error('Adding a worker must not prompt an existing worker');
    },
    stop: async () => {
      throw Error('Adding a worker must not stop an existing worker');
    }
  };
  const options = {
    runtime,
    cipher: new StorageCipher(Buffer.alloc(32, 73)),
    service: () => service,
    freeMemory: () => available,
    emit: (event) => events.push(event)
  };
  manager = new BridgeSupervisor(options);
  await manager.create({
    activation: 'bridge-supervisor',
    parentThreadId: parent,
    workspace: runtime,
    workers: Array.from({ length: count }, (_, index) => task(`Existing ${index + 1}`))
  });
  const group = manager.group(parent),
    oldWorkers = structuredClone(group.workers);
  calls.length = 0;
  events.length = 0;
  return {
    manager,
    service,
    options,
    runtime,
    calls,
    events,
    group,
    oldWorkers,
    setAvailable: (bytes) => {
      available = bytes;
    }
  };
}

test('baseline active team has two distinct running original workers', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(
    f.oldWorkers.map((worker) => worker.state),
    ['running', 'running']
  );
  assert.equal(new Set(f.oldWorkers.map((worker) => worker.threadId)).size, 2);
  assert.equal(f.calls.length, 0);
});

test('add one real worker preserves both active workers and encrypts the new task', async (t) => {
  const f = await fixture(t),
    extra = task('Third');
  const result = await f.manager.add(parent, addBody(extra));
  assert.deepEqual(f.group.workers.slice(0, 2), f.oldWorkers);
  assert.equal(result.parentThreadId, parent);
  assert.equal(result.workers.length, 3);
  assert.deepEqual(
    result.workers.map((worker) => worker.slot),
    [1, 2, 3]
  );
  const creation = f.calls.filter((call) => call.kind === 'create');
  assert.equal(creation.length, 1);
  assert.equal(creation[0].body.workspace, f.runtime);
  assert.equal(creation[0].body.text, extra.text);
  assert.equal(result.workers[2].threadId, 'synthetic_child_3');
  assert.equal(result.workers[2].state, 'running');
  assert.equal(f.manager.groups.length, 1);
  const bytes = fs.readFileSync(path.join(f.runtime, 'supervisors.json'));
  assert.equal(bytes.subarray(0, 8).toString(), 'CBSTORE1');
  assert.equal(bytes.includes(Buffer.from(extra.text)), false);
  assert.equal(JSON.stringify(result).includes(extra.text), false);
  assert.equal(JSON.stringify(f.events).includes(extra.text), false);
});

test('add a batch can fill exactly the existing team capacity', async (t) => {
  const f = await fixture(t, 1),
    additions = [task('Second'), task('Third')];
  const result = await f.manager.add(parent, addBody(...additions));
  assert.deepEqual(f.group.workers.slice(0, 1), f.oldWorkers);
  assert.equal(result.workers.length, 3);
  assert.deepEqual(
    f.calls.filter((call) => call.kind === 'create').map((call) => call.body.text),
    additions.map((item) => item.text)
  );
});

for (const [label, invalid] of [
  ['missing explicit activation', { workers: [task()] }],
  ['empty workers', addBody()],
  ['oversized batch', addBody(task('a'), task('b'), task('c'), task('d'))],
  ['blank task', addBody({ title: 'Blank', text: ' ' })],
  ['blank title', addBody({ title: ' ', text: 'Synthetic task' })],
  ['invalid later batch task', addBody(task('Valid first'), { title: 'Invalid later', text: '' })]
]) {
  test(`invalid add ${label} fails before any child creation`, async (t) => {
    const f = await fixture(t, 1);
    await assert.rejects(() => f.manager.add(parent, invalid));
    assert.equal(f.calls.filter((call) => call.kind === 'create').length, 0);
    assert.deepEqual(f.group.workers, f.oldWorkers);
  });
}

test('unknown or closed parent cannot add children or adopt another team', async (t) => {
  const f = await fixture(t);
  await assert.rejects(() => f.manager.add('unknown_parent', addBody(task())));
  assert.equal(f.calls.filter((call) => call.kind === 'create').length, 0);
  for (const worker of f.oldWorkers)
    f.manager.observe({
      method: 'turn/completed',
      params: { threadId: worker.threadId, turn: { id: worker.turnId, status: 'completed' } }
    });
  await f.manager.close(parent);
  const closedWorkers = structuredClone(f.group.workers);
  await assert.rejects(() => f.manager.add(parent, addBody(task())));
  assert.equal(f.group.closed, true);
  assert.deepEqual(f.group.workers, closedWorkers);
  assert.equal(f.calls.filter((call) => call.kind === 'create').length, 0);
});

test('overcapacity add fails before creation and leaves active workers unchanged', async (t) => {
  const f = await fixture(t);
  await assert.rejects(() => f.manager.add(parent, addBody(task('Third'), task('Fourth'))));
  assert.equal(f.calls.filter((call) => call.kind === 'create').length, 0);
  assert.deepEqual(f.group.workers, f.oldWorkers);
});

test('low memory refuses additional workers without changing the existing running team', async (t) => {
  const f = await fixture(t);
  f.setAvailable(1024);
  await assert.rejects(
    () => f.manager.add(parent, addBody(task())),
    (error) => error.code === 'supervisor_memory_low'
  );
  assert.equal(f.calls.filter((call) => call.kind === 'create').length, 0);
  assert.deepEqual(f.group.workers, f.oldWorkers);
});

test('serialized concurrent additions cannot exceed three total workers', async (t) => {
  const f = await fixture(t);
  const create = f.service.create;
  let entered, release;
  const creating = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  f.service.create = async (...args) => {
    entered();
    await gate;
    return create(...args);
  };
  let settled;
  try {
    const first = f.manager.add(parent, addBody(task('First contender')));
    const second = f.manager.add(parent, addBody(task('Second contender')));
    settled = Promise.allSettled([first, second]);
    const reached = await Promise.race([
      creating.then(() => true),
      first.then(
        () => false,
        () => false
      )
    ]);
    assert.equal(reached, true, 'A valid first addition reaches the controlled creation boundary');
    assert.deepEqual(f.group.workers.slice(0, 2), f.oldWorkers);
  } finally {
    release();
  }
  const results = await settled;
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(f.group.workers.length, 3);
  assert.equal(f.calls.filter((call) => call.kind === 'create').length, 1);
  assert.deepEqual(f.group.workers.slice(0, 2), f.oldWorkers);
});

test('uncertain added child reserves its slot across reload and is not recreated', async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  f.service.create = async (_body, options = {}) => {
    attempts++;
    options.onCreated?.('uncertain_added_child');
    throw Object.assign(Error('Synthetic lost acknowledgement'), {
      threadId: 'uncertain_added_child'
    });
  };
  const body = addBody(task('Uncertain third'));
  await assert.rejects(
    () => f.manager.add(parent, body),
    (error) => error.code === 'delivery_unknown'
  );
  assert.equal(attempts, 1);
  const restored = new BridgeSupervisor(f.options),
    group = restored.group(parent);
  assert.equal(group.workers.length, 3);
  assert.equal(group.workers[2].threadId, 'uncertain_added_child');
  assert.equal(group.workers[2].state, 'uncertain');
  await assert.rejects(() => restored.add(parent, body));
  await assert.rejects(() => restored.add(parent, addBody(task('Different retry'))));
  assert.equal(attempts, 1);
  // Reload intentionally clears freshness fields, but never changes original
  // worker identities, active task/turn, or running intent.
  assert.deepEqual(
    group.workers.slice(0, 2).map(({ threadId, turnId, state }) => ({ threadId, turnId, state })),
    f.oldWorkers.map(({ threadId, turnId, state }) => ({ threadId, turnId, state }))
  );
});
