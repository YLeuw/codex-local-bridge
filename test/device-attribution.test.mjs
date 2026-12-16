import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DeviceAttribution,
  canonicalDevicePayload,
  deviceBodyHash,
  deviceAttachmentHash,
  verifyDeviceAudit
} from '../src/device-attribution.mjs';
import {
  StorageCipher,
  isProtected,
  readProtectedFile,
  writeProtectedFile
} from '../src/protected-storage.mjs';
import { logMagic, readProtectedLog } from '../src/protected-logging.mjs';

const origin = 'https://bridge.example.test',
  session = 'fixture-session-authenticated-123456',
  otherSession = 'other-session-authenticated-987654';
const requestId = 'device_request_fixture_123';
function client() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
    { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
  return { privateKey, publicJwk: { kty, crv, x, y } };
}
const sign = (key, payload) =>
  crypto
    .sign('sha256', Buffer.from(canonicalDevicePayload(payload)), {
      key,
      dsaEncoding: 'ieee-p1363'
    })
    .toString('hex');
function fixture(t, limits = {}) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-device-attribution-')),
    cipher = new StorageCipher(crypto.randomBytes(32)),
    { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  let clock = Date.parse('2026-12-04T12:00:00Z');
  const options = { runtime, cipher, signingKey: privateKey, origin, now: () => clock, ...limits };
  t.after(() => {
    const actual = fs.realpathSync(runtime);
    if (
      path.dirname(actual) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(actual).startsWith('bridge-device-attribution-')
    )
      throw Error('Unexpected attribution fixture.');
    fs.rmSync(actual, { recursive: true });
  });
  return {
    runtime,
    cipher,
    privateKey,
    publicKey,
    authority: new DeviceAttribution(options),
    reload: () => new DeviceAttribution(options),
    advance: (ms) => (clock += ms)
  };
}
function enroll(authority, browser = client(), claims = {}) {
  const challenge = authority.issueEnrollment(session),
    input = {
      publicJwk: browser.publicJwk,
      name: claims.name ?? 'Phone claim',
      fingerprint: claims.fingerprint ?? { platform: 'Claimed iPhone', screen: '390x844' }
    };
  return {
    browser,
    device: authority.enroll(session, {
      challengeId: challenge.challengeId,
      ...input,
      signature: sign(browser.privateKey, { ...challenge.payload, ...input })
    })
  };
}
function operator(f, action, deviceId, label) {
  const challenge = f.authority.operatorChallenge(session, {
    action,
    deviceId,
    ...(label !== undefined ? { label } : {})
  });
  return f.authority.verifyOperatorAction(session, {
    nonce: challenge.nonce,
    signature: crypto
      .sign(null, Buffer.from(canonicalDevicePayload(challenge.payload)), f.privateKey)
      .toString('hex')
  });
}
function approved(f) {
  const result = enroll(f.authority);
  f.authority.approve(operator(f, 'approve', result.device.id), result.device.id);
  return result;
}
function signed(
  authority,
  browser,
  device,
  method = 'POST',
  target = '/api/threads/fixture/send',
  body = { requestId, text: 'SYNTHETIC_PROMPT_NOT_IN_DEVICE_AUDIT_38615' },
  binary,
  nonce
) {
  browser.pools ??= new WeakMap();
  let pool = (browser.pools.get(authority) || []).filter(
    (n) => n.payloadBase.expiresAt > authority.now()
  );
  if (!nonce && !pool.length) pool = authority.issueNonces(session, device.id).nonces;
  const n = nonce ?? pool.shift(),
    payload = {
      ...n.payloadBase,
      method,
      path: target,
      requestId: body.requestId ?? null,
      bodyHash: deviceBodyHash(body),
      attachmentHash: deviceAttachmentHash(binary)
    };
  browser.pools.set(authority, pool);
  return {
    proof: { deviceId: device.id, nonce: n.nonce, signature: sign(browser.privateKey, payload) },
    method,
    path: target,
    body,
    ...(binary !== undefined ? { binary } : {})
  };
}

