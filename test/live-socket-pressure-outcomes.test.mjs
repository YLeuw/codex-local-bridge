import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { installLiveSocket } from '../src/live-socket.mjs';
import { SecureChannel, encryptedProtocol } from '../public/channel-crypto.js';

const MiB = 1024 * 1024;
const drainMicrotasks = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
};

test(
  'encrypted egress rechecks stalled socket pressure after held crypto completes',
  { timeout: 15000 },
  async (t) => {
    const server = http.createServer(),
      clients = new Set();
    const disconnects = [];
    let dispatches = 0,
      serverSocket,
      release;
    installLiveSocket(server, {
      validate(req) {
        assert.equal(req.headers.origin, 'https://bridge.example');
      },
      authorized: (req) => req.headers.authorization === 'Bearer synthetic-pressure-only',
      clients,
      threadStreams: { metrics: { closed: (reason) => disconnects.push(reason) } },
      streamId: 'pressure-fixture',
      dispatch: async () => {
        dispatches++;
        return { ok: true };
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const originalSend = WebSocket.prototype.send;
    t.mock.method(WebSocket.prototype, 'send', function (...args) {
      if (this._socket?.localPort === port) serverSocket = this;
      return originalSend.apply(this, args);
    });
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/live`, encryptedProtocol, {
      headers: { origin: 'https://bridge.example', authorization: 'Bearer synthetic-pressure-only' }
    });
    const closed = once(socket, 'close');
    t.after(async () => {
      release?.();
      socket.close();
      serverSocket?.close();
      await closed;
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    });
    await once(socket, 'open');
    const channel = new SecureChannel('client'),
      response = once(socket, 'message');
    socket.send(await channel.offer());
    await channel.handshake((await response)[0]);
    assert.equal(clients.size, 1);
    assert.ok(
      serverSocket,
      'Capture only this fixture server connection during the genuine handshake'
    );

    // Model a writer that never drains while still sending actual encrypted
    // records through the disposable local WebSocket. This is not a network or
    // RSS benchmark; the getter makes the stalled transport boundary repeatable.
    let bufferedBytes = 0,
      transmittedBytes = 0;
    const sizes = [];
    Object.defineProperty(serverSocket, 'bufferedAmount', {
      configurable: true,
      get: () => bufferedBytes
    });
    t.mock.method(serverSocket, 'send', function (data, ...args) {
      const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      sizes.push(bytes);
      transmittedBytes += bytes;
      bufferedBytes += bytes;
      return originalSend.call(this, data, ...args);
    });
    const originalEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let encryptionCalls = 0,
      completed = 0,
      allEncrypted;
    const completedWorkload = new Promise((resolve) => {
      allEncrypted = resolve;
    });
    t.mock.method(crypto.subtle, 'encrypt', async (...args) => {
      encryptionCalls++;
      if (encryptionCalls === 1) await gate;
      const ciphertext = await originalEncrypt(...args);
      if (++completed === 4) allEncrypted();
      return ciphertext;
    });
    const client = [...clients][0];
    const serverClosed = once(serverSocket, 'close');
    for (let index = 0; index < 4; index++) {
      client.send({ method: 'fixture/status', params: { index, text: 'x'.repeat(2 * MiB) } });
    }
    try {
      await drainMicrotasks();
      assert.equal(encryptionCalls, 1);
      assert.equal(bufferedBytes, 0, 'All four sends passed the initial empty socket check');
      release();
      await Promise.race([completedWorkload, closed]);
      await drainMicrotasks();
      assert.ok(sizes.length >= 1, 'At least one admitted encrypted record reaches the writer');
      assert.ok(
        transmittedBytes <= 4 * MiB + Math.max(...sizes),
        'A stalled writer retains at most its 4 MiB threshold plus one fixture record after crypto'
      );
      await closed;
      await serverClosed;
      assert.deepEqual(disconnects, ['pressure']);
      assert.equal(
        dispatches,
        0,
        'Only observation events were exercised; no action dispatch was requested'
      );
    } finally {
      release();
    }
  }
);
