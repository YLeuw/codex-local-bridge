import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeSupervisor } from '../src/chat-supervisor.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';

function fixture(t, override = {}) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-supervisor-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const calls = [],
    events = [],
    cipher = new StorageCipher(Buffer.alloc(32, 7));
  const service = {
    config: { workspaces: [runtime] },
    rpc: {
      request: async (method, body) => {
        calls.push({ method, body });
        return { thread: { id: body.threadId } };
      }
    },
    create: async (body) => {
      calls.push({ method: 'create', body });
      return { threadId: 'child_' + calls.length, turnId: 'turn_' + calls.length };
    },
    send: async (id, body) => {
      calls.push({ method: 'send', id, body });
      return { queuedId: 'queued_1', status: 'queued' };
    }
  };
  const options = {
    runtime,
    cipher,
    service: () => service,
    freeMemory: () => 4 * 1024 ** 3,
    emit: (e) => events.push(e),
    ...override
  };
  const manager = new BridgeSupervisor(options),
    body = {
      activation: 'bridge-supervisor',
      parentThreadId: 'main_thread',
      workspace: runtime,
      workers: [
        { title: 'First', text: 'Research first task' },
        { title: 'Second', text: 'Research second task' }
      ]
    };
  return { manager, body, calls, events, options, runtime, service };
}
test('only explicit supervisor activation starts real chats and storage is encrypted', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.manager.create({ ...f.body, activation: undefined }), /Explicit/);
  assert.equal(f.calls.length, 0);
  const g = await f.manager.create(f.body);
  assert.equal(JSON.stringify(g).includes('Research first task'), false);
  assert.equal(JSON.stringify(await f.manager.list()).includes('Research first task'), false);
  assert.equal(JSON.stringify(f.events).includes('Research first task'), false);
  assert.equal(g.workers.length, 2);
  assert.equal(f.calls.filter((c) => c.method === 'create').length, 2);
  assert.equal(
    f.calls.some((c) => c.method === 'thread/resume'),
    false
  );
  assert.equal(
    fs
      .readFileSync(path.join(f.runtime, 'supervisors.json'))
      .includes(Buffer.from('Research first task')),
    false
  );
  assert.equal(
    fs.readFileSync(path.join(f.runtime, 'supervisors.json')).subarray(0, 8).toString(),
    'CBSTORE1'
  );
});
test('memory and same-parent team caps are enforced before starting extra chats', async (t) => {
  const low = fixture(t, { freeMemory: () => 1024 });
  await assert.rejects(low.manager.create(low.body), (e) => e.code === 'supervisor_memory_low');
  assert.equal(low.calls.length, 0);
  const f = fixture(t);
  const results = await Promise.allSettled([
    f.manager.create(f.body),
    f.manager.create(f.body)
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.calls.filter((c) => c.method === 'create').length, 2);
  await assert.rejects(
    f.manager.create({ ...f.body, workers: Array(4).fill(f.body.workers[0]) }),
    /one to three/
  );
});
test('worker followups queue; stale completion cannot mark a newer turn idle', async (t) => {
  const f = fixture(t),
    g = await f.manager.create(f.body),
    w = g.workers[0];
  await f.manager.prompt(g.parentThreadId, {
    threadId: w.threadId,
    text: 'Continue research',
    requestId: 'request_1234567890'
  });
  assert.equal(f.calls.at(-1).body.mode, 'queue');
  f.manager.observe({
    method: 'turn/completed',
    params: { threadId: w.threadId, turn: { id: w.turnId, status: 'completed' } }
  });
  assert.equal(f.manager.group(g.parentThreadId).workers[0].state, 'queued');
  f.manager.observe({
    method: 'turn/started',
    params: { threadId: w.threadId, turn: { id: 'new_turn' } }
  });
  f.manager.observe({
    method: 'turn/completed',
    params: { threadId: w.threadId, turn: { id: w.turnId, status: 'completed' } }
  });
  assert.equal(f.manager.group(g.parentThreadId).workers[0].state, 'running');
  f.manager.observe({
    method: 'turn/completed',
    params: { threadId: w.threadId, turn: { id: 'new_turn', status: 'completed' } }
  });
  assert.equal(f.manager.group(g.parentThreadId).workers[0].state, 'idle');
  assert.ok(
    f.events.some(
      (e) => e.method === 'bridge/supervisorActivity' && e.params.threadId === 'main_thread'
    )
  );
});
test('partial creation remains uncertain after restart and is never automatically replayed', async (t) => {
  const f = fixture(t);
  f.service.create = async () => {
    const e = Error('Lost acknowledgement');
    e.threadId = 'uncertain_child';
    throw e;
  };
  await assert.rejects(f.manager.create(f.body), (e) => e.code === 'delivery_unknown');
  const recovered = new BridgeSupervisor(f.options);
  assert.equal(recovered.group('main_thread').workers[0].state, 'uncertain');
  await assert.rejects(
    recovered.prompt('main_thread', {
      threadId: 'uncertain_child',
      text: 'Retry',
      requestId: 'request_1234567890'
    }),
    /reconciled/
  );
  await assert.rejects(recovered.close('main_thread'), /reconcile/);
});

test('a queued followup retains its intent while the exact running child remains stoppable', async (t) => {
  const f = fixture(t),
    group = await f.manager.create(f.body),
    worker = group.workers[0];
  await f.manager.prompt(group.parentThreadId, {
    threadId: worker.threadId,
    text: 'Synthetic followup',
    requestId: 'queued_followup_123'
  });
  f.service.rpc = {
    request: async (method, body) =>
      method === 'thread/read'
        ? { thread: { id: body.threadId, status: { type: 'active' } } }
        : {
            data: [
              {
                id: group.workers.find((row) => row.threadId === body.threadId).turnId,
                status: 'inProgress'
              }
            ]
          }
  };
  const current = (await f.manager.list(group.parentThreadId)).data[0].workers[0];
  assert.equal(current.state, 'queued');
  assert.equal(current.activeTurnId, worker.turnId);
  assert.equal(current.statusKnown, true);
  let stopped;
  f.service.stop = async (id, turnId) => {
    stopped = { id, turnId };
    return { status: 'stop_requested' };
  };
  await f.manager.stop(group.parentThreadId, {
    threadId: current.threadId,
    turnId: current.activeTurnId
  });
  assert.deepEqual(stopped, { id: worker.threadId, turnId: worker.turnId });
  assert.equal(f.calls.filter((call) => call.method === 'send').length, 1);
});

test('real thread identity is bound before its first turn can complete', async (t) => {
  const f = fixture(t);
  f.service.create = async (body, { onCreated }) => {
    const id = body.title.endsWith('First') ? 'fast_first' : 'fast_second';
    onCreated(id);
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: id, turn: { id: 'fast_turn' } }
    });
    f.manager.observe({
      method: 'turn/completed',
      params: { threadId: id, turn: { id: 'fast_turn', status: 'completed' } }
    });
    return { threadId: id, turnId: 'fast_turn', status: 'inProgress' };
  };
  const g = await f.manager.create(f.body);
  assert.deepEqual(
    g.workers.map((w) => w.state),
    ['idle', 'idle']
  );
});

