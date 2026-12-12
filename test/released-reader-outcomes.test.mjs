import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Journal } from '../src/journal.mjs';
import { StorageCipher, journalMagic } from '../src/protected-storage.mjs';
import { readReceiptFile } from '../src/receipt-store.mjs';
import { BridgeService } from '../src/service.mjs';
import { readReceiptFile as releasedRead } from './fixtures/released-reader-v1.0.2/receipt-store.mjs';
import { StorageCipher as ReleasedCipher } from './fixtures/released-reader-v1.0.2/protected-storage.mjs';

const directory = new URL('./fixtures/released-reader-v1.0.2/', import.meta.url);
const provenance = JSON.parse(fs.readFileSync(new URL('provenance.json', directory)));
const key = Buffer.alloc(32, 19); // Synthetic in-memory fixture key; no managed key creation.
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const expected = {
  'receipt-store.mjs': [
    'ac5a9fbf1a1596a5205435690683ae65147b1cc2',
    '747e30e3fd1a3c51d52e3a3202aa46cb66d9440b6ac35846604f32956bfe2f4c'
  ],
  'protected-storage.mjs': [
    '7bbd6e32ce9096c14449f49c74c0763956c2f8de',
    '505d8b7c2422aa1d0574a4b766384494b02bcf59988252ef6063bccbc82cc92f'
  ]
};
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-released-reader-'));
  const file = path.join(root, 'receipts.cbe'),
    cipher = new StorageCipher(key);
  t.after(() => {
    const resolved = fs.realpathSync(root);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-released-reader-'));
    fs.rmSync(resolved, { recursive: true });
  });
  return { root, file, cipher, journal: new Journal(file, { cipher, autoCompact: false }) };
}
function unchanged(file, action) {
  const before = fs.readFileSync(file);
  try {
    return action();
  } finally {
    assert.deepEqual(
      fs.readFileSync(file),
      before,
      'Read-only compatibility checks must not repair or rewrite receipts'
    );
  }
}

test('released parser and cipher are exact pinned release bytes with an explicit shared protobuf dependency', () => {
  assert.equal(provenance.sourceCommit, '5d40fd0a14b75dc27b0af6035c1a0b923d7e96ec');
  assert.equal(provenance.tagObject, '2bde57a4ef779a50009d771c93b397942d174bda');
  assert.equal(provenance.releaseTag, 'v1.0.2');
  for (const [name, [blob, sha]] of Object.entries(expected)) {
    const bytes = fs.readFileSync(new URL(name, directory));
    assert.equal(digest(bytes), sha);
    assert.equal(
      crypto
        .createHash('sha1')
        .update(Buffer.from(`blob ${bytes.length}\0`))
        .update(bytes)
        .digest('hex'),
      blob
    );
    assert.equal(provenance.files[name].gitBlob, blob);
    assert.equal(provenance.files[name].sha256, sha);
  }
  const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url)));
  const entry = lock.packages['node_modules/@bufbuild/protobuf'];
  assert.equal(entry.version, '2.17.0');
  assert.equal(
    entry.integrity,
    'sha512-hcPkSz6D7MiTU/5VBBhK+kxaYDoOdQ6yJRFJ3kS8Nydp+VZXfg1vrpABKPNod8bXMufsVCmiUJVIKFzCzta4uw=='
  );
  assert.equal(provenance.dependency.version, entry.version);
  assert.equal(provenance.dependency.integrity, entry.integrity);
  const installed = JSON.parse(
    fs.readFileSync(new URL('../node_modules/@bufbuild/protobuf/package.json', import.meta.url))
  );
  assert.equal(
    installed.version,
    entry.version,
    'A future decoder dependency update requires an explicit fixture review'
  );
});

