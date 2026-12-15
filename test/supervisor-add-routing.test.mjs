import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { parse } from 'acorn';
import { prepareSupervisorRequest } from '../scripts/chat-supervisor.mjs';
import { StorageCipher, readProtectedFile, isProtected } from '../src/protected-storage.mjs';
import { Journal, HttpError } from '../src/journal.mjs';
import { messageTextRoute } from '../src/service.mjs';
import { createBrowserBoundary, createBridgeServer } from '../src/http-server.mjs';

const parent = 'synthetic_main',
  workers = ['synthetic_worker_one', 'synthetic_worker_two'];
const body = {
  requestId: 'original_add_request_12345',
  activation: 'bridge-supervisor',
  parentThreadId: parent,
  workers: [
    { title: 'Additional one', text: 'Synthetic additional task one' },
    { title: 'Additional two', text: 'Synthetic additional task two' }
  ]
};
function declaration(file, name) {
  const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
  const node = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
    .body.map((item) => item.declaration || item)
    .find((item) => item.type === 'FunctionDeclaration' && item.id.name === name);
  assert.ok(node);
  return source.slice(node.start, node.end);
}
function storage(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-add-route-'));
  t.after(() => {
    const actual = fs.realpathSync(runtime);
    assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('supervisor-add-route-'));
    fs.rmSync(actual, { recursive: true, force: true });
  });
  return { runtime, cipher: new StorageCipher(Buffer.alloc(32, 71)) };
}
function cli(t, { fail = false } = {}) {
  const { runtime, cipher } = storage(t),
    calls = [],
    logs = [];
  const prepared = prepareSupervisorRequest(runtime, body, { cipher });
  assert.equal(isProtected(fs.readFileSync(prepared.input)), true);
  const context = vm.createContext({
    fs,
    path,
    crypto,
    readProtectedFile,
    loadStorageCipher: () => cipher,
    localDeviceRequest: async (...args) => {
      calls.push(JSON.parse(JSON.stringify(args)));
      if (fail) throw Error('Synthetic uncertain response');
      return {
        workers: [
          { threadId: workers[0], taskText: 'PRIVATE_TASK', pendingTask: 'PRIVATE_PENDING' }
        ]
      };
    },
    console: { log: (value) => logs.push(value) }
  });
  const run = vm.runInContext(
    declaration('../scripts/chat-supervisor.mjs', 'supervisorMain') + ';supervisorMain',
    context
  );
  return { run, runtime, prepared, calls, logs };
}
test('controller adds through the exact protected request and redacts task output', async (t) => {
  const f = cli(t);
  await f.run(['add', '--runtime', f.runtime, '--parent', parent, '--input', f.prepared.input]);
  assert.deepEqual(f.calls, [[f.runtime, `/api/supervisors/${parent}/add`, body]]);
  assert.doesNotMatch(f.logs.join(''), /PRIVATE_TASK|PRIVATE_PENDING/);
});
test('controller add requires encrypted input and refuses prompt arguments', async (t) => {
  const f = cli(t);
  await assert.rejects(
    f.run(['add', '--runtime', f.runtime, '--parent', parent]),
    /encrypted --input/
  );
  await assert.rejects(
    f.run(['add', '--runtime', f.runtime, '--parent', parent, '--text', 'raw prompt']),
    /Invalid supervisor arguments/
  );
  assert.equal(f.calls.length, 0);
});
test('uncertain controller add retains the original durable request on explicit retry', async (t) => {
  const f = cli(t, { fail: true });
  const args = ['add', '--runtime', f.runtime, '--parent', parent, '--input', f.prepared.input];
  await assert.rejects(f.run(args), /Synthetic uncertain response/);
  await assert.rejects(f.run(args), /Synthetic uncertain response/);
  assert.deepEqual(
    f.calls,
    Array.from({ length: 2 }, () => [f.runtime, `/api/supervisors/${parent}/add`, body])
  );
});