test('Stop acknowledgement preserves a newer native turn and uncertain pending task', async (t) => {
  const f = fixture(t),
    group = await f.manager.create(f.body),
    worker = f.manager.group(group.parentThreadId).workers[0];
  const old = worker.turnId;
  f.service.stop = async () => {
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: worker.threadId, turn: { id: 'later_native_turn' } }
    });
    return { status: 'stop_requested' };
  };
  await f.manager.stop(group.parentThreadId, { threadId: worker.threadId, turnId: old });
  assert.equal(worker.state, 'running');
  assert.equal(worker.activeTurnId, 'later_native_turn');
  worker.state = 'uncertain';
  worker.pendingTask = { text: 'SYNTHETIC_UNCERTAIN_TASK', requestId: 'original_request_12' };
  f.service.stop = async () => ({ status: 'stop_requested' });
  await f.manager.stop(group.parentThreadId, { threadId: worker.threadId, turnId: worker.turnId });
  assert.equal(worker.state, 'uncertain');
  assert.equal(worker.pendingTask.text, 'SYNTHETIC_UNCERTAIN_TASK');
  assert.equal(worker.activeTurnId, null);
});

test('native status changes stay live but defer disk updates during backup', async (t) => {
  let busy = false;
  const f = fixture(t, { isMaintenance: () => busy }),
    g = await f.manager.create(f.body),
    file = path.join(f.runtime, 'supervisors.json'),
    before = fs.readFileSync(file);
  busy = true;
  f.manager.observe({
    method: 'turn/completed',
    params: {
      threadId: g.workers[0].threadId,
      turn: { id: g.workers[0].turnId, status: 'completed' }
    }
  });
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(f.manager.group('main_thread').workers[0].state, 'idle');
  busy = false;
  f.manager.flush();
  assert.notDeepEqual(fs.readFileSync(file), before);
  assert.equal(new BridgeSupervisor(f.options).group('main_thread').workers[0].state, 'idle');
});

