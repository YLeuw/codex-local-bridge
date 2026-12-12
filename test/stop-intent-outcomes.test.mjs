import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BridgeService } from '../src/service.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const stage of ['attach', 'goal/get', 'goal/set']) {
  test(`Stop intent blocks automatic queue activation while ${stage} waits`, async (t) => {
    const entered = deferred(),
      released = deferred();
    const starts = [],
      interrupts = [];
    const rpc = new EventEmitter();
    rpc.epoch = 1;
    const hold = async () => {
      entered.resolve();
      await released.promise;
    };
    rpc.request = async (method, params) => {
      if (method === 'thread/goal/get') {
        if (stage === 'goal/get') await hold();
        return { goal: stage === 'goal/set' ? { status: 'active' } : null };
      }
      if (method === 'thread/goal/set') {
        await hold();
        return {};
      }
      if (method === 'thread/queue/list')
        return { data: [{ id: 'existing', clientUserMessageId: 'original' }] };
      if (method === 'thread/queue/start') {
        starts.push(params);
        return {};
      }
      if (method === 'turn/interrupt') {
        interrupts.push(params);
        return {};
      }
      throw new Error(`Unexpected request ${method}`);
    };
    const service = new BridgeService(rpc, { workspaces: [] });
    t.after(() => service.dispose());
    service.attach = stage === 'attach' ? hold : async () => {};
    service.active.set('thread', { id: 'target' });
    let finishing = false;
    service.activeTurn = async () => (finishing ? { id: 'target' } : null);
    service.nativeFallbackIds.add('original');
    service.waitingQueues.add('thread');
    const stop = service.stop('thread', 'target');
    await entered.promise;
    service.advanceQueue('thread');
    await new Promise(setImmediate);
    const startsBeforeStopReadCompleted = starts.length;
    finishing = true;
    released.resolve();
    await stop;
    assert.equal(
      startsBeforeStopReadCompleted,
      0,
      'Stop already requested: an automatic follow-up must not start during preparation'
    );
    assert.deepEqual(interrupts, [{ threadId: 'thread', turnId: 'target' }]);
  });
}

test('Stop refuses to interrupt a replacement turn discovered after goal pause', async (t) => {
  const interrupts = [];
  const rpc = new EventEmitter();
  rpc.epoch = 1;
  rpc.request = async (method, params) => {
    if (method === 'thread/goal/get') return { goal: { status: 'active' } };
    if (method === 'thread/goal/set') return {};
    if (method === 'turn/interrupt') {
      interrupts.push(params);
      return {};
    }
    throw new Error(`Unexpected request ${method}`);
  };
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => service.dispose());
  service.attach = async () => {};
  service.active.set('thread', { id: 'original' });
  service.activeTurn = async () => ({ id: 'replacement' });
  await assert.rejects(
    service.stop('thread', 'original'),
    (error) => error.code === 'turn_changed'
  );
  assert.deepEqual(interrupts, []);
});
