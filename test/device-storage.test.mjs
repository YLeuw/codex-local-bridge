import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import { DeviceAttribution, canonicalDevicePayload } from '../src/device-attribution.mjs';
import {
  StorageCipher,
  loadStorageCipher,
  isProtected,
  readProtectedFile,
  writeProtectedFile
} from '../src/protected-storage.mjs';
import { logMagic, appendProtectedLog } from '../src/protected-logging.mjs';
import { auditHash } from '../src/schedule-integrity.mjs';
import { ScheduleStore, canonical } from '../src/schedule-integrity.mjs';
import { Journal } from '../src/journal.mjs';
import { createStateBackup, verifyStateBackup, restoreStateBackup } from '../src/state-backup.mjs';
import { localDeviceRequest, deviceControlMain } from '../scripts/device-control.mjs';

const token = 'synthetic-account-token-which-never-appears-in-output',
  session = 'fixture-authorized-local-device-session',
  origin = 'http://127.0.0.1:48999';
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
test('recover a lost publication result using the old pin without accepting a sibling rotation', async (t) => {
  const f = await fixture(t);
  const { rotateBackup, verifyRotation } = await import('../src/rotate-backup.mjs');
  const save = () => createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
  const source = path.join(f.runtime, 'backups', (await save()).backupId);
  const options = {
    cipher: f.cipher,
    manifestHash: digest(await fs.readFile(path.join(source, 'manifest.json')))
  };
  const output = path.join(f.runtime, 'published');
  const sibling = path.join(f.runtime, 'sibling');
  const recover = () => verifyRotation(source, output, f.publicKey, options);
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (path.basename(to) === 'snapshot') throw Error('lost result');
  });
  try {
    await assert.rejects(rotateBackup(source, output, f.publicKey, options), /lost result/);
  } finally {
    mock.mock.restore();
  }
  const snapshot = path.join(output, 'snapshot');
  const bytes = await fs.readFile(path.join(snapshot, 'manifest.json'));
  const manifest = JSON.parse(bytes);
  assert.deepEqual(await recover(), {
    publicKey: manifest.publicKey,
    backupId: manifest.backupId,
    manifestHash: digest(bytes)
  });
  const other = path.join(f.runtime, 'backups', (await save()).backupId);
  await assert.rejects(
    verifyRotation(other, output, f.publicKey, {
      cipher: f.cipher,
      manifestHash: digest(await fs.readFile(path.join(other, 'manifest.json')))
    })
  );
  await rotateBackup(source, sibling, f.publicKey, options);
  const proof = path.join(output, 'rotation.json');
  const original = await fs.readFile(proof);
  await fs.copyFile(path.join(sibling, 'rotation.json'), proof);
  await assert.rejects(recover());
  const edited = JSON.parse(original);
  edited.signature = '0'.repeat(128);
  await fs.writeFile(proof, JSON.stringify(edited));
  await assert.rejects(recover());
  await fs.writeFile(proof, original);
  await fs.copyFile(path.join(sibling, 'public-key.pem'), path.join(output, 'public-key.pem'));
  await assert.rejects(recover());
  await fs.writeFile(path.join(output, 'public-key.pem'), manifest.publicKey);
  await fs.appendFile(path.join(snapshot, 'manifest.json'), ' ');
  await assert.rejects(recover());
});
test('offline signing change publishes one protected snapshot and preserves the original and revoked identity', async (t) => {
  const f = await fixture(t);
  await action(f);
  localOperator(f, 'revoke', f.authority.list()[0].id);
  const saved = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
  const source = path.join(f.runtime, 'backups', saved.backupId);
  const file = (dir, name) => path.join(dir, name);
  const pin = async (dir) => digest(await fs.readFile(file(dir, 'manifest.json')));
  const sourceHash = await pin(source);
  const { rotateBackup } = await import('../src/rotate-backup.mjs');
  const output = path.join(f.runtime, 'new-generation');
  const rotate = (dir, hash = sourceHash) =>
    rotateBackup(source, dir, f.publicKey, { cipher: f.cipher, manifestHash: hash });
  await assert.rejects(rotate(output, '0'.repeat(64)), /manifest/i);
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
  await assert.rejects(rotate(path.join(source, 'nested')), /outside/i);
  const interrupted = path.join(f.runtime, 'interrupted');
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(to) === 'snapshot' && path.basename(path.dirname(to)) === 'interrupted')
      throw Error('simulated interruption');
    return rename(from, to);
  });
  try {
    await assert.rejects(rotate(interrupted), /simulated interruption/);
  } finally {
    mock.mock.restore();
  }
  await assert.rejects(fs.access(path.join(interrupted, 'snapshot')), { code: 'ENOENT' });
  const result = await rotate(output);
  await assert.rejects(rotate(output), { code: 'EEXIST' });
  assert.equal(await pin(source), sourceHash);
  await verifyStateBackup(source, f.publicKey, { cipher: f.cipher });
  assert.notEqual(result.publicKey, f.publicKey);
  assert.equal(JSON.stringify(result).includes('PRIVATE KEY'), false);
  const snapshot = path.join(output, 'snapshot');
  assert.equal(await pin(snapshot), result.manifestHash);
  await assert.rejects(verifyStateBackup(snapshot, f.publicKey, { cipher: f.cipher }), /signature/);
  const twice = path.join(f.runtime, 'twice');
  const second = await rotateBackup(snapshot, twice, result.publicKey, {
    cipher: f.cipher,
    manifestHash: result.manifestHash
  });
  const restored = path.join(f.runtime, 'restored-twice');
  await restoreStateBackup(path.join(twice, 'snapshot'), restored, second.publicKey, {
    cipher: f.cipher,
    checkpointBackup: source
  });
  assert.ok(await fs.stat(path.join(restored, 'restore-review.json')));
  const signingKey = readProtectedFile(path.join(restored, 'schedule-signing-key.pem'), f.cipher);
  const authority = new DeviceAttribution({
    runtime: restored,
    cipher: f.cipher,
    signingKey,
    origin
  });
  assert.equal(authority.list()[0].status, 'revoked');
  assert.equal(authority.installationId, f.authority.installationId);
  assert.equal(authority.exportAudit().entries.at(-1).handover.manifestHash, result.manifestHash);
  const store = new ScheduleStore(
    path.join(restored, 'schedules.json'),
    path.join(restored, 'schedule-signing-key.pem'),
    { cipher: f.cipher }
  );
  assert.deepEqual(store.read().jobs, []);
  store.write({ jobs: [{ id: 'after' }] });
  assert.equal(store.export().head.sequence, 4);
  const start = () => new DeviceAttribution({
    runtime:restored,cipher:f.cipher,signingKey,origin,scheduleEvents:store.events
  });
  assert.equal(start().list()[0].status,'revoked');
  await fs.unlink(path.join(restored,'devices.json'));
  await fs.unlink(path.join(restored,'device-audit.jsonl'));
  assert.throws(start,/handover/i);
  await assert.rejects(fs.access(path.join(restored,'devices.json')),{code:'ENOENT'});
});
test('protected restore preserves revoked devices and pre-rotation signed checkpoints', async t => {
  const f = await fixture(t);
  await action(f);
  localOperator(f, 'revoke', f.authority.list()[0].id);
  const deviceCheckpoint = f.authority.exportAudit();
  const file = name => path.join(f.runtime, name);
  const options={cipher:f.cipher,version:'fixture'};
  const original = await createStateBackup(f.runtime,options);
  const checkpointBackup = file('backups/'+original.backupId);
  const journal = new Journal(file('receipts.jsonl'), {cipher:f.cipher,autoCompact:false});
  await journal.run('additional_receipt_123','fixture',{},async()=>({ok:true}));
  const newer = await createStateBackup(f.runtime,options);
  const newerBackup = file('backups/'+newer.backupId);
  await fs.copyFile(path.join(checkpointBackup,'receipts.jsonl'),file('receipts.jsonl'));
  const read = name => JSON.parse(readProtectedFile(file(name), f.cipher));
  const write = (name, value) => writeProtectedFile(file(name), JSON.stringify(value), f.cipher);
  const saved = read('schedules.json'), scheduleCheckpoint = structuredClone(saved.audit);
  const {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');
  const pin = publicKey.export({type:'spki',format:'pem'}).toString();
  const body = {domain:'codex-bridge.audit-handover.v1',from:f.publicKey.toString(),to:pin,
    schedule:scheduleCheckpoint.head,device:deviceCheckpoint.head};
  const authorize = value => ({...value,signature:crypto.sign(null,Buffer.from(canonical(value)),f.signingKey).toString('hex')});
  const handover = authorize(body);
  function extend(audit, records, fields) {
    const event = {sequence:audit.head.sequence+1, previous:audit.head.hash, ...fields};
    const hash = auditHash(event);
    const data = records==='entries' ? Buffer.from(canonical({hash})) : Buffer.from(hash,'hex');
    const entry = {...event,hash,signature:crypto.sign(null,data,privateKey).toString('hex')};
    audit[records].push(entry);
    audit.head={sequence:entry.sequence,hash};
    audit.publicKey=pin;
    return entry;
  }
  const device=structuredClone(deviceCheckpoint);
  const entry=extend(device,'entries',{kind:'key-rotation',handover});
  appendProtectedLog(file('device-audit.jsonl'),JSON.stringify(entry)+'\n',f.cipher);
  write('devices.json',{...read('devices.json'),head:device.head});
  writeProtectedFile(file('schedule-signing-key.pem'),privateKey.export({type:'pkcs8',format:'pem'}),f.cipher);
  function stage(proof) {
    saved.audit=structuredClone(scheduleCheckpoint);
    const {stateHash,order}=saved.audit.events.at(-1);
    extend(saved.audit,'events',{handover:proof,changes:[],order,stateHash});
    write('schedules.json',saved);
  }
  stage(authorize({...body,device:{sequence:0,hash:null}}));
  const mixed=new ScheduleStore(file('schedules.json'),file('schedule-signing-key.pem'),{cipher:f.cipher});
  mixed.read();
  assert.throws(()=>new DeviceAttribution({runtime:f.runtime,cipher:f.cipher,origin,
    signingKey:privateKey,scheduleEvents:mixed.events}),/handover/i);
  await assert.rejects(createStateBackup(f.runtime,options),/handover/i);
  stage(handover);
  const snapshot=await createStateBackup(f.runtime,options);
  const destination=file('restored');
  await assert.rejects(restoreStateBackup(file('backups/'+snapshot.backupId), destination, pin,
    {cipher:f.cipher,checkpointBackup:newerBackup}),/receipt checkpoint/i);
  await assert.rejects(fs.access(destination),{code:'ENOENT'});
  await restoreStateBackup(file('backups/'+snapshot.backupId), destination, pin,
    {cipher:f.cipher,scheduleCheckpoint,deviceCheckpoint,checkpointBackup});
  const restored=new DeviceAttribution({runtime:destination,cipher:f.cipher,signingKey:privateKey,origin});
  assert.equal(restored.list()[0].status,'revoked');
  assert.equal(restored.installationId,deviceCheckpoint.installationId);
});
test('maintenance enrollment, operator approval and signed requests work after an offline signer change', async (t) => {
  const f = await fixture(t);
  const { rotateBackup } = await import('../src/rotate-backup.mjs');
  const saved = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
  const source = path.join(f.runtime, 'backups', saved.backupId);
  const output = path.join(f.runtime, 'rotated');
  const result = await rotateBackup(source, output, f.publicKey, {
    cipher: f.cipher,
    manifestHash: digest(await fs.readFile(path.join(source, 'manifest.json')))
  });
  const restored = path.join(f.runtime, 'restored');
  await restoreStateBackup(path.join(output, 'snapshot'), restored, result.publicKey, {
    cipher: f.cipher,
    checkpointBackup: source
  });
  const signingKey = readProtectedFile(path.join(restored, 'schedule-signing-key.pem'), f.cipher);
  const authority = new DeviceAttribution({
    runtime: restored,
    cipher: f.cipher,
    signingKey,
    origin
  });
  f.useAuthority(authority);
  assert.equal((await action({ ...f, runtime: restored })).ok, true);
  assert.equal(authority.list()[0].status, 'approved');
  assert.equal(f.actions.length, 1);
  const reopened = new DeviceAttribution({
    runtime: restored,
    cipher: f.cipher,
    signingKey,
    origin
  });
  assert.deepEqual(reopened.list(), authority.list());
});
test(
  'Windows CLI publishes a verifiable offline generation with the original storage protection',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t, true);
    await action(f);
    localOperator(f, 'revoke', f.authority.list()[0].id);
    const { appendAudit } = await import('../src/audit-archive.mjs');
    const schedule = JSON.parse(
      readProtectedFile(path.join(f.runtime, 'schedules.json'), f.cipher)
    ).audit;
    const scheduleDir = path.join(f.runtime, 'schedule-segments');
    const deviceDir = path.join(f.runtime, 'device-segments');
    const oldSchedule = await appendAudit(scheduleDir, 'schedule', schedule, f.publicKey);
    const oldDevice = await appendAudit(
      deviceDir,
      'device',
      f.authority.exportAudit(),
      f.publicKey
    );
    const saved = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
    const source = path.join(f.runtime, 'backups', saved.backupId);
    const output = path.join(f.runtime, 'next-generation');
    const pin = path.join(f.runtime, 'old.pem');
    await fs.writeFile(pin, f.publicKey);
    const run = (...args) =>
      JSON.parse(
        execFileSync(process.execPath, ['scripts/state-maintenance.mjs', ...args], {
          encoding: 'utf8'
        })
      );
    const result = run(
      'rotate-backup',
      '--backup',
      source,
      '--trusted-key',
      pin,
      '--destination',
      output,
      '--manifest-sha256',
      digest(await fs.readFile(path.join(source, 'manifest.json')))
    );
    const snapshot = path.join(output, 'snapshot');
    const verified = run(
      'verify',
      '--backup',
      snapshot,
      '--trusted-key',
      path.join(output, 'public-key.pem'),
      '--checkpoint-backup',
      source,
      '--schedule-checkpoint',
      scheduleDir,
      '--schedule-head',
      oldSchedule.head,
      '--device-checkpoint',
      deviceDir,
      '--device-head',
      oldDevice.head
    );
    assert.equal(verified.verified, true);
    assert.equal(verified.backupId, result.backupId);
    const segment = path.join(deviceDir, '00000001.json');
    const altered = JSON.parse(await fs.readFile(segment));
    altered.records[0].signature = '0'.repeat(128);
    await fs.writeFile(segment, JSON.stringify(altered));
    const refused = path.join(f.runtime, 'must-not-restore');
    assert.throws(
      () =>
        run(
          'restore',
          '--backup',
          snapshot,
          '--trusted-key',
          path.join(output, 'public-key.pem'),
          '--destination',
          refused,
          '--device-checkpoint',
          deviceDir,
          '--device-head',
          oldDevice.head
        ),
      (error) => error.status === 1 && /device attribution history/i.test(error.stderr)
    );
    await assert.rejects(fs.access(refused), { code: 'ENOENT' });
    assert.deepEqual(
      run(
        'verify-rotation',
        '--backup',
        source,
        '--trusted-key',
        pin,
        '--manifest-sha256',
        digest(await fs.readFile(path.join(source, 'manifest.json'))),
        '--destination',
        output
      ),
      result
    );
    assert.ok(isProtected(await fs.readFile(path.join(snapshot, 'schedule-signing-key.pem'))));
    assert.deepEqual(
      await fs.readFile(path.join(snapshot, 'storage-key.dpapi')),
      await fs.readFile(path.join(source, 'storage-key.dpapi'))
    );
  }
);
async function fixture(t,windows=false) {
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-device-storage-')),
    cipher = windows?loadStorageCipher(runtime,{create:true}):new StorageCipher(crypto.randomBytes(32));
  t.after(async () => {
    const actual = await fs.realpath(runtime);
    if (
      path.dirname(actual) !== (await fs.realpath(os.tmpdir())) ||
      !path.basename(actual).startsWith('bridge-device-storage-')
    )
      throw Error('Unexpected device storage fixture.');
    await fs.rm(actual, { recursive: true });
  });
  await fs.writeFile(
    path.join(runtime, 'config.json'),
    JSON.stringify({
      codexPath: process.execPath,
      workspaces: [runtime],
      webHost: '127.0.0.1',
      webPort: 48999
    })
  );
  await fs.writeFile(path.join(runtime, 'access-token'), token);
  await fs.writeFile(path.join(runtime, 'backend-token'), 'synthetic-backend-token');
  const schedules = new ScheduleStore(
    path.join(runtime, 'schedules.json'),
    path.join(runtime, 'schedule-signing-key.pem'),
    { cipher }
  );
  schedules.read();
  schedules.write({ jobs: [] });
  const journal = new Journal(path.join(runtime, 'receipts.jsonl'), { cipher, autoCompact: false });
  await journal.run('existing_receipt_fixture_123', 'fixture', {}, async () => ({ ok: true }));
  const signingKey = crypto.createPrivateKey(
      readProtectedFile(path.join(runtime, 'schedule-signing-key.pem'), cipher)
    ),
    publicKey = crypto.createPublicKey(signingKey).export({ format: 'pem', type: 'spki' }),
    calls = [],
    actions = [];
  let authority = new DeviceAttribution({ runtime, cipher, signingKey, origin });
  const fetch = async (url, options = {}) => {
    try {
      const target = new URL(url);
      if (
        target.origin !== origin ||
        options.headers?.Authorization !== 'Bearer ' + token ||
        options.headers?.Origin !== origin
      )
        return Response.json({ error: 'No account session.' }, { status: 401 });
      const method = options.method ?? 'GET',
        body = options.body === undefined ? undefined : JSON.parse(options.body);
      calls.push({ path: target.pathname, method });
      let result;
      if (target.pathname === '/api/devices/challenge')
        result = authority.issueEnrollment(session, origin);
      else if (target.pathname === '/api/devices/enroll')
        result = authority.enroll(session, body, origin);
      else if (target.pathname === '/api/devices/nonces')
        result = authority.issueNonces(
          session,
          target.searchParams.get('deviceId'),
          origin,
          target.searchParams.has('count') ? Number(target.searchParams.get('count')) : 32
        );
      else if (target.pathname === '/api/devices/operator/challenge')
        result = authority.operatorChallenge(session, { ...body, origin });
      else if (target.pathname === '/api/devices/operator/commit') {
        const actor = authority.verifyOperatorAction(session, body),
          p = actor.proof.payload;
        result =
          p.action === 'approve'
            ? authority.approve(actor, p.deviceId, p.label ?? undefined)
            : authority.revoke(actor, p.deviceId);
      } else if (target.pathname === '/api/devices') result = { data: authority.list() };
      else if (/^\/api\/maintenance\/(?:backup|compact)$/.test(target.pathname)) {
        const actor = authority.verify(session, {
          proof: JSON.parse(options.headers['X-Bridge-Device-Proof'] ?? 'null'),
          method,
          path: target.pathname,
          body,
          origin
        });
        actions.push({ deviceId: actor.deviceId, keyId: actor.keyId, requestId: body.requestId });
        result = { ok: true };
        authority.recordOutcome(actor, {
          state: 'complete',
          resultHash: digest(JSON.stringify(result))
        });
      } else throw Error('Unexpected fixture request.');
      return Response.json(result);
    } catch (error) {
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.status ?? 500 }
      );
    }
  };
  return {
    runtime,
    cipher,
    signingKey,
    publicKey,
    authority,
    useAuthority(value) { authority=value; },
    fetch,
    calls,
    actions,
    options: { cipher, fetch }
  };
}
const action = (f, index = 0) =>
  localDeviceRequest(
    f.runtime,
    '/api/maintenance/compact',
    { requestId: 'local_action_fixture_' + index },
    undefined,
    f.options
  );