test('followup content survives uncertain delivery encrypted and a fast next turn stays complete', async (t) => {
  const f = fixture(t),
    g = await f.manager.create(f.body),
    w = g.workers[0];
  f.service.send = async () => {
    const stored = fs.readFileSync(path.join(f.runtime, 'supervisors.json'));
    assert.equal(stored.includes(Buffer.from('Retained followup')), false);
    assert.equal(
      f.manager.group(g.parentThreadId).workers[0].pendingTask.text,
      'Retained followup'
    );
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: w.threadId, turn: { id: 'next_turn' } }
    });
    f.manager.observe({
      method: 'turn/completed',
      params: { threadId: w.threadId, turn: { id: 'next_turn', status: 'completed' } }
    });
    return { queuedId: 'next_queue' };
  };
  await f.manager.prompt(g.parentThreadId, {
    threadId: w.threadId,
    text: 'Retained followup',
    requestId: 'request_1234567890'
  });
  assert.equal(f.manager.group(g.parentThreadId).workers[0].state, 'idle');
  assert.equal(f.manager.group(g.parentThreadId).workers[0].pendingTask, undefined);
  f.service.send = async () => {
    throw Error('ack lost');
  };
  await assert.rejects(
    f.manager.prompt(g.parentThreadId, {
      threadId: w.threadId,
      text: 'Retained followup',
      requestId: 'request_1234567891'
    })
  );
  const restarted = new BridgeSupervisor(f.options).group(g.parentThreadId).workers[0];
  assert.equal(restarted.state, 'uncertain');
  assert.equal(restarted.pendingTask.text, 'Retained followup');
});

test('supervisor approval waits reach the parent without leaking request bodies or closing pending work', async (t) => {
  const f = fixture(t),
    g = await f.manager.create(f.body),
    w = g.workers[0];
  let requests = [{ id: 'approval', params: { reason: 'PRIVATE_REVIEW_SENTINEL' } }];
  f.service.approvalViews = () => requests;
  f.manager.observe({ method: 'bridge/approval', params: { threadId: w.threadId } });
  assert.equal((await f.manager.list(g.parentThreadId)).data[0].workers[0].waitingForInput, true);
  assert.equal(JSON.stringify(f.events).includes('PRIVATE_REVIEW_SENTINEL'), false);
  for (const worker of f.manager.group(g.parentThreadId).workers) worker.state = 'idle';
  await assert.rejects(f.manager.close(g.parentThreadId), /Finish or explicitly stop/);
  requests = [];
  f.manager.observe({ method: 'bridge/requestResolved', params: { threadId: w.threadId } });
  assert.equal((await f.manager.list(g.parentThreadId)).data[0].workers[0].waitingForInput, false);
  assert.equal((await f.manager.close(g.parentThreadId)).closed, true);
});

