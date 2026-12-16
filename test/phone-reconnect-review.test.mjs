import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';

// Run the actual browser boot/recovery functions with a controllable network
// and clock. No live account, browser, credentials or application is touched.
function bootFixture(responses) {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const names = new Set(['httpApi', 'boot', 'connectionLost', 'suspendQueue', 'scheduleReconnect', 'showLogin', 'requirePhoneAccess', 'showPhoneDisabled']);
  const functions = tree.body.filter(
    (node) => node.type === 'FunctionDeclaration' && names.has(node.id.name)
  );
  assert.equal(
    functions.length,
    names.size,
    'Expected production boot/recovery functions must be collected'
  );
  const timers = new Map(),
    elements = new Map();
  let sequence = 0,
    reads = 0,
    connected = 0;
  const element = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        hidden: id === 'app' || id === 'login',
        textContent: '',
        classList: { remove() {}, add() {}, toggle() {} }
      });
    return elements.get(id);
  };
  const context = vm.createContext({
    AbortController,
    pushedQueue: { revision: 42 },
    queuedMessages: { suspend() { this.suspended = true; } },
    URLSearchParams,
    fetch: async () => {
      const response = responses[Math.min(reads++, responses.length - 1)];
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        json: async () => response.body
      };
    },
    setTimeout(fn, delay) {
      const timer = { id: ++sequence, fn, delay };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timers.delete(timer.id);
    },
    $: element,
    booting: false,
    initialized: false,
    reconnectTimer: null,
    pairToken: null,
    state: {},
    streamConnected: false,
    location: { search: '' },
    staleThreadStatuses() {},
    renderHeader() {},
    closeTransport() {},
    notice() {},
    connectEvents() {
      connected++;
    },
    openThread: async () => {}
  });
  vm.runInContext(functions.map((node) => source.slice(node.start, node.end)).join('\n'), context);
  context.api = (url, data) => context.httpApi(url, data);
  context.refreshStatus = () => context.httpApi('/api/status');
  return {
    context,
    timers,
    element,
    get reads() {
      return reads;
    },
    get connected() {
      return connected;
    }
  };
}

test('a structured temporary server failure during phone boot schedules recovery and then opens the app', async () => {
  const f = bootFixture([
    { status: 503, body: { error: 'The local service is starting.', code: 'backend_unavailable' } },
    { status: 200, body: { backendReady: true } }
  ]);
  await f.context.boot();
  assert.equal(f.context.pushedQueue, null);
  assert.equal(f.context.queuedMessages.suspended, true);
  assert.equal(f.element('app').hidden, true);
  assert.equal(
    f.element('login').hidden,
    true,
    'A restart is not a request for the user to pair again'
  );
  const retry = [...f.timers.values()].find((timer) => timer.delay <= 30000);
  assert.ok(
    retry,
    'A JSON 503 must not leave the default connecting screen without a scheduled retry'
  );
  f.timers.delete(retry.id);
  await retry.fn();
  assert.equal(f.reads, 2);
  assert.equal(f.element('app').hidden, false);
  assert.equal(f.connected, 1);
});

test('a genuinely expired phone cookie switches to sign-in instead of retrying authentication forever', async () => {
  const f = bootFixture([{ status: 401, body: { error: 'Connect using your access code.' } }]);
  await f.context.boot();
  assert.equal(f.element('login').hidden, false);
  assert.equal(f.element('app').hidden, true);
  assert.equal(f.timers.size, 0);
});

test('a live update following the server hello waits for asynchronous client key derivation', async () => {
  const source = fs.readFileSync(new URL('../public/live-socket.js', import.meta.url), 'utf8');
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const node = tree.body.find(
    (value) =>
      value.type === 'ExportNamedDeclaration' && value.declaration?.id?.name === 'LiveSocket'
  ).declaration;
  let release,
    handshakes = 0,
    opened = 0,
    events = 0;
  const deriving = new Promise((resolve) => {
    release = resolve;
  });
  class Channel {
    constructor() {
      this.ready = false;
    }
    async offer() {
      return new Uint8Array([1]);
    }
    async handshake(bytes) {
      handshakes++;
      if (bytes[0] !== 2) throw Error('Server key required');
      await deriving;
      this.ready = true;
    }
    async open() {
      return { event: { method: 'bridge/threadsChanged' } };
    }
  }
  class Socket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      this.protocol = 'encrypted-fixture';
      this.closed = 0;
    }
    send() {}
    close() {
      this.closed++;
      this.readyState = 2;
    }
  }
  const context = vm.createContext({
    URL,
    WebSocket: Socket,
    SecureChannel: Channel,
    encryptedProtocol: 'encrypted-fixture',
    location: { href: 'https://synthetic.invalid/' },
    setTimeout: () => ({}),
    clearTimeout() {},
    navigator: { onLine: true }
  });
  vm.runInContext(
    source.slice(node.start, node.end) + '\nglobalThis.SocketUnderTest=LiveSocket;',
    context
  );
  const transport = new context.SocketUnderTest(
    () => events++,
    () => opened++,
    () => {}
  );
  transport.ws.onmessage({ data: new Uint8Array([2]) });
  await Promise.resolve();
  transport.ws.onmessage({ data: new Uint8Array([3]) });
  release();
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(
    transport.ws.closed,
    0,
    'A normal first event must not be mistaken for a second handshake while WebCrypto derives keys'
  );
  assert.equal(handshakes, 1);
  assert.equal(opened, 1);
  assert.equal(events, 1);
});
