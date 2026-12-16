import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { BridgeService } from '../src/service.mjs';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { DeliveryOwners } from '../src/delivery-owners.mjs';

const settle = () => new Promise(setImmediate);
const thread = 'queue-owner-thread',
  requestId = 'synthetic_request_001';
function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-owner-'));
  const file = path.join(dir, 'receipts.jsonl'),
    cipher = new StorageCipher(randomBytes(32));
  const starts = [],
    events = [];
  let user = 'first',
    service,
    hold;
  const open = () => {
    service?.dispose();
    const journal = new Journal(file, { cipher, autoCompact: false });
    const rpc = Object.assign(new EventEmitter(), { epoch: 1 });
    const owners = new DeliveryOwners();
    rpc.invalidate = () => owners.invalidate(rpc);
    rpc.beginDelivery = (id, options) =>
      owners.begin(
        rpc,
        async () => {
          if (hold) {
            hold.entered.resolve();
            await hold.release.promise;
          }
          return {
            requiresOpenaiAuth: true,
            account: { type: 'chatgpt' },
            userId: user,
            workspaceRouting: { chatgptAccountId: 'workspace' }
          };
        },
        () => true,
        options
      );
    rpc.request = async (method, params) => {
      switch (method) {
        case 'thread/loaded/list':
          return { data: [thread] };
        case 'thread/turns/list':
          return { data: [{ id: 'done', status: 'completed' }] };
        case 'thread/queue/list':
          return { data: [{ id: 'row', clientUserMessageId: requestId }] };
        case 'thread/queue/add':
          return { queuedSubmission: { id: 'row' } };
        case 'thread/queue/start':
          starts.push({ user, id: params.queuedSubmissionId });
          return {};
        default:
          throw Error('Unexpected ' + method);
      }
    };
    service = new BridgeService(rpc, { workspaces: [] }, { journal });
    service.attach = async () => {};
    service.activeTurn = async () => null;
    service.on('event', (e) => events.push(e));
    return { journal, service };
  };
  t.after(() => {
    service?.dispose();
    fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  });
  return {
    open,
    starts,
    events,
    file,
    change: (value) => {
      user = value;
    },
    block: () => (hold = { entered: Promise.withResolvers(), release: Promise.withResolvers() })
  };
}

async function submit(f) {
  const { journal, service } = f.open();
  const input = { text: 'fixture', mode: 'queue', requestId };
  const result = await journal.run(requestId, 'send:' + thread, input, () =>
    service.send(thread, input)
  );
  await settle();
  assert.deepEqual(result, { threadId: thread, status: 'queued', queuedId: 'row' });
  return { journal, service };
}

for (const immediate of [false, true])
  test(
    'a recovered ' +
      (immediate ? 'native fallback' : 'idle queue') +
      ' cannot activate under another account',
    async (t) => {
      const f = fixture(t);
      const original = await submit(f);
      await original.journal.compact();
      f.change('other');
      const { journal, service } = f.open();
      if (immediate) service.nativeFallbackIds.add(requestId);
      await service.recoverQueues(journal.entries.values());
      await settle();
      t.mock.timers.tick(60000);
      await settle();
      assert.deepEqual(f.starts, []);
      assert.ok(f.events.some((e) => e.method === 'bridge/queueDeferred'));
      const receipt = journal.entries.get(requestId);
      assert.match(receipt.ownerDigest, /^[a-f0-9]{64}$/);
      assert.equal(fs.readFileSync(f.file).includes(Buffer.from(receipt.ownerDigest)), false);
      assert.equal(JSON.stringify(receipt.result).includes(receipt.ownerDigest), false);
      f.change('first');
      service.advanceQueue(thread);
      await settle();
      t.mock.timers.tick(60000);
      await settle();
      assert.deepEqual(f.starts, [{ user: 'first', id: 'row' }]);
    }
  );

test(
  'Stop during an account recheck prevents automatic activation',
  { timeout: 3000 },
  async (t) => {
    const f = fixture(t);
    const { service } = await submit(f);
    const hold = f.block();
    t.mock.timers.tick(60000);
    await settle();
    assert.deepEqual(f.starts, []);
    await hold.entered.promise;
    service.pauseQueue(thread);
    hold.release.resolve();
    await settle();
    assert.deepEqual(f.starts, []);
  }
);

