import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createBrowserBoundary, createBridgeServer } from '../src/http-server.mjs';
import { SecureChannel, encryptedProtocol } from '../src/channel-crypto.mjs';

async function fixture(t, { localInstallation, available = () => true } = {}) {
  let time = Date.now(),
    revision = 0;
  const now = () => time,
    token = crypto.randomBytes(32).toString('base64url'),
    clients = new Set(),
    calls = [];
  const config = { publicOrigin: 'https://phone.example' },
    allowedHosts = new Set(['127.0.0.1', 'localhost', 'phone.example']);
  const boundary = createBrowserBoundary({
    config,
    accessToken: token,
    allowedHosts,
    now,
    available,
    sessionSeconds: 60
  });
  const server = createBridgeServer({
    config,
    accessToken: token,
    boundary,
    installationRoot: 'synthetic-installation',
    clients,
    threadStreams: { subscribe: () => () => {}, invalidate: () => {} },
    streamId: 'fixture',
    nextRevision: () => ++revision,
    now,
    dispatch: async (req, method, url, getBody) => {
      calls.push({ method, path: url.pathname });
      return { ok: true, ...(method === 'POST' ? await getBody() : {}) };
    },
    localInstallation
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    for (const client of clients) client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  // Node's Fetch implementation can discard a supplied Host header. Use the
  // real HTTP client so hostile-host and reverse-proxy cases reach the server.
  const request = (target, options = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        base + target,
        { method: options.method, headers: options.headers, signal: AbortSignal.timeout(5000) },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode,
                headers: Object.fromEntries(
                  Object.entries(res.headers).map(([name, value]) => [
                    name,
                    Array.isArray(value) ? value.join(', ') : value
                  ])
                )
              })
            )
          );
        }
      );
      req.on('error', reject);
      req.end(options.body);
    });
  return { base, token, clients, calls, boundary, request, advance: (ms) => (time += ms) };
}
async function deniedSocket(base, headers, origin, protocol = encryptedProtocol) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/live', protocol, {
      headers,
      ...(origin ? { origin } : {})
    });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(Error('Socket denial timed out'));
    }, 3000);
    ws.on('error', () => {});
    ws.on('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      res.resume();
      resolve(res.statusCode);
      ws.terminate();
    });
    ws.on('open', () => {
      clearTimeout(timer);
      ws.terminate();
      reject(Error('Unexpected accepted socket'));
    });
  });
}

test('disabled phone access has a stable refusal without dispatching or issuing replacement sessions', async (t) => {
  const f = await fixture(t, { available: () => false });
  for (const [target, method] of [['/api/status', 'GET'], ['/api/session', 'POST'], ['/api/threads/synthetic/send', 'POST']]) {
    const response = await f.request(target, { method, headers: { Authorization: 'Bearer ' + f.token, Origin: 'https://phone.example' }, body: method === 'POST' ? '{}' : undefined });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('set-cookie'), null, 'disabled access must not issue a replacement browser session');
    const body = await response.json();
    assert.equal(body.code, 'phone_access_disabled', 'phone must distinguish deliberate disablement from a transient failure');
  }
  assert.deepEqual(f.calls, [], 'disabled controls must not reach agent dispatch');
});

test('disabled phone access leaves health inspectable without enabling controls', async (t) => {
  const f = await fixture(t, { available: () => false });
  const response = await f.request('/healthz');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  assert.deepEqual(f.calls, []);
});

test('disabled phone access refuses WebSocket upgrade as unavailable without creating a live client', async (t) => {
  const f = await fixture(t, { available: () => false });
  // The HTTP upgrade currently exposes status only, not a structured JSON error code.
  assert.equal(await deniedSocket(f.base, { Authorization: 'Bearer ' + f.token }, 'https://phone.example'), 503);
  assert.equal(f.clients.size, 0);
  assert.deepEqual(f.calls, []);
});

