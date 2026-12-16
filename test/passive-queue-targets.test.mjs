import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RoutedRpc } from '../src/owner-hub.mjs';
import { BridgeService } from '../src/service.mjs';

function fixture(t, metadata) {
  const calls = [];
  const fallback = Object.assign(new EventEmitter(), { ready: true, epoch: 1 });
  const hub = Object.assign(new EventEmitter(), {
    routes: new Map(),
    owners: new Map(),
    pendingRequests: () => []
  });
  fallback.request = async (method, params) => {
    calls.push(method);
    if (method === 'account/read')
      return {
        requiresOpenaiAuth: true,
        account: { type: 'chatgpt' },
        userId: 'fixture',
        workspaceRouting: { chatgptAccountId: 'fixture' }
      };
    if (method === 'thread/read')
      return { thread: { id: params.threadId, status: { type: 'idle' }, ...metadata } };
    if (method === 'thread/loaded/list') return { data: ['target'] };
    if (method === 'thread/queue/list')
      return {
        data: [
          { id: 'one', clientUserMessageId: 'original', input: [{ type: 'text', text: 'Waiting' }] }
        ]
      };
    if (method === 'thread/queue/add') return { queuedSubmission: { id: 'two' } };
    if (method === 'thread/resume') return { thread: { id: 'target' } };
    if (method === 'thread/goal/get') return { goal: null };
    if (method === 'thread/turns/list' || method === 'thread/items/list') return { data: [] };
    throw Error('Unexpected ' + method);
  };
  const rpc = new RoutedRpc(fallback, hub);
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => {
    service.dispose();
    rpc.dispose();
  });
  return { service, rpc, calls, fallback };
}

for (const [kind, metadata] of Object.entries({
  archived: { archived: true },
  temporary: { ephemeral: true },
  child: { source: { subAgent: { thread_spawn: {} } } },
  mismatch: { id: 'other' }
})) {
  test(kind + ' cannot acquire a writer or accept scheduled Queue', async (t) => {
    const { service, rpc, calls } = fixture(t, metadata);
    const guard = await rpc.beginDelivery('target', { durable: true });
    const expectedOwner = await guard((value) => value);
    await assert.rejects(
      service.send(
        'target',
        { text: 'synthetic', mode: 'queue', requestId: 'original' },
        { expectedOwner }
      ),
      { code: 'queue_target_unavailable' }
    );
    await assert.rejects(service.changeQueued('target', { action: 'start', queuedId: 'one' }), {
      code: 'queue_target_unavailable'
    });
    assert.deepEqual(
      calls.filter((method) => !['thread/read', 'account/read'].includes(method)),
      []
    );
  });
}

test('archived history and queue stay readable without acquiring the writer', async (t) => {
  const { service, calls } = fixture(t, { archived: true });
  const view = await service.read('target');
  assert.equal(view.controlled, false);
  assert.equal(view.queue.data[0].input[0].text, 'Waiting');
  assert.equal(view.queue.data[0].controls, undefined);
  assert.ok(!calls.includes('thread/resume'));
});

test('opening an unloaded chat is passive and explicit Queue still submits once', async (t) => {
  const { service, calls } = fixture(t, { status: { type: 'notLoaded' } });
  const view = await service.read('target');
  assert.equal(view.controlled, false);
  assert.ok(!calls.includes('thread/resume'));
  const result = await service.send('target', {
    text: 'synthetic',
    mode: 'queue',
    requestId: 'original'
  });
  assert.equal(result.queuedId, 'two');
  assert.equal(calls.filter((method) => method === 'thread/queue/add').length, 1);
});

test('a chat archived while native attachment is pending cannot receive the submission', async (t) => {
  const metadata = { archived: false };
  const { service, calls, fallback } = fixture(t, metadata);
  const request = fallback.request;
  fallback.request = async (method, params) => {
    if (method === 'thread/resume') metadata.archived = true;
    return request(method, params);
  };
  await assert.rejects(
    service.send('target', { text: 'synthetic', mode: 'queue', requestId: 'original' }),
    { code: 'queue_target_unavailable' }
  );
  assert.ok(!calls.includes('thread/queue/add'));
});

test('a failed native message stays in its original queue after the chat is archived', async (t) => {
  const { service, rpc, calls } = fixture(t, { archived: true });
  const row = { id: 'failed', text: 'Keep this', pausedReason: 'Native queue failed' };
  const guard = await rpc.beginDelivery('target', { durable: true });
  const owner = await guard((value) => value);
  service.editorQueue = {
    failed: async () => [row],
    failedOwner: async () => owner,
    stillFailed: (id, value) => id === 'target' && value.id === row.id
  };
  await assert.rejects(service.fallbackNative('target', row), { code: 'queue_target_unavailable' });
  assert.ok(!calls.includes('thread/resume'));
  assert.ok(!calls.includes('thread/queue/add'));
  assert.deepEqual(await service.editorQueue.failed(), [row]);
});

test('restart recovery cannot resume an archived chat or drain its saved queue', async (t) => {
  const { service, calls } = fixture(t, { archived: true });
  await service.recoverQueues([
    {
      state: 'complete',
      operation: 'send:target',
      result: { threadId: 'target', queuedId: 'one', status: 'queued' }
    }
  ]);
  assert.ok(calls.includes('thread/queue/list'));
  assert.ok(calls.includes('thread/read'));
  assert.ok(!calls.includes('thread/resume'));
  assert.ok(!calls.includes('thread/queue/start'));
});
