import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'writer-barrier-boundary-'));
const previous = process.env.CODEX_BRIDGE_DATA_DIR;
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
const { createBridgeServer, createBrowserBoundary } = await import('../src/http-server.mjs');
after(async () => {
  if (previous === undefined) delete process.env.CODEX_BRIDGE_DATA_DIR;
  else process.env.CODEX_BRIDGE_DATA_DIR = previous;
  const actual = await fs.realpath(temporary);
  assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(actual).startsWith('writer-barrier-boundary-'));
  await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const hostToken = 'synthetic-host-token-123456789012345';
const browserToken = 'synthetic-browser-token-1234567890123';
const barrierId = '11111111-2222-4333-8444-555555555555';
const routes = ['/api/local-install/drain/status', '/api/local-install/drain/acquire', '/api/local-install/drain/release'];

async function fixture(t, { supported = true } = {}) {
  const calls = [];
  const status = { barrierId: null, drained: false };
  const localInstallation = {
    token: hostToken,
    health: async () => ({ ok: true }),
    quiesce: async () => { calls.push(['quiesce']); return { ok: true }; },
    onQuiesced: () => calls.push(['shutdown']),
    ...(supported ? {
      drainStatus: async () => { calls.push(['status']); return status; },
      acquireDrain: async id => { calls.push(['acquire', id]); return { barrierId: id, drained: true }; },
      releaseDrain: async id => { calls.push(['release', id]); return { barrierId: id, released: true }; }
    } : {})
  };
  const config = { publicOrigin: 'https://phone.example' };
  const boundary = createBrowserBoundary({ config, accessToken: browserToken,
    allowedHosts: new Set(['127.0.0.1', 'localhost', 'phone.example']) });
  const server = createBridgeServer({ config, accessToken: browserToken, boundary,
    installationRoot: 'synthetic-installation', clients: new Set(),
    threadStreams: { subscribe: () => () => {}, invalidate() {} }, streamId: 'fixture', nextRevision: () => 1,
    dispatch: async () => { throw Error('Browser dispatch must not receive local lifecycle operations'); }, localInstallation });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const request = (route, { headers = { Authorization: 'Bearer ' + hostToken }, body,
    method = route.includes('/status') ? 'GET' : 'POST' } = {}) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(`http://127.0.0.1:${server.address().port}${route}`, {
      method, signal: AbortSignal.timeout(3000), headers: { ...headers,
        ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes) } : {}) }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(bytes);
  });
  return { calls, request };
}

test('only direct localhost host authority can query, acquire or release writer barriers', async t => {
  const f = await fixture(t);
  for (const headers of [{}, { Authorization: 'Bearer ' + browserToken },
    { Authorization: 'Bearer ' + hostToken, Origin: 'https://phone.example' },
    { Authorization: 'Bearer ' + hostToken, Origin: 'http://localhost' },
    { Authorization: 'Bearer ' + hostToken, 'X-Forwarded-Proto': 'https' },
    { Authorization: 'Bearer ' + hostToken, 'X-Forwarded-For': '127.0.0.1' },
    { Authorization: 'Bearer ' + hostToken, Forwarded: 'for=127.0.0.1' },
    { Authorization: 'Bearer ' + hostToken, Host: 'phone.example' }]) {
    for (const route of routes)
      assert.equal((await f.request(route, { headers, body: { barrierId, drained: true } })).status, 403);
  }
  assert.deepEqual(f.calls, []);
});

test('authenticated drain operations pass exact barrier identity without quiescing or shutting down', async t => {
  const f = await fixture(t);
  const read = await f.request(routes[0] + '?drained=true&barrierId=forged');
  assert.equal(read.status, 200);
  assert.deepEqual(read.value, { barrierId: null, drained: false });
  const acquire = await f.request(routes[1], { body: { barrierId, drained: false, status: 'forged' } });
  assert.equal(acquire.status, 200);
  assert.deepEqual(acquire.value, { barrierId, drained: true });
  const release = await f.request(routes[2], { body: { barrierId, released: false } });
  assert.equal(release.status, 200);
  assert.deepEqual(release.value, { barrierId, released: true });
  await new Promise(setImmediate);
  assert.deepEqual(f.calls, [['status'], ['acquire', barrierId], ['release', barrierId]]);
});

test('unsupported drain capability refuses without substituting quiesce or shutdown', async t => {
  const f = await fixture(t, { supported: false });
  for (const route of routes) assert.equal((await f.request(route, { body: { barrierId } })).status, 404);
  assert.deepEqual(f.calls, []);
});

test('forged barrier bodies cannot invoke host lifecycle ports', async t => {
  const f = await fixture(t);
  for (const route of routes.slice(1)) {
    for (const body of [{ drained: true }, { barrierId: {} }, { barrierId: '' }])
      assert.equal((await f.request(route, { body })).status, 400);
  }
  assert.deepEqual(f.calls, []);
});
