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

const thread = 'synthetic-composer-thread';
const baseRoute = `/api/threads/${thread}/composer-attempts`;
const canary = 'SYNTHETIC_COMPOSER_RELOAD_SECRET_93471';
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
  'isolated Windows server preserves signed composer intents independently of backend readiness',
  { skip: process.platform !== 'win32', timeout: 90000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-composer-server-'));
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
      assert.ok(path.basename(actual).startsWith('bridge-composer-server-'));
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
              name: 'Synthetic composer',
              status: { type: 'active' },
              turns: []
            }
          };
        if (message.method === 'thread/list' || message.method === 'thread/loaded/list')
          result = { data: [], nextCursor: null };
        if (message.method === 'thread/turns/list')
          result = { data: [{ id: 'synthetic-active-turn', status: 'inProgress', items: [] }] };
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
    await t.test('live diagnostics require sign-in and return aggregate counts only', async () => {
      const denied = await fetch(base + '/api/metrics', { headers: { Origin: base } });
      assert.equal(denied.status, 401);
      const metrics = await localDeviceRead(runtime, '/api/metrics');
      assert.deepEqual(Object.keys(metrics).sort(), [
        'catchUpMs', 'coalesced', 'disconnects', 'queue', 'receipts'
      ]);
      assert.equal(metrics.queue.observed, 0);
      assert.equal(metrics.receipts.uncertain, 0);
      assert.ok(!JSON.stringify(metrics).includes(token));
    });
    const file = path.join(runtime, 'composer-intents.cbe');
    const delivery = {
      requestId: crypto.randomUUID(),
      text: canary,
      mode: 'queue',
      attachments: []
    };
    const preparation = { requestId: crypto.randomUUID(), delivery };
    await t.test(
      'unsigned and unapproved preparation and acknowledgement persist no composer state',
      async () => {
        for (const [route, body] of [
          [baseRoute, preparation],
          [baseRoute + '/ack', { requestId: crypto.randomUUID(), intentId: delivery.requestId }]
        ])
          assert.equal((await request(route, body)).status, 403);
        const challenge = await (await request('/api/devices/challenge')).json();
        const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const { kty, crv, x, y } = pair.publicKey.export({ format: 'jwk' });
        const fields = {
          publicJwk: { kty, crv, x, y },
          name: 'Synthetic pending browser',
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
        for (const [route, body] of [
          [baseRoute, preparation],
          [baseRoute + '/ack', { requestId: crypto.randomUUID(), intentId: delivery.requestId }]
        ]) {
          const result = await request(route, body, proof);
          assert.equal(result.status, 403);
        }
        assert.equal(fs.existsSync(file), false);
        assert.equal(
          calls.filter((call) =>
            ['turn/start', 'turn/steer', 'thread/queue/add'].includes(call.method)
          ).length,
          0
        );
      }
    );
    await t.test(
      'approved prepare and passive list work while the backend is disconnected',
      async () => {
        online = false;
        for (const ws of backend.clients) ws.terminate();
        await until(status, (value) => value.backendReady === false);
        const saved = await localDeviceRequest(runtime, baseRoute, preparation);
        assert.equal(saved.body.requestId, delivery.requestId);
        const listed = await localDeviceRead(runtime, baseRoute);
        assert.equal(listed.intents[0].body.text, canary);
        const bytes = fs.readFileSync(file);
        assert.ok(isProtected(bytes));
        assert.equal(bytes.includes(Buffer.from(canary)), false);
        const cipher = loadStorageCipher(runtime);
        assert.equal(
          JSON.parse(readProtectedFile(file, cipher)).records[0].intentId,
          delivery.requestId
        );
        await assert.rejects(
          localDeviceRequest(runtime, baseRoute + '/ack', {
            requestId: crypto.randomUUID(),
            intentId: delivery.requestId
          }),
          (error) => error.status === 409
        );
      }
    );
    online = true;
    await until(status, (value) => value.backendReady === true, 45000);
    await t.test(
      'another signed mutation cannot consume a protected delivery identity',
      async () => {
        const reserved = {
          requestId: crypto.randomUUID(),
          text: 'Synthetic separately reserved message',
          mode: 'queue',
          attachments: []
        };
        await localDeviceRequest(runtime, baseRoute, {
          requestId: crypto.randomUUID(),
          delivery: reserved
        });
        const before = calls.length;
        await assert.rejects(
          localDeviceRequest(runtime, `/api/threads/${thread}/stop`, {
            requestId: reserved.requestId,
            turnId: 'synthetic-active-turn'
          }),
          (error) => error.status === 409
        );
        assert.equal(
          calls.length,
          before,
          'reserved identity must be refused before backend Stop reads or writes'
        );
        assert.equal(
          readReceiptFile(path.join(runtime, 'receipts.jsonl'), {
            cipher: loadStorageCipher(runtime)
          }).entries.has(reserved.requestId),
          false
        );
        const accepted = await localDeviceRequest(runtime, `/api/threads/${thread}/send`, reserved);
        assert.equal(accepted.status, 'queued');
      }
    );
    await t.test(
      'matching signed sends deduplicate and only authoritative completion permits ACK',
      async () => {
        const send = `/api/threads/${thread}/send`;
        await assert.rejects(
          localDeviceRequest(runtime, send, { ...delivery, text: canary + '-changed' }),
          (error) => error.status === 409
        );
        const first = await localDeviceRequest(runtime, send, delivery),
          second = await localDeviceRequest(runtime, send, delivery);
        assert.deepEqual(second, first);
        assert.equal(
          calls.filter(
            (call) =>
              call.method === 'thread/queue/add' &&
              call.params.clientUserMessageId === delivery.requestId
          ).length,
          1
        );
        await assert.rejects(
          localDeviceRequest(runtime, baseRoute + '/ack', {
            requestId: crypto.randomUUID(),
            intentId: delivery.requestId,
            receipt: { state: 'complete' }
          }),
          (error) => error.status === 400
        );
        assert.ok(
          (await localDeviceRead(runtime, baseRoute)).intents.some(
            (row) => row.intentId === delivery.requestId
          )
        );
        await localDeviceRequest(runtime, baseRoute + '/ack', {
          requestId: crypto.randomUUID(),
          intentId: delivery.requestId
        });
        assert.ok(
          !(await localDeviceRead(runtime, baseRoute)).intents.some(
            (row) => row.intentId === delivery.requestId
          )
        );
      }
    );
    await t.test(
      'legacy ACK without a draft revision cannot forget a matching persisted delivered draft',
      async () => {
        const original = {
          requestId: crypto.randomUUID(),
          text: 'Synthetic departed draft',
          mode: 'queue',
          attachments: []
        };
        await localDeviceRequest(runtime, baseRoute, {
          requestId: crypto.randomUUID(),
          delivery: original
        });
        const draftPath = `/api/threads/${thread}/draft`;
        const current = await localDeviceRead(runtime, draftPath);
        const saved = await localDeviceRequest(runtime, draftPath, {
          requestId: crypto.randomUUID(),
          text: original.text,
          attachments: [],
          expectedRevision: current.draft?.revision ?? null,
          nativeRevision: null
        });
        await localDeviceRequest(runtime, `/api/threads/${thread}/send`, original);
        const before = calls.length;
        const refused = await localDeviceRequest(runtime, baseRoute + '/ack', {
          requestId: crypto.randomUUID(),
          intentId: original.requestId
        });
        assert.equal(calls.length, before, 'Refused retirement must not invoke native RPC');
        assert.equal(refused.status, 'draft_changed');
        assert.equal((await localDeviceRead(runtime, draftPath)).draft.text, original.text);
        assert.ok(
          (await localDeviceRead(runtime, baseRoute)).intents.some(
            (row) => row.intentId === original.requestId
          )
        );
        const ack = {
          requestId: crypto.randomUUID(),
          intentId: original.requestId,
          expectedDraftRevision: saved.draft.revision
        };
        const beforeRetirement = calls.length;
        const retired = await localDeviceRequest(runtime, baseRoute + '/ack', ack);
        assert.equal(
          calls.length,
          beforeRetirement,
          'Bridge-only retirement must not invoke native RPC'
        );
        assert.equal(retired.status, 'acknowledged');
        assert.equal(retired.draft.text, '');
        assert.deepEqual(retired.draftRetirement, { baseRevision: saved.draft.revision });
        assert.deepEqual(await localDeviceRequest(runtime, baseRoute + '/ack', ack), retired);
        assert.equal(calls.length, beforeRetirement, 'Repeated ACK must not invoke native RPC');
        assert.equal((await localDeviceRead(runtime, draftPath)).draft.text, '');
      }
    );
    await t.test(
      'ACK preserves a newer protected draft instead of clearing it using original content',
      async () => {
        const original = {
          requestId: crypto.randomUUID(),
          text: 'Synthetic older delivered draft',
          mode: 'queue',
          attachments: []
        };
        await localDeviceRequest(runtime, baseRoute, {
          requestId: crypto.randomUUID(),
          delivery: original
        });
        const draftPath = `/api/threads/${thread}/draft`,
          current = await localDeviceRead(runtime, draftPath);
        const saved = await localDeviceRequest(runtime, draftPath, {
          requestId: crypto.randomUUID(),
          text: original.text,
          attachments: [],
          expectedRevision: current.draft?.revision ?? null,
          nativeRevision: null
        });
        await localDeviceRequest(runtime, `/api/threads/${thread}/send`, original);
        const newer = await localDeviceRequest(runtime, draftPath, {
          requestId: crypto.randomUUID(),
          text: 'Synthetic newer user draft',
          attachments: [],
          expectedRevision: saved.draft.revision,
          nativeRevision: null
        });
        const result = await localDeviceRequest(runtime, baseRoute + '/ack', {
          requestId: crypto.randomUUID(),
          intentId: original.requestId,
          expectedDraftRevision: saved.draft.revision
        });
        assert.equal(result.status, 'acknowledged');
        assert.equal(result.draft.revision, newer.draft.revision);
        assert.equal(Object.hasOwn(result, 'draftRetirement'), false);
        assert.equal(
          (await localDeviceRead(runtime, draftPath)).draft.text,
          'Synthetic newer user draft'
        );
        assert.equal(
          (await localDeviceRead(runtime, baseRoute)).intents.some(
            (row) => row.intentId === original.requestId
          ),
          false
        );
      }
    );
    await t.test(
      'ACK retains identical content saved at a newer revision until explicitly reconciled',
      async () => {
        const original = {
          requestId: crypto.randomUUID(),
          text: 'Synthetic same-content draft',
          mode: 'queue',
          attachments: []
        };
        await localDeviceRequest(runtime, baseRoute, {
          requestId: crypto.randomUUID(),
          delivery: original
        });
        const draftPath = `/api/threads/${thread}/draft`,
          current = await localDeviceRead(runtime, draftPath);
        const saved = await localDeviceRequest(runtime, draftPath, {
          requestId: crypto.randomUUID(),
          text: original.text,
          attachments: [],
          expectedRevision: current.draft.revision,
          nativeRevision: null
        });
        await localDeviceRequest(runtime, `/api/threads/${thread}/send`, original);
        const newer = await localDeviceRequest(runtime, draftPath, {
          requestId: crypto.randomUUID(),
          text: original.text,
          attachments: [],
          expectedRevision: saved.draft.revision,
          nativeRevision: null
        });
        const result = await localDeviceRequest(runtime, baseRoute + '/ack', {
          requestId: crypto.randomUUID(),
          intentId: original.requestId,
          expectedDraftRevision: saved.draft.revision
        });
        assert.equal(result.status, 'draft_changed');
        assert.deepEqual(result.draft, newer.draft);
        assert.equal(Object.hasOwn(result, 'draftRetirement'), false);
        const persisted = (await localDeviceRead(runtime, draftPath)).draft;
        assert.equal(persisted.text, original.text);
        assert.equal(persisted.revision, newer.draft.revision);
        assert.ok(
          (await localDeviceRead(runtime, baseRoute)).intents.some(
            (row) => row.intentId === original.requestId
          )
        );
      }
    );
    t.diagnostic('Synthetic server stderr bytes (no content): ' + errorBytes);
  }
);
