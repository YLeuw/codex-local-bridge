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
import { NativeQueueFallback } from '../src/native-queue-fallback.mjs';
import { createHash } from 'node:crypto';
import { DeliveryOwners } from '../src/delivery-owners.mjs';
import { EditorQueue } from '../src/editor-queue.mjs';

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

for (const scenario of [
  'cold failure',
  'cold waiting',
  'live same',
  'live switched',
  'edited',
  'interrupted',
  'removed then failed',
  'unrouted',
  'switch during attach',
  'remove during attach'
]) {
  test('native failure ownership: ' + scenario, async (t) => {
    const f = fixture(t);
    const { service, journal } = f.open();
    const file = f.file + '.native';
    const editor = new EditorQueue();
    service.editorQueue = editor;
    if (scenario === 'unrouted') service.rpc.hub = { routes: new Map() };
    const errors = [],
      adds = [];
    service.advanceQueue = () => {};
    const request = service.rpc.request;
    service.rpc.request = async (method, params) => {
      if (method === 'thread/queue/add') adds.push(params.input[0].text);
      return request(method, params);
    };
    const fallback = new NativeQueueFallback({
      editorQueue: editor,
      journal,
      service: () => service,
      onError: (_, error) => errors.push(error)
    });
    const row = { id: 'editor-input', text: 'Original' };
    const write = async (rows) => {
      fs.writeFileSync(file, JSON.stringify({ [thread]: rows }));
      await editor.load(file);
      await settle();
    };
    try {
      if (!scenario.startsWith('cold')) await write([]);
      if (scenario !== 'cold failure') await write([row]);
      if (scenario === 'removed then failed') await write([]);
      if (scenario === 'interrupted') await write([{ ...row, pausedReason: 'interrupted' }]);
      if (scenario === 'live switched' || scenario.startsWith('cold')) {
        f.change('other');
        service.rpc.invalidate();
      }
      await write([
        { ...row, text: scenario === 'edited' ? 'Changed' : row.text, pausedReason: 'failed' }
      ]);
      if (scenario === 'switch during attach')
        service.attach = async () => {
          f.change('other');
          service.rpc.invalidate();
        };
      if (scenario === 'remove during attach')
        service.attach = async () => {
          await write([]);
        };
      await fallback.changed(thread);
      if (scenario === 'live same') {
        assert.deepEqual(adds, ['Original']);
        await fallback.changed(thread);
        assert.deepEqual(adds, ['Original']);
      } else {
        assert.deepEqual(adds, []);
        if (scenario.endsWith('during attach')) {
          assert.equal([...journal.entries.values()][0].state, 'rejected');
          assert.equal(
            new Journal(f.file, { cipher: journal.cipher, autoCompact: false }).entries.size,
            1
          );
        } else {
          assert.equal(journal.entries.size, 0);
          assert.equal((await editor.failed(thread)).length, 1);
          assert.match(errors[0]?.message, /account|workspace/i);
        }
        if (scenario === 'live switched' || scenario === 'switch during attach') {
          service.attach = async () => {};
          f.change('first');
          service.rpc.invalidate();
          await fallback.changed(thread);
          assert.deepEqual(adds, ['Original']);
        }
      }
    } finally {
      editor.close();
      fs.rmSync(file, { force: true });
    }
  });
}

test('a reviewed failed row queues once with its original content and never steers', async (t) => {
  const f = fixture(t);
  const { service, journal } = f.open();
  const editor = (service.editorQueue = new EditorQueue());
  const file = f.file + '.native';
  const row = { id: 'reviewed', text: 'From the editor', pausedReason: 'failed' };
  const adds = [];
  const request = service.rpc.request;
  service.rpc.request = async (method, params) => {
    if (method === 'thread/queue/add') adds.push(params);
    return request(method, params);
  };
  service.advanceQueue = () => {};
  const fallback = new NativeQueueFallback({
    editorQueue: editor,
    journal,
    service: () => service
  });
  try {
    fs.writeFileSync(file, JSON.stringify({ [thread]: [row] }));
    await editor.load(file);
    const body = {
      action: 'recover',
      queuedId: 'editor-reviewed',
      queueRevision: (await editor.scope(thread)).revision,
      text: 'Never use this'
    };
    await assert.rejects(
      fallback.review(thread, { ...body, queueRevision: '0'.repeat(64) }),
      /changed/i
    );
    service.pausedQueues.add(thread);
    await assert.rejects(fallback.review(thread, body), /paused/i);
    service.pausedQueues.delete(thread);
    assert.deepEqual(adds, []);
    await Promise.all([fallback.review(thread, body), fallback.review(thread, body)]);
    await fallback.changed(thread);
    assert.equal(adds.length, 1);
    assert.equal(adds[0].clientUserMessageId, row.id);
    assert.equal(adds[0].input[0].text, row.text);
    assert.equal(f.starts.length, 0);
    assert.equal(journal.entries.size, 1);
  } finally {
    editor.close();
    fs.rmSync(file, { force: true });
  }
});

