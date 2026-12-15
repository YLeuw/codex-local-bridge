import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { SecureChannel, encryptedProtocol } from '../public/channel-crypto.js';

test('copy controls and their dependencies share the versioned offline shell', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-copy-assets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CODEX_BRIDGE_DATA_DIR;
  process.env.CODEX_BRIDGE_DATA_DIR = root;
  try {
    assert.equal((await import('../src/config.mjs')).RUNTIME, root);
    const { assets, buildId, staticAsset } = await import('../src/assets.mjs');
    const read = (file) => staticAsset(file, buildId).toString();
    const worker = read('/sw.js');
    for (const component of ['message-content', 'message-actions']) {
      for (const extension of ['js', 'css']) {
        const file = '/' + component + '.' + extension;
        const url = file + '?v=' + buildId;
        assert.equal(assets[file][1], extension === 'js' ? 'text/javascript' : 'text/css');
        assert.ok(read(file).length);
        assert.ok(worker.includes(JSON.stringify(url)), url);
        assert.ok(read(extension === 'js' ? '/app.js' : '/').includes(url), url);
      }
    }
    assert.ok(read('/message-actions.js').includes('./message-content.js?v=' + buildId));
    assert.ok(!worker.includes('/api/threads/'));
  } finally {
    if (previous === undefined) delete process.env.CODEX_BRIDGE_DATA_DIR;
    else process.env.CODEX_BRIDGE_DATA_DIR = previous;
  }
});

test(
  'encrypted copy requests retain the turn and return full multiline text as a GET',
  { timeout: 10000 },
  async (t) => {
    const { installLiveSocket } = await import('../src/live-socket.mjs');
    const server = http.createServer();
    const route = '/api/threads/thread-1/messages/item_2/text?turnId=turn-3';
    const result = { text: '  synthetic 🧩\r\n' + 'x'.repeat(100000) + '\n' };
    const requests = [];
    installLiveSocket(server, {
      validate() {},
      authorized: () => true,
      clients: new Set(),
      threadStreams: {},
      streamId: 'copy-test',
      dispatch: async (_req, method, url) => {
        requests.push([method, url.pathname + url.search]);
        return result;
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const socket = new WebSocket(
      'ws://127.0.0.1:' + server.address().port + '/api/live',
      encryptedProtocol,
      {
        origin: 'https://bridge.example'
      }
    );
    t.after(async () => {
      socket.close();
      await new Promise((resolve) => server.close(resolve));
    });
    await once(socket, 'open');
    const channel = new SecureChannel('client');
    async function exchange(bytes) {
      const response = once(socket, 'message', { signal: t.signal });
      socket.send(bytes);
      return (await response)[0];
    }
    await channel.handshake(await exchange(await channel.offer()));
    const reply = await exchange(await channel.seal({ id: 1, path: route, body: undefined }));
    assert.deepEqual(requests, [['GET', route]]);
    assert.ok(!reply.includes(Buffer.from('synthetic')));
    assert.deepEqual(await channel.open(reply), { id: 1, result });
  }
);