test('enrollment requires possession and remains pending until a signed local approval', (t) => {
  const f = fixture(t),
    browser = client(),
    challenge = f.authority.issueEnrollment(session),
    fields = {
      publicJwk: browser.publicJwk,
      name: 'Phone claim',
      fingerprint: { platform: 'Claimed platform' }
    },
    input = {
      challengeId: challenge.challengeId,
      ...fields,
      signature: sign(browser.privateKey, { ...challenge.payload, ...fields })
    };
  assert.throws(
    () => f.authority.enroll(otherSession, input),
    (error) => error.code === 'device_nonce_invalid'
  );
  assert.throws(
    () => f.authority.enroll(session, { ...input, approved: true }),
    (error) => error.code === 'invalid_device_request'
  );
  assert.throws(
    () =>
      f.authority.enroll(session, {
        ...input,
        publicJwk: { ...browser.publicJwk, d: 'forged-private-part' }
      }),
    (error) => error.code === 'invalid_device_request'
  );
  assert.throws(
    () => f.authority.enroll(session, { ...input, name: 'Changed name' }),
    (error) => error.code === 'device_proof_invalid'
  );
  const device = f.authority.enroll(session, input);
  assert.equal(device.status, 'pending');
  const pendingProof = signed(f.authority, browser, device);
  assert.throws(
    () => f.authority.verify(session, pendingProof),
    (error) => error.code === 'device_not_approved'
  );
  assert.throws(
    () => f.authority.approve({ kind: 'local_operator' }, device.id),
    (error) => error.code === 'device_authority_invalid'
  );
  const operatorActor = operator(f, 'approve', device.id);
  assert.equal(f.authority.approve(operatorActor, device.id).status, 'approved');
  assert.throws(
    () => f.authority.approve(operatorActor, device.id),
    (error) => error.code === 'device_authority_invalid'
  );
  assert.equal(f.reload().list()[0].status, 'approved');
});

test('proofs bind exact body, method, path, binary, session and origin and consume once', (t) => {
  const f = fixture(t),
    { browser, device } = approved(f),
    binary = Buffer.from('synthetic image payload'),
    request = signed(
      f.authority,
      browser,
      device,
      'POST',
      '/api/uploads',
      { requestId, mime: 'image/png' },
      binary
    );
  for (const change of [
    { body: { ...request.body, mime: 'image/jpeg' } },
    { path: '/api/threads/fixture/stop' },
    { method: 'DELETE' },
    { binary: Buffer.from('different bytes') },
    { origin: 'https://other.invalid' }
  ])
    assert.throws(() => f.authority.verify(session, { ...request, ...change }));
  assert.throws(
    () => f.authority.verify(otherSession, request),
    (error) => error.code === 'device_nonce_invalid'
  );
  const actor = f.authority.verify(session, request);
  assert.equal(actor.deviceId, device.id);
  assert.equal(actor.keyId, device.keyId);
  assert.equal(actor.name, 'Phone claim');
  assert.equal(Object.isFrozen(actor), true);
  assert.throws(
    () => f.authority.verify(session, request),
    (error) => error.code === 'device_nonce_invalid'
  );
  f.authority.recordOutcome(actor, { state: 'complete', resultHash: 'a'.repeat(64) });
  assert.throws(() => f.authority.recordOutcome(actor, { state: 'complete' }));
  const audit = f.authority.exportAudit();
  assert.equal(verifyDeviceAudit(audit, f.publicKey).devices.get(device.id).status, 'approved');
  assert.equal(JSON.stringify(audit).includes('synthetic image payload'), false);
});

test('same labels and fingerprints cannot merge different keys or restore revoked authority', (t) => {
  const f = fixture(t),
    a = enroll(f.authority),
    b = enroll(f.authority);
  assert.notEqual(a.device.id, b.device.id);
  assert.notEqual(a.device.keyId, b.device.keyId);
  assert.equal(f.authority.list().length, 2);
  f.authority.approve(operator(f, 'approve', a.device.id), a.device.id);
  const repeat = enroll(f.authority, a.browser, {
    name: 'New claimed name',
    fingerprint: 'Changed fingerprint'
  });
  assert.equal(repeat.device.id, a.device.id);
  assert.equal(repeat.device.name, a.device.name);
  assert.equal(repeat.device.status, 'approved');
  f.authority.revoke(operator(f, 'revoke', a.device.id), a.device.id);
  assert.equal(enroll(f.authority, a.browser).device.status, 'revoked');
  assert.throws(
    () => f.authority.issueNonces(session, a.device.id),
    (error) => error.code === 'device_not_approved'
  );
  assert.equal(
    f
      .reload()
      .list()
      .find((d) => d.id === a.device.id).status,
    'revoked'
  );
});

