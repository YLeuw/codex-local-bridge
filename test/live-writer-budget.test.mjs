import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { installLiveSocket } from '../src/live-socket.mjs';
import { encryptedProtocol, SecureChannel } from '../public/channel-crypto.js';

async function fixture(t) {
  const clients = new Set(),
    server = http.createServer(),
    sockets = [];
  const original = WebSocket.prototype.send;
  let writer;
  installLiveSocket(server, {
    validate(req) {
      assert.equal(req.headers.origin, 'https://fixture.example');
    },
    authorized: () => true,
    clients,
    threadStreams: {},
    streamId: 'fixture',
    dispatch: () => assert.fail('observations must never execute commands')
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.mock.method(WebSocket.prototype, 'send', function (...args) {
    if (this._socket?.localPort === port) writer = this;
    return original.apply(this, args);
  });
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  async function connect() {
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/api/live', encryptedProtocol, {
      origin: 'https://fixture.example'
    });
    sockets.push(socket);
    await once(socket, 'open');
    const channel = new SecureChannel('client'),
      hello = once(socket, 'message');
    socket.send(await channel.offer());
    await channel.handshake((await hello)[0]);
    const client = [...clients].at(-1);
    return async (index, text = '') => {
      const outcome = new Promise((resolve) => {
        const close = (code) => {
          socket.off('message', message);
          resolve({ code });
        };
        const message = (bytes) => {
          socket.off('close', close);
          resolve({ bytes });
        };
        socket.once('close', close);
        socket.once('message', message);
      });
      client.send({ method: 'fixture/update', params: { index, text } });
      const { code, bytes } = await outcome;
      if (code) return code;
      return (await channel.open(bytes)).event.params.index;
    };
  }
  const healthy = await connect(),
    slow = await connect(),
    held = [];
  // Deliver real records but withhold local completion callbacks. This
  // isolates writer ownership from the fluctuating OS buffer estimate.
  t.mock.method(writer, 'send', function (bytes, done) {
    held.push(done);
    return original.call(this, bytes);
  });
  return { healthy, slow, held };
}

for (const [label, count, size] of [
  ['record count', 64, 1],
  ['serialized bytes', 4, 1024 * 1024]
]) {
  test(
    'stalled writer bounds ' + label + ' independently of a healthy viewer',
    { timeout: 15000 },
    async (t) => {
      const { healthy, slow, held } = await fixture(t);
      const text = 'x'.repeat(size);
      for (let i = 0; i < count; i++) assert.equal(await slow(i, text), i);
      assert.equal(await slow(count, text), 1013);
      assert.equal(held.length, count);
      assert.equal(await healthy(123), 123);
      for (const done of held) done();
    }
  );
}

test('drained writes release capacity for a long-lived viewer', { timeout: 10000 }, async (t) => {
  const { slow, held } = await fixture(t);
  for (let i = 0; i < 130; i++) {
    assert.equal(await slow(i), i);
    held.shift()();
  }
});
