import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { ComposerIntents, readComposerIntents } from '../src/composer-intents.mjs';
import { StorageCipher, loadStorageCipher, readProtectedFile, writeProtectedFile } from '../src/protected-storage.mjs';
import { openPromptStorage } from '../src/prompt-storage.mjs';
import { Journal } from '../src/journal.mjs';
import { ScheduleStore, canonical } from '../src/schedule-integrity.mjs';
import { createStateBackup, restoreStateBackup } from '../src/state-backup.mjs';
import { UploadLifecycle } from '../src/upload-lifecycle.mjs';
import { runtimeStorageUsage } from '../src/runtime-storage.mjs';

const name = 'composer-intents.cbe';
const powershell = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe') : 'pwsh';
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-composer-state-')), runtime = path.join(root, 'runtime'); fs.mkdirSync(runtime);
  t.after(() => { const actual = fs.realpathSync(root); assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(actual).startsWith('bridge-composer-state-')); fs.rmSync(actual, { recursive: true }); });
  const cipher = new StorageCipher(crypto.randomBytes(32)), photo = crypto.randomUUID();
  fs.writeFileSync(path.join(runtime, 'config.json'), '{}');
  for (const token of ['access-token', 'backend-token']) fs.writeFileSync(path.join(runtime, token), crypto.randomBytes(32).toString('hex'));
  const journal = new Journal(path.join(runtime, 'receipts.jsonl'), { cipher, autoCompact: false });
  await journal.run('synthetic_receipt_123', 'send:synthetic', {}, async () => ({ status: 'queued' }));
  const schedules = new ScheduleStore(path.join(runtime, 'schedules.json'), path.join(runtime, 'schedule-signing-key.pem'), { cipher }); schedules.read(); schedules.write({ jobs: [] });
  fs.mkdirSync(path.join(runtime, 'uploads')); writeProtectedFile(path.join(runtime, 'uploads', photo), Buffer.from('Synthetic photo'), cipher);
  const store = new ComposerIntents({ runtime, cipher });
  const intent = await store.prepare('synthetic-thread', { requestId: 'synthetic_intent_12345', text: 'Synthetic unsent instruction', mode: 'steer', expectedTurnId: 'original-turn', attachments: [photo] }, {
    // Recovered state may predate the current upload ledger. Verify bytes here;
    // the recovery inventory under test must establish the retained reference.
    validateAndPinMedia: async ids => { for (const id of ids) readProtectedFile(path.join(runtime, 'uploads', id), cipher); }
  });
  return { root, runtime, cipher, photo, intent, schedules, file: path.join(runtime, name) };
}

test('protected backup restores original composer identity, Steer target and photo without rewriting intent bytes', async t => {
  const f = await fixture(t), before = fs.readFileSync(f.file);
  const backup = await createStateBackup(f.runtime, { version: 'synthetic', cipher: f.cipher });
  const source = path.join(f.runtime, 'backups', backup.backupId);
  assert.ok(fs.existsSync(path.join(source, name)), 'backup must include unresolved delivery knowledge');
  const destination = path.join(f.root, 'restored');
  await restoreStateBackup(source, destination, backup.publicKey, { cipher: f.cipher });
  assert.deepEqual(fs.readFileSync(path.join(destination, name)), before);
  assert.deepEqual(readComposerIntents(path.join(destination, name), { cipher: f.cipher }), [f.intent]);
  assert.deepEqual(fs.readFileSync(path.join(destination, 'uploads', f.photo)), fs.readFileSync(path.join(f.runtime, 'uploads', f.photo)));
});

test('startup validates composer content before migration or policy writes', async t => {
  const f = await fixture(t); writeProtectedFile(f.file, Buffer.from(JSON.stringify({ format: 99, records: [] })), f.cipher);
  const before = fs.readFileSync(f.file), config = fs.readFileSync(path.join(f.runtime, 'config.json'));
  await assert.rejects(openPromptStorage(f.runtime, { cipher: f.cipher }), /composer intents/i);
  assert.equal(fs.existsSync(path.join(f.runtime, 'storage-policy.json')), false);
  assert.deepEqual(fs.readFileSync(f.file), before); assert.deepEqual(fs.readFileSync(path.join(f.runtime, 'config.json')), config);
});

test('malformed composer state refuses backup before creating an archive', async t => {
  const f = await fixture(t); writeProtectedFile(f.file, Buffer.from(JSON.stringify({ format: 99, records: [] })), f.cipher);
  await assert.rejects(createStateBackup(f.runtime, { version: 'synthetic', cipher: f.cipher }), /composer intents/i);
  assert.equal(fs.existsSync(path.join(f.runtime, 'backups')), false);
});

