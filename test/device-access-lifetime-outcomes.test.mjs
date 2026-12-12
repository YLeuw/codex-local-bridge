import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceIdentity } from '../public/device-identity.js';

const disabled = () => Object.assign(Error('Synthetic phone access disabled'), { status: 503, code: 'phone_access_disabled' });
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture({ live = false, response = () => Promise.resolve({ ok: true }) } = {}) {
  let blocked = false;
  const calls = [], notices = [];
  const identity = new DeviceIdentity({
    checkAccess() { if (blocked) throw disabled(); },
    onAccessDisabled(error) { notices.push(error); },
    transport(path, data) { calls.push('transport'); return live ? response(path, data) : null; },
    async fetcher(path, options) {
      calls.push('fetch'); const value = await response(path, options);
      return new Response(JSON.stringify(value.body ?? value), { status: value.status ?? 200 });
    }
  });
  const key = { privateKey: { synthetic: true }, publicJwk: { synthetic: true } };
  identity.key = key;
  return { identity, key, calls, notices, block() { blocked = true; } };
}

for (const live of [false, true]) {
  test(`disabled access prevents device raw ${live ? 'live' : 'HTTP'} transport from starting`, async () => {
    const f = fixture({ live }); f.block();
    await assert.rejects(f.identity.raw('/api/devices/challenge'), error => error.code === 'phone_access_disabled');
    assert.deepEqual(f.calls, []);
    assert.equal(f.identity.key, f.key, 'access refusal must not reset browser identity');
  });

  test(`a successful device ${live ? 'live' : 'HTTP'} reply arriving after access disablement cannot continue enrollment`, async () => {
    const gate = deferred(), f = fixture({ live, response: () => gate.promise });
    const pending = f.identity.raw('/api/devices/challenge');
    assert.ok(f.calls.length > 0);
    f.block(); gate.resolve({ challengeId: 'synthetic-stale-challenge' });
    await assert.rejects(pending, error => error.code === 'phone_access_disabled');
    assert.equal(f.identity.key, f.key);
  });
}

test('HTTP phone-access refusal invokes its callback once and preserves the server error identity', async () => {
  const f = fixture({ response: async () => ({ status: 503, body: { error: 'Synthetic disabled', code: 'phone_access_disabled' } }) });
  let failure;
  await assert.rejects(f.identity.raw('/api/devices/challenge'), error => { failure = error; return error.status === 503 && error.code === 'phone_access_disabled'; });
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0], failure);
  assert.equal(f.identity.key, f.key);
});

test('live phone-access refusal invokes its callback once and preserves the original error', async () => {
  const error = disabled(), f = fixture({ live: true, response: async () => { throw error; } });
  await assert.rejects(f.identity.raw('/api/devices/challenge'), candidate => candidate === error);
  assert.deepEqual(f.notices, [error]);
  assert.equal(f.identity.key, f.key);
});

for (const status of [503, 403]) {
  test(`ordinary device HTTP ${status} errors never claim phone access is disabled`, async () => {
    const f = fixture({ response: async () => ({ status, body: { error: 'Synthetic refusal', code: status === 503 ? 'backend_unavailable' : 'device_pairing_required' } }) });
    await assert.rejects(f.identity.raw('/api/devices/challenge'), error => error.status === status && error.code !== 'phone_access_disabled');
    assert.deepEqual(f.notices, []);
    assert.equal(f.identity.key, f.key);
  });
}