test('supervisor streams actual visible child output without reasoning or private callbacks', async (t) => {
  const f = fixture(t),
    g = await f.manager.create(f.body),
    child = g.workers[0].threadId;
  const before = f.events.length;
  f.manager.observe({
    method: 'item/started',
    params: {
      threadId: child,
      turnId: 'turn',
      privateRequest: 'PRIVATE',
      item: {
        id: 'public_reply',
        type: 'agentMessage',
        text: 'Synthetic visible result',
        reasoning: 'HIDDEN'
      }
    }
  });
  f.manager.observe({
    method: 'item/started',
    params: { threadId: child, item: { id: 'private', type: 'reasoning', text: 'HIDDEN' } }
  });
  f.manager.observe({
    method: 'item/commandExecution/requestApproval',
    params: { threadId: child, private: 'PRIVATE' }
  });
  const output = f.events.slice(before);
  assert.equal(output.length, 1);
  assert.equal(output[0].params.output.params.item.text, 'Synthetic visible result');
  assert.equal(output[0].params.childThreadId, child);
  assert.doesNotMatch(JSON.stringify(output), /HIDDEN|PRIVATE/);
});

test('supervisor rejects unlabelled deltas and completions for rejected or unknown child identities', async (t) => {
  const f = fixture(t),
    g = await f.manager.create(f.body),
    child = g.workers[0].threadId,
    other = g.workers[1].threadId;
  const before = f.events.length;
  f.manager.observe({
    method: 'item/started',
    params: {
      threadId: child,
      turnId: 'turn',
      item: { id: 'private', type: 'agentMessage', phase: 'analysis', text: 'PRIVATE_REASONING' }
    }
  });
  for (const threadId of [child, other])
    f.manager.observe({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId: 'turn', itemId: 'private', delta: 'PRIVATE_REASONING' }
    });
  f.manager.observe({
    method: 'item/agentMessage/delta',
    params: { threadId: child, turnId: 'turn', itemId: 'unknown', delta: 'PRIVATE_UNKNOWN' }
  });
  f.manager.observe({
    method: 'item/completed',
    params: {
      threadId: child,
      turnId: 'turn',
      item: { id: 'private', type: 'agentMessage', text: 'PRIVATE_REASONING' }
    }
  });
  f.manager.observe({
    method: 'item/tool/requestUserInput',
    params: { threadId: child, private: 'PRIVATE_CALLBACK' }
  });
  assert.deepEqual(f.events.slice(before), []);
  f.manager.childVisibility.snapshot(child, [
    { turnId: 'turn', item: { id: 'public', type: 'agentMessage', text: 'Visible prefix' } }
  ]);
  f.manager.observe({
    method: 'item/agentMessage/delta',
    params: { threadId: child, turnId: 'turn', itemId: 'public', delta: ' visible suffix' }
  });
  assert.equal(f.events.slice(before).length, 1);
  assert.equal(f.events.at(-1).params.output.params.delta, ' visible suffix');
  assert.doesNotMatch(JSON.stringify(f.events.slice(before)), /PRIVATE/);
});

test('native embeds and supervisor share passive visibility recovery without appending one delta twice', async (t) => {
  const { EventEmitter } = await import('node:events'),
    { BridgeService } = await import('../src/service.mjs');
  const f = fixture(t),
    g = await f.manager.create(f.body),
    child = g.workers[0].threadId,
    rpc = new EventEmitter();
  rpc.epoch = 1;
  rpc.request = async (method, params) =>
    method === 'thread/read'
      ? { thread: { id: params.threadId } }
      : {
          data: [
            { turnId: 'turn', item: { id: 'reply', type: 'agentMessage', text: 'Recovered' } }
          ],
          nextCursor: null
        };
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => service.dispose());
  f.manager.service = () => service;
  service.publicItem('native_parent', {
    id: 'native_tool',
    type: 'collabAgentToolCall',
    receiverThreadIds: [child]
  });
  const native = [];
  service.on('event', (event) => {
    f.manager.observe(event);
    if (event.method === 'bridge/agentOutput') native.push(event);
  });
  rpc.emit('notification', {
    method: 'item/started',
    params: {
      threadId: child,
      turnId: 'turn',
      item: { id: 'reply', type: 'agentMessage', text: 'Prefix' }
    }
  });
  rpc.emit('notification', {
    method: 'item/agentMessage/delta',
    params: { threadId: child, turnId: 'turn', itemId: 'reply', delta: ' once' }
  });
  assert.equal(service.childVisibility.current(child)[0].item.text, 'Prefix once');
  assert.equal(native.at(-1).params.output.params.delta, ' once');
  assert.equal(f.events.at(-1).params.output.params.delta, ' once');
  rpc.emit('routeChanged', child);
  const count = f.events.length;
  rpc.emit('notification', {
    method: 'item/agentMessage/delta',
    params: { threadId: child, turnId: 'turn', itemId: 'reply', delta: 'PRIVATE_BEFORE_SNAPSHOT' }
  });
  assert.equal(f.events.length, count);
  await service.transcript(child);
  rpc.emit('notification', {
    method: 'item/agentMessage/delta',
    params: { threadId: child, turnId: 'turn', itemId: 'reply', delta: ' safely' }
  });
  assert.equal(service.childVisibility.current(child)[0].item.text, 'Recovered safely');
  assert.doesNotMatch(JSON.stringify([...native, ...f.events]), /PRIVATE/);
});