function localOperator(f, kind, id) {
  const c = f.authority.operatorChallenge(session, { action: kind, deviceId: id }),
    actor = f.authority.verifyOperatorAction(session, {
      nonce: c.nonce,
      signature: crypto
        .sign(null, Buffer.from(canonicalDevicePayload(c.payload)), f.signingKey)
        .toString('hex')
    });
  return kind === 'approve' ? f.authority.approve(actor, id) : f.authority.revoke(actor, id);
}

test('local maintenance enrolls one encrypted key, uses operator approval and signs every control without nonce leakage', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) assert.equal((await action(f, i)).ok, true);
  assert.equal(f.authority.list().length, 1);
  const device = f.authority.list()[0];
  assert.equal(device.status, 'approved');
  assert.equal(device.name, 'Local maintenance tool');
  assert.equal(f.actions.length, 5);
  assert.equal(new Set(f.actions.map((a) => a.deviceId)).size, 1);
  assert.equal(f.authority.actionNonces.size, 0);
  assert.equal(f.calls.filter((c) => c.path === '/api/devices/operator/commit').length, 1);
  assert.ok(isProtected(await fs.readFile(path.join(f.runtime, 'local-action-key.pem'))));
  assert.ok(isProtected(await fs.readFile(path.join(f.runtime, 'local-action-device.json'))));
  const marker = JSON.parse(
    readProtectedFile(path.join(f.runtime, 'local-action-device.json'), f.cipher)
  );
  assert.equal(marker.deviceId, device.id);
  assert.equal(marker.keyId, device.keyId);
});

