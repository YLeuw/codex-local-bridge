import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StorageCipher } from '../src/protected-storage.mjs';
import {
  appendProtectedLog,
  compactDiagnosticLog,
  readProtectedLog
} from '../src/protected-logging.mjs';
import { runtimeStorageUsage } from '../src/runtime-storage.mjs';
import { healthReport } from '../src/health-report.mjs';

test('backup space forecast excludes prior copies, hides labels and never guesses after an incomplete scan', async (t) => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, 'backups'));
  fs.writeFileSync(path.join(root, 'backups', 'old'), Buffer.alloc(50000));
  fs.writeFileSync(path.join(root, 'receipts.jsonl'), Buffer.alloc(4096));
  fs.writeFileSync(path.join(root, 'config.json'), Buffer.alloc(4096));
  fs.writeFileSync(path.join(root, 'server-private.cblog'), Buffer.alloc(3000));
  let blocks = 1n;
  t.mock.method(fs.promises, 'statfs', async () => {
    if (blocks === null) throw Error('private-location');
    return { bavail: blocks, bsize: 4096n };
  });
  for (const [available, expected] of [
    [1n, 'insufficient'],
    [2n, 'low'],
    [3n, 'low'],
    [4n, 'room'],
    [null, 'unknown']
  ]) {
    blocks = available;
    const storage = await runtimeStorageUsage(root);
    assert.deepEqual(storage.backupForecast, { sourceBytes: 8192, space: expected });
    assert.doesNotMatch(JSON.stringify(storage), /private-location/);
    const report = healthReport({ storage });
    assert.deepEqual(report.storage.backupForecast, storage.backupForecast);
    storage.backupForecast.space = 'private-location';
    assert.equal(healthReport({ storage }).storage.backupForecast, undefined);
  }
  const partial = await runtimeStorageUsage(root, { maxEntries: 1 });
  assert.deepEqual(partial.backupForecast, { sourceBytes: null, space: 'unknown' });
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-retention-'));
  t.after(() => {
    const target = fs.realpathSync(root);
    assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('bridge-retention-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return { root, cipher: new StorageCipher(Buffer.alloc(32, 9)) };
}
test('disposable encrypted diagnostics retain newest whole records and never compact audit evidence', (t) => {
  const { root, cipher } = fixture(t),
    file = path.join(root, 'phone-read-events.jsonl');
  for (let n = 0; n < 40; n++)
    appendProtectedLog(file, `record-${n}:` + 'private '.repeat(30) + '\n', cipher);
  const result = compactDiagnosticLog(file, cipher, 1024);
  assert.ok(result.after <= 1024);
  const text = readProtectedLog(file, cipher).toString();
  assert.ok(text.endsWith('record-39:' + 'private '.repeat(30) + '\n'));
  assert.equal(text.includes('record-0:'), false);
  assert.equal(fs.readFileSync(file).includes(Buffer.from('private')), false);
  const audit = path.join(root, 'device-audit.jsonl');
  appendProtectedLog(audit, 'signed evidence', cipher);
  const before = fs.readFileSync(audit);
  assert.throws(() => compactDiagnosticLog(audit, cipher, 1024), /Only disposable/);
  assert.deepEqual(fs.readFileSync(audit), before);
});
test('tampered or truncated diagnostic history stays unchanged rather than being swept away', (t) => {
  const { root, cipher } = fixture(t),
    file = path.join(root, 'server-private.cblog');
  for (let n = 0; n < 10; n++) appendProtectedLog(file, 'x'.repeat(100), cipher);
  const original = fs.readFileSync(file);
  original[original.length - 12] ^= 1;
  fs.writeFileSync(file, original);
  assert.throws(() => compactDiagnosticLog(file, cipher, 512));
  assert.deepEqual(fs.readFileSync(file), original);
  fs.writeFileSync(file, original.subarray(0, -2));
  const truncated = fs.readFileSync(file);
  assert.throws(() => compactDiagnosticLog(file, cipher, 512));
  assert.deepEqual(fs.readFileSync(file), truncated);
});
test('disk inspection is metadata-only, categorized and bounded with explicit partial results', async (t) => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, 'uploads'));
  fs.mkdirSync(path.join(root, 'backups'));
  fs.writeFileSync(path.join(root, 'uploads', 'private-photo'), Buffer.alloc(500));
  fs.writeFileSync(path.join(root, 'receipts.jsonl'), 'never parse me');
  fs.writeFileSync(path.join(root, 'backups', 'private-backup'), Buffer.alloc(200));
  const report = await runtimeStorageUsage(root);
  assert.equal(report.categories.uploads.bytes, 500);
  assert.equal(report.categories.backups.bytes, 200);
  assert.equal(report.incomplete, false);
  assert.equal(JSON.stringify(report).includes(root), false);
  assert.equal(JSON.stringify(report).includes('private-photo'), false);
  assert.equal((await runtimeStorageUsage(root, { maxEntries: 1 })).incomplete, true);
  await assert.rejects(runtimeStorageUsage(root, { maxEntries: Infinity }));
  let time = 0;
  const expired = await runtimeStorageUsage(root, { maxDurationMs: 1, now: () => time++ });
  assert.equal(expired.incomplete, true);
  assert.equal(expired.totalBytes, 0);
  assert.equal(fs.readFileSync(path.join(root, 'receipts.jsonl'), 'utf8'), 'never parse me');
  await assert.rejects(runtimeStorageUsage(root, { maxDurationMs: Infinity }));
});

test('append-triggered retention bounds disposable logs without an idle polling loop', (t) => {
  const { root, cipher } = fixture(t),
    file = path.join(root, 'phone-read-events.jsonl');
  for (let n = 0; n < 16; n++)
    appendProtectedLog(file, String(n) + '-' + 'x'.repeat(180000) + '\n', cipher);
  assert.ok(fs.statSync(file).size <= 2 * 1024 * 1024);
  assert.ok(
    readProtectedLog(file, cipher)
      .toString()
      .endsWith('15-' + 'x'.repeat(180000) + '\n')
  );
});
