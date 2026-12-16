import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import { WebSocket } from 'ws';
import { StorageCipher } from '../src/protected-storage.mjs';
import { PhoneAccessPolicy } from '../src/phone-access.mjs';
import { createBrowserBoundary, createBridgeServer } from '../src/http-server.mjs';
import { SecureChannel, encryptedProtocol } from '../src/channel-crypto.mjs';
import { ScheduleStore } from '../src/schedule-integrity.mjs';
import { createStateBackup, restoreStateBackup } from '../src/state-backup.mjs';
import { Journal } from '../src/journal.mjs';

function fixture(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-phone-access-')),
    token = crypto.randomBytes(32).toString('base64url'),
    cipher = new StorageCipher(Buffer.alloc(32, 3));
  t.after(() => {
    const target = fs.realpathSync(runtime);
    assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('bridge-phone-access-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(runtime, 'access-token'), token);
  fs.writeFileSync(path.join(runtime, 'backend-token'), 'unchanged_backend_credential');
  return { runtime, token, cipher, policy: new PhoneAccessPolicy({ runtime, token, cipher }) };
}
test('disable persists across restart; explicit local re-pair replaces only browser credentials', (t) => {
  const f = fixture(t),
    pending = path.join(f.runtime, 'receipts.jsonl');
  fs.writeFileSync(pending, 'pending fixture identities remain exact');
  const original = fs.readFileSync(pending);
  assert.equal(f.policy.available(), true);
  f.policy.disable();
  assert.equal(f.policy.available(), false);
  assert.equal(new PhoneAccessPolicy(f).available(), false);
  const before = fs.readFileSync(path.join(f.runtime, 'access-token'));
  assert.throws(() => f.policy.enable(), /Explicit local re-pair/);
  assert.deepEqual(fs.readFileSync(path.join(f.runtime, 'access-token')), before);
  assert.equal(f.policy.enable({ operation: 're-pair' }).restartRequired, true);
  const token = fs.readFileSync(path.join(f.runtime, 'access-token'), 'utf8').trim();
  assert.notEqual(token, f.token);
  assert.equal(f.policy.available(), false);
  assert.equal(new PhoneAccessPolicy({ ...f, token }).available(), true);
  assert.equal(
    fs.readFileSync(path.join(f.runtime, 'backend-token'), 'utf8'),
    'unchanged_backend_credential'
  );
  assert.deepEqual(fs.readFileSync(pending), original);
  assert.equal(
    fs.readFileSync(path.join(f.runtime, 'phone-access.cbe')).includes(Buffer.from('disabled')),
    false
  );
});
test('damaged protected access policy stays disabled without silently repairing it or rotating credentials', (t) => {
  const f = fixture(t);
  f.policy.disable();
  const file = path.join(f.runtime, 'phone-access.cbe'),
    bytes = fs.readFileSync(file);
  bytes[bytes.length - 3] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.equal(f.policy.available(), false);
  assert.throws(() => f.policy.enable({ operation: 're-pair' }), /damaged/);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.readFileSync(path.join(f.runtime, 'access-token'), 'utf8'), f.token);
});
test('a failed browser-credential replacement leaves persistent disable in force', (t) => {
  const f = fixture(t),
    target = path.join(f.runtime, 'access-token');
  fs.unlinkSync(target);
  fs.mkdirSync(target);
  assert.throws(() => f.policy.enable({ operation: 're-pair' }));
  assert.equal(new PhoneAccessPolicy(f).available(), false);
  assert.equal(
    fs.readFileSync(path.join(f.runtime, 'backend-token'), 'utf8'),
    'unchanged_backend_credential'
  );
  assert.deepEqual(
    fs
      .readdirSync(f.runtime)
      .filter((name) => name.startsWith('access-token.') && name.endsWith('.tmp')),
    []
  );
});
test('a signed guarded restoration retains the encrypted disabled policy', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.runtime, 'config.json'), '{}');
  const journal = new Journal(path.join(f.runtime, 'receipts.jsonl'), {
    cipher: f.cipher,
    autoCompact: false
  });
  await journal.run('preserved_fixture_receipt', 'send:fixture', {}, async () => ({
    status: 'queued'
  }));
  const store = new ScheduleStore(
    path.join(f.runtime, 'schedules.json'),
    path.join(f.runtime, 'schedule-signing-key.pem'),
    { cipher: f.cipher }
  );
  store.read();
  store.write({ jobs: [] });
  f.policy.disable();
  const result = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
  const destination = path.join(f.runtime, 'restored');
  await restoreStateBackup(
    path.join(f.runtime, 'backups', result.backupId),
    destination,
    store.publicKey,
    { cipher: f.cipher }
  );
  assert.deepEqual(
    fs.readFileSync(path.join(destination, 'phone-access.cbe')),
    fs.readFileSync(f.policy.file)
  );
  assert.equal(new PhoneAccessPolicy({ ...f, runtime: destination }).available(), false);
});
test(
  'a live encrypted stream closes on durable disable and old cookies cannot return after re-pair',
  { timeout: 15000 },
  async (t) => {
    const f = fixture(t),
      clients = new Set(),
      config = {},
      allowedHosts = new Set(['127.0.0.1']);
    const boundary = createBrowserBoundary({
      config,
      accessToken: f.token,
      allowedHosts,
      available: () => f.policy.available()
    });
    const cookie = boundary.sessionCodec.newCookie();
    const server = createBridgeServer({
      config,
      accessToken: f.token,
      boundary,
      installationRoot: 'fixture',
      clients,
      threadStreams: { subscribe: () => () => {}, invalidate: () => {} },
      streamId: 'fixture',
      nextRevision: () => 1,
      dispatch: async () => ({ ok: true })
    });
    const stop = f.policy.watch(() => {
      for (const client of clients) client.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    // The OS can assign a port that Fetch rejects before reaching the fixture.
    // Exercise the HTTP boundary on the same listener as the encrypted stream.
    async function status(route, headers) {
      const request = get(base + route, { headers, agent: false });
      request.setTimeout(5000, () => request.destroy(new Error('Fixture request timed out')));
      const [response] = await once(request, 'response');
      response.resume();
      await once(response, 'end');
      return response.statusCode;
    }
    const originalSession = { Cookie: 'codex_bridge=' + cookie };
    t.after(async () => {
      stop();
      for (const client of clients) client.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    assert.equal(await status('/api/example', originalSession), 200);
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/live', encryptedProtocol, {
      origin: base,
      headers: { Authorization: 'Bearer ' + f.token }
    });
    ws.on('error', () => {});
    t.after(() => ws.terminate());
    await once(ws, 'open');
    const channel = new SecureChannel('client'),
      handshake = once(ws, 'message');
    ws.send(await channel.offer());
    await channel.handshake((await handshake)[0]);
    const closed = once(ws, 'close');
    f.policy.disable();
    assert.equal((await closed)[0], 1008);
    assert.equal(await status('/api/example', originalSession), 503);
    assert.equal(await status('/healthz'), 200);
    f.policy.enable({ operation: 're-pair' });
    assert.equal(await status('/api/example', originalSession), 503);
    const token = fs.readFileSync(path.join(f.runtime, 'access-token'), 'utf8').trim();
    const next = createBrowserBoundary({ config, accessToken: token, allowedHosts });
    assert.equal(next.authorized({ headers: { cookie: 'codex_bridge=' + cookie } }), null);
    assert.equal(next.authorized({ headers: { authorization: 'Bearer ' + f.token } }), null);
  }
);