test('revoked or missing original local maintenance keys are never replaced or silently reapproved', async (t) => {
  const f = await fixture(t);
  await action(f);
  const device = f.authority.list()[0],
    key = await fs.readFile(path.join(f.runtime, 'local-action-key.pem'));
  localOperator(f, 'revoke', device.id);
  await assert.rejects(action(f, 1), /was revoked/);
  assert.deepEqual(await fs.readFile(path.join(f.runtime, 'local-action-key.pem')), key);
  assert.equal(f.actions.length, 1);
  await fs.unlink(path.join(f.runtime, 'local-action-key.pem'));
  const before = f.calls.length;
  await assert.rejects(action(f, 2), /original local action key is missing/);
  assert.equal(f.calls.length, before);
  await assert.rejects(fs.access(path.join(f.runtime, 'local-action-key.pem')));
});

test('a later protected checkpoint prevents restore across missing deliveries and revocation', async (t) => {
  const f = await fixture(t);
  const backup = async () => {
    const saved = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
    return path.join(f.runtime, 'backups', saved.backupId);
  };
  await action(f);
  const old = await backup();
  const journal = new Journal(path.join(f.runtime, 'receipts.jsonl'), {
    cipher: f.cipher,
    autoCompact: false
  });
  const send = 'send:fixture',
    accepted = 'protected_completed_1',
    lost = 'protected_uncertain_1';
  await journal.run(accepted, send, {}, async () => ({ status: 'queued' }));
  await assert.rejects(
    journal.run(lost, send, {}, async () => {
      throw Error('unknown outcome');
    })
  );
  const held = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const inFlight = journal.run('pending_request_01', send, {}, async () => {
    entered.resolve();
    await held.promise;
    return { status: 'queued' };
  });
  await entered.promise;
  let whilePending;
  try {
    whilePending = await backup();
  } finally {
    held.resolve();
    await inFlight;
  }
  const beforeRevoke = await backup();
  localOperator(f, 'revoke', f.authority.list()[0].id);
  const checkpointBackup = await backup();
  const destination = path.join(f.runtime, 'guarded');
  const restore = (source, checkpoint) =>
    restoreStateBackup(source, destination, f.publicKey, {
      cipher: f.cipher,
      checkpointBackup: checkpoint
    });
  await assert.rejects(restore(old, beforeRevoke), /receipt checkpoint/i);
  await assert.rejects(restore(beforeRevoke, checkpointBackup), /device checkpoint/i);
  await assert.rejects(fs.access(destination), { code: 'ENOENT' });
  await journal.compact();
  await journal.run('additional_request_01', send, {}, async () => ({ status: 'queued' }));
  const current = await backup();
  const manifest = await verifyStateBackup(current, f.publicKey, {
    cipher: f.cipher,
    checkpointBackup: whilePending
  });
  // Model the free bytes independently from the preflight by measuring
  // the saved files. The real copy still runs in the isolated fixture.
  let free = 0n;
  for (const { name } of manifest.files) {
    if (name !== 'config.json') free += (await fs.stat(path.join(current, name), { bigint: true })).size;
  }
  const space = t.mock.method(fs, 'statfs', async () => ({ bsize: 1n, bavail: free - 1n }));
  await assert.rejects(restore(current, checkpointBackup), { code: 'ENOSPC' });
  await assert.rejects(fs.access(destination), { code: 'ENOENT' });
  space.mock.mockImplementation(async () => ({ bsize: 1n, bavail: free }));
  const result = await restore(current, checkpointBackup);
  space.mock.restore();
  assert.equal(result.reviewRequired, true);
  await fs.access(path.join(destination, 'restore-review.json'));
  const restored = new Journal(path.join(destination, 'receipts.jsonl'), {
    cipher: f.cipher,
    autoCompact: false
  });
  let executions = 0;
  assert.deepEqual(await restored.run(accepted, send, {}, async () => executions++), {
    status: 'queued'
  });
  await assert.rejects(
    restored.run(lost, send, {}, async () => executions++),
    { code: 'delivery_unknown' }
  );
  assert.equal(executions, 0);
  const authority = new DeviceAttribution({
    runtime: destination,
    cipher: f.cipher,
    signingKey: f.signingKey,
    origin
  });
  assert.equal(authority.list()[0].status, 'revoked');
});

