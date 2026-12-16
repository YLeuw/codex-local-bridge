import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveSocket } from '../public/live-socket.js';
import { SecureChannel } from '../src/channel-crypto.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  class SilentSocket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url, protocol) {
      this.protocol = protocol;
    }
    send(bytes) {
      this.sent.push(bytes);
    }
    // Mobile network loss can delay the browser's close event indefinitely.
    close() {
      this.readyState = 2;
    }
  }
  for (const [name, value] of Object.entries({
    WebSocket: SilentSocket,
    location: { href: 'https://synthetic.invalid/' }
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else delete globalThis[name];
    });
  }
  let opens = 0,
    closes = 0,
    reason;
  const live = new LiveSocket(
    () => assert.fail('stale event'),
    () => opens++,
    (code) => {
      closes++;
      reason = code;
    }
  );
  return {
    live,
    get reason() {
      return reason;
    },
    get opens() {
      return opens;
    },
    get closes() {
      return closes;
    }
  };
}

test('a different negotiated protocol stops before any data is sent', async (t) => {
  const f = fixture(t);
  f.live.ws.protocol = 'another-version';
  await f.live.ws.onopen();
  assert.equal(f.live.ws.sent.length, 0);
  assert.equal(f.reason, 'protocol_mismatch');
  assert.equal(f.closes, 1);
  assert.equal(f.opens, 0);
});

test('intentional close cannot reopen the transport or start Queue fallback', async (t) => {
  const f = fixture(t),
    server = new SecureChannel('server');
  await f.live.ws.onopen();
  await f.live.ws.onmessage({ data: await server.handshake(f.live.ws.sent[0]) });
  let backups = 0;
  const pending = f.live.queue(
    {
      path: '/api/threads/fixture/send',
      body: { mode: 'queue', requestId: 'synthetic_action_456' }
    },
    async () => backups++
  );
  f.live.close();
  await assert.rejects(pending, { network: true });
  t.mock.timers.tick(45000);
  f.live.ws.onclose();
  assert.equal(f.closes, 0);
  assert.equal(backups, 0);
  assert.equal(f.live.pending.size, 0);
});

test('a silent handshake retires once without waiting for a browser close event', async (t) => {
  const f = fixture(t);
  await f.live.ws.onopen();
  t.mock.timers.tick(7999);
  assert.equal(f.closes, 0);
  t.mock.timers.tick(1);
  assert.equal(f.closes, 1);
  f.live.ws.onclose();
  assert.equal(f.closes, 1);
  assert.equal(f.opens, 0);
});

test('a read deadline settles every outstanding action once when the close event is lost', async (t) => {
  const f = fixture(t),
    server = new SecureChannel('server');
  await f.live.ws.onopen();
  const response = await server.handshake(f.live.ws.sent[0]);
  await f.live.ws.onmessage({ data: response });
  assert.equal(f.opens, 1);
  const action = f.live.request({
    path: '/api/threads/fixture/send',
    body: { mode: 'steer', requestId: 'synthetic_action_123' }
  });
  const read = f.live.request({ path: '/api/status' });
  const settled = Promise.all([
    assert.rejects(action, { network: true }),
    assert.rejects(read, { network: true })
  ]);
  await f.live.channel.sending;
  assert.equal(f.live.ws.sent.length, 3);
  t.mock.timers.tick(25000);
  assert.equal(f.closes, 1);
  assert.equal(f.live.pending.size, 0);
  await settled;
  f.live.ws.onclose();
  t.mock.timers.tick(45000);
  assert.equal(f.closes, 1);
  assert.equal(f.live.ws.sent.length, 3);
});
