import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localDeviceRead } from '../scripts/device-control.mjs';

const challenge = '/api/devices/challenge';
function fixture(t, failures) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'challenge-reset-'));
  fs.writeFileSync(path.join(runtime, 'config.json'), JSON.stringify({ webPort: 8080 }));
  fs.writeFileSync(path.join(runtime, 'access-token'), 'synthetic-only'.repeat(3));
  t.after(() => {
    fs.unlinkSync(path.join(runtime, 'config.json'));
    fs.unlinkSync(path.join(runtime, 'access-token'));
    fs.rmdirSync(runtime);
  });
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ path: url.pathname, method: options.method, signal: options.signal });
    const code = failures.shift();
    if (code) throw new TypeError('fetch failed', { cause: { code } });
    return Response.json({ challengeId: 'fresh' });
  };
  return { calls, read: target => localDeviceRead(runtime, target, { fetch }) };
}

test('one reset before enrollment can obtain a fresh challenge within the same deadline', async t => {
  const f = fixture(t, ['ECONNRESET']);
  assert.deepEqual(await f.read(challenge), { challengeId: 'fresh' });
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.method === 'GET' && call.path === challenge));
  assert.equal(f.calls[0].signal, f.calls[1].signal);
});

for (const [target, code, count] of [
  [challenge, 'ECONNRESET', 2],
  [challenge, 'ECONNREFUSED', 1],
  ['/api/devices/nonces', 'ECONNRESET', 1]
]) {
  test(`${target} limits ${code} to ${count} attempt(s)`, async t => {
    const f = fixture(t, [code, code]);
    await assert.rejects(f.read(target), /Could not reach/);
    assert.equal(f.calls.length, count);
  });
}