test('a retained device audit refuses a signed backup predating revocation before restore creates files', async (t) => {
  const f = await fixture(t);
  await action(f);
  const earlier = f.authority.exportAudit();
  const saved = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
  const backup = path.join(f.runtime, 'backups', saved.backupId);
  localOperator(f, 'revoke', f.authority.list()[0].id);
  const deviceCheckpoint = f.authority.exportAudit();
  const options = {cipher:f.cipher,deviceCheckpoint};
  const destination = path.join(f.runtime,'must-not-exist');
  await assert.rejects(restoreStateBackup(backup,destination,f.publicKey,options),/checkpoint/i);
  await assert.rejects(fs.access(destination),{code:'ENOENT'});
  const fresh = await createStateBackup(f.runtime,{version:'fixture',cipher:f.cipher});
  const current = path.join(f.runtime,'backups',fresh.backupId);
  await verifyStateBackup(current,f.publicKey,{cipher:f.cipher,deviceCheckpoint:earlier});
  await restoreStateBackup(current,destination,f.publicKey,options);
  const restored = new DeviceAttribution({runtime:destination,cipher:f.cipher,signingKey:f.signingKey,origin});
  assert.equal(restored.list()[0].status,'revoked');
});

test('device snapshots preserve encrypted audit frames and guarded restoration retains key identity and revocation', async (t) => {
  const f = await fixture(t);
  await action(f);
  const device = f.authority.list()[0];
  localOperator(f, 'revoke', device.id);
  const audit = await fs.readFile(path.join(f.runtime, 'device-audit.jsonl'));
  const saved = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher }),
    backup = path.join(f.runtime, 'backups', saved.backupId),
    before = await fs.readFile(path.join(backup, 'devices.json'));
  assert.ok(audit.subarray(0, 8).equals(logMagic));
  assert.deepEqual(await fs.readFile(path.join(backup, 'device-audit.jsonl')), audit);
  const manifest = await verifyStateBackup(backup, f.publicKey, { cipher: f.cipher });
  for (const name of [
    'devices.json',
    'device-audit.jsonl',
    'local-action-key.pem',
    'local-action-device.json'
  ])
    assert.ok(manifest.files.some((entry) => entry.name === name));
  assert.deepEqual(await fs.readFile(path.join(backup, 'devices.json')), before);
  const destination = path.join(f.runtime, 'restored');
  await restoreStateBackup(backup, destination, f.publicKey, { cipher: f.cipher });
  assert.equal(
    JSON.parse(await fs.readFile(path.join(destination, 'config.json'), 'utf8'))
      .restoreReviewRequired,
    true
  );
  await fs.access(path.join(destination, 'restore-review.json'));
  const restored = new DeviceAttribution({
    runtime: destination,
    cipher: f.cipher,
    signingKey: f.signingKey,
    origin
  });
  assert.equal(restored.list()[0].status, 'revoked');
  assert.equal(restored.list()[0].keyId, device.keyId);
  assert.deepEqual(
    await fs.readFile(path.join(destination, 'local-action-key.pem')),
    await fs.readFile(path.join(f.runtime, 'local-action-key.pem'))
  );
});