test('both actual readers preserve completed, uncertain and pending identities/results without writes', async (t) => {
  const f = fixture(t),
    result = { status: 'queued', queuedId: 'original-native-id' };
  await f.journal.run(
    'completed_request_1234',
    'send:fixture',
    { text: 'Synthetic completed' },
    async () => result
  );
  await assert.rejects(
    f.journal.run(
      'uncertain_request_1234',
      'send:fixture',
      { text: 'Synthetic uncertain' },
      async () => {
        throw Error('Synthetic lost acknowledgement');
      }
    )
  );
  let release, entered;
  const ready = new Promise((resolve) => {
      entered = resolve;
    }),
    hold = new Promise((resolve) => {
      release = resolve;
    });
  const pending = f.journal.run(
    'pending_request_12345',
    'send:fixture',
    { text: 'Synthetic pending' },
    async () => {
      entered();
      await hold;
      return result;
    }
  );
  await ready;
  try {
    const current = unchanged(f.file, () => readReceiptFile(f.file, { cipher: f.cipher }));
    const old = unchanged(f.file, () => releasedRead(f.file, { cipher: new ReleasedCipher(key) }));
    assert.deepEqual([...old.entries], [...current.entries]);
    assert.deepEqual(old.entries.get('completed_request_1234').result, result);
    assert.equal(old.entries.get('uncertain_request_1234').state, 'uncertain');
    assert.equal(old.entries.get('pending_request_12345').state, 'pending');
  } finally {
    release();
    await pending;
  }
});

test('real current queue pre-dispatch rejection is readable now but refused by the released reader', async (t) => {
  const f = fixture(t),
    rpc = new EventEmitter(),
    effects = [];
  rpc.epoch = 1;
  rpc.request = async (method) => {
    effects.push(method);
    throw Error('Unexpected fixture backend call');
  };
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => service.dispose());
  const id = 'rejected_queue_request_1234',
    body = {
      requestId: id,
      queuedId: 'editor-queued',
      action: 'steer',
      expectedTurnId: { invalid: true },
      queueRevision: 'a'.repeat(64)
    };
  await assert.rejects(
    f.journal.run(id, 'queue:fixture', body, () => service.changeQueued('fixture', body)),
    (error) => error.code === 'queue_action_rejected'
  );
  assert.deepEqual(effects, [], 'Rejected input never reaches a mutating backend');
  const current = unchanged(f.file, () => readReceiptFile(f.file, { cipher: f.cipher }));
  assert.equal(current.entries.get(id).state, 'rejected');
  assert.equal(current.entries.get(id).reconciliation.kind, 'queue-validation-before-dispatch');
  assert.throws(
    () => unchanged(f.file, () => releasedRead(f.file, { cipher: new ReleasedCipher(key) })),
    /damaged|reconcile/i
  );
});

test('released and current readers refuse wrong keys, truncated tails and reordered frames without repairing bytes', async (t) => {
  const f = fixture(t);
  for (const id of ['first_request_12345', 'second_request_12345'])
    await f.journal.run(id, 'send:fixture', { text: id }, async () => ({ status: 'queued' }));
  const bytes = fs.readFileSync(f.file);
  assert.ok(bytes.subarray(0, 8).equals(journalMagic));
  const frames = [];
  for (let offset = 8; offset < bytes.length;) {
    const end = offset + 4 + bytes.readUInt32BE(offset);
    frames.push(bytes.subarray(offset, end));
    offset = end;
  }
  const reordered = Buffer.concat([journalMagic, frames[1], frames[0], ...frames.slice(2)]);
  for (const [name, data] of [
    ['truncated', bytes.subarray(0, bytes.length - 1)],
    ['reordered', reordered]
  ]) {
    const file = path.join(f.root, name + '.cbe');
    fs.writeFileSync(file, data);
    for (const read of [readReceiptFile, releasedRead])
      assert.throws(
        () => unchanged(file, () => read(file, { cipher: new ReleasedCipher(key) })),
        /damaged|authentication|reconcile/i
      );
  }
  for (const read of [readReceiptFile, releasedRead])
    assert.throws(
      () =>
        unchanged(f.file, () => read(f.file, { cipher: new ReleasedCipher(Buffer.alloc(32, 20)) })),
      /damaged|authentication|reconcile/i
    );
});
