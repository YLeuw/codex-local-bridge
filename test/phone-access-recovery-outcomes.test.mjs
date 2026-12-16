import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';

function fixture(responses, warm = false) {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const functions = tree.body.filter((node) => node.type === 'FunctionDeclaration');
  const elements = new Map(), timers = new Map(), requests = [];
  let serial = 0, transports = 0, closes = 0, proofs = 0;
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      hidden: id === 'login' || id === 'phone-disabled' || (id === 'app' && !warm), value: '', textContent: '',
      classList: { add() {}, remove() {}, toggle() {} }
    });
    return elements.get(id);
  };
  const draft = { text: 'Unsubmitted synthetic draft', photos: [{ id: 'synthetic-photo' }] };
  const attempt = { requestId: 'original-unsent-identity', text: draft.text };
  element('message').value = draft.text;
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  element('phone-disabled').textContent = (html.match(/<section\b[^>]*\bid="phone-disabled"[^>]*>([\s\S]*?)<\/section>/)?.[1] || '').replace(/<[^>]*>/g, ' ');
  const context = vm.createContext({
    AbortController, URLSearchParams,
    pushedQueue: { revision: 42 },
    queuedMessages: { suspend() { this.suspended = true; } },
    fetch: async (url, options) => {
      requests.push({ url, method: options?.method || 'GET' });
      const response = responses[Math.min(requests.length - 1, responses.length - 1)];
      if (response instanceof Error) throw response;
      return { ok: response.status === 200, status: response.status, json: async () => response.body };
    },
    setTimeout(fn, delay) { const timer = { id: ++serial, fn, delay }; timers.set(timer.id, timer); return timer; },
    clearTimeout(timer) { if (timer) timers.delete(timer.id); },
    $: element, booting: false, initialized: warm, reconnectTimer: null, pairToken: null,
    state: { threadId: 'synthetic-chat' }, streamConnected: warm,
    socket: warm ? { ready: false } : null, fallback: null,
    location: { search: '' }, attachments: { items: draft.photos }, sendAttempt: attempt,
    document: { hidden: false },
    LiveSocket: class {
      constructor(_receive, opened, closed) { transports++; this.ready = false; this.opened = opened; this.closed = closed; }
      close() { closes++; }
    },
    EventSource: class { constructor() { transports++; } close() { closes++; } },
    deviceIdentity: { pool: [], proof: async () => { proofs++; throw Error('Must never request an action proof'); } }
  });
  vm.runInContext(functions.map((node) => source.slice(node.start, node.end)).join('\n'), context);
  Object.assign(context, {
    staleThreadStatuses() {}, renderHeader() {},
    closeTransport() { closes++; context.socket = null; context.fallback = null; },
    notice(message) { element('notice').textContent = message; element('notice').hidden = false; },
    openThread: async () => {},
    refreshStatus: () => context.httpApi('/api/status')
  });
  return { context, timers, requests, element, draft, attempt,
    get transports() { return transports; }, get closes() { return closes; }, get proofs() { return proofs; },
    async tick() { const pending = [...timers.values()]; timers.clear(); for (const timer of pending) await timer.fn(); }
  };
}

