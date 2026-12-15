import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { BridgeService } from '../src/service.mjs';

function fixture(t, status = 'active') {
  const rpc = new EventEmitter();
  rpc.epoch = 1;
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => service.dispose());
  const goal = {
    threadId: 'chat',
    createdAt: 1,
    updatedAt: 2,
    status,
    objective: 'Original',
    tokenBudget: 500
  };
  const expectedRevision = createHash('sha256')
    .update(JSON.stringify(['chat', 1, 'Original', 500, status]))
    .digest('hex');
  const calls = [];
  service.attach = async () => {};
  service.activeTurn = async () => null;
  rpc.request = async (method, params) => {
    if (method === 'thread/goal/get') return { goal: { ...goal } };
    calls.push({ method, params });
    if (method === 'thread/goal/set') {
      Object.assign(goal, params);
      return { goal: { ...goal } };
    }
    if (method === 'thread/goal/clear') return { cleared: true };
    if (method === 'turn/start') return { turn: { id: 'continued' } };
    return {};
  };
  return { service, goal, calls, rpc, expectedRevision };
}

for (const action of ['edit', 'pause', 'delete', 'resume']) {
  test(
    action + ' refuses a replacement goal with the same objective and different creation time',
    async (t) => {
      const { service, goal, calls, expectedRevision } = fixture(
        t,
        action === 'resume' ? 'paused' : 'active'
      );
      goal.createdAt++;
      const body = { action, expectedRevision, objective: 'Replacement' };
      const result =
        action === 'resume' ? service.resumeGoal('chat', body) : service.goal('chat', body);
      await assert.rejects(result, { status: 409, code: 'goal_revision_conflict' });
      assert.deepEqual(calls, []);
    }
  );
}

test('only one concurrent browser can change an observed goal, despite intervening usage increments', async (t) => {
  const { service, goal, calls, expectedRevision } = fixture(t);
  goal.tokensUsed = 41;
  goal.updatedAt++;
  const settled = await Promise.allSettled(
    ['First', 'Second'].map((objective) =>
      service.goal('chat', { action: 'edit', objective, expectedRevision })
    )
  );
  assert.equal(settled.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(settled.find((x) => x.status === 'rejected').reason.code, 'goal_revision_conflict');
  assert.equal(calls.length, 1);
});

test('pause never interrupts a replacement turn that started during the native update', async (t) => {
  const { service, calls, expectedRevision } = fixture(t);
  service.activeTurn = async () => ({ id: calls.length ? 'later' : 'original' });
  await service.goal('chat', { action: 'pause', expectedRevision });
  assert.deepEqual(
    calls.map((x) => x.method),
    ['thread/goal/set']
  );
});

test('an owner change during a goal read forbids the subsequent mutation', async (t) => {
  const { service, rpc, calls, expectedRevision } = fixture(t, 'paused');
  const request = rpc.request;
  rpc.request = async (method, params) => {
    const response = await request(method, params);
    if (method === 'thread/goal/get') rpc.epoch++;
    return response;
  };
  await assert.rejects(service.resumeGoal('chat', { expectedRevision }), { status: 409 });
  assert.deepEqual(calls, []);
});

test('a confirmed pause interrupts exactly the observed turn and a confirmed resume starts once', async (t) => {
  const active = fixture(t);
  active.service.activeTurn = async () => ({ id: 'target' });
  await active.service.goal('chat', { action: 'pause', expectedRevision: active.expectedRevision });
  assert.deepEqual(
    active.calls.map((c) => c.method),
    ['thread/goal/set', 'turn/interrupt']
  );
  assert.equal(active.calls[1].params.turnId, 'target');
  const paused = fixture(t, 'paused');
  const result = await paused.service.resumeGoal('chat', {
    expectedRevision: paused.expectedRevision
  });
  assert.deepEqual(result, { threadId: 'chat', turnId: 'continued', status: 'goal_resumed' });
  assert.deepEqual(
    paused.calls.map((c) => c.method),
    ['thread/goal/set', 'turn/start']
  );
});

test('no change without the observed revision and no success on a refused clear', async (t) => {
  const { service, calls, rpc, expectedRevision } = fixture(t);
  await assert.rejects(service.goal('chat', { action: 'delete' }), {
    code: 'goal_revision_conflict'
  });
  assert.equal(calls.length, 0);
  const request = rpc.request;
  rpc.request = async (method, params) =>
    method === 'thread/goal/clear' ? { cleared: false } : request(method, params);
  await assert.rejects(service.goal('chat', { action: 'delete', expectedRevision }), {
    code: 'delivery_unknown'
  });
});

test('a replaced goal after native activation cannot start a response', async (t) => {
  const { service, goal, calls, expectedRevision } = fixture(t, 'paused');
  service.activeTurn = async () => {
    goal.createdAt++;
    return null;
  };
  await assert.rejects(service.resumeGoal('chat', { expectedRevision }), {
    code: 'delivery_unknown'
  });
  assert.deepEqual(
    calls.map((c) => c.method),
    ['thread/goal/set']
  );
});

for (const failure of ['thread/goal/set', 'activeTurn', 'turn/start']) {
  test('resume reports uncertain delivery on lost ' + failure + ' after dispatch', async (t) => {
    const { service, rpc, calls, expectedRevision } = fixture(t, 'paused');
    const request = rpc.request;
    rpc.request = async (method, params) => {
      const result = await request(method, params);
      if (method === failure) throw Error('Synthetic transport failure');
      return result;
    };
    if (failure === 'activeTurn')
      service.activeTurn = async () => {
        throw Error('Synthetic read failure');
      };
    await assert.rejects(service.resumeGoal('chat', { expectedRevision }), {
      status: 503,
      code: 'delivery_unknown'
    });
    assert.deepEqual(
      calls.map((c) => c.method),
      failure === 'turn/start' ? ['thread/goal/set', 'turn/start'] : ['thread/goal/set']
    );
  });
}
