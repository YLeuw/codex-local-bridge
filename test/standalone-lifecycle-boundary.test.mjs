import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { parse } from 'acorn';
import { createBridgeServer, createBrowserBoundary } from '../src/http-server.mjs';
import { createServerWriterBarrier } from '../src/server-writer-barrier.mjs';

const backendToken = 'synthetic-backend-token-123456789012';
const hostToken = 'synthetic-host-token-123456789012345';
const browserToken = 'synthetic-browser-token-1234567890123';
const barrierId = '11111111-2222-4333-8444-555555555555';
const otherId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const managedIdentity = '12345678-1234-4234-8234-123456789abc';
const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
const serverNode = ast.body.find(
  (node) =>
    node.type === 'ExportNamedDeclaration' &&
    node.declaration?.declarations?.some((item) => item.id.name === 'server')
);
const serverCall = serverNode.declaration.declarations.find(
  (item) => item.id.name === 'server'
).init;
const option = serverCall.arguments[0].properties.find(
  (item) => item.key.name === 'localInstallation'
).value;
const health = ast.body.find(
  (node) => node.type === 'FunctionDeclaration' && node.id.name === 'localHealth'
);
assert.ok(option && health, 'Use the actual loaded-server lifecycle option and health function');

function deferred() {
  let resolve;
  return {
    promise: new Promise((done) => {
      resolve = done;
    }),
    resolve: (value) => resolve(value)
  };
}

async function fixture(
  t,
  {
    managedId,
    hostControlToken = hostToken,
    backendCredential = backendToken,
    browserCredential = browserToken
  } = {}
) {
  const calls = [],
    suspended = deferred(),
    quiesced = deferred();
  const ROOT = path.join(os.tmpdir(), 'synthetic-standalone-installation-root');
  const service = {
    maintenance: false,
    queues: { suspended: false },
    queueOperations: new Map(),
    stop() {
      calls.push('native-stop');
    },
    rpc: {
      close() {
        calls.push('native-close');
      }
    }
  };
  const scheduler = {
    started: true,
    stop() {
      this.started = false;
      calls.push('scheduler-suspended');
      suspended.resolve();
    },
    start() {
      this.started = true;
      calls.push('scheduler-resumed');
    },
    whenIdle: async () => {}
  };
  const pausable = (name) => ({
    pause() {
      calls.push(`${name}-paused`);
      return { name };
    },
    resume(snapshot) {
      assert.equal(snapshot.name, name);
      calls.push(`${name}-resumed`);
    }
  });
  const automaticMaintenance = pausable('backup'),
    uploadLifecycle = pausable('uploads');
  const journal = { inflight: new Map(), writing: Promise.resolve() };
  const maintenance = {
    busy: false,
    resumeAfterSuspension() {
      service.maintenance = false;
      service.queues.suspended = false;
    }
  };
  const supervisor = {
    operation: Promise.resolve(),
    flush() {
      calls.push('supervisor-flushed');
    }
  };
  const context = vm.createContext({
    ROOT,
    path,
    crypto,
    process: { pid: 12345 },
    managedId,
    backendToken: backendCredential,
    accessToken: browserCredential,
    hostControlToken,
    version: 'synthetic-version',
    rpc: { ready: true },
    ownerHub: { routes: new Map([['native_chat', {}]]) },
    lifecycleMaintenance: false,
    restoreBlocked: false,
    shuttingDown: false,
    service,
    scheduler,
    automaticMaintenance,
    uploadLifecycle,
    journal,
    maintenance,
    supervisor,
    nativeFallback: { pending: new Map() },
    browserMutations: new Set(),
    pendingPromptWrites: new Set(),
    quiesceWriters: async () => {
      calls.push('quiesce-fixture-only');
    },
    shutdownBridge: () => {
      calls.push('shutdown-fixture-only');
      quiesced.resolve();
    }
  });
  const barrier = createServerWriterBarrier({
    service: () => service,
    scheduler,
    automaticMaintenance,
    uploadLifecycle,
    journal,
    maintenance,
    supervisor: () => supervisor,
    background: () => [],
    blocked: () => context.lifecycleMaintenance,
    setBlocked: (value) => {
      context.lifecycleMaintenance = value;
    },
    canResume: async () => !context.shuttingDown && !context.restoreBlocked
  });
  context.writerBarrier = barrier;
  vm.runInContext(source.slice(health.start, health.end), context);
  const localInstallation = vm.runInContext(
    '(' + source.slice(option.start, option.end) + ')',
    context
  );
  const config = { publicOrigin: 'https://phone.example' };
  const boundary = createBrowserBoundary({
    config,
    accessToken: browserCredential,
    allowedHosts: new Set(['127.0.0.1', 'localhost', 'phone.example'])
  });
  const server = createBridgeServer({
    config,
    accessToken: browserCredential,
    boundary,
    installationRoot: ROOT,
    clients: new Set(),
    threadStreams: {},
    streamId: 'fixture',
    nextRevision: () => 1,
    dispatch: async (_req, method, url) => {
      if (method === 'GET' && url.pathname === '/api/status') return { phoneAvailable: true };
      throw Error('Browser dispatch must not receive lifecycle control');
    },
    localInstallation
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const writes = [];
  t.after(async () => {
    for (const write of writes) write.resolve();
    journal.inflight.clear();
    await new Promise((resolve) => server.close(resolve));
  });
  const request = (
    route,
    {
      token = managedId ? hostToken : backendCredential,
      headers = {},
      body,
      method = route.endsWith('/health') || route.includes('/status') ? 'GET' : 'POST'
    } = {}
  ) =>
    new Promise((resolve, reject) => {
      const bytes = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        `http://127.0.0.1:${server.address().port}${route}`,
        {
          method,
          signal: AbortSignal.timeout(3000),
          headers: {
            ...(token == null ? {} : { Authorization: 'Bearer ' + token }),
            ...headers,
            ...(bytes
              ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes) }
              : {})
          }
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString()) })
          );
        }
      );
      req.on('error', reject);
      req.end(bytes);
    });
  return {
    request,
    calls,
    context,
    barrier,
    service,
    scheduler,
    suspended,
    quiesced,
    ROOT,
    admitWrite() {
      const pending = deferred();
      writes.push(pending);
      journal.inflight.set('synthetic_admitted_write', { promise: pending.promise });
      return () => {
        journal.inflight.delete('synthetic_admitted_write');
        pending.resolve();
      };
    }
  };
}