test('restart passively reconciles a missed child completion even when metadata is notLoaded', async (t) => {
  const f = fixture(t),
    created = await f.manager.create(f.body),
    restarted = new BridgeSupervisor(f.options);
  f.calls.length = 0;
  assert.equal(restarted.groups[0].workers[0].statusKnown, false);
  f.service.rpc.request = async (method, body) => {
    f.calls.push({ method, body });
    return method === 'thread/read'
      ? { thread: { id: body.threadId, status: { type: 'notLoaded' } } }
      : {
          data: [
            {
              id: created.workers.find((w) => w.threadId === body.threadId).turnId,
              status: 'completed'
            }
          ]
        };
  };
  const result = await restarted.list(f.body.parentThreadId);
  assert.deepEqual(
    result.data[0].workers.map((w) => [w.state, w.statusKnown]),
    [
      ['idle', true],
      ['idle', true]
    ]
  );
  assert.deepEqual(
    new Set(f.calls.map((c) => c.method)),
    new Set(['thread/read', 'thread/turns/list'])
  );
  assert.ok(
    f.calls.filter((c) => c.method === 'thread/read').every((c) => c.body.includeTurns === false)
  );
  assert.equal(result.data[0].workers[0].threadId, created.workers[0].threadId);
});

test('unavailable status is labelled unknown and passive evidence distinguishes active, observed and failed', async (t) => {
  const f = fixture(t),
    created = await f.manager.create(f.body),
    worker = f.manager.groups[0].workers[0];
  f.service.rpc.request = async () => {
    throw Error('Synthetic owner unavailable');
  };
  await f.manager.list(f.body.parentThreadId);
  assert.equal(worker.state, 'running');
  assert.equal(worker.statusKnown, false);
  let metadata = 'active',
    status = 'inProgress';
  f.service.rpc.request = async (method, body) =>
    method === 'thread/read'
      ? { thread: { id: body.threadId, status: { type: metadata } } }
      : {
          data: [{ id: created.workers.find((w) => w.threadId === body.threadId).turnId, status }]
        };
  await f.manager.list();
  assert.equal(worker.statusKnown, true);
  assert.equal(worker.statusObserved, false);
  metadata = 'notLoaded';
  await f.manager.list();
  assert.equal(worker.state, 'running');
  assert.equal(worker.statusObserved, true);
  assert.equal(worker.statusKnown, false);
  status = 'failed';
  await f.manager.list();
  assert.equal(worker.state, 'failed');
  assert.equal(worker.statusKnown, true);
  metadata = 'idle';
  await f.manager.list();
  assert.equal(worker.state, 'failed');
});

test('passive reconciliation preserves uncertain deliveries and queued intent without replay or dismissal', async (t) => {
  const f = fixture(t);
  await f.manager.create(f.body);
  const workers = f.manager.groups[0].workers;
  workers[0].state = 'uncertain';
  workers[1].state = 'queued';
  f.manager.save();
  const restarted = new BridgeSupervisor(f.options);
  f.calls.length = 0;
  f.service.rpc.request = async (method, body) => {
    f.calls.push({ method, body });
    return method === 'thread/read'
      ? { thread: { id: body.threadId, status: { type: 'idle' } } }
      : { data: [{ id: 'synthetic_completed_turn', status: 'completed' }] };
  };
  await restarted.list();
  assert.deepEqual(
    restarted.groups[0].workers.map((w) => [w.state, w.statusKnown]),
    [
      ['uncertain', false],
      ['queued', false]
    ]
  );
  assert.ok(f.calls.every((c) => ['thread/read', 'thread/turns/list'].includes(c.method)));
});

