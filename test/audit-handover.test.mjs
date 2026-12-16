import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appendAudit, readArchive } from '../src/audit-archive.mjs';
import { canonical, auditHash, verifyScheduleAudit } from '../src/schedule-integrity.mjs';
import { verifyDeviceAudit } from '../src/device-attribution.mjs';

const pair = () => crypto.generateKeyPairSync('ed25519');
test('append across rotation leaves the archived prefix byte-identical', async (t) => {
  const f = fixture(),
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'handover-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'segments'),
    first = path.join(dir, '00000001.json');
  const { head } = await appendAudit(dir, 'schedule', f.checkpoint, pem(f.old));
  const bytes = await fs.readFile(first);
  const appended = await appendAudit(dir, 'schedule', f.schedule(), pem(f.next), head);
  assert.equal(appended.appended, 1);
  assert.deepEqual(await fs.readFile(first), bytes);
  assert.deepEqual(await readArchive(dir, 'schedule', pem(f.next), appended.head), f.schedule());
  await assert.rejects(readArchive(dir, 'schedule', pem(f.old), appended.head));
  await fs.unlink(first);
  await assert.rejects(readArchive(dir, 'schedule', pem(f.next), appended.head));
});
const pem = (key) => key.publicKey.export({ format: 'pem', type: 'spki' }).toString();
const sign = (key, bytes) => crypto.sign(null, bytes, key.privateKey).toString('hex');
function record(key, body, device = false) {
  const hash = auditHash(body);
  const bytes = device ? Buffer.from(canonical({ hash })) : Buffer.from(hash, 'hex');
  return { ...body, hash, signature: sign(key, bytes) };
}
function fixture() {
  const old = pair(),
    next = pair();
  const state = { changes: [], order: [], stateHash: auditHash({ hashes: {}, order: [] }) };
  const first = record(old, { sequence: 1, previous: null, ...state });
  const checkpoint = {
    format: 'codex-bridge-schedule-audit-v1',
    publicKey: pem(old),
    events: [first],
    head: { sequence: 1, hash: first.hash }
  };
  const installationId = crypto
    .createHash('sha256')
    .update(old.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  const body = {
    domain: 'codex-bridge.audit-handover.v1',
    from: pem(old),
    to: pem(next),
    schedule: checkpoint.head,
    device: { sequence: 0, hash: null }
  };
  const handover = { ...body, signature: sign(old, Buffer.from(canonical(body))) };
  function schedule(proof = handover, signer = next) {
    const event = record(signer, { sequence: 2, previous: first.hash, ...state, handover: proof });
    return {
      ...checkpoint,
      publicKey: pem(next),
      events: [first, event],
      head: { sequence: 2, hash: event.hash }
    };
  }
  function device(proof = handover) {
    const entry = record(
      next,
      { sequence: 1, previous: null, kind: 'key-rotation', handover: proof },
      true
    );
    return {
      format: 'codex-bridge-device-audit-v1',
      installationId,
      publicKey: pem(next),
      entries: [entry],
      head: { sequence: 1, hash: entry.hash }
    };
  }
  return { old, next, checkpoint, body, handover, schedule, device };
}

test('new key authenticates the unchanged schedule prefix and original device identity', () => {
  const f = fixture();
  assert.equal(verifyScheduleAudit(f.schedule(), pem(f.next), f.checkpoint).head.sequence, 2);
  assert.equal(
    verifyDeviceAudit(f.device(), pem(f.next)).installationId,
    f.device().installationId
  );
  assert.throws(() => verifyScheduleAudit(f.schedule(), pem(f.old)));
  assert.throws(() => verifyScheduleAudit(f.schedule(f.handover, f.old), pem(f.next)));
});

test('a new signer cannot supply the prior signature or move a handover to another head', () => {
  const f = fixture();
  for (const body of [f.body, { ...f.body, schedule: { sequence: 1, hash: 'a'.repeat(64) } }]) {
    const signature = sign(body === f.body ? f.next : f.old, Buffer.from(canonical(body)));
    assert.throws(() => verifyScheduleAudit(f.schedule({ ...body, signature }), pem(f.next)));
  }
  const body = { ...f.body, device: { sequence: 1, hash: 'c'.repeat(64) } };
  assert.throws(() =>
    verifyDeviceAudit(
      f.device({ ...body, signature: sign(f.old, Buffer.from(canonical(body))) }),
      pem(f.next)
    )
  );
});
