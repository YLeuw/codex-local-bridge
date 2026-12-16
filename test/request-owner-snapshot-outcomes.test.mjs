import {accountFixture} from './editor-account-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { RequestLifecycle } from '../src/request-lifecycle.mjs';
import { OwnerHub, RoutedRpc } from '../src/owner-hub.mjs';
import { BridgeService } from '../src/service.mjs';

const threadId = 'synthetic-thread';
const scoped = (owner, id) => JSON.stringify(['owner', owner, id]);
const callback = (owner, id = 7) => ({
  id: scoped(owner, id),
  method: 'item/commandExecution/requestApproval',
  params: { threadId, turnId: 'synthetic-turn', command: 'synthetic-command' }
});

function fixture(t, { rejectResponse = false } = {}) {
  const responses = [], events = [];
  const lifecycle = new RequestLifecycle({
    rpc: {
      epoch: 1,
      canRespond: () => true,
      respond: async (id, result) => {
        responses.push({ id, result });
        if (rejectResponse) throw new Error('Synthetic response delivery uncertain');
      }
    },
    savedQuestions: new EventEmitter(),
    read: async () => {},
    send: async () => { throw new Error('No queued answer fallback permitted'); },
    requestScope: 'synthetic-original-engine-scope'
  });
  lifecycle.on('event', event => events.push(event));
  t.after(() => lifecycle.dispose());
  return { lifecycle, responses, events };
}

function inventory(ownerId, requestIds, complete = true) {
  // Internal authenticated relay provenance, not a browser/account identity.
  return { ownerId, threadIds: [threadId], requestIds, complete };
}

test('revocation during account verification keeps the native question unanswered', async t => {
  const f = fixture(t);
  let live = true;
  f.lifecycle.rpc.captureAnswer = async () => async write => {
    live = false;
    return write();
  };
  f.lifecycle.receive(callback('engine-A'));
  const card = f.lifecycle.views(threadId)[0];
  const pending = f.lifecycle.answer(card.id, { threadId, decision: 'decline' }, () => {
    if (!live) throw Object.assign(Error('revoked'), {code:'device_not_approved'});
  });
  const result = pending.catch(error => error.code);
  await new Promise(setImmediate);
  if (f.responses.length) f.lifecycle.snapshot(inventory('engine-A', []));
  assert.deepEqual(f.responses, []);
  assert.equal(await result, 'device_not_approved');
  assert.deepEqual(f.lifecycle.views(threadId), [card]);
});

for (const complete of [true, false]) {
  test(`engine B's ${complete ? 'complete' : 'incomplete'} inventory cannot change engine A's pending card`, t => {
    const f = fixture(t);
    f.lifecycle.receive(callback('engine-A'));
    const original = f.lifecycle.views(threadId);
    f.lifecycle.snapshot(inventory('engine-B', [], complete));
    assert.deepEqual(f.lifecycle.views(threadId), original);
    assert.equal(f.events.some(event => event.method === 'bridge/requestResolved'), false);
    assert.deepEqual(f.responses, []);
  });
}

test('engine B cannot falsely confirm an answer pending on engine A', async t => {
  const f = fixture(t);
  f.lifecycle.receive(callback('engine-A'));
  const card = f.lifecycle.views(threadId)[0];
  let outcome = 'pending';
  const answer = f.lifecycle.answer(card.id, { threadId, decision: 'decline' });
  const observed = answer.then(result => { outcome = result.status; }, () => { outcome = 'rejected'; });
  await new Promise(setImmediate);
  assert.equal(f.responses.length, 1);
  assert.equal(f.responses[0].id, scoped('engine-A', 7));
  f.lifecycle.snapshot(inventory('engine-B', []));
  await new Promise(setImmediate);
  try {
    assert.equal(outcome, 'pending', 'Only A can confirm closure of its native callback');
    assert.equal(f.lifecycle.views(threadId)[0]?.status, 'sending');
  } finally {
    f.lifecycle.snapshot(inventory('engine-A', []));
    await observed;
  }
  assert.equal(outcome, 'answered');
  assert.equal(f.responses.length, 1, 'Confirmation must not replay the explicit response');
});