for (const warm of [false, true]) {
  test(`${warm ? 'warm' : 'cold'} connection refusal recovers without submitting the draft`, async () => {
    const f = fixture([new TypeError('Failed to fetch'), { status: 200, body: { backendReady: true } }], warm);
    if (warm) {
      Object.assign(f.context, {
        socket: null, connectedTransport() {}, subscribe() {}, refreshStopReceipts() {},
        async refreshVisibleThreads() {}, async refreshSchedules() {}, refreshAttention() {}
      });
      f.context.connectEvents();
      f.context.socket.opened();
      f.context.socket.closed();
      await f.tick();
    }
    else await f.context.boot();
    assert.equal(f.timers.size, 1);
    await f.tick();
    assert.deepEqual(f.requests, Array(2).fill({ url: '/api/status', method: 'GET' }));
    assert.equal(f.timers.size, 0);
    assert.equal(f.transports, warm ? 2 : 1);
    assert.equal(f.element('message').value, f.draft.text);
    assert.equal(f.context.sendAttempt, f.attempt);
  });
  test(`${warm ? 'warm' : 'cold'} disabled phone access stops automatic recovery and retains unsent input`, async () => {
    const f = fixture([{ status: 503, body: { code: 'phone_access_disabled', error: 'Phone access is disabled.' } }], warm);
    if (warm) { f.context.connectionLost(); await f.tick(); }
    else await f.context.boot();
    assert.equal(f.context.pushedQueue, null);
    assert.equal(f.context.queuedMessages.suspended, true);
    const visible = ['phone-disabled', 'notice', 'login-error', 'host-label'].filter((id) => !f.element(id).hidden).map((id) => f.element(id).textContent).join(' ');
    assert.match(visible, /(?:local|PC|computer).*(?:pair|enable|access)|(?:pair|enable).*(?:local|PC|computer)/i,
      'Permanent disablement must explain the local-PC operator/re-pair action');
    assert.equal(f.context.reconnectTimer, null);
    assert.equal(f.context.state.phoneAccessDisabled, true);
    assert.equal(f.element('phone-disabled').hidden, false);
    assert.equal(f.element('app').hidden, true);
    assert.equal(f.element('login').hidden, true);
    assert.equal(f.element('reconnecting').hidden, true);
    assert.equal(f.timers.size, 0, 'No permanent-error retry timer may remain');
    assert.ok(f.closes > 0, 'Existing transports must be closed');
    const count = f.requests.length;
    for (let n = 0; n < 3; n++) {
      f.context.foreground(); // actual visibility/online/pageshow handlers delegate here
      f.context.connectionLost(); // a late socket callback must not re-arm recovery
      await f.tick();
    }
    const disabled = (error) => error.code === 'phone_access_disabled';
    await assert.rejects(f.context.api('/api/status'), disabled);
    await assert.rejects(f.context.httpApi('/api/status'), disabled);
    await assert.rejects(f.context.api('/api/threads/synthetic-chat/send', f.attempt), disabled);
    await assert.rejects(f.context.httpApi('/api/threads/synthetic-chat/send', f.attempt), disabled);
    f.context.connectEvents();
    f.context.startFallback();
    f.context.scheduleReconnect(0);
    await f.tick();
    assert.equal(f.requests.length, count);
    assert.equal(f.transports, 0);
    assert.equal(f.proofs, 0, 'Disabled access must be checked before asking for a device proof');
    assert.ok(f.requests.every((request) => request.method === 'GET'), 'Recovery must never replay actions');
    assert.equal(f.element('message').value, f.draft.text);
    assert.equal(f.context.attachments.items, f.draft.photos);
    assert.equal(f.context.sendAttempt, f.attempt);
  });
}