for (const action of ['start', 'steer', 'edit', 'delete', 'reorder']) {
  test('a different account cannot ' + action + ' the original queued submission', async (t) => {
    const f = fixture(t);
    const { service } = await submit(f);
    f.change('other');
    let dispatched = false;
    const before = service.rpc.request;
    service.rpc.request = async (method, params) => {
      if (method !== 'thread/queue/list') dispatched = true;
      return before(method, params);
    };
    await assert.rejects(
      service.changeQueued(thread, {
        action,
        queuedId: 'row',
        expectedTurnId: 'active',
        text: 'new text',
        expectedText: 'fixture',
        position: 1,
        expectedOrder: ['row'],
        ownerDigest: 'client-supplied'
      }),
      { code: 'account_changed' }
    );
    assert.equal(dispatched, false);
  });
}

test('Steer followed by an account switch never deletes from the new account or auto-starts the same row after recovery', async (t) => {
  const f = fixture(t);
  const { journal, service } = await submit(f);
  const before = service.rpc.request;
  const mutations = [];
  service.rpc.request = async (method, params) => {
    if (method === 'turn/steer') {
      mutations.push(method);
      f.change('other');
      service.rpc.invalidate();
      return { turnId: 'active' };
    }
    if (method === 'thread/queue/delete') mutations.push(method);
    return before(method, params);
  };
  const id = 'synthetic_steer_request_002';
  const input = { action: 'steer', queuedId: 'row', expectedTurnId: 'active' };
  const attempt = () =>
    journal.run(id, 'queue:' + thread, input, () => service.changeQueued(thread, input));
  await assert.rejects(attempt(), { code: 'delivery_unknown' });
  assert.equal(journal.entries.get(id).state, 'uncertain');
  await assert.rejects(attempt(), { code: 'delivery_unknown' });
  assert.deepEqual(mutations, ['turn/steer']);
  f.change('first');
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual(f.starts, []);
  await journal.compact();
  const next = f.open();
  await next.service.recoverQueues(next.journal.entries.values());
  await settle();
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual(f.starts, []);
});

test('a crashed manual delivery holds only its matching row and chat after restart', async (t) => {
  const f = fixture(t);
  const { journal } = await submit(f);
  const gate = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const id = 'manual_queue_pending_004';
  const delivery = journal.run(
    id,
    'queue:' + thread,
    { action: 'start', queuedId: 'row' },
    async () => {
      entered.resolve();
      await gate.promise;
      return { status: 'start' };
    }
  );
  await entered.promise;
  try {
    const next = f.open();
    assert.equal(next.journal.entries.get(id).state, 'pending');
    await next.service.recoverQueues(next.journal.entries.values());
    await settle();
    t.mock.timers.tick(60000);
    await settle();
    assert.deepEqual(f.starts, []);
    const rows = [];
    next.service.rpc.request = async (method, params) =>
      rows.push([method, params.threadId, params.queuedSubmissionId]);
    await next.service.queues.startHead('another', 'row', () => true);
    await next.service.queues.startHead(thread, 'other', () => true);
    assert.deepEqual(rows, [
      ['thread/queue/start', 'another', 'row'],
      ['thread/queue/start', thread, 'other']
    ]);
  } finally {
    gate.resolve();
    await delivery;
  }
});

test('a definite refusal before dispatch leaves the queued message eligible under its original owner', async (t) => {
  const f = fixture(t);
  const { service, journal } = await submit(f);
  f.change('other');
  const id = 'refused_queue_request_005';
  const body = { action: 'start', queuedId: 'row' };
  await assert.rejects(
    journal.run(id, 'queue:' + thread, body, () => service.changeQueued(thread, body)),
    { code: 'queue_action_rejected' }
  );
  assert.equal(journal.entries.get(id).state, 'rejected');
  assert.equal(journal.entries.get(id).queueRowHash, undefined);
  f.change('first');
  const next = f.open();
  await next.service.recoverQueues(next.journal.entries.values());
  await settle();
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual(f.starts, [{ user: 'first', id: 'row' }]);
});