async function route(t, { uncertain = false } = {}) {
  const { runtime, cipher } = storage(t),
    calls = [],
    createdChildren = [];
  const journal = new Journal(path.join(runtime, 'receipts.cbe'), { cipher, autoCompact: false });
  const maintenance = { busy: false };
  const context = vm.createContext({
    restoreBlocked: false,
    maintenance,
    lifecycleMaintenance: false,
    HttpError,
    messageTextRoute,
    service: {},
    journal,
    requireBackend: () => {},
    supervisor: {
      add: async (id, value) => {
        calls.push(JSON.parse(JSON.stringify({ id, value })));
        if (uncertain) {
          createdChildren.push('created_before_lost_ack');
          throw new HttpError(
            409,
            'Synthetic child creation needs reconciliation.',
            'delivery_unknown'
          );
        }
        return {
          parentThreadId: id,
          workers: [{ threadId: 'existing_worker' }, ...workers.map((threadId) => ({ threadId }))],
          closed: false
        };
      }
    },
    clientSurface: () => ({ surface: 'synthetic_operator', deviceId: 'synthetic_approved_browser' })
  });
  const dispatch = vm.runInContext(
    declaration('../src/server.mjs', 'dispatchAction') + ';dispatchAction',
    context
  );
  const accessToken = 'synthetic-route-token-1234567890',
    config = { webHost: '127.0.0.1' };
  const boundary = createBrowserBoundary({
    config,
    accessToken,
    allowedHosts: new Set(['127.0.0.1'])
  });
  const server = createBridgeServer({
    config,
    accessToken,
    boundary,
    dispatch,
    clients: new Set(),
    threadStreams: {},
    streamId: 'fixture',
    nextRevision: () => 1
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`,
    target = `/api/supervisors/${parent}/add`;
  const request = (value = body, { authenticated = true, origin = base, method = 'POST' } = {}) =>
    fetch(base + target, {
      method,
      headers: {
        ...(authenticated ? { Authorization: 'Bearer ' + accessToken } : {}),
        Origin: origin,
        'Content-Type': 'application/json'
      },
      ...(method === 'POST' ? { body: JSON.stringify(value) } : {})
    });
  return { request, calls, journal, maintenance, createdChildren };
}
test('HTTP add routes through durable journal and caches the exact original result', async (t) => {
  const f = await route(t);
  const first = await f.request();
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.deepEqual(
    result.workers.map((worker) => worker.threadId),
    ['existing_worker', ...workers]
  );
  assert.deepEqual(await (await f.request()).json(), result);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], { id: parent, value: body });
  const receipt = f.journal.entries.get(body.requestId);
  assert.equal(receipt.operation, `supervisor:add:${parent}`);
  assert.equal(receipt.state, 'complete');
  assert.equal(receipt.client.deviceId, 'synthetic_approved_browser');
  assert.equal(
    (
      await f.request({
        ...body,
        workers: [{ ...body.workers[0], text: 'Different task' }, body.workers[1]]
      })
    ).status,
    409
  );
  assert.equal(f.calls.length, 1);
});
test('HTTP add keeps existing authentication, origin, maintenance and method guards', async (t) => {
  const f = await route(t);
  assert.equal((await f.request(body, { authenticated: false })).status, 401);
  assert.equal((await f.request(body, { origin: 'https://foreign.example' })).status, 403);
  f.maintenance.busy = true;
  assert.equal((await f.request()).status, 503);
  f.maintenance.busy = false;
  assert.equal((await f.request(body, { method: 'GET' })).status, 404);
  assert.equal(f.calls.length, 0);
});

test('uncertain HTTP add preserves its receipt and never recreates a child on retry', async (t) => {
  const f = await route(t, { uncertain: true });
  const first = await f.request();
  assert.equal(first.status, 409);
  assert.equal((await first.json()).code, 'delivery_unknown');
  assert.deepEqual(f.createdChildren, ['created_before_lost_ack']);
  assert.equal(f.calls.length, 1);
  const receipt = structuredClone(f.journal.entries.get(body.requestId));
  assert.equal(receipt.state, 'uncertain');
  assert.equal(receipt.operation, `supervisor:add:${parent}`);

  const retry = await f.request();
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).code, 'delivery_unknown');
  assert.equal(f.calls.length, 1, 'An exact retry cannot invoke child creation again');
  assert.deepEqual(f.createdChildren, ['created_before_lost_ack']);
  assert.deepEqual(f.journal.entries.get(body.requestId), receipt);

  const changed = await f.request({
    ...body,
    workers: [{ ...body.workers[0], text: 'Different task after uncertainty' }, body.workers[1]]
  });
  assert.equal(changed.status, 409);
  assert.match((await changed.json()).error, /different action/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.createdChildren, ['created_before_lost_ack']);
  assert.deepEqual(f.journal.entries.get(body.requestId), receipt);
});