test('only the current subscription can reset backoff after an encrypted handshake', async () => {
  const { context: c } = fixture([], true);
  Object.assign(c, {
    socket: null, viewGeneration: 1, refreshStopReceipts() {},
    async refreshVisibleThreads() {}, async refreshSchedules() {}, refreshAttention() {}
  });
  c.state.reconnectFailures = 4;
  c.streamConnected = false;
  c.connectEvents();
  const replies = [];
  c.socket.request = () => new Promise(resolve => replies.push(resolve));
  c.socket.opened();
  assert.equal(c.state.reconnectFailures, 4);
  assert.equal(c.streamConnected, false);
  c.state.threadId = 'new-chat';
  c.viewGeneration++;
  c.subscribe();
  replies[0]({ threadId: 'synthetic-chat' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.state.reconnectFailures, 4);
  replies[1]({ threadId: 'new-chat' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.state.reconnectFailures, 0);
  assert.equal(c.streamConnected, true);
});

test('a silent fallback expires once and keeps the previous retry budget', async () => {
  const f = fixture([], true);
  const c = f.context;
  c.socket = null;
  c.state.reconnectFailures = 3;
  c.startFallback();
  assert.equal(f.timers.size, 1);
  await f.tick();
  assert.equal(c.fallback, null);
  assert.equal(c.state.reconnectFailures, 4);
  assert.equal(f.timers.size, 1);
  assert.equal(f.requests.length, 0);
});

test('a snapshot-first stream restores receipts once and ignores unrelated confirmations', () => {
  const f = fixture([], true);
  const c = f.context;
  const reads = [];
  Object.assign(c, {
    socket: null, receiveEvent() {}, refreshStopReceipts(id) { reads.push(id); },
    async refreshVisibleThreads() {}, async refreshSchedules() {}, refreshAttention() {}
  });
  c.startFallback();
  const snapshot = threadId => c.fallback.onmessage({ data: JSON.stringify({
    method:'bridge/threadSnapshot', params:{ threadId, detail:{} }
  }) });
  snapshot('other-chat');
  assert.deepEqual(reads, []);
  assert.equal(f.timers.size, 1);
  snapshot(c.state.threadId);
  snapshot(c.state.threadId);
  assert.deepEqual(reads, [c.state.threadId]);
  assert.equal(f.timers.size, 0);
});

test('fallback waits for the server stream confirmation before resetting backoff', () => {
  const { context: c } = fixture([], true);
  Object.assign(c, {
    socket: null, receiveEvent() {}, refreshStopReceipts() {},
    async refreshVisibleThreads() {}, async refreshSchedules() {}, refreshAttention() {}
  });
  c.state.reconnectFailures = 3;
  c.startFallback();
  c.fallback.onopen?.();
  assert.equal(c.state.reconnectFailures, 3);
  c.fallback.onmessage({ data: JSON.stringify({ method: 'bridge/streamConnected', params: { threadId: c.state.threadId } }) });
  assert.equal(c.state.reconnectFailures, 0);
});

test('warm recovery survives repeated gateway failures with one jittered timer and no resubmission', async () => {
  const f = fixture([
    ...[502,503,504,503,502,504,503,503].map(status=>({status,body:{error:'Starting'}})),
    {status:200,body:{backendReady:true}}
  ],true);
  const c=f.context;
  c.socket=null;
  c.Math={...Math,min:Math.min,floor:Math.floor,random:()=>0.5};
  c.connectionLost();
  const delays=[];
  for(let n=0;n<9;n++){
    assert.equal(f.timers.size,1,'one retry after failure '+n);
    delays.push([...f.timers.values()][0].delay);
    await f.tick();
  }
  assert.ok(delays[0]>0 && delays[0]<=1200);
  assert.ok(delays[2]>delays[1] && delays[1]>delays[0]);
  assert.ok(delays.every(ms=>ms<=30000));
  assert.equal(delays.at(-1),delays.at(-2));
  assert.equal(f.transports,1);
  Object.assign(c,{viewGeneration:1,refreshStopReceipts(){},refreshVisibleThreads:async()=>{},refreshSchedules:async()=>{},refreshAttention(){}});
  c.socket.request = async frame => ({ threadId: frame.subscribe });
  c.socket.opened();
  await new Promise(resolve => setImmediate(resolve));
  c.socket.closed();
  assert.equal([...f.timers.values()][0].delay,delays[0]);
  assert.ok(f.requests.every(request=>request.method==='GET'));
  assert.equal(c.sendAttempt,f.attempt);
  assert.equal(f.element('message').value,f.draft.text);
});

test('foregrounding supersedes delayed retry and coalesces events during a status check',async()=>{
  const f=fixture([{status:200,body:{}}],true),c=f.context;
  c.socket=null;
  c.connectionLost();
  c.foreground();
  c.foreground();
  assert.equal(f.timers.size,1);
  assert.equal([...f.timers.values()][0].delay,0);
  const gate=Promise.withResolvers();
  let probes=0;
  c.refreshStatus=()=>{probes++;return gate.promise;};
  const checking=f.tick();
  c.foreground();
  assert.equal(f.timers.size,0);
  gate.resolve();
  await checking;
  assert.equal(probes,1);
  assert.equal(f.transports,1);
});

test('separate clients spread their first retry within the same bounded window',()=>{
  const delays=[0,0.999].map(sample=>{
    const f=fixture([],true);
    f.context.Math={min:Math.min,floor:Math.floor,random:()=>sample};
    f.context.connectionLost();
    return [...f.timers.values()][0].delay;
  });
  assert.ok(delays[0]>=600 && delays[0]<delays[1] && delays[1]<=1200);
});

test('a genuinely transient structured503 still recovers without replaying unsent input', async () => {
  const f = fixture([
    { status: 503, body: { code: 'backend_unavailable', error: 'Starting.' } },
    { status: 200, body: { backendReady: true } }
  ]);
  await f.context.boot();
  assert.ok(f.timers.size > 0);
  await f.tick();
  assert.equal(f.requests.length, 2);
  assert.equal(f.element('app').hidden, false);
  assert.equal(f.transports, 1);
  assert.equal(f.element('message').value, f.draft.text);
  assert.equal(f.context.attachments.items, f.draft.photos);
  assert.equal(f.context.sendAttempt, f.attempt);
});
