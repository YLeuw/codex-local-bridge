import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { ROOT } from '../src/config.mjs';

// The synthetic CLI consumes one initialize request, then echoes bytes without
// parsing them. Hashing both streams independently catches normalization on
// either leg, even when the editor and CLI split writes at different offsets.
const native = [
  "const hash=require('node:crypto').createHash('sha256');",
  'let ready=false;',
  "process.stdin.on('data', chunk=>{",
  '  hash.update(chunk);',
  '  if(!ready){',
  '    const end=chunk.indexOf(10); if(end===-1)return;',
  '    process.stdout.write(\'{"id":1,"result":{}}\\r\\n\');',
  '    ready=true; chunk=chunk.subarray(end+1);',
  '  }',
  '  if(!process.stdout.write(chunk))process.stdin.pause();',
  '});',
  "process.stdout.on('drain',()=>process.stdin.resume());",
  "process.stdin.on('end',()=>process.stderr.write(hash.digest('hex')));"
].join('\n');

test(
  'stalled mirror retires while native streams preserve byte order and final fragments',
  { timeout: 45000 },
  async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-bytes-'));
    const server = createServer((_req, res) => res.end('{}'));
    const sockets = new WebSocketServer({ server, path: '/api/owner' });
    let child, closed;
    t.after(async () => {
      if (child) {
        child.stdin.end();
        await closed;
      }
      for (const ws of sockets.clients) {
        ws.resume();
        ws.close();
      }
      sockets.close();
      await new Promise((resolve) => server.close(resolve));
      const checked = await fs.realpath(directory);
      assert.equal(path.dirname(checked), await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(checked).startsWith('relay-bytes-'));
      await fs.rm(checked, { recursive: true, force: true, maxRetries: 5 });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const cli = path.join(directory, 'echo.cjs');
    await fs.writeFile(cli, native);
    await fs.writeFile(
      path.join(directory, 'config.json'),
      JSON.stringify({
        codexPath: process.execPath,
        workspaces: [directory],
        webHost: '127.0.0.1',
        webPort: port,
        backendHost: '127.0.0.1',
        backendPort: port
      })
    );
    for (const name of ['access-token', 'backend-token'])
      await fs.writeFile(path.join(directory, name), randomBytes(32).toString('hex'));
    const hello = once(sockets, 'connection', { signal: AbortSignal.timeout(10000) });
    child = spawn(process.execPath, [path.join(ROOT, 'src/owner-proxy.mjs'), cli, 'app-server'], {
      windowsHide: true,
      stdio: 'pipe',
      env: {
        ...process.env,
        // Even a failed health check must never launch an unmanaged server.
        CODEX_BRIDGE_INSTALLATION_ROOT: directory,
        CODEX_BRIDGE_DATA_DIR: directory,
        CODEX_BRIDGE_NATIVE_CLI: process.execPath
      }
    });
    closed = once(child, 'close');
    const input = createHash('sha256'),
      output = createHash('sha256'),
      received = createHash('sha256');
    let diagnostic = '';
    child.stderr.on('data', (chunk) => (diagnostic += chunk));
    child.stdout.on('data', (chunk) => received.update(chunk));
    const write = async (bytes) => {
      input.update(bytes);
      if (!child.stdin.write(bytes)) await once(child.stdin, 'drain');
    };
    await write('{"id":1,"method":"initialize","params":{}}\r\n');
    output.update('{"id":1,"result":{}}\r\n');
    const [first] = await hello;
    const [initial] = await once(first, 'message', { signal: AbortSignal.timeout(5000) });
    assert.equal(JSON.parse(initial).type, 'hello');
    first.pause();
    const recovered = once(sockets, 'connection', { signal: AbortSignal.timeout(25000) }).then(
      async ([ws]) => {
        const [frame] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) });
        return JSON.parse(frame);
      }
    );
    recovered.catch(() => {});
    const payload = 'x'.repeat(65536);
    for (let i = 0; i < 384; i++) {
      const record = Buffer.from(
        JSON.stringify({ method: 'fixture/delta', params: { i, payload } }) +
          (i % 2 ? '\r\n' : '\n')
      );
      output.update(record);
      await write(record);
    }
    const next = await recovered;
    assert.equal(next.ownerId, JSON.parse(initial).ownerId);
    assert.equal(next.reconnecting, true);
    first.resume();
    for (const fragment of [
      Buffer.from(' \t\r\nnull\n{"value":"'),
      Buffer.from([0xf0, 0x9f]),
      Buffer.from([0x8c, 0x8d]),
      Buffer.from('"}\r\n'),
      Buffer.from([255, 10, 65, 66])
    ]) {
      output.update(fragment);
      await write(fragment);
    }
    child.stdin.end();
    assert.equal((await closed)[0], 0);
    assert.deepEqual(
      { input: diagnostic, output: received.digest('hex') },
      { input: input.digest('hex'), output: output.digest('hex') }
    );
  }
);