test('snapshot verification checks device history independently of valid outer manifest signatures without repairing files', async (t) => {
  const f = await fixture(t);
  await action(f);
  const saved = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher }),
    backup = path.join(f.runtime, 'backups', saved.backupId),
    registry = path.join(backup, 'devices.json'),
    value = JSON.parse(readProtectedFile(registry, f.cipher));
  value.devices[0].status = 'pending';
  writeProtectedFile(registry, Buffer.from(JSON.stringify(value)), f.cipher);
  const file = path.join(backup, 'manifest.json'),
    manifest = JSON.parse(await fs.readFile(file, 'utf8')),
    changed = manifest.files.find((e) => e.name === 'devices.json'),
    bytes = await fs.readFile(registry);
  changed.sha256 = digest(bytes);
  changed.bytes = bytes.length;
  const { signature, ...body } = manifest;
  manifest.signature = crypto
    .sign(null, Buffer.from(canonical(body)), f.signingKey)
    .toString('hex');
  await fs.writeFile(file, JSON.stringify(manifest));
  await assert.rejects(
    verifyStateBackup(backup, f.publicKey, { cipher: f.cipher }),
    /registry does not match/
  );
  assert.deepEqual(await fs.readFile(registry), bytes);
});

test('local CLI list is read-only and never prints credentials or private keys', async (t) => {
  const f = await fixture(t);
  await action(f);
  const output = [];
  t.mock.method(globalThis, 'fetch', f.fetch);
  t.mock.method(console, 'log', (value) => output.push(value));
  await deviceControlMain(['list', '--runtime', f.runtime]);
  const text = output.join('\n');
  assert.equal(text.includes(token), false);
  assert.equal(text.includes('PRIVATE KEY'), false);
  assert.ok(text.includes('Local maintenance tool'));
  await assert.rejects(
    deviceControlMain(['approve', '--runtime', f.runtime, '--device', 'not-a-uuid']),
    /Invalid device operation/
  );
});