test('A complete inventory closes only A callbacks, preserving B on the same thread', t => {
  const f = fixture(t);
  f.lifecycle.receive(callback('engine-A'));
  f.lifecycle.receive(callback('engine-B'));
  const b = f.lifecycle.views(threadId).find(card => card.id !== f.lifecycle.views(threadId)[0].id);
  f.lifecycle.snapshot(inventory('engine-A', []));
  assert.deepEqual(f.lifecycle.views(threadId), [b]);
  assert.equal(f.events.filter(event => event.method === 'bridge/requestResolved').length, 1);
  assert.deepEqual(f.responses, []);
});

test('same-engine replay preserves browser card identities and numeric versus string callback IDs', t => {
  const f = fixture(t), numeric = callback('engine-A', 7), textual = callback('engine-A', '7');
  f.lifecycle.receive(numeric);
  f.lifecycle.receive(textual);
  const before = f.lifecycle.views(threadId);
  assert.equal(before.length, 2);
  assert.notEqual(before[0].id, before[1].id);
  f.lifecycle.receive(numeric);
  f.lifecycle.receive(textual);
  f.lifecycle.snapshot(inventory('engine-A', [numeric.id, textual.id]));
  assert.deepEqual(f.lifecycle.views(threadId), before);
  f.lifecycle.snapshot(inventory('engine-A', [textual.id]));
  assert.deepEqual(f.lifecycle.views(threadId), [before[1]]);
  assert.deepEqual(f.responses, []);
});

test('exact original-engine replay restores an unverified question without replacing its card or sending an answer', async t => {
  const f = fixture(t), question = callback('engine-A');
  f.lifecycle.receive(question);
  const original = f.lifecycle.views(threadId)[0];
  f.lifecycle.snapshot(inventory('engine-A', [], false));
  assert.equal(f.lifecycle.views(threadId)[0].status, 'unverified');
  f.lifecycle.receive(structuredClone(question));
  f.lifecycle.snapshot(inventory('engine-A', [question.id]));
  const restored = f.lifecycle.views(threadId)[0];
  assert.equal(restored.id, original.id);
  assert.equal(restored.status, 'pending', 'An exact authoritative callback replay must restore answerability');
  assert.deepEqual(f.responses, []);
  const answer = f.lifecycle.answer(original.id, { threadId, decision: 'decline' });
  await new Promise(setImmediate);
  assert.deepEqual(f.responses, [{ id: question.id, result: { decision: 'decline' } }]);
  f.lifecycle.resolve(question.id);
  assert.deepEqual(await answer, { status: 'answered' });
  assert.equal(f.responses.length, 1);
  assert.deepEqual(f.lifecycle.views(threadId), []);
});

test('exact replay does not reset a sending answer or produce a second response', async t => {
  const f = fixture(t), question = callback('engine-A');
  f.lifecycle.receive(question);
  const original = f.lifecycle.views(threadId)[0];
  const answer = f.lifecycle.answer(original.id, { threadId, decision: 'decline' });
  answer.catch(() => {});
  await new Promise(setImmediate);
  try {
    f.lifecycle.receive(structuredClone(question));
    f.lifecycle.snapshot(inventory('engine-A', [question.id]));
    assert.equal(f.lifecycle.views(threadId)[0].id, original.id);
    assert.equal(f.lifecycle.views(threadId)[0].status, 'sending');
    await assert.rejects(f.lifecycle.answer(original.id, { threadId, decision: 'decline' }),
      error => error.code === 'delivery_unknown');
    assert.equal(f.responses.length, 1);
  } finally {
    f.lifecycle.resolve(question.id);
    await answer;
  }
});

test('exact replay cannot reset uncertain delivery after the actual response transport rejects', async t => {
  const f = fixture(t, { rejectResponse: true }), question = callback('engine-A');
  f.lifecycle.receive(question);
  const original = f.lifecycle.views(threadId)[0];
  await assert.rejects(f.lifecycle.answer(original.id, { threadId, decision: 'decline' }),
    /Synthetic response delivery uncertain/);
  assert.equal(f.lifecycle.views(threadId)[0].status, 'unknown');
  f.lifecycle.receive(structuredClone(question));
  f.lifecycle.snapshot(inventory('engine-A', [question.id]));
  assert.equal(f.lifecycle.views(threadId)[0].id, original.id);
  assert.equal(f.lifecycle.views(threadId)[0].status, 'unknown');
  await assert.rejects(f.lifecycle.answer(original.id, { threadId, decision: 'decline' }),
    error => error.code === 'delivery_unknown');
  assert.equal(f.responses.length, 1, 'Uncertain delivery must not be automatically or explicitly resent');
});

