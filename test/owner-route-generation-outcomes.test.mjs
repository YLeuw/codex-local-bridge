import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { OwnerHub, RoutedRpc } from '../src/owner-hub.mjs';
import { BridgeService } from '../src/service.mjs';

async function fixture(t) {
  const server = http.createServer(), hub = new OwnerHub(server, 'synthetic-only'), sockets = [];
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const fallback = new EventEmitter(); fallback.epoch = 1; fallback.ready = true;
  fallback.request = async () => { throw Error('Fixture must not use a model backend'); };
  const rpc = new RoutedRpc(fallback, hub), service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => { service.dispose(); rpc.dispose(); for (const ws of sockets) ws.terminate(); hub.close(); server.close(); });
  return {
    rpc, service, fallback,
    async connect(ownerId, threads, reconnecting = false) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`, { headers: { Authorization: 'Bearer synthetic-only' } });
      sockets.push(ws); await once(ws, 'open');
      const received = once(ws, 'pong');
      ws.send(JSON.stringify({ type: 'hello', ownerId, threads, reconnecting }));
      ws.ping(); await received;
      return ws;
    },
    async claim(ws, threadId) {
      const changed = once(hub, 'routeChanged'); ws.send(JSON.stringify({ type: 'claim', threadId })); await changed;
    },
    async disconnect(ws) {
      const changed = once(hub, 'routeChanged'); ws.close(); await changed;
    },
    async native(ws, message) {
      // Ping/pong is an ordered transport barrier even if the native frame is correctly filtered.
      ws.send(JSON.stringify({ type: 'native', message }));
      const received = once(ws, 'pong'); ws.ping(); await received;
    }
  };
}

test('a reconnecting mirror restores its free chats without stealing an active editor route', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const old = await f.connect('old', ['target', 'free']);
  const current = await f.connect('current', ['target']);
  const lifetime = f.rpc.epochFor('target');
  await f.disconnect(old);
  const returning = await f.connect('old', ['target', 'free'], true);
  assert.equal(f.rpc.epochFor('target'), lifetime);
  for (const [threadId, expected] of [['target', current], ['free', returning]]) {
    const observed = once(expected, 'message');
    const result = f.rpc.request('fixture/read', { threadId }, 2500);
    const frame = JSON.parse((await observed)[0].toString());
    assert.equal(frame.params.threadId, threadId);
    expected.send(JSON.stringify({ type: 'reply', id: frame.id, result: 'confirmed' }));
    assert.equal(await result, 'confirmed');
  }
  await f.claim(returning, 'target');
  assert.notEqual(f.rpc.epochFor('target'), lifetime);
});

test('a stalled editor has bounded control requests and frees capacity after replies', {timeout: 10000}, async t=>{
  const f=await fixture(t);
  const editor=await f.connect('stalled',['target']);
  const frames=[];
  editor.on('message', raw=>{
    const frame=JSON.parse(raw);
    frames.push(frame.params.index);
    editor.send(JSON.stringify({type:'reply',id:frame.id,result:frame.params.index}));
  });
  const send=index=>f.rpc.request('fixture/read',{threadId:'target',index},3000);
  // Enqueue one burst before the socket can deliver its first response.
  const results=await Promise.allSettled(Array.from({length:129},(_,index)=>send(index)));
  assert.equal(results[128].status,'rejected');
  assert.match(results[128].reason.message,/busy/i);
  assert.deepEqual(frames,Array.from({length:128},(_,index)=>index));
  assert.deepEqual(results.slice(0,128).map(r=>r.value),frames);
  assert.equal(await send(129),129);
});

test('A-B-A route replacement creates a new per-thread lifetime without changing unrelated routes', { timeout: 3000 }, async t => {
  const f = await fixture(t), a = await f.connect('synthetic-A', ['target', 'unrelated']);
  const first = f.rpc.epochFor('target'), unrelated = f.rpc.epochFor('unrelated');
  await f.connect('synthetic-B', ['target']);
  assert.notEqual(f.rpc.epochFor('target'), first);
  await f.claim(a, 'target');
  assert.notEqual(f.rpc.epochFor('target'), first, 'returning connection must not revive old attachment authority');
  assert.equal(f.rpc.epochFor('unrelated'), unrelated, 'another chat must keep its existing lifetime');
});

test('fallback-native-fallback handoff rejects pre-handoff resume without hiding later fallback reconnects', { timeout: 3000 }, async t => {
  const f = await fixture(t), pending = [];
  f.fallback.request = (method, params) => {
    assert.equal(method, 'thread/resume'); assert.equal(params.threadId, 'target');
    return new Promise(resolve => pending.push(resolve));
  };
  const old = f.service.attach('target').then(() => undefined, error => error);
  assert.equal(pending.length, 1);
  const native = await f.connect('synthetic-native', ['target']);
  await f.disconnect(native);
  pending[0]({ model: 'synthetic-pre-handoff', reasoningEffort: 'high' });
  assert.ok(await old instanceof Error, 'return to fallback must not revive pre-handoff attachment authority');
  assert.equal(f.service.settings.has('target'), false);
  assert.equal(f.service.subscribed.has('target'), false);
  const fresh = f.service.attach('target'); assert.equal(pending.length, 2);
  pending[1]({ model: 'synthetic-current-fallback' }); await fresh;
  assert.equal(f.service.settings.get('target').model, 'synthetic-current-fallback');
  f.fallback.epoch++;
  const reconnect = f.service.attach('target');
  assert.equal(pending.length, 3, 'a retained handoff marker must not mask fallback process replacement');
  pending[2]({ model: 'synthetic-reconnected-fallback' }); await reconnect;
  assert.equal(f.service.settings.get('target').model, 'synthetic-reconnected-fallback');
});

test('former owner settings cannot change current conversation state while current owner notifications still work', { timeout: 3000 }, async t => {
  const f = await fixture(t), a = await f.connect('synthetic-A', ['target']);
  const b = await f.connect('synthetic-B', ['target']);
  const notification = model => ({ method: 'thread/settings/updated', params: { threadId: 'target', threadSettings: { model, effort: 'low' } } });
  await f.native(b, notification('synthetic-current'));
  assert.equal(f.service.settings.get('target').model, 'synthetic-current');
  await f.native(a, notification('synthetic-former'));
  assert.equal(f.service.settings.get('target').model, 'synthetic-current', 'historical claim membership must not authorize state publication');
  await f.native(b, notification('synthetic-current-newer'));
  assert.equal(f.service.settings.get('target').model, 'synthetic-current-newer');
});

test('a displaced owner can confirm its original scoped answer without sending it to the current owner', { timeout: 3000 }, async t => {
  const f = await fixture(t), a = await f.connect('synthetic-A', ['target']);
  await f.native(a, { id: 17, method: 'item/permissions/requestApproval', params: {
    threadId: 'target', turnId: 'synthetic-turn-A', permissions: { network: { enabled: true }, fileSystem: null }
  } });
  const question = f.service.approvalViews('target')[0];
  assert.ok(question);
  const b = await f.connect('synthetic-B', ['target']), receivedByB = [];
  b.on('message', raw => receivedByB.push(JSON.parse(raw.toString())));
  const delivered = once(a, 'message');
  // Always observe rejection before assertions: fixture disposal must clean an unconfirmed answer.
  const answering = f.service.answer(question.id, { threadId: 'target', decision: 'decline' })
    .then(value => ({ value }), error => ({ error }));
  const frame = JSON.parse((await delivered)[0].toString());
  assert.equal(frame.type, 'answer'); assert.equal(frame.id, 17);
  assert.deepEqual(frame.result, { permissions: {}, scope: 'turn' });
  await f.native(a, { method: 'serverRequest/resolved', params: { threadId: 'target', requestId: 17 } });
  // Confirm all preceding B frames were processed without depending on a quiet-time sleep.
  const bBarrier = once(b, 'pong'); b.ping(); await bBarrier;
  assert.deepEqual(receivedByB, [], 'an answer to A must never be delivered to B');
  assert.equal(f.service.approvalViews('target').length, 0, 'original-owner resolution must remove the original question');
  assert.deepEqual(await answering, { value: { status: 'answered' } });
});