test('a local key marker cannot claim a different registered device in a signed snapshot', async (t) => {
  const f = await fixture(t);
  await action(f);
  const marker = JSON.parse(
    readProtectedFile(path.join(f.runtime, 'local-action-device.json'), f.cipher)
  );
  marker.deviceId = crypto.randomUUID();
  writeProtectedFile(
    path.join(f.runtime, 'local-action-device.json'),
    Buffer.from(JSON.stringify(marker)),
    f.cipher
  );
  await assert.rejects(
    createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher }),
    /Local action key identity is incomplete/
  );
});

test('segmented device evidence carries a revocation across restore and rejects a substituted key', async t => {
  const f = await fixture(t);
  await action(f);
  const old = await createStateBackup(f.runtime, { version: 'fixture', cipher: f.cipher });
  const dir = path.join(f.runtime, 'test-archive');
  const { appendAudit, readArchive } = await import('../src/audit-archive.mjs');
  const first = await appendAudit(dir, 'device', f.authority.exportAudit(), f.publicKey);
  localOperator(f, 'revoke', f.authority.list()[0].id);
  const audit = f.authority.exportAudit();
  const wrong = crypto.generateKeyPairSync('ed25519').publicKey.export({format:'pem',type:'spki'});
  await assert.rejects(appendAudit(dir, 'device', audit, wrong, first.head));
  assert.equal((await fs.readdir(dir)).length, 1);
  const latest = await appendAudit(dir, 'device', audit, f.publicKey, first.head);
  const deviceCheckpoint = await readArchive(dir, 'device', f.publicKey, latest.head);
  assert.deepEqual(deviceCheckpoint, audit);
  const dest = path.join(f.runtime, 'refused');
  await assert.rejects(restoreStateBackup(path.join(f.runtime, 'backups', old.backupId), dest,
    f.publicKey, {cipher:f.cipher,deviceCheckpoint}), /checkpoint/i);
  await assert.rejects(fs.access(dest), {code:'ENOENT'});
});