test('foreign-engine replay and inventory cannot restore A from unverified', t => {
  const f = fixture(t), question = callback('engine-A');
  f.lifecycle.receive(question);
  const original = f.lifecycle.views(threadId)[0];
  f.lifecycle.snapshot(inventory('engine-A', [], false));
  f.lifecycle.receive(callback('engine-B'));
  f.lifecycle.snapshot(inventory('engine-B', [scoped('engine-B', 7)]));
  assert.equal(f.lifecycle.views(threadId).find(card => card.id === original.id)?.status, 'unverified');
  assert.deepEqual(f.responses, []);
});

for (const ownerId of [undefined, null, '', 17, {}, ['engine-A']]) {
  test(`unscoped or malformed inventory owner (${JSON.stringify(ownerId)}) cannot dismiss a native card`, t => {
    const f = fixture(t);
    f.lifecycle.receive(callback('engine-A'));
    const before = f.lifecycle.views(threadId);
    f.lifecycle.snapshot(inventory(ownerId, []));
    assert.deepEqual(f.lifecycle.views(threadId), before);
    assert.equal(f.events.some(event => event.method === 'bridge/requestResolved'), false);
  });
}

test('a JSON object imitating owner tuple fields is not an authoritative native callback scope', t => {
  const f = fixture(t);
  f.lifecycle.receive({ ...callback('engine-A'), id: JSON.stringify({ 0: 'owner', 1: 'engine-A', 2: 7 }) });
  const before = f.lifecycle.views(threadId);
  f.lifecycle.snapshot(inventory('engine-A', []));
  assert.deepEqual(f.lifecycle.views(threadId), before);
  assert.equal(f.events.some(event => event.method === 'bridge/requestResolved'), false);
});

const malformedInventories = [
  ['missing completeness', { ownerId: 'engine-A', threadIds: [threadId], requestIds: [] }],
  ['nonboolean completeness', { ...inventory('engine-A', []), complete: 'true' }],
  ['missing request IDs', { ownerId: 'engine-A', threadIds: [threadId], complete: true }],
  ['nonarray request IDs', { ...inventory('engine-A', []), requestIds: {} }],
  ['foreign callback identity', inventory('engine-A', [scoped('engine-B', 7)])],
  ['raw native callback identity', inventory('engine-A', [7])],
  ['malformed scoped callback tuple', inventory('engine-A', [JSON.stringify(['owner', 'engine-A'])])]
];
for (const [label, snapshot] of malformedInventories) {
  test(`invalid inventory metadata (${label}) cannot crash or alter A's pending question`, t => {
    const f = fixture(t);
    f.lifecycle.receive(callback('engine-A'));
    const before = f.lifecycle.views(threadId);
    assert.doesNotThrow(() => f.lifecycle.snapshot(snapshot), 'Malformed internal inventories must be ignored safely');
    assert.deepEqual(f.lifecycle.views(threadId), before);
    assert.equal(f.events.some(event => event.method === 'bridge/requestResolved'), false);
    assert.deepEqual(f.responses, []);
  });
}