test('a lost acknowledgement on a reviewed native failure cannot be replayed as a refusal', async (t) => {
  const f = fixture(t);
  const { service, journal } = f.open();
  const editor = (service.editorQueue = new EditorQueue());
  const file = f.file + '.native';
  const request = service.rpc.request;
  let adds = 0;
  service.rpc.request = async (method, params) => {
    if (method === 'thread/queue/add') {
      adds++;
      throw Object.assign(Error('lost after write'), { code: 'account_changed', status: 409 });
    }
    return request(method, params);
  };
  const fallback = new NativeQueueFallback({
    editorQueue: editor,
    journal,
    service: () => service
  });
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({ [thread]: [{ id: 'lost', text: 'Once', pausedReason: 'failed' }] })
    );
    await editor.load(file);
    const body = {
      action: 'recover',
      queuedId: 'editor-lost',
      queueRevision: (await editor.scope(thread)).revision
    };
    await assert.rejects(fallback.review(thread, body), { code: 'delivery_unknown' });
    await assert.rejects(fallback.review(thread, body), { code: 'delivery_unknown' });
    assert.equal(adds, 1);
    assert.equal([...journal.entries.values()][0].state, 'uncertain');
  } finally {
    editor.close();
    fs.rmSync(file, { force: true });
  }
});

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
    // Both unrelated rows have their own authority. Neither inherits the manual hold.
    const owner = next.journal.entries.get(requestId).ownerDigest;
    next.service.queues.rememberOwner('another', 'row', owner);
    next.service.queues.rememberOwner(thread, 'other', owner);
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

for (const immediate of [false, true]) {
  test(
    'an unbound queue head cannot inherit ' +
      (immediate ? 'fallback' : 'idle') +
      ' authority from a later receipt',
    async (t) => {
      const f = fixture(t);
      await submit(f);
      const { service, journal } = f.open();
      const original = service.rpc.request;
      const older = { id: 'legacy', input: [{ type: 'text', text: 'Review me' }] };
      service.rpc.request = async (method, params) =>
        method === 'thread/queue/list'
          ? { data: [older, { id: 'row', clientUserMessageId: requestId }].slice(0, params.limit) }
          : original(method, params);
      if (immediate) service.nativeFallbackThreads.add(thread);
      await service.recoverQueues(journal.entries.values());
      await settle();
      t.mock.timers.tick(60000);
      await settle();
      assert.deepEqual(f.starts, []);
      const page = await service.queue(thread);
      assert.equal(page.data[0].needsAccountReview, true);
      assert.equal(Boolean(page.data[1].needsAccountReview), false);
      const action = {
        action: 'start',
        queuedId: older.id,
        queueRevision: page.data[0].controls.revision
      };
      older.input[0].text = 'Changed after review';
      await assert.rejects(service.changeQueued(thread, action), {
        code: 'queue_revision_conflict'
      });
      assert.deepEqual(f.starts, []);
      const current = await service.queue(thread);
      await service.changeQueued(thread, {
        ...action,
        queueRevision: current.data[0].controls.revision
      });
      assert.deepEqual(f.starts, [{ user: 'first', id: 'legacy' }]);
    }
  );
}

test('a recovered receipt without an owner cannot automatically run under the next login', async (t) => {
  const f = fixture(t);
  const { service, journal } = f.open();
  await journal.run(requestId, 'send:' + thread, { mode: 'queue' }, async () => ({
    threadId: thread,
    status: 'queued',
    queuedId: 'row'
  }));
  f.change('other');
  await service.recoverQueues(journal.entries.values());
  await settle();
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual(f.starts, []);
  assert.equal((await service.queue(thread)).data[0].needsAccountReview, true);
});

