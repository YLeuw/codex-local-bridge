import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { localDeviceRequest, localDeviceRead } from '../scripts/device-control.mjs';
import { canonicalDevicePayload } from '../src/device-attribution.mjs';
import { loadStorageCipher, isProtected, readProtectedFile } from '../src/protected-storage.mjs';
import { readReceiptFile } from '../src/receipt-store.mjs';

const thread = 'synthetic-stop-thread';
const baseRoute = `/api/threads/${thread}/stop`;
const canary = 'SYNTHETIC_STOP_TURN_SECRET_93471';
async function until(read, predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const result = await read();
      if (predicate(result)) return result;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw Error('Synthetic server readiness condition did not settle.');
}

test(
  'isolated Windows server retains authenticated Stop receipts across backend loss',
  { skip: process.platform !== 'win32', timeout: 90000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stop-server-'));
    let child,
      online = true;
    const calls = [],
      queue = [],
      backend = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(backend, 'listening');
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
      for (const ws of backend.clients) ws.terminate();
      await new Promise((resolve) => backend.close(resolve));
      const actual = fs.realpathSync(root);
      assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
      assert.ok(path.basename(actual).startsWith('bridge-stop-server-'));
      fs.rmSync(actual, { recursive: true });
    });
    backend.on('connection', (ws) => {
      if (!online) return ws.terminate();
      ws.on('message', (raw) => {
        const message = JSON.parse(raw);
        if (message.id === undefined) return;
        calls.push(message);
        let result = {};
        if (message.method === 'thread/read')
          result = {
            thread: {
              id: thread,
              name: 'Synthetic Stop',
              status: { type: 'active' },
              turns: []
            }
          };
        if (message.method === 'thread/list' || message.method === 'thread/loaded/list')
          result = { data: [], nextCursor: null };
        if (message.method === 'thread/turns/list')
          result = { data: [{ id: canary, status: 'inProgress', items: [] }] };
        if (message.method === 'thread/queue/list') result = { data: queue, nextCursor: null };
        if (message.method === 'thread/queue/add') {
          const row = {
            id: 'synthetic-queue-' + queue.length,
            clientUserMessageId: message.params.clientUserMessageId,
            input: message.params.input
          };
          queue.push(row);
          result = { queuedSubmission: row };
        }
        if (message.method === 'thread/goal/get') result = { goal: null };
        ws.send(JSON.stringify({ id: message.id, result }));
      });
    });
    for (const name of ['src', 'public', 'editor-owner'])
      fs.cpSync(name, path.join(root, name), { recursive: true });
    fs.copyFileSync('package.json', path.join(root, 'package.json'));
    fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
    const runtime = path.join(root, 'runtime');
    fs.mkdirSync(runtime);
    for (const folder of ['fake-appdata', 'fake-codex', 'fake-local'])
      fs.mkdirSync(path.join(root, folder));
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    const token = crypto.randomBytes(32).toString('base64url');
    for (const name of ['access-token', 'backend-token'])
      fs.writeFileSync(path.join(runtime, name), token);
    const config = {
      codexPath: process.execPath,
      workspaces: [root],
      webHost: '127.0.0.1',
      webPort: port,
      backendHost: '127.0.0.1',
      backendPort: backend.address().port,
      automaticBackups: false
    };
    fs.writeFileSync(path.join(runtime, 'config.json'), JSON.stringify(config));
    // An alive synthetic owner prevents recovery from spawning a replacement.
    // It is never stopped by this fixture; only the child handle below is killed.
    fs.writeFileSync(
      path.join(runtime, 'backend.json'),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        url: `ws://127.0.0.1:${config.backendPort}`
      })
    );
    child = spawn(process.execPath, ['src/server.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        CODEX_BRIDGE_DATA_DIR: runtime,
        BRIDGE_RUNTIME_DIR: runtime,
        APPDATA: path.join(root, 'fake-appdata'),
        LOCALAPPDATA: path.join(root, 'fake-local'),
        CODEX_HOME: path.join(root, 'fake-codex')
      },
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let errorBytes = 0;
    child.stderr.on('data', (bytes) => {
      errorBytes += bytes.length;
    });
    const base = `http://127.0.0.1:${port}`,
      headers = {
        Authorization: 'Bearer ' + token,
        Origin: base,
        'Content-Type': 'application/json'
      };
    const request = (route, body, proof) =>
      fetch(base + route, {
        headers: {
          ...headers,
          ...(proof ? { 'X-Bridge-Device-Proof': JSON.stringify(proof) } : {})
        },
        signal: AbortSignal.timeout(5000),
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {})
      });
    const status = () => localDeviceRead(runtime, '/api/status');
    await until(status, (value) => value.backendReady === true);
    const stop = { requestId: crypto.randomUUID(), turnId: canary };
    await t.test(
      'unsigned and unapproved Stop mutations cannot interrupt or persist receipts',
      async () => {
        assert.equal((await request(baseRoute, stop)).status, 403);
        const challenge = await (await request('/api/devices/challenge')).json();
        const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const { kty, crv, x, y } = pair.publicKey.export({ format: 'jwk' });
        const fields = {
          publicJwk: { kty, crv, x, y },
          name: 'Synthetic pending Stop browser',
          fingerprint: {}
        };
        const signature = crypto
          .sign(
            'sha256',
            Buffer.from(canonicalDevicePayload({ ...challenge.payload, ...fields })),
            { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }
          )
          .toString('hex');
        const enrolled = await (
          await request('/api/devices/enroll', {
            challengeId: challenge.challengeId,
            ...fields,
            signature
          })
        ).json();
        assert.equal(enrolled.status, 'pending');
        const proof = { deviceId: enrolled.id, nonce: 'a'.repeat(64), signature: 'b'.repeat(128) };
        assert.equal((await request(baseRoute, stop, proof)).status, 403);
        assert.equal(calls.filter((call) => call.method === 'turn/interrupt').length, 0);
        const file = path.join(runtime, 'receipts.jsonl');
        if (fs.existsSync(file))
          assert.equal(
            readReceiptFile(file, { cipher: loadStorageCipher(runtime) }).entries.has(
              stop.requestId
            ),
            false
          );
      }
    );
    const result = await localDeviceRequest(runtime, baseRoute, stop);
    assert.equal(result.status, 'stop_requested');
    await t.test(
      'confirmed Stop metadata is protected and reopens with its original target',
      async () => {
        const file = path.join(runtime, 'receipts.jsonl'),
          bytes = fs.readFileSync(file),
          cipher = loadStorageCipher(runtime);
        assert.equal(bytes.includes(Buffer.from(canary)), false);
        assert.equal(bytes.includes(Buffer.from(stop.requestId)), false);
        const saved = readReceiptFile(file, { cipher }).entries.get(stop.requestId);
        assert.equal(saved.operation, 'stop:' + thread);
        assert.equal(saved.state, 'complete');
        assert.equal(saved.result.turnId, canary);
        assert.equal(calls.filter((call) => call.method === 'turn/interrupt').length, 1);
      }
    );
    await t.test(
      'a changed body under the same Stop identity is rejected without another interrupt',
      async () => {
        await assert.rejects(
          localDeviceRequest(runtime, baseRoute, { ...stop, turnId: 'different-target' }),
          (error) => error.status === 409
        );
        assert.equal(calls.filter((call) => call.method === 'turn/interrupt').length, 1);
      }
    );
    online = false;
    for (const ws of backend.clients) ws.terminate();
    await until(status, (value) => value.backendReady === false);
    await t.test(
      'offline original Stop retry returns its cached completion without native RPC',
      async () => {
        const before = calls.length;
        assert.deepEqual(await localDeviceRequest(runtime, baseRoute, stop), result);
        assert.equal(calls.length, before);
      }
    );
    await t.test(
      'offline passive Stop recovery exposes only the authoritative original record without RPC',
      async () => {
        const before = calls.length;
        const recovered = await localDeviceRead(runtime, `/api/threads/${thread}/stop-attempts`);
        assert.equal(recovered.data.length, 1);
        assert.equal(recovered.data[0].threadId, thread);
        assert.deepEqual(recovered.data[0].body, stop);
        assert.equal(recovered.data[0].receipt.state, 'complete');
        assert.deepEqual(recovered.data[0].receipt.result, result);
        assert.equal(calls.length, before);
      }
    );
    t.diagnostic('Synthetic server stderr bytes (no content): ' + errorBytes);
  }
);