test('only the verified actor can carry live device authority up to dispatch', (t) => {
  const f = fixture(t);
  const a = approved(f);
  const actor = f.authority.verify(session, signed(f.authority, a.browser, a.device));
  f.authority.assertActiveActor(actor);
  assert.throws(() => f.authority.assertActiveActor({ ...actor }), { code: 'device_not_approved' });
  f.authority.revoke(operator(f, 'revoke', a.device.id), a.device.id);
  assert.throws(() => f.authority.assertActiveActor(actor), { code: 'device_not_approved' });
  f.authority.recordOutcome(actor, { state: 'rejected', code: 'device_not_approved' });
});

test('an approved device can approve or revoke only the exact signed management action', (t) => {
  const f = fixture(t),
    a = approved(f),
    b = enroll(f.authority),
    c = enroll(f.authority),
    target = `/api/devices/${b.device.id}/approve`,
    request = signed(f.authority, a.browser, a.device, 'POST', target, {
      requestId,
      label: 'Reviewed claimed name'
    }),
    actor = f.authority.verify(session, request);
  assert.throws(
    () => f.authority.approve(actor, c.device.id, 'Reviewed claimed name'),
    (error) => error.code === 'device_authority_invalid'
  );
  assert.throws(
    () => f.authority.approve(actor, b.device.id, 'Different label'),
    (error) => error.code === 'device_authority_invalid'
  );
  assert.equal(f.authority.approve(actor, b.device.id, 'Reviewed claimed name').status, 'approved');
  const revoke = f.authority.verify(
    session,
    signed(f.authority, a.browser, a.device, 'POST', `/api/devices/${b.device.id}/revoke`, {
      requestId: requestId + '_revoke'
    })
  );
  f.authority.revoke(revoke, b.device.id);
  assert.equal(
    f
      .reload()
      .list()
      .find((d) => d.id === b.device.id).status,
    'revoked'
  );
  const unrelated = f.authority.verify(session, signed(f.authority, a.browser, a.device));
  assert.throws(
    () => f.authority.approve(unrelated, c.device.id),
    (error) => error.code === 'device_authority_invalid'
  );
});

