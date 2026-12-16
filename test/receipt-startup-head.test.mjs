import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { ScheduleStore } from '../src/schedule-integrity.mjs';
import { createStateBackup, restoreStateBackup } from '../src/state-backup.mjs';
import { Journal } from '../src/journal.mjs';
import { StorageCipher, isProtected, readProtectedFile } from '../src/protected-storage.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-head-'));
  const file = path.join(root, 'receipts.jsonl'),
    head = path.join(root, 'receipt-head.cbe');
  const cipher = new StorageCipher(randomBytes(32));
  fs.writeFileSync(
    path.join(root, 'storage-policy.json'),
    JSON.stringify({ keyId: cipher.keyId.toString('hex') })
  );
  t.after(() => {
    const real = fs.realpathSync(root);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('receipt-head-'));
    fs.rmSync(real, { recursive: true });
  });
  return {
    file,
    head,
    cipher,
    open: () => new Journal(file, { cipher, checkpoint: true, autoCompact: false })
  };
}
const first = 'first_request_12345',
  second = 'second_request_12345',
  op = 'send:fixture';
const send = (j, id) => j.run(id, op, {}, async () => ({ status: 'queued' }));

for (const mode of ['complete', 'uncertain', 'missing-log', 'missing-head', 'other-chain']) {
  test('startup refuses receipt rollback: ' + mode, async (t) => {
    const f = fixture(t),
      j = f.open();
    await send(j, first);
    const prefix = fs.readFileSync(f.file);
    if (mode === 'uncertain')
      await assert.rejects(
        j.run(second, op, {}, async () => {
          throw Error('lost');
        })
      );
    else await send(j, second);
    if (mode === 'missing-log') fs.unlinkSync(f.file);
    else if (mode === 'missing-head') fs.rmSync(f.head, { force: true });
    else if (mode === 'other-chain') {
      const other = path.join(path.dirname(f.file), 'other');
      const separate = new Journal(other, { cipher: f.cipher, autoCompact: false });
      await send(separate, first);
      await send(separate, second);
      fs.copyFileSync(other, f.file);
    } else fs.writeFileSync(f.file, prefix);
    const before = fs.existsSync(f.file) ? fs.readFileSync(f.file) : null;
    assert.throws(f.open, /receipt checkpoint/i);
    assert.deepEqual(fs.existsSync(f.file) ? fs.readFileSync(f.file) : null, before);
  });
}

test('migration and compaction preserve completed and uncertain decisions without plaintext', async (t) => {
  const f = fixture(t);
  const old = new Journal(f.file, { cipher: f.cipher, autoCompact: false });
  await send(old, first);
  await assert.rejects(
    old.run(second, op, {}, async () => {
      throw Error('lost');
    })
  );
  const current = f.open();
  assert.ok(isProtected(fs.readFileSync(f.head)));
  assert.equal(readProtectedFile(f.head, f.cipher).includes(Buffer.from(first)), false);
  await current.compact();
  const recovered = f.open();
  let calls = 0;
  assert.deepEqual(await recovered.run(first, op, {}, async () => calls++), { status: 'queued' });
  await assert.rejects(
    recovered.run(second, op, {}, async () => calls++),
    { code: 'delivery_unknown' }
  );
  assert.equal(calls, 0);
});

test('a signed backup restores the head and refuses to publish a stale journal', async (t) => {
  const f = fixture(t),
    j = f.open(),
    runtime = path.dirname(f.file);
  fs.writeFileSync(path.join(runtime, 'config.json'), '{}');
  for (const name of ['access-token', 'backend-token'])
    fs.writeFileSync(path.join(runtime, name), randomBytes(32).toString('hex'));
  const schedules = new ScheduleStore(
    path.join(runtime, 'schedules.json'),
    path.join(runtime, 'schedule-signing-key.pem'),
    { cipher: f.cipher }
  );
  schedules.read();
  schedules.write({ jobs: [] });
  await send(j, first);
  const prefix = fs.readFileSync(f.file);
  await send(j, second);
  const options = { version: 'fixture', cipher: f.cipher };
  const backup = await createStateBackup(runtime, options);
  const dest = path.join(runtime, 'restored');
  await restoreStateBackup(
    path.join(runtime, 'backups', backup.backupId),
    dest,
    schedules.publicKey,
    { cipher: f.cipher }
  );
  assert.deepEqual(fs.readFileSync(path.join(dest, 'receipt-head.cbe')), fs.readFileSync(f.head));
  const restored = new Journal(path.join(dest, 'receipts.jsonl'), {
    cipher: f.cipher,
    checkpoint: true,
    autoCompact: false
  });
  assert.equal(restored.entries.get(second).state, 'complete');
  fs.writeFileSync(f.file, prefix);
  await assert.rejects(createStateBackup(runtime, options), /receipt checkpoint/i);
});

test('an empty compacted log can recover its first append before checkpoint replacement', async (t) => {
  const f = fixture(t),
    j = f.open();
  await j.compact();
  const head = fs.readFileSync(f.head);
  await j.append({ id: first, operation: op, state: 'pending', fingerprint: 'a'.repeat(64) });
  fs.writeFileSync(f.head, head);
  assert.equal(f.open().entries.get(first).state, 'pending');
});

for (const stage of ['before', 'after']) {
  test('an interrupted compaction can restart on the exact ' + stage + '-swap chain', async (t) => {
    const f = fixture(t),
      j = f.open();
    await send(j, first);
    await send(j, second);
    let captured;
    const rename = fs.promises.rename;
    const capture = () => {
      captured = [fs.readFileSync(f.file), fs.readFileSync(f.head)];
    };
    const mock = t.mock.method(fs.promises, 'rename', async (from, to) => {
      if (to === f.file && stage === 'before') capture();
      await rename(from, to);
      if (to === f.file && stage === 'after') capture();
    });
    await j.compact();
    mock.mock.restore();
    fs.writeFileSync(f.file, captured[0]);
    fs.writeFileSync(f.head, captured[1]);
    const recovered = f.open();
    assert.equal(recovered.records, stage === 'before' ? 4 : 2);
    assert.equal(recovered.entries.get(second).state, 'complete');
    assert.equal(JSON.parse(readProtectedFile(f.head, f.cipher)).length, 1);
  });
}

test('a failed checkpoint after a durable pending append stops dispatch and recovers the single extra frame', async (t) => {
  const f = fixture(t),
    j = f.open();
  await send(j, first);
  const rename = fs.promises.rename;
  const fault = t.mock.method(fs.promises, 'rename', async (from, to) => {
    if (to === f.head) throw Error('synthetic checkpoint failure');
    return rename(from, to);
  });
  let calls = 0;
  const run = (journal) => journal.run(second, op, {}, async () => calls++);
  await assert.rejects(run(j), { code: 'delivery_unknown' });
  fault.mock.restore();
  assert.equal(calls, 0);
  const recovered = f.open();
  assert.equal(recovered.entries.get(second).state, 'pending');
  await assert.rejects(run(recovered), { code: 'delivery_unknown' });
  assert.equal(calls, 0);
});
