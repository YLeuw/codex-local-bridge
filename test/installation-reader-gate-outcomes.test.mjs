import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  createInstallation,
  stagePayload,
  activatePayload,
  rollbackPayload,
  recoverActivation,
  readInstallation,
  verifyPayload
} from '../src/installation-payload.mjs';
import { Journal } from '../src/journal.mjs';
import { BridgeService } from '../src/service.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { readReceiptFile } from '../src/receipt-store.mjs';
import { readReceiptFile as releasedRead } from './fixtures/released-reader-v1.0.2/receipt-store.mjs';
import { StorageCipher as ReleasedCipher } from './fixtures/released-reader-v1.0.2/protected-storage.mjs';

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const key = Buffer.alloc(32, 23);
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-reader-gate-'));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-reader-gate-'));
    await fs.rm(resolved, { recursive: true });
  });
  const root = path.join(directory, 'installation');
  await createInstallation(root);
  const data = path.join(root, 'data'),
    file = path.join(data, 'receipts.cbe'),
    keyFile = path.join(data, 'synthetic-key-sentinel.bin');
  await fs.writeFile(keyFile, key);
  const journal = new Journal(file, { cipher: new StorageCipher(key), autoCompact: false });
  await journal.run(
    'baseline_request_12345',
    'send:fixture',
    { text: 'Synthetic baseline' },
    async () => ({ status: 'queued', queuedId: 'baseline' })
  );
  const targets = new Map(),
    events = [];
  async function bundle(version, old) {
    const source = path.join(directory, 'bundle-' + version);
    await fs.mkdir(source);
    const entries = [];
    for (const name of ['receipt-store.mjs', 'protected-storage.mjs']) {
      const location = old
        ? new URL('./fixtures/released-reader-v1.0.2/' + name, import.meta.url)
        : new URL('../src/' + name, import.meta.url);
      const bytes = await fs.readFile(location);
      await fs.writeFile(path.join(source, name), bytes);
      entries.push({ name, bytes: bytes.length, sha256: sha(bytes) });
    }
    const manifest = {
      format: 1,
      version,
      sourceCommit: old ? '5d40fd0a14b75dc27b0af6035c1a0b923d7e96ec' : 'a'.repeat(40),
      distribution: 'source-only',
      dataSchema: 1,
      files: entries
    };
    const bytes = Buffer.from(JSON.stringify(manifest));
    await fs.writeFile(path.join(source, 'payload-manifest.json'), bytes);
    const record = await stagePayload(root, source, sha(bytes));
    targets.set(record.id, {
      manifest: record.manifest,
      reader: old ? releasedRead : readReceiptFile,
      cipher: old ? new ReleasedCipher(key) : new StorageCipher(key)
    });
    return record;
  }
  async function readTarget(context) {
    const target = targets.get(context.record.id);
    assert.ok(target, 'Only explicitly verified fixture targets are supported');
    assert.equal(target.manifest, context.record.manifest);
    await verifyPayload(context.payloadRoot, context.record.manifest);
    assert.equal(context.dataRoot, data);
    return target.reader(file, { cipher: target.cipher });
  }
  const host = {
    async withWriterDrain(callback) {
      return callback();
    },
    async verifyStoredState(context) {
      events.push('verify:' + context.record.id);
      await readTarget(context);
      return true;
    },
    async enterMaintenance() {
      events.push('enter');
    },
    async start(context) {
      events.push('start:' + context.record.id);
      await readTarget(context);
    },
    async ready() {
      return true;
    },
    async stop(context) {
      events.push('stop:' + context.record.id);
    },
    async leaveMaintenance() {
      events.push('leave');
    }
  };
  async function rejectQueue() {
    const rpc = new EventEmitter();
    rpc.epoch = 1;
    rpc.request = async () => {
      throw Error('No backend invocation permitted');
    };
    const service = new BridgeService(rpc, { workspaces: [] });
    try {
      const id = 'new_rejection_request_1234',
        body = {
          requestId: id,
          queuedId: 'editor-row',
          action: 'steer',
          expectedTurnId: { invalid: true },
          queueRevision: 'a'.repeat(64)
        };
      await assert.rejects(
        journal.run(id, 'queue:fixture', body, () => service.changeQueued('fixture', body)),
        (error) => error.code === 'queue_action_rejected'
      );
    } finally {
      service.dispose();
    }
  }
  const preserve = async () => ({
    installation: await fs.readFile(path.join(root, 'installation.json')),
    receipts: await fs.readFile(file),
    key: await fs.readFile(keyFile)
  });
  return { root, file, keyFile, data, host, events, bundle, rejectQueue, preserve };
}
const noLifecycleEffects = (events) =>
  assert.deepEqual(
    events.filter((event) => /^(enter|start:|stop:)/.test(event)),
    [],
    'An incompatible reader must be refused before stopping or starting a host'
  );