test('even a correctly signed backup with unsupported composer state is rejected before destination writes', async t => {
  const f = await fixture(t), backup = await createStateBackup(f.runtime, { version: 'synthetic', cipher: f.cipher });
  const source = path.join(f.runtime, 'backups', backup.backupId), intentFile = path.join(source, name);
  writeProtectedFile(intentFile, Buffer.from(JSON.stringify({ format: 99, records: [] })), f.cipher);
  const bytes = fs.readFileSync(intentFile), manifestFile = path.join(source, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(manifestFile));
  manifest.files = manifest.files.filter(row => row.name !== name);
  manifest.files.push({ name, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  const { signature: _old, ...body } = manifest;
  manifest.signature = crypto.sign(null, Buffer.from(canonical(body)), crypto.createPrivateKey(readProtectedFile(path.join(f.runtime, 'schedule-signing-key.pem'), f.cipher))).toString('hex');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const destination = path.join(f.root, 'must-not-exist');
  await assert.rejects(restoreStateBackup(source, destination, backup.publicKey, { cipher: f.cipher }), /composer intents/i);
  assert.equal(fs.existsSync(destination), false);
});

test('recovered composer photo references prevent cancellation cleanup', async t => {
  const f = await fixture(t); let now = 100;
  const uploads = new UploadLifecycle({ runtime: f.runtime, cipher: f.cipher, now: () => now, graceMs: 1 });
  uploads.register(f.photo, 'synthetic-uploader'); uploads.release(f.photo, 'synthetic-uploader'); now = 200;
  assert.equal(uploads.collect().removed, 0);
  assert.ok(fs.existsSync(path.join(f.runtime, 'uploads', f.photo)));
});

test('composer prompt storage is accounted as state rather than unknown disk usage', async t => {
  const f = await fixture(t), size = fs.statSync(f.file).size;
  const isolated = path.join(f.root, 'accounting'); fs.mkdirSync(isolated); fs.copyFileSync(f.file, path.join(isolated, name));
  const usage = await runtimeStorageUsage(isolated);
  assert.equal(usage.categories.state.bytes, size); assert.equal(usage.categories.other.bytes, 0);
});

test('missing or wrong key never substitutes a new key over an existing intent', async t => {
  const f = await fixture(t), before = fs.readFileSync(f.file); let protects = 0;
  const onlyIntent = path.join(f.root, 'only-intent'); fs.mkdirSync(onlyIntent); fs.copyFileSync(f.file, path.join(onlyIntent, name));
  assert.throws(() => loadStorageCipher(onlyIntent, { create: true, protect: bytes => { protects++; return bytes; } }), /key|encrypted/i);
  assert.equal(protects, 0); assert.equal(fs.existsSync(path.join(onlyIntent, 'storage-key.dpapi')), false);
  await assert.rejects(openPromptStorage(f.runtime, { cipher: new StorageCipher(crypto.randomBytes(32)) }));
  assert.deepEqual(fs.readFileSync(f.file), before);
});

test('legacy installer durable-copy selection preserves composer state using its actual copy loop', async t => {
  const f = await fixture(t), text = fs.readFileSync('Install-Reliable-Bridge.ps1', 'utf8');
  const selection = text.slice(text.indexOf('$bridgeDurableFiles=@('), text.indexOf('$bridgeDurableDirectories='));
  const loopStart = text.indexOf('foreach($bridgeFile in $bridgeDurableFiles){');
  const loop = text.slice(loopStart, text.indexOf('\n}', loopStart) + 2);
  assert.ok(selection && loop.includes('Copy-Item'));
  const destination = path.join(f.root, 'copied'); fs.mkdirSync(destination);
  const script = path.join(f.root, 'copy-fixture.ps1');
  fs.writeFileSync(script, `param($Root,$Destination)\n$ErrorActionPreference='Stop'\n$bridgeStateRoot=$Root\n$bridgeRuntime=$Destination\n${selection}\n${loop}\n`);
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-File', script, f.root, destination], { timeout: 60000, windowsHide: true, stdio: 'pipe' });
  assert.deepEqual(fs.readFileSync(path.join(destination, name)), fs.readFileSync(f.file));
  const helper = text.slice(text.indexOf('function Assert-BridgeStateCopySafe('), text.indexOf('# End state migration preflight helper.'));
  assert.ok(helper.includes('Destination contains conflicting Bridge state'));
  const conflict = Buffer.from('Synthetic conflicting destination intent');
  fs.writeFileSync(path.join(destination, name), conflict);
  fs.writeFileSync(script, `param($Root,$Destination)\n$ErrorActionPreference='Stop'\nImport-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1')\n$bridgeStateRoot=$Root\n$bridgeRuntime=$Destination\n${selection}\n${helper}\nAssert-BridgeStateCopySafe (Join-Path $bridgeStateRoot 'runtime') $bridgeRuntime $bridgeDurableFiles @('uploads','backups','drafts')\n${loop}\n`);
  assert.throws(() => execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-File', script, f.root, destination], { timeout: 60000, windowsHide: true, stdio: 'pipe' }), /conflicting Bridge state/);
  assert.deepEqual(fs.readFileSync(path.join(destination, name)), conflict);
});
