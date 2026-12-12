import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';

const LIMIT = 8 * 1024 * 1024;
const source = fs.readFileSync(new URL('../src/owner-proxy.mjs', import.meta.url), 'utf8');
const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
const matches = [];
function visit(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'VariableDeclarator' && node.id?.name === 'send') matches.push(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') visit(value);
  }
}
visit(tree);
assert.equal(
  matches.length,
  1,
  'Select the one production mirror send boundary, never a copied implementation'
);
assert.equal(matches[0].init?.type, 'ArrowFunctionExpression');
const expression = source.slice(matches[0].init.start, matches[0].init.end);

function fixture({ bufferedAmount = 0, readyState = 1, absent = false } = {}) {
  const writes = [],
    retirements = [],
    forbidden = [];
  const socket = {
    readyState,
    bufferedAmount,
    send(value) {
      writes.push(value);
    },
    terminate() {
      retirements.push('terminate');
      this.readyState = 3;
    },
    close() {
      retirements.push('close');
      this.readyState = 3;
    }
  };
  const refuse = () => {
    forbidden.push('native/process operation');
    throw Error('Not a mirror operation');
  };
  const send = vm.runInNewContext(
    '(' + expression + ')',
    {
      socket: absent ? undefined : socket,
      WebSocket: { OPEN: 1, CONNECTING: 0, CLOSING: 2, CLOSED: 3 },
      child: { kill: refuse, stdin: { write: refuse, end: refuse } },
      spawn: refuse,
      process: { exit: refuse, kill: refuse }
    },
    { timeout: 1000 }
  );
  return { send, socket, writes, retirements, forbidden };
}

// This evaluates only the exact existing arrow with controlled socket ports.
// It proves no native PID, reconnection, hello recovery or byte-forwarding claim.
for (const frame of [
  {
    type: 'native',
    message: {
      method: 'item/agentMessage/delta',
      params: { threadId: 'fixture', delta: 'public output' }
    }
  },
  { type: 'reply', id: 17, result: { accepted: true } }
]) {
  test('full mirror retires its connection instead of silently dropping ' + frame.type, () => {
    const f = fixture({ bufferedAmount: LIMIT });
    f.send(frame);
    assert.equal(f.writes.length, 0, 'No additional frame is queued onto a full mirror');
    assert.equal(f.retirements.length, 1, 'Loss must explicitly retire the mirror socket');
    f.send(frame);
    assert.equal(
      f.retirements.length,
      1,
      'Already retired mirror is not repeatedly closed or retried'
    );
    assert.deepEqual(f.forbidden, []);
  });
}

test('healthy mirror forwards structured JSON once without retiring or touching native work', () => {
  const f = fixture(),
    frame = {
      type: 'native',
      message: { method: 'fixture/event', params: { text: 'line\nquote" ☎' } }
    };
  f.send(frame);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(JSON.parse(f.writes[0]), frame);
  assert.deepEqual(f.retirements, []);
  assert.deepEqual(f.forbidden, []);
});

test('disconnected or absent mirror remains retired without resend or process operations', () => {
  for (const options of [
    { readyState: 0 },
    { readyState: 2 },
    { readyState: 3 },
    { absent: true }
  ]) {
    const f = fixture(options);
    f.send({ type: 'reply', id: 18, result: {} });
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.retirements, []);
    assert.deepEqual(f.forbidden, []);
  }
});


test('real owner hub marks a lost pressured reply uncertain and recovers without mutation replay', { timeout: 10000 }, async (t) => {
  const { default: http } = await import('node:http');
  const { randomUUID } = await import('node:crypto');
  const { once } = await import('node:events');
  const { WebSocket } = await import('ws');
  const { OwnerHub } = await import('../src/owner-hub.mjs');
  const server = http.createServer(), token = randomUUID(), hub = new OwnerHub(server, token);
  const clients = [];
  const event = (emitter, name) => once(emitter, name, { signal: AbortSignal.timeout(3000) });
  t.after(async () => {
    const closed = clients.filter(ws => ws.readyState !== WebSocket.CLOSED).map(ws => {
      const waiting = event(ws, 'close');
      ws.terminate();
      return waiting;
    });
    hub.close();
    await Promise.allSettled(closed);
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await event(server, 'listening');
  const ownerId = 'synthetic-owner', threadId = 'fixture';
  const question = { id: 0, method: 'item/tool/requestUserInput', params: { threadId, turnId: 'fixture-turn', questions: [] } };
  let executions = 0;
  async function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`, { headers: { Authorization: 'Bearer ' + token } });
    clients.push(ws);
    ws.on('error', () => {});
    ws.on('message', raw => {
      const frame = JSON.parse(raw);
      if (frame.type !== 'request') return;
      if (frame.method === 'fixture/mutate') executions++;
      if (frame.method === 'fixture/read') ws.send(JSON.stringify({ type: 'reply', id: frame.id, result: { executions } }));
    });
    await event(ws, 'open');
    const snapshot = event(hub, 'requestsSnapshot');
    ws.send(JSON.stringify({ type: 'hello', ownerId, threads: [threadId], requests: [question], requestsComplete: true }));
    const [observed] = await snapshot;
    assert.equal(hub.routes.get(threadId)?.id, ownerId);
    return { ws, observed };
  }
  const first = await connect(), originalOwner = hub.routes.get(threadId);
  assert.equal(first.observed.complete, true);
  assert.equal(first.observed.requestIds.length, 1);
  const received = event(first.ws, 'message');
  const mutating = hub.request(originalOwner, 'fixture/mutate', { threadId }, 3000);
  const uncertain = assert.rejects(mutating, /connection closed.*[Cc]heck delivery/);
  const [raw] = await received, request = JSON.parse(raw);
  assert.equal(request.method, 'fixture/mutate');
  assert.equal(executions, 1, 'The fixture accepted the mutation once before its reply was lost');
  Object.defineProperty(first.ws, 'bufferedAmount', { configurable: true, get: () => LIMIT });
  const productionSend = vm.runInNewContext('(' + expression + ')', { socket: first.ws, WebSocket }, { timeout: 1000 });
  const lost = event(hub, 'routeChanged');
  productionSend({ type: 'reply', id: request.id, result: { executions } });
  await lost;
  await uncertain;
  assert.equal(hub.routes.has(threadId), false);
  assert.equal(hub.owners.has(ownerId), false);
  assert.equal(originalOwner.pending.size, 0);

  const recovered = await connect();
  assert.notEqual(hub.routes.get(threadId), originalOwner);
  assert.deepEqual(recovered.observed.requestIds, first.observed.requestIds);
  assert.equal(recovered.observed.complete, true);
  const current = await hub.request(hub.routes.get(threadId), 'fixture/read', { threadId }, 3000);
  assert.deepEqual(current, { executions: 1 });
  assert.equal(executions, 1, 'Reconnection and the snapshot never redispatch the accepted mutation');
});