test('standalone loaded server exposes explicit local identity only with backend authority', async (t) => {
  const f = await fixture(t);
  const response = await f.request('/api/local-install/health');
  assert.equal(response.status, 200);
  assert.equal(response.value.installationMode, 'standalone');
  assert.equal(response.value.installationId, null);
  assert.equal(response.value.payloadId, null);
  assert.equal(
    response.value.rootFingerprint,
    crypto.createHash('sha256').update(f.ROOT.toLowerCase()).digest('hex').slice(0, 16)
  );
  assert.equal(response.value.role, 'web');
  assert.equal(response.value.nativeConnected, true);
  assert.equal(response.value.writerBarrierVersion, 1);
  assert.equal((await f.request('/api/local-install/health', { token: browserToken })).status, 403);
  assert.equal((await f.request('/api/local-install/health', { token: hostToken })).status, 403);
  assert.deepEqual(f.calls, []);
});

test('standalone barrier waits admitted writes and remains held after response until its original release', async (t) => {
  const f = await fixture(t),
    settleWrite = f.admitWrite();
  let settled = false;
  const acquiring = f
    .request('/api/local-install/drain/acquire', { body: { barrierId } })
    .then((value) => {
      settled = true;
      return value;
    });
  const first = await Promise.race([
    f.suspended.promise.then(() => ({ suspended: true })),
    acquiring.then((response) => ({ response }))
  ]);
  if (!first.suspended)
    assert.equal(
      first.response.status,
      200,
      'Standalone acquisition must reach the actual writer barrier'
    );
  assert.equal(f.context.lifecycleMaintenance, true);
  assert.equal(f.service.queues.suspended, true);
  await new Promise(setImmediate);
  assert.equal(settled, false, 'An already admitted write must settle before HTTP confirms drain');
  settleWrite();
  const acquired = await acquiring;
  assert.equal(acquired.status, 200);
  assert.deepEqual(acquired.value.writerBarrier, { id: barrierId, state: 'held' });
  await new Promise(setImmediate);
  const status = await f.request('/api/local-install/drain/status');
  assert.equal(status.status, 200);
  assert.deepEqual(status.value.writerBarrier, { id: barrierId, state: 'held' });
  assert.equal(f.context.lifecycleMaintenance, true);
  assert.equal(
    (await f.request('/api/local-install/drain/release', { body: { barrierId: otherId } })).status,
    409
  );
  assert.equal(f.context.lifecycleMaintenance, true);
  const released = await f.request('/api/local-install/drain/release', { body: { barrierId } });
  assert.equal(released.status, 200);
  assert.deepEqual(released.value.writerBarrier, { id: barrierId, state: 'idle' });
  assert.equal(f.context.lifecycleMaintenance, false);
  assert.equal(f.service.queues.suspended, false);
  assert.equal(f.scheduler.started, true);
  assert.equal(
    (await f.request('/api/local-install/drain/acquire', { body: { barrierId } })).status,
    409
  );
  assert.ok(
    f.calls.every(
      (call) =>
        !['native-stop', 'native-close', 'shutdown-fixture-only', 'quiesce-fixture-only'].includes(
          call
        )
    )
  );
});

