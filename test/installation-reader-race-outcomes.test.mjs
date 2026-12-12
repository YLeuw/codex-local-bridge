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
  readInstallation,
  verifyPayload
} from '../src/installation-payload.mjs';
import { Journal } from '../src/journal.mjs';
import { BridgeService } from '../src/service.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { readReceiptFile } from '../src/receipt-store.mjs';
import { readReceiptFile as oldRead } from './fixtures/released-reader-v1.0.2/receipt-store.mjs';
import { StorageCipher as OldCipher } from './fixtures/released-reader-v1.0.2/protected-storage.mjs';

const key = Buffer.alloc(32, 29),
  hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-reader-race-'));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-reader-race-'));
    await fs.rm(resolved, { recursive: true });
  });
  const root = path.join(directory, 'installation');
  await createInstallation(root);
  const data = path.join(root, 'data'),
    file = path.join(data, 'receipts.cbe'),
    journal = new Journal(file, { cipher: new StorageCipher(key), autoCompact: false });
  await journal.run('baseline_request_12345', 'send:fixture', {}, async () => ({
    status: 'queued'
  }));
  const targets = new Map(),
    events = [];
  let drained = false,
    stopped = false,
    beforeDrain = async () => {},
    onMaintenance = async () => {};
  async function bundle(version, old) {
    const source = path.join(directory, version);
    await fs.mkdir(source);
    const files = [];
    for (const name of ['receipt-store.mjs', 'protected-storage.mjs']) {
      const bytes = await fs.readFile(
        new URL((old ? './fixtures/released-reader-v1.0.2/' : '../src/') + name, import.meta.url)
      );
      await fs.writeFile(path.join(source, name), bytes);
      files.push({ name, bytes: bytes.length, sha256: hash(bytes) });
    }
    const manifest = {
        format: 1,
        version,
        sourceCommit: old ? '5d40fd0a14b75dc27b0af6035c1a0b923d7e96ec' : 'a'.repeat(40),
        distribution: 'source-only',
        dataSchema: 1,
        files
      },
      bytes = Buffer.from(JSON.stringify(manifest));
    await fs.writeFile(path.join(source, 'payload-manifest.json'), bytes);
    const record = await stagePayload(root, source, hash(bytes));
    targets.set(record.id, {
      manifest: record.manifest,
      read: old ? oldRead : readReceiptFile,
      cipher: old ? new OldCipher(key) : new StorageCipher(key)
    });
    return record;
  }
  async function verify(context) {
    const target = targets.get(context.record.id);
    assert.equal(context.record.manifest, target.manifest);
    await verifyPayload(context.payloadRoot, target.manifest);
    events.push((drained ? 'stable:' : 'preliminary:') + context.record.id);
    return target.read(file, { cipher: target.cipher });
  }
  const host = {
    verifyStoredState: verify,
    async withWriterDrain(callback) {
      events.push('drain');
      await beforeDrain();
      drained = true;
      try {
        return await callback();
      } finally {
        drained = false;
        events.push(stopped ? 'release-stopped' : 'release');
      }
    },
    async enterMaintenance() {
      events.push('enter');
      await onMaintenance();
    },
    async start(context) {
      events.push('start:' + context.record.id);
      await verify(context);
    },
    async ready() {
      return true;
    },
    async stop(context) {
      events.push('stop:' + context.record.id);
    },
    async leaveMaintenance() {
      events.push(stopped ? 'leave-stopped' : 'leave');
    },
    async shouldRemainStopped() {
      return stopped;
    }
  };
  async function rejectQueue() {
    const rpc = new EventEmitter();
    rpc.epoch = 1;
    rpc.request = async () => {
      throw Error('No synthetic backend effect allowed');
    };
    const service = new BridgeService(rpc, { workspaces: [] });
    try {
      const id = 'late_rejection_request_1234',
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
  return {
    root,
    file,
    host,
    events,
    bundle,
    rejectQueue,
    set beforeDrain(fn) {
      beforeDrain = fn;
    },
    set onMaintenance(fn) {
      onMaintenance = fn;
    },
    stop() {
      stopped = true;
    },
    get stopped() {
      return stopped;
    }
  };
}

test('a compatible reader can switch without changing receipt bytes', async (t) => {
  const f = await fixture(t),
    current = await f.bundle('1.0.3', false),
    old = await f.bundle('1.0.2', true);
  await activatePayload(f.root, current, f.host);
  const before = await fs.readFile(f.file);
  await activatePayload(f.root, old, f.host);
  assert.equal((await readInstallation(f.root)).active.id, old.id);
  assert.deepEqual(await fs.readFile(f.file), before);
});

test('an installation already deliberately stopped switches compatible code without starting a web process', async (t) => {
  const f = await fixture(t), current = await f.bundle('1.0.3', false);
  f.stop();
  const before = await fs.readFile(f.file);
  await activatePayload(f.root, current, f.host);
  const state = await readInstallation(f.root);
  assert.equal(state.active.id, current.id);
  assert.equal(state.transaction, null);
  assert.equal(f.stopped, true);
  assert.equal(f.events.some(event => /^(start:|stop:)/.test(event)), false);
  assert.deepEqual(await fs.readFile(f.file), before);
});

test('writer completion after preliminary verification is rechecked while drained before any web stop or selection', async (t) => {
  const f = await fixture(t),
    current = await f.bundle('1.0.3', false),
    old = await f.bundle('1.0.2', true);
  await activatePayload(f.root, current, f.host);
  f.events.length = 0;
  const before = await fs.readFile(path.join(f.root, 'installation.json'));
  let finalReceipts;
  f.beforeDrain = async () => {
    await f.rejectQueue();
    finalReceipts = await fs.readFile(f.file);
  };
  // The same real writer completion still occurs if the old lifecycle skips
  // its proposed barrier and enters maintenance directly; that must fail on
  // lifecycle ordering, not merely on an unused fixture callback.
  f.onMaintenance = async () => {
    if (!finalReceipts) {
      await f.rejectQueue();
      finalReceipts = await fs.readFile(f.file);
    }
  };
  const outcome = await activatePayload(f.root, old, f.host).then(
    () => null,
    (error) => error
  );
  assert.ok(
    outcome instanceof Error,
    'A writer can invalidate a previously compatible target before the stable gate'
  );
  assert.equal(f.events.includes('enter'), false);
  assert.equal(
    f.events.some((event) => /^(start:|stop:)/.test(event)),
    false,
    'Compatibility must be rechecked before stopping or launching anything'
  );
  assert.ok(f.events.includes('preliminary:' + old.id));
  assert.ok(f.events.includes('stable:' + old.id));
  assert.ok(
    f.events.includes('release'),
    'A pre-switch rejection must release the reversible barrier'
  );
  assert.deepEqual(await fs.readFile(path.join(f.root, 'installation.json')), before);
  assert.deepEqual(await fs.readFile(f.file), finalReceipts);
});

test('user Stop during writer drain cannot be undone by a compatible candidate or fallback', async (t) => {
  const f = await fixture(t),
    old = await f.bundle('1.0.2', true),
    current = await f.bundle('1.0.3', false);
  await activatePayload(f.root, old, f.host);
  f.events.length = 0;
  f.beforeDrain = async () => {
    f.stop();
  };
  f.onMaintenance = async () => {
    f.stop();
  };
  await activatePayload(f.root, current, f.host).catch(() => {});
  assert.equal(f.stopped, true, 'The actual drain barrier must observe the user Stop');
  assert.equal(
    f.events.some((event) => event.startsWith('start:')),
    false,
    'No candidate or previous web may start after explicit Stop'
  );
  assert.equal(
    f.events.includes('leave'),
    false,
    'Barrier release must not resume a deliberately stopped installation'
  );
});

test('candidate-created incompatible receipt keeps failed activation in maintenance without stopping it for old code', async (t) => {
  const f = await fixture(t),
    old = await f.bundle('1.0.2', true),
    current = await f.bundle('1.0.3', false);
  await activatePayload(f.root, old, f.host);
  f.events.length = 0;
  let receipts;
  f.host.ready = async (context) => {
    if (context.record.id === current.id) {
      await f.rejectQueue();
      receipts = await fs.readFile(f.file);
      return false;
    }
    return true;
  };
  await assert.rejects(activatePayload(f.root, current, f.host));
  assert.ok(receipts);
  assert.equal(f.events.includes('stop:' + current.id), false);
  assert.equal(f.events.includes('start:' + old.id), false);
  const state = await readInstallation(f.root);
  assert.equal(state.active.id, current.id);
  assert.deepEqual(state.transaction, { candidate: current, previous: old });
  assert.equal(f.events.includes('leave'), false);
  assert.deepEqual(await fs.readFile(f.file), receipts);
});