test('a delayed passive snapshot cannot overwrite a newer child turn notification', async (t) => {
  const f = fixture(t);
  await f.manager.create(f.body);
  const worker = f.manager.groups[0].workers[0];
  let release, entered;
  const waiting = new Promise((resolve) => (entered = resolve));
  f.service.rpc.request = async (method, body) => {
    if (method === 'thread/read')
      return { thread: { id: body.threadId, status: { type: 'notLoaded' } } };
    if (body.threadId === worker.threadId) {
      entered();
      return new Promise((resolve) => (release = resolve));
    }
    return { data: [] };
  };
  const loading = f.manager.list();
  await waiting;
  f.manager.observe({
    method: 'turn/started',
    params: { threadId: worker.threadId, turn: { id: 'synthetic_new_turn' } }
  });
  release({ data: [{ id: 'synthetic_old_turn', status: 'completed' }] });
  await loading;
  assert.equal(worker.state, 'running');
  assert.equal(worker.turnId, 'synthetic_new_turn');
  assert.equal(worker.statusKnown, true);
});

test('child owner loss invalidates running confirmation and public item identities without replaying work', async (t) => {
  const f = fixture(t);
  await f.manager.create(f.body);
  const workers = f.manager.groups[0].workers,
    worker = workers[0];
  f.manager.observe({
    method: 'turn/started',
    params: { threadId: worker.threadId, turn: { id: worker.turnId } }
  });
  f.manager.observe({
    method: 'item/started',
    params: {
      threadId: worker.threadId,
      turnId: worker.turnId,
      item: {
        id: 'synthetic_reply',
        type: 'agentMessage',
        phase: 'final_answer',
        text: 'Synthetic visible output'
      }
    }
  });
  const priorCalls = f.calls.length,
    turnId = worker.turnId;
  f.manager.observe({
    method: 'bridge/ownerChanged',
    params: { threadId: worker.threadId, connected: false }
  });
  assert.equal(worker.state, 'running');
  assert.equal(worker.turnId, turnId);
  assert.equal(worker.statusKnown, false);
  const outputs = f.events.filter((event) => event.method === 'bridge/supervisorActivity').length;
  f.manager.observe({
    method: 'item/agentMessage/delta',
    params: {
      threadId: worker.threadId,
      turnId,
      itemId: 'synthetic_reply',
      delta: 'Unknown after owner change'
    }
  });
  assert.equal(
    f.events.filter((event) => event.method === 'bridge/supervisorActivity').length,
    outputs
  );
  assert.equal(f.calls.length, priorCalls);
  for (const child of workers)
    f.manager.observe({
      method: 'turn/started',
      params: { threadId: child.threadId, turn: { id: child.turnId } }
    });
  f.manager.observe({ method: 'bridge/disconnected', params: {} });
  assert.ok(workers.every((child) => child.statusKnown === false));
  assert.ok(workers.every((child) => child.state === 'running'));
  f.service.rpc.request = async () => {
    throw Error('Synthetic owner unavailable');
  };
  await f.manager.list();
  assert.ok(workers.every((child) => child.statusKnown === false));
});

test('only local operator policy can waive memory admission; browser claims cannot',async t=>{
 const denied=fixture(t,{freeMemory:()=>1,allowLowMemory:false});
 await assert.rejects(denied.manager.create({...denied.body,allowLowMemory:true}),error=>error.code==='supervisor_memory_low');assert.equal(denied.calls.length,0);
 const allowed=fixture(t,{freeMemory:()=>1,allowLowMemory:true});
 assert.equal(allowed.manager.memory(2).sufficient,false);assert.equal(allowed.manager.memory(2).lowMemoryAllowed,true);
 const team=await allowed.manager.create(allowed.body);assert.equal(team.workers.length,2);
 await assert.rejects(allowed.manager.create(allowed.body),/already exists/);
});