test('standalone lifecycle rejects wrong authority, origin, forwarded requests and public host', async (t) => {
  const f = await fixture(t);
  const invalid = [
    { token: null },
    { token: browserToken },
    { token: hostToken },
    { headers: { Origin: 'https://phone.example' } },
    { headers: { Origin: '' } },
    { headers: { Origin: 'http://localhost' } },
    { headers: { 'X-Forwarded-Proto': 'https' } },
    { headers: { 'X-Forwarded-For': '127.0.0.1' } },
    { headers: { Forwarded: 'for=127.0.0.1' } },
    { headers: { Host: 'phone.example' } }
  ];
  for (const options of invalid) {
    for (const route of [
      '/api/local-install/health',
      '/api/local-install/drain/acquire',
      '/api/local-install/drain/release',
      '/api/local-install/quiesce'
    ]) {
      assert.equal((await f.request(route, { ...options, body: { barrierId } })).status, 403);
    }
  }
  assert.deepEqual(f.calls, []);
});

test('managed lifecycle remains host-token only without backend or browser fallback', async (t) => {
  const f = await fixture(t, { managedId: managedIdentity });
  assert.equal((await f.request('/api/local-install/health')).status, 200);
  for (const token of [null, backendToken, browserToken]) {
    assert.equal((await f.request('/api/local-install/health', { token })).status, 403);
  }
  const missing = await fixture(t, { managedId: managedIdentity, hostControlToken: null });
  assert.equal(
    (await missing.request('/api/local-install/health', { token: backendToken })).status,
    403
  );
  assert.deepEqual(f.calls, []);
  assert.deepEqual(missing.calls, []);
});

test('managed health retains managed payload identity and adds explicit mode and root fingerprint', async (t) => {
  const f = await fixture(t, { managedId: managedIdentity });
  const response = await f.request('/api/local-install/health');
  assert.equal(response.status, 200);
  assert.equal(response.value.installationMode, 'managed');
  assert.equal(response.value.installationId, managedIdentity);
  assert.equal(response.value.payloadId, path.basename(f.ROOT));
  assert.equal(
    response.value.rootFingerprint,
    crypto.createHash('sha256').update(f.ROOT.toLowerCase()).digest('hex').slice(0, 16)
  );
});

test('standalone quiesce invokes only fixture shutdown callback after response', async (t) => {
  const f = await fixture(t);
  const response = await f.request('/api/local-install/quiesce');
  assert.equal(response.status, 200);
  assert.equal(response.value.quiesced, true);
  await f.quiesced.promise;
  assert.deepEqual(f.calls, ['quiesce-fixture-only', 'shutdown-fixture-only']);
  assert.equal(f.context.lifecycleMaintenance, true);
});