test('compatible released reader activation retains original state and receipt results', async (t) => {
  const f = await fixture(t),
    current = await f.bundle('1.0.3', false),
    old = await f.bundle('1.0.2', true);
  await activatePayload(f.root, current, f.host);
  const before = await f.preserve();
  f.events.length = 0;
  await activatePayload(f.root, old, f.host);
  assert.equal((await readInstallation(f.root)).active.id, old.id);
  const after = await f.preserve();
  assert.deepEqual(after.receipts, before.receipts);
  assert.deepEqual(after.key, before.key);
  const parsed = releasedRead(f.file, { cipher: new ReleasedCipher(key) });
  assert.deepEqual(parsed.entries.get('baseline_request_12345').result, {
    status: 'queued',
    queuedId: 'baseline'
  });
});

test('incompatible activation refuses before maintenance and leaves active selection and protected bytes intact', async (t) => {
  const f = await fixture(t),
    current = await f.bundle('1.0.3', false),
    old = await f.bundle('1.0.2', true);
  await activatePayload(f.root, current, f.host);
  await f.rejectQueue();
  const before = await f.preserve();
  f.events.length = 0;
  await assert.rejects(activatePayload(f.root, old, f.host));
  noLifecycleEffects(f.events);
  assert.deepEqual(await f.preserve(), before);
});

test('manual rollback checks the actual previous reader before maintenance or selection', async (t) => {
  const f = await fixture(t),
    old = await f.bundle('1.0.2', true),
    current = await f.bundle('1.0.3', false);
  await activatePayload(f.root, old, f.host);
  await activatePayload(f.root, current, f.host);
  await f.rejectQueue();
  const before = await f.preserve();
  f.events.length = 0;
  await assert.rejects(rollbackPayload(f.root, f.host));
  noLifecycleEffects(f.events);
  assert.deepEqual(await f.preserve(), before);
});

test('interrupted recovery cannot stop the candidate or select an incompatible previous reader', async (t) => {
  const f = await fixture(t),
    old = await f.bundle('1.0.2', true),
    current = await f.bundle('1.0.3', false);
  await activatePayload(f.root, old, f.host);
  await activatePayload(f.root, current, f.host);
  await f.rejectQueue();
  const state = await readInstallation(f.root);
  await fs.writeFile(
    path.join(f.root, 'installation.json'),
    JSON.stringify({ ...state, transaction: { candidate: current, previous: old } })
  );
  const before = await f.preserve();
  f.events.length = 0;
  await assert.rejects(recoverActivation(f.root, f.host));
  noLifecycleEffects(f.events);
  assert.deepEqual(await f.preserve(), before);
});

test('new candidate receipt before failed readiness prevents unsafe automatic fallback', async (t) => {
  const f = await fixture(t),
    old = await f.bundle('1.0.2', true),
    current = await f.bundle('1.0.3', false);
  await activatePayload(f.root, old, f.host);
  f.events.length = 0;
  let written;
  f.host.ready = async (context) => {
    if (context.record.id === current.id) {
      await f.rejectQueue();
      written = { receipts: await fs.readFile(f.file), key: await fs.readFile(f.keyFile) };
      return false;
    }
    return true;
  };
  await assert.rejects(activatePayload(f.root, current, f.host));
  assert.ok(written);
  assert.equal(
    f.events.includes('stop:' + current.id),
    false,
    'Check the fallback reader before stopping the candidate'
  );
  assert.equal(
    f.events.includes('start:' + old.id),
    false,
    'Never launch previous code unable to read the new state'
  );
  const state = await readInstallation(f.root);
  assert.equal(state.active.id, current.id);
  assert.deepEqual(state.transaction, { candidate: current, previous: old });
  assert.deepEqual(await fs.readFile(f.file), written.receipts);
  assert.deepEqual(await fs.readFile(f.keyFile), written.key);
  assert.equal(
    f.events.includes('leave'),
    false,
    'Unresolved compatibility stays in explicit maintenance'
  );
});
