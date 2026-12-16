import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { installLiveSocket } from '../src/live-socket.mjs';
import { encryptedProtocol, SecureChannel } from '../public/channel-crypto.js';

test(
  'policy changes during a read stop delivery and reconnect requires current permission',
  { timeout: 10000 },
  async (t) => {
    const server = http.createServer(),
      clients = new Set(),
      sockets = new Set();
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    let allowed = true,
      reads = 0;
    installLiveSocket(server, {
      validate(req) {
        assert.equal(req.headers.origin, 'https://fixture.example');
      },
      authorized: () => allowed,
      clients,
      streamId: 'fixture',
      threadStreams: {},
      async dispatch(req, method, url) {
        assert.equal(method, 'GET');
        assert.equal(url.pathname, '/api/status');
        reads++;
        started.resolve();
        await release.promise;
        return { read: reads };
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      release.resolve();
      for (const ws of sockets) ws.terminate();
      await new Promise((resolve) => server.close(resolve));
    });
    const dial = () => {
      const ws = new WebSocket(
        'ws://127.0.0.1:' + server.address().port + '/api/live',
        encryptedProtocol,
        {
          origin: 'https://fixture.example',
          handshakeTimeout: 3000
        }
      );
      sockets.add(ws);
      ws.on('error', () => {});
      return ws;
    };
    async function connect() {
      const ws = dial();
      await once(ws, 'open');
      const channel = new SecureChannel('client');
      const hello = once(ws, 'message');
      ws.send(await channel.offer());
      await channel.handshake((await hello)[0]);
      return { ws, channel };
    }
    const first = await connect();
    const outcome = new Promise((resolve) => {
      first.ws.once('message', () => resolve('data'));
      first.ws.once('close', (code) => resolve(code));
    });
    first.ws.send(await first.channel.seal({ id: 1, path: '/api/status' }));
    await started.promise;
    allowed = false;
    release.resolve();
    assert.equal(await outcome, 1008, 'expired viewer should receive a policy close');
    const denied = dial();
    const [error] = await once(denied, 'error');
    assert.match(error.message, /401/);
    assert.equal(reads, 1);
    allowed = true;
    const fresh = await connect();
    const result = once(fresh.ws, 'message');
    fresh.ws.send(await fresh.channel.seal({ id: 1, path: '/api/status' }));
    assert.deepEqual(await fresh.channel.open((await result)[0]), { id: 1, result: { read: 2 } });
    assert.equal(reads, 2);
  }
);