test('standalone aliased backend and browser authority disables local control without changing phone access', async (t) => {
  const f = await fixture(t, { backendCredential: browserToken });
  assert.equal((await f.request('/api/local-install/health')).status, 404);
  assert.equal(
    (await f.request('/api/local-install/drain/acquire', { body: { barrierId } })).status,
    404
  );
  assert.equal(f.context.backendToken, browserToken);
  assert.equal(f.context.accessToken, browserToken);
  const phone = await f.request('/api/status', { token: browserToken });
  assert.equal(phone.status, 200);
  assert.deepEqual(phone.value, { phoneAvailable: true });
  assert.deepEqual(f.calls, []);
});

for (const alias of [browserToken, backendToken]) {
  test(
    'managed host authority aliased to another credential disables local control without fallback: ' +
      (alias === browserToken ? 'browser' : 'backend'),
    async (t) => {
      const f = await fixture(t, { managedId: managedIdentity, hostControlToken: alias });
      for (const token of [alias, hostToken, backendToken, browserToken]) {
        assert.equal((await f.request('/api/local-install/health', { token })).status, 404);
      }
      assert.equal(f.context.hostControlToken, alias);
      assert.equal(f.context.backendToken, backendToken);
      assert.equal(f.context.accessToken, browserToken);
      const phone = await f.request('/api/status', { token: browserToken });
      assert.equal(phone.status, 200);
      assert.deepEqual(phone.value, { phoneAvailable: true });
      assert.deepEqual(f.calls, []);
    }
  );
}

test('managed lifecycle rejects a present but empty browser Origin header', async (t) => {
  const f = await fixture(t, { managedId: managedIdentity });
  for (const route of [
    '/api/local-install/health',
    '/api/local-install/drain/acquire',
    '/api/local-install/drain/release',
    '/api/local-install/quiesce'
  ]) {
    assert.equal(
      (await f.request(route, { headers: { Origin: '' }, body: { barrierId } })).status,
      403
    );
  }
  assert.deepEqual(f.calls, []);
});

const startupGuard = ast.body.find(
  (node) =>
    node.type === 'IfStatement' &&
    source
      .slice(node.start, node.end)
      .includes('An explicit owned installation identity is required.')
);
assert.ok(startupGuard, 'Use the actual startup identity gate before any lifecycle exposure');
function startupIdentity({ managedId, managedRoot, argv = ['node', 'server.mjs'] } = {}) {
  const calls = [];
  const context = vm.createContext({
    managedId,
    managedRoot,
    process: { argv },
    fs: {
      readFileSync() {
        calls.push('filesystem');
        throw Error('Filesystem accessed before identity validation');
      }
    },
    readCredential() {
      calls.push('credential');
      throw Error('Credential accessed before identity validation');
    }
  });
  return {
    calls,
    run: () => vm.runInContext(source.slice(startupGuard.start, startupGuard.end), context)
  };
}
for (const [label, markers] of [
  ['empty installation ID', { managedId: '' }],
  ['installation root without ID', { managedRoot: 'synthetic-managed-root' }],
  ['empty root without ID', { managedRoot: '' }],
  ['installation argument without identity', { argv: ['node', 'server.mjs', '--installation-id'] }],
  [
    'installation argument value without environment identity',
    { argv: ['node', 'server.mjs', '--installation-id', managedIdentity] }
  ]
]) {
  test('managed startup marker never falls through to standalone authority: ' + label, () => {
    const f = startupIdentity(markers);
    assert.throws(f.run, /explicit owned installation identity/i);
    assert.deepEqual(f.calls, [], 'Reject identity before filesystem, credentials or native work');
  });
}
test('unmarked standalone startup skips managed identity filesystem operations', () => {
  const f = startupIdentity();
  assert.doesNotThrow(f.run);
  assert.deepEqual(f.calls, []);
});