test('authenticated OwnerHub hello exposes original-engine provenance on its callback inventory', { timeout: 5000 }, async t => {
  const server = http.createServer(), hub = new OwnerHub(server, 'synthetic-owner-secret');
  let socket;
  t.after(async () => {
    socket?.terminate();
    hub.close();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`, {
    headers: { Authorization: 'Bearer synthetic-owner-secret' }
  });
  await once(socket, 'open');
  const pending = once(hub, 'requestsSnapshot');
  socket.send(JSON.stringify({ type: 'hello', ownerId: 'synthetic-engine-A',
    threads: [threadId], requests: [], requestsComplete: true }));
  const [snapshot] = await pending;
  assert.equal(snapshot.ownerId, 'synthetic-engine-A');
  assert.deepEqual(snapshot.threadIds, [threadId]);
  assert.deepEqual(snapshot.requestIds, []);
  assert.equal(snapshot.complete, true);
});

test('real owner routing retains A callback across B inventory and sends one explicit decline only to A', { timeout: 5000 }, async t => {
  const server = http.createServer(), hub = new OwnerHub(server, 'synthetic-owner-secret');
  const fallback = new EventEmitter(), sockets = [];
  fallback.ready = true;
  fallback.epoch = 1;
  let rpc = new RoutedRpc(fallback, hub), service = new BridgeService(rpc, {}, { requestScope: 'synthetic-engine-inventory' });
  const resolved = [], answersA = [], answersB = [];
  service.on('event', event => { if (event.method === 'bridge/requestResolved') resolved.push(event); });
  t.after(async () => {
    service.dispose();
    rpc.dispose();
    for (const socket of sockets) socket.terminate();
    hub.close();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  async function connect(ownerId, requests, answers) {
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`, {
      headers: { Authorization: 'Bearer synthetic-owner-secret' }
    });
    sockets.push(socket);
    accountFixture(socket);
    socket.on('message', raw => { const frame = JSON.parse(raw); if (frame.type === 'answer') answers.push(frame); });
    await once(socket, 'open');
    const ready = once(hub, 'requestsSnapshot');
    socket.send(JSON.stringify({ type: 'hello', ownerId, threads: [threadId], requests, requestsComplete: true }));
    await ready;
    return socket;
  }
  const nativeQuestion = { ...callback('engine-A'), id: 7 };
  const a = await connect('engine-A', [nativeQuestion], answersA);
  const [original] = service.approvalViews(threadId);
  const local = {...nativeQuestion, params:{...nativeQuestion.params, threadId:'fallback-thread'}};
  fallback.emit('request', local);
  const [previous] = service.approvalViews('fallback-thread');
  assert.ok(previous);
  fallback.ready = false;
  fallback.emit('disconnected');
  assert.deepEqual(service.approvalViews('fallback-thread'), []);
  assert.deepEqual(service.approvalViews(threadId), [original]);
  fallback.epoch++;
  fallback.ready = true;
  fallback.emit('request', local);
  assert.notEqual(service.approvalViews('fallback-thread')[0].id, previous.id);
  await assert.rejects(service.answer(previous.id, {decision:'decline'}), {code:'request_resolved'});
  assert.ok(original);
  await connect('engine-B', [], answersB);
  assert.deepEqual(service.approvalViews(threadId), [original]);
  assert.deepEqual(resolved, []);
  assert.deepEqual(answersA, []);
  assert.deepEqual(answersB, []);
  const delivered = once(a, 'answerFrame');
  const answer = service.answer(original.id, { threadId, decision: 'decline' });
  answer.catch(() => {});
  // The fallback can reconnect even between admission and the deferred write.
  fallback.emit('disconnected');
  fallback.epoch++;
  assert.equal(service.approvalViews(threadId)[0]?.status, 'sending');
  await delivered;
  fallback.emit('disconnected');
  const next = Object.assign(new EventEmitter(), {ready:true, epoch:1});
  const previousService = service;
  const previousRpc = rpc;
  rpc = new RoutedRpc(next, hub);
  service = new BridgeService(rpc, {}, {requestScope:'replacement-process', previousService});
  previousService.dispose();
  previousRpc.dispose();
  service.on('event', event => { if (event.method === 'bridge/requestResolved') resolved.push(event); });
  assert.equal(service.approvalViews(threadId)[0]?.id, original.id);
  await assert.rejects(service.answer(original.id, {threadId, decision:'decline'}), {code:'delivery_unknown'});
  assert.equal(service.approvalViews(threadId)[0]?.status, 'sending');
  assert.deepEqual(answersA, [{ type: 'answer', id: 7, result: { decision: 'decline' } }]);
  assert.deepEqual(answersB, []);
  a.send(JSON.stringify({ type: 'native', message: { method: 'serverRequest/resolved',
    params: { threadId, requestId: 7 } } }));
  assert.deepEqual(await answer, { status: 'answered' });
  assert.deepEqual(service.approvalViews(threadId), []);
  assert.equal(resolved.length, 1);
  assert.equal(answersA.length, 1);
  assert.equal(answersB.length, 0);
});