test('local lifecycle uses separate authority and refuses browser, proxy and remote-host requests', async (t) => {
  const hostToken = crypto.randomBytes(32).toString('base64url'),
    effects = [];
  const f = await fixture(t, {
    available: () => false,
    localInstallation: {
      token: hostToken,
      health: async () => ({ installationId: 'fixture', ready: true }),
      quiesce: async () => {
        effects.push('quiesce');
        return { installationId: 'fixture', quiesced: true };
      },
      onQuiesced: () => effects.push('closed')
    }
  });
  for (const headers of [
    {},
    { Authorization: 'Bearer ' + f.token },
    { Authorization: 'Bearer ' + hostToken, Origin: 'https://phone.example' },
    { Authorization: 'Bearer ' + hostToken, 'X-Forwarded-Proto': 'https' },
    { Authorization: 'Bearer ' + hostToken, 'X-Forwarded-For': '127.0.0.1' },
    { Authorization: 'Bearer ' + hostToken, Forwarded: 'for=127.0.0.1' },
    { Authorization: 'Bearer ' + hostToken, Host: 'phone.example' }
  ])
    assert.equal(
      (await f.request('/api/local-install/quiesce', { method: 'POST', headers })).status,
      403
    );
  assert.deepEqual(effects, []);
  const headers = { Authorization: 'Bearer ' + hostToken };
  assert.equal((await f.request('/api/status', { headers })).status, 503);
  assert.deepEqual(await (await f.request('/api/local-install/health', { headers })).json(), {
    installationId: 'fixture',
    ready: true
  });
  assert.equal((await f.request('/api/local-install/quiesce', { headers })).status, 404);
  assert.equal(
    (await f.request('/api/local-install/quiesce', { method: 'POST', headers })).status,
    200
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(effects, ['quiesce', 'closed']);
  assert.deepEqual(f.calls, []);
});
async function client(t, f, headers = { Authorization: 'Bearer ' + f.token }) {
  const ws = new WebSocket(f.base.replace('http:', 'ws:') + '/api/live', encryptedProtocol, {
      origin: f.base,
      headers
    }),
    channel = new SecureChannel('client'),
    pending = new Map();
  let sequence = 0;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Channel handshake timed out')), 3000);
    ws.once('error', reject);
    ws.on('open', async () => {
      try {
        ws.send(await channel.offer());
      } catch (e) {
        reject(e);
      }
    });
    ws.on('message', async (raw) => {
      try {
        if (!channel.ready) {
          await channel.handshake(raw);
          clearTimeout(timer);
          resolve();
          return;
        }
        const frame = await channel.open(raw);
        if (frame.id && pending.has(frame.id)) {
          pending.get(frame.id)(frame);
          pending.delete(frame.id);
        }
      } catch (e) {
        reject(e);
      }
    });
    ws.once('close', () => {
      clearTimeout(timer);
      for (const resolve of pending.values()) resolve({ closed: true });
      pending.clear();
    });
  });
  t.after(() => ws.terminate());
  await ready;
  return {
    ws,
    send: async (value) => {
      const id = ++sequence;
      const reply = new Promise((resolve) => pending.set(id, resolve));
      ws.send(await channel.seal({ id, ...value }));
      return reply;
    }
  };
}
test(
  'real HTTP production boundary validates hosts, origins, cookies, expiry, input and login throttling',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    assert.equal((await f.request('/api/example')).status, 401);
    assert.equal(
      (
        await f.request('/api/example', {
          headers: { Host: 'hostile.example', Authorization: 'Bearer ' + f.token }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await f.request('/api/example', {
          headers: { Origin: 'https://hostile.example', Authorization: 'Bearer ' + f.token }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await f.request('/api/example', {
          headers: {
            'X-Forwarded-Host': 'hostile.example',
            'X-Forwarded-Proto': 'https',
            Origin: 'https://hostile.example',
            Authorization: 'Bearer ' + f.token
          }
        })
      ).status,
      403
    );
    const login = await f.request('/api/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: 'phone.example',
        'X-Forwarded-Proto': 'https',
        Origin: 'https://phone.example'
      },
      body: JSON.stringify({ token: f.token })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; SameSite=Strict; Max-Age=60; Secure/);
    assert.match(login.headers.get('strict-transport-security'), /max-age/);
    const headers = { Cookie: cookie.split(';')[0] };
    assert.equal((await f.request('/api/example', { headers })).status, 200);
    assert.equal(
      (
        await f.request('/api/example', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: '{}'
        })
      ).status,
      403
    );
    assert.equal(
      (await f.request('/api/example', { headers: { Cookie: 'codex_bridge=damaged' } })).status,
      401
    );
    const bearer = {
      Authorization: 'Bearer ' + f.token,
      Origin: f.base,
      'Content-Type': 'application/json'
    };
    assert.equal(
      (await f.request('/api/example', { method: 'POST', headers: bearer, body: '{' })).status,
      400
    );
    assert.equal(
      (
        await f.request('/api/example', {
          method: 'POST',
          headers: bearer,
          body: JSON.stringify({ text: 'x'.repeat(220001) })
        })
      ).status,
      413
    );
    assert.equal(
      (
        await f.request('/api/example', {
          method: 'POST',
          headers: { ...bearer, 'Content-Type': 'text/plain' },
          body: '{}'
        })
      ).status,
      415
    );
    f.advance(61000);
    assert.equal((await f.request('/api/example', { headers })).status, 401);
    for (let n = 0; n < 10; n++)
      assert.equal(
        (
          await f.request('/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{"token":"wrong"}'
          })
        ).status,
        401
      );
    assert.equal(
      (
        await f.request('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        })
      ).status,
      429
    );
  }
);
test(
  'real encrypted WebSocket uses the same production host/origin/auth checks and closes on revocation',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t),
      auth = { Authorization: 'Bearer ' + f.token };
    assert.equal(await deniedSocket(f.base, auth), 403);
    assert.equal(await deniedSocket(f.base, auth, 'https://hostile.example'), 403);
    assert.equal(await deniedSocket(f.base, {}, f.base), 401);
    assert.equal(await deniedSocket(f.base, auth, f.base, 'codex-bridge-unsupported'), 400);
    const c = await client(t, f),
      result = await c.send({ path: '/api/example' });
    assert.deepEqual(result.result, { ok: true });
    assert.equal(f.calls.length, 1);
    const closed = once(c.ws, 'close');
    for (const connection of f.clients) connection.close();
    const [code] = await closed;
    assert.equal(code, 1008);
  }
);
test('damaged credentials fail before creating a listening HTTP server', () => {
  for (const accessToken of ['', 'short', 'x'.repeat(600), 'x'.repeat(24) + '\n'])
    assert.throws(
      () => createBrowserBoundary({ config: {}, allowedHosts: new Set(), accessToken }),
      /credentials/
    );
});

test(
  'real encrypted socket enforces its request budget before dispatching unlimited work',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t),
      c = await client(t, f),
      closed = once(c.ws, 'close');
    let refused = false;
    for (let n = 0; n < 256; n++) {
      const reply = await c.send({ path: '/api/example' });
      if (reply.closed) {
        refused = true;
        break;
      }
    }
    if (!refused) c.ws.close();
    const [code, reason] = await closed;
    assert.equal(refused, true);
    assert.equal(code, 1008);
    assert.match(reason.toString(), /Request rate exceeded/);
    assert.ok(f.calls.length < 256);
  }
);

test(
  'expiry is checked on an already-open encrypted cookie connection',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t),
      cookie = f.boundary.sessionCodec.newCookie(),
      c = await client(t, f, { Cookie: 'codex_bridge=' + cookie });
    assert.equal((await c.send({ path: '/api/example' })).result.ok, true);
    f.advance(61000);
    const reply = await c.send({ path: '/api/example' });
    assert.equal(reply.status, 401);
    assert.equal(f.calls.length, 1);
    assert.equal(await deniedSocket(f.base, { Cookie: 'codex_bridge=' + cookie }, f.base), 401);
  }
);