test('reviewing a queued photo cannot steer a replacement image or delete the original row', async (t) => {
  const f = fixture(t);
  const { service } = f.open();
  const input = [
    { type: 'text', text: 'Same caption' },
    { type: 'image', url: 'https://example.test/one' }
  ];
  const mutations = [];
  service.rpc.request = async (method, params) => {
    if (method === 'thread/queue/list') return { data: [{ id: 'legacy', input }] };
    mutations.push([method, params]);
    return {};
  };
  const [before] = (await service.queue(thread)).data;
  const action = {
    action: 'steer',
    queuedId: before.id,
    expectedTurnId: 'active',
    queueRevision: before.controls.revision
  };
  input[1].url = 'https://example.test/two';
  await assert.rejects(service.changeQueued(thread, action), { code: 'queue_revision_conflict' });
  assert.deepEqual(mutations, []);
  const [after] = (await service.queue(thread)).data;
  await service.changeQueued(thread, { ...action, queueRevision: after.controls.revision });
  assert.deepEqual(
    mutations.map(([method]) => method),
    ['turn/steer', 'thread/queue/delete']
  );
  assert.equal(mutations[0][1].input[1].url, 'https://example.test/two');
});

for (const state of ['changed', 'missing', 'changed-before-remove']) {
  test('native cleanup preserves the failed copy when account proof is ' + state, async (t) => {
    const f = fixture(t);
    const { service, journal } = f.open();
    const row = { id: 'native', text: 'Keep me', pausedReason: 'failed' };
    const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const id = 'native_fallback_' + hash([thread, row.id]);
    const payload = { signature: hash(row) };
    const input = { text: 'Keep me', mode: 'queue', requestId: id };
    await journal.run(id, 'native-fallback:' + thread, payload, () =>
      state === 'missing'
        ? { threadId: thread, status: 'queued', queuedId: 'row' }
        : service.send(thread, input)
    );
    const next = f.open();
    const removed = [],
      errors = [];
    next.service.editorQueue = {
      failed: async () => [row],
      scope: async () => ({ ids: [row.id], file: 'fixture', revision: 'one' }),
      load: async () => {}
    };
    next.service.editorHosts = {
      status: () => ({ writable: true }),
      request: async (_file, _method, params) => {
        removed.push(params.id);
        return { ok: true };
      }
    };
    next.service.advanceQueue = () => {};
    const fallback = new NativeQueueFallback({
      service: () => next.service,
      editorQueue: next.service.editorQueue,
      journal: next.journal,
      onError: (_, error) => errors.push(error)
    });
    if (state === 'changed') f.change('other');
    if (state === 'changed-before-remove') {
      const append = next.journal.append.bind(next.journal);
      next.journal.append = async (entry) => {
        await append(entry);
        if (entry.operation.startsWith('native-cleanup:') && entry.state === 'pending') {
          f.change('other');
          next.service.rpc.invalidate();
        }
      };
    }
    await fallback.changed(thread);
    assert.deepEqual(removed, []);
    assert.equal(errors.length, 1);
    assert.equal(next.journal.entries.get(id).state, 'complete');
    assert.deepEqual(f.starts, []);
    if (state === 'changed-before-remove') {
      const cleanupId = 'native_cleanup_' + hash([thread, row.id, 'one']);
      const reopen = () => new Journal(f.file, { cipher: next.journal.cipher, autoCompact: false });
      assert.equal(reopen().entries.get(cleanupId).state, 'rejected');
      await next.journal.compact();
      assert.equal(reopen().entries.get(cleanupId).state, 'rejected');
      assert.equal(reopen().entries.get(id).state, 'complete');
    }
    if (state !== 'missing') {
      next.journal.append = Object.getPrototypeOf(next.journal).append.bind(next.journal);
      f.change('first');
      await fallback.changed(thread);
      assert.deepEqual(removed, [row.id]);
    }
  });
}

test('a lost removal acknowledgement cannot trigger a second native removal', async (t) => {
  const f = fixture(t);
  const { service, journal } = await submit(f);
  const row = { id: 'native', text: 'Original', pausedReason: 'failed' };
  const receipt = journal.entries.get(requestId);
  let calls = 0;
  service.editorQueue = {
    failed: async () => [row],
    scope: async () => ({ ids: ['native'], revision: 'one', file: 'fixture' })
  };
  service.editorHosts = {
    status: () => ({ writable: true }),
    request: async () => {
      calls++;
      throw Error('Lost acknowledgement');
    }
  };
  const cleanup = () =>
    service.reconcileNativeFallback(thread, row, receipt.result, receipt.ownerDigest);
  await assert.rejects(cleanup(), { code: 'delivery_unknown' });
  await assert.rejects(cleanup(), { code: 'delivery_unknown' });
  assert.equal(calls, 1);
  assert.equal(journal.entries.get(requestId).state, 'complete');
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