for (const ownerId of ['', ' ', '\t\n']) {
  test(`empty or whitespace original-engine hello ${JSON.stringify(ownerId)} is refused before claiming a thread`, { timeout: 5000 }, async t => {
    const server = http.createServer(), hub = new OwnerHub(server, 'synthetic-owner-secret');
    let socket;
    t.after(async () => {
      socket?.terminate();
      hub.close();
      await new Promise(resolve => server.close(resolve));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`, {
      headers: { Authorization: 'Bearer synthetic-owner-secret' }
    });
    await once(socket, 'open');
    const result = await new Promise(resolve => {
      const onSnapshot = () => resolve('accepted');
      hub.once('requestsSnapshot', onSnapshot);
      socket.once('close', code => { hub.off('requestsSnapshot', onSnapshot); resolve(code); });
      socket.send(JSON.stringify({ type: 'hello', ownerId, threads: [threadId], requests: [], requestsComplete: true }));
    });
    assert.equal(result, 1008, 'Malformed lifetime identity must be refused as protocol violation');
    assert.equal(hub.routes.has(threadId), false);
  });
}
test('service replacement keeps uncertain answers only for identical callbacks on the same live hub', async t => {
  const request = callback('editor');
  const hub = {};
  const services = [];
  let writes = 0;
  const replace = (previousService, owner, pending) => {
    const rpc = Object.assign(new EventEmitter(), {
      hub: owner, epoch: 1, ready: true, pendingRequests: () => [pending],
      respond: async () => { writes++; throw Error('No confirmation'); }
    });
    const service = new BridgeService(rpc, {}, {previousService, requestScope:'process-' + services.length});
    services.push(service);
    previousService?.dispose();
    return service;
  };
  t.after(() => services.forEach(service => service.dispose()));
  const first = replace(undefined, hub, request);
  const [original] = first.approvalViews(threadId);
  await assert.rejects(first.answer(original.id, {threadId, decision:'decline'}), /No confirmation/);
  const second = replace(first, hub, structuredClone(request));
  assert.equal(first.savedQuestions.listenerCount('resolved'), 0);
  assert.equal(second.savedQuestions.listenerCount('resolved'), 1);
  assert.equal(second.approvalViews(threadId)[0].status, 'unknown');
  await assert.rejects(second.answer(original.id, {threadId, decision:'decline'}), {code:'delivery_unknown'});
  await assert.rejects(first.answer(original.id, {threadId, decision:'decline'}), /Connection changed/);
  const changed = structuredClone(request);
  changed.params.command = 'different';
  const third = replace(second, hub, changed);
  assert.notEqual(third.approvalViews(threadId)[0].id, original.id);
  assert.equal(third.approvalViews(threadId)[0].status, 'pending');
  const fourth = replace(third, {}, changed);
  assert.notEqual(fourth.approvalViews(threadId)[0].id, third.approvalViews(threadId)[0].id);
  assert.equal(writes, 1);
});

test('an expired ownership check cannot send its answer after a later attempt begins', async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(t);
  const gates=[Promise.withResolvers(),Promise.withResolvers()];
  let attempt=0;
  f.lifecycle.rpc.captureAnswer=async()=>async write=>{
    await gates[attempt++].promise;
    return write();
  };
  f.lifecycle.receive(callback('editor'));
  const [card]=f.lifecycle.views(threadId);
  const first=f.lifecycle.answer(card.id,{threadId,decision:'decline'});
  await new Promise(setImmediate);
  t.mock.timers.tick(15000);
  await assert.rejects(first);
  assert.equal(f.lifecycle.views(threadId)[0].status,'pending');
  const next=f.lifecycle.answer(card.id,{threadId,decision:'decline'});
  await new Promise(setImmediate);
  gates[0].resolve();
  await new Promise(setImmediate);
  assert.deepEqual(f.responses,[]);
  gates[1].resolve();
  await new Promise(setImmediate);
  assert.equal(f.responses.length,1);
  f.lifecycle.resolve(scoped('editor',7));
  assert.equal((await next).status,'answered');
});