test('nonce expiry, restart, duplicate races and revoked in-flight proofs fail before action', async (t) => {
  const f = fixture(t),
    a = approved(f),
    request = signed(f.authority, a.browser, a.device);
  const results = await Promise.allSettled([
    Promise.resolve().then(() => f.authority.verify(session, request)),
    Promise.resolve().then(() => f.authority.verify(session, request))
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  const expired = signed(f.authority, a.browser, a.device);
  f.advance(5 * 60 * 1000);
  assert.throws(
    () => f.authority.verify(session, expired),
    (error) => error.code === 'device_nonce_invalid'
  );
  const oldBoot = signed(f.authority, a.browser, a.device);
  assert.throws(
    () => f.reload().verify(session, oldBoot),
    (error) => error.code === 'device_nonce_invalid'
  );
  const revoked = signed(f.authority, a.browser, a.device);
  f.authority.revoke(operator(f, 'revoke', a.device.id), a.device.id);
  assert.throws(
    () => f.authority.verify(session, revoked),
    (error) => error.code === 'device_not_approved'
  );
});

test('operator signatures use their own domain, session, target and expiry', (t) => {
  const f = fixture(t),
    a = enroll(f.authority),
    challenge = f.authority.operatorChallenge(session, {
      action: 'approve',
      deviceId: a.device.id
    }),
    wrong = client();
  assert.throws(
    () =>
      f.authority.verifyOperatorAction(session, {
        nonce: challenge.nonce,
        signature: sign(wrong.privateKey, challenge.payload)
      }),
    (error) => error.code === 'operator_proof_invalid'
  );
  const signature = crypto
    .sign(
      null,
      Buffer.from(canonicalDevicePayload({ ...challenge.payload, deviceId: crypto.randomUUID() })),
      f.privateKey
    )
    .toString('hex');
  assert.throws(
    () => f.authority.verifyOperatorAction(session, { nonce: challenge.nonce, signature }),
    (error) => error.code === 'operator_proof_invalid'
  );
  f.advance(5 * 60 * 1000);
  assert.throws(
    () => f.authority.verifyOperatorAction(session, { nonce: challenge.nonce, signature }),
    (error) => error.code === 'device_nonce_invalid'
  );
});

test('encrypted registry and signed encrypted audit preserve public verification and crash recovery', (t) => {
  const f = fixture(t),
    a = approved(f),
    prior = fs.readFileSync(path.join(f.runtime, 'devices.json')),
    actor = f.authority.verify(session, signed(f.authority, a.browser, a.device));
  f.authority.recordOutcome(actor, { state: 'complete' });
  const registry = fs.readFileSync(path.join(f.runtime, 'devices.json')),
    log = fs.readFileSync(path.join(f.runtime, 'device-audit.jsonl'));
  assert.ok(isProtected(registry));
  assert.ok(log.subarray(0, 8).equals(logMagic));
  assert.equal(registry.includes(Buffer.from('Phone claim')), false);
  assert.equal(log.includes(Buffer.from('Phone claim')), false);
  assert.equal(
    readProtectedLog(path.join(f.runtime, 'device-audit.jsonl'), f.cipher).includes(
      Buffer.from('SYNTHETIC_PROMPT_NOT_IN_DEVICE_AUDIT_38615')
    ),
    false
  );
  const audit = f.authority.exportAudit();
  verifyDeviceAudit(audit, f.publicKey);
  const tampered = structuredClone(audit);
  tampered.entries[0].device.name = 'Forged label';
  assert.throws(() => verifyDeviceAudit(tampered, f.publicKey), /history is damaged/);
  fs.writeFileSync(path.join(f.runtime, 'devices.json'), prior);
  assert.equal(f.reload().exportAudit().head.hash, audit.head.hash);
  const current = JSON.parse(readProtectedFile(path.join(f.runtime, 'devices.json'), f.cipher));
  current.devices[0].status = 'pending';
  writeProtectedFile(
    path.join(f.runtime, 'devices.json'),
    Buffer.from(JSON.stringify(current)),
    f.cipher
  );
  assert.throws(() => f.reload(), /history is damaged/);
});

test('nonce pools and enrollment inputs are bounded without trusting claimed authority', (t) => {
  const f = fixture(t),
    a = approved(f);
  for (const count of [0, 33, -1, 1.5, '1', NaN])
    assert.throws(
      () => f.authority.issueNonces(session, a.device.id, origin, count),
      (error) => error.code === 'invalid_device_request'
    );
  assert.equal(f.authority.issueNonces(session, a.device.id).nonces.length, 32);
  assert.equal(f.authority.issueNonces(session, a.device.id).nonces.length, 32);
  assert.throws(
    () => f.authority.issueNonces(session, a.device.id),
    (error) => error.code === 'device_rate_limit'
  );
  assert.throws(
    () => f.authority.issueEnrollment('short'),
    (error) => error.code === 'device_session_invalid'
  );
  assert.throws(
    () => f.authority.issueEnrollment(session, 'https://unconfigured.invalid'),
    (error) => error.code === 'device_origin_invalid'
  );
  const challenge = f.authority.issueEnrollment(session);
  assert.throws(
    () =>
      f.authority.enroll(session, {
        challengeId: challenge.challengeId,
        publicJwk: client().publicJwk,
        name: 'x'.repeat(200),
        signature: '0'.repeat(128)
      }),
    (error) => error.code === 'invalid_device_request'
  );
});

test('enrollment proof cannot cross two configured origins and client claims remain bounded', (t) => {
  const f = fixture(t),
    other = 'http://127.0.0.1:48999';
  f.authority.origins.add(other);
  const browser = client(),
    challenge = f.authority.issueEnrollment(session, origin),
    fields = {
      publicJwk: browser.publicJwk,
      name: 'Claimed browser',
      fingerprint: { claimed: 'x'.repeat(3000) }
    },
    input = {
      challengeId: challenge.challengeId,
      ...fields,
      signature: sign(browser.privateKey, { ...challenge.payload, ...fields })
    };
  assert.throws(
    () => f.authority.enroll(session, input, other),
    (error) => error.code === 'device_origin_invalid'
  );
  assert.equal(f.authority.enroll(session, input, origin).status, 'pending');
});

test('public audit verification requires the client signature even under a freshly signed server record', (t) => {
  const f = fixture(t),
    a = approved(f);
  f.authority.verify(session, signed(f.authority, a.browser, a.device));
  const audit = f.authority.exportAudit(),
    entry = audit.entries.at(-1);
  entry.proof.signature = '0'.repeat(128);
  const { hash: discardHash, signature: discardSignature, ...body } = entry;
  entry.hash = crypto.createHash('sha256').update(canonicalDevicePayload(body)).digest('hex');
  entry.signature = crypto
    .sign(null, Buffer.from(canonicalDevicePayload({ hash: entry.hash })), f.privateKey)
    .toString('hex');
  audit.head.hash = entry.hash;
  assert.throws(() => verifyDeviceAudit(audit, f.publicKey), /history is damaged/);
});

test('a valid earlier audit prefix cannot hide a registry checkpoint containing later approval', (t) => {
  const f = fixture(t);
  approved(f);
  const file = path.join(f.runtime, 'device-audit.jsonl'),
    bytes = fs.readFileSync(file);
  let offset = 8,
    previous = 8;
  while (offset < bytes.length) {
    previous = offset;
    offset += 4 + bytes.readUInt32BE(offset);
  }
  fs.truncateSync(file, previous);
  assert.throws(() => f.reload(), /history is damaged/);
});

test('audit capacity refuses authorization before appending and preserves restartable evidence', (t) => {
  const f = fixture(t, { maxAuditBytes: 8192 }),
    a = approved(f),
    auditFile = path.join(f.runtime, 'device-audit.jsonl'),
    registryFile = path.join(f.runtime, 'devices.json');
  let executions = 0,
    rejected = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const request = signed(f.authority, a.browser, a.device),
      beforeLog = fs.readFileSync(auditFile),
      beforeRegistry = fs.readFileSync(registryFile),
      beforeHead = f.authority.exportAudit().head;
    try {
      f.authority.verify(session, request);
      executions++;
    } catch (error) {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'device_audit_full');
      assert.deepEqual(fs.readFileSync(auditFile), beforeLog);
      assert.deepEqual(fs.readFileSync(registryFile), beforeRegistry);
      assert.deepEqual(f.authority.exportAudit().head, beforeHead);
      assert.equal(f.authority.capacity.full, true);
      rejected = true;
      break;
    }
    assert.equal(f.authority.capacity.usedBytes, fs.statSync(auditFile).size);
    assert.ok(f.authority.capacity.usedBytes <= 8192);
  }
  assert.equal(rejected, true);
  assert.ok(executions > 0);
  const restored = f.reload();
  assert.equal(restored.list()[0].status, 'approved');
  assert.equal(restored.capacity.usedBytes, fs.statSync(auditFile).size);
  assert.ok(restored.capacity.remainingBytes >= 0);
  assert.equal(restored.capacity.warning, true);
  assert.deepEqual(
    verifyDeviceAudit(restored.exportAudit(), f.publicKey).head,
    f.authority.exportAudit().head
  );
  assert.equal(fixture(t).authority.capacity.maxBytes, 64 * 1024 * 1024);
  for (const maxAuditBytes of [4095, 64 * 1024 * 1024 + 1, NaN])
    assert.throws(() => fixture(t, { maxAuditBytes }), /capacity must be between/);
});
