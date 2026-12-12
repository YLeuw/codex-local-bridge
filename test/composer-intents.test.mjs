import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { StorageCipher, writeProtectedFile } from '../src/protected-storage.mjs';

const delivery = (overrides = {}) => ({
  requestId: 'synthetic_intent_12345',
  text: 'Synthetic message',
  mode: 'queue',
  attachments: [],
  ...overrides
});
async function fixture(t, options = {}) {
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'composer-intents-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(runtime)), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(runtime).startsWith('composer-intents-'));
    await fs.rm(runtime, { recursive: true, force: true });
  });
  const cipher = new StorageCipher(Buffer.alloc(32, 17));
  const api = await import('../src/composer-intents.mjs');
  return {
    runtime,
    cipher,
    file: path.join(runtime, 'composer-intents.cbe'),
    ...api,
    open: () => new api.ComposerIntents({ runtime, cipher, ...options })
  };
}
const receipt = (record) => ({
  id: record.intentId,
  operation: 'send:' + record.threadId,
  fingerprint: crypto
    .createHash('sha256')
    .update(JSON.stringify(['send:' + record.threadId, record.delivery]))
    .digest('hex'),
  state: 'complete'
});

test('prepared original delivery survives reopening encrypted and passive reads dispatch nothing', async (t) => {
  const f = await fixture(t),
    store = f.open();
  const photos = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  let pins = 0;
  const record = await store.prepare(
    'chat_A',
    delivery({ mode: 'steer', expectedTurnId: 'turn_A', attachments: photos }),
    {
      actor: { deviceId: 'synthetic_device' },
      validateAndPinMedia: async (ids) => {
        assert.deepEqual(ids, photos);
        pins++;
      }
    }
  );
  assert.equal(pins, 1);
  assert.ok(Object.isFrozen(record.delivery.attachments));
  const bytes = await fs.readFile(f.file);
  assert.equal(bytes.includes(Buffer.from('Synthetic message')), false);
  assert.deepEqual(f.open().get(record.intentId), record);
  assert.deepEqual(f.readComposerIntents(f.file, { cipher: f.cipher }), [record]);
  assert.deepEqual(f.open().list('chat_B'), []);
  assert.deepEqual(await fs.readFile(f.file), bytes);
});

test('same intent is idempotent across key order while changed target, photos or thread collide', async (t) => {
  const f = await fixture(t),
    store = f.open(),
    body = delivery();
  const first = await store.prepare('chat_A', body);
  const before = await fs.readFile(f.file);
  assert.deepEqual(
    await store.prepare('chat_A', {
      attachments: [],
      mode: 'queue',
      text: body.text,
      requestId: body.requestId
    }),
    first
  );
  for (const [thread, changed] of [
    ['chat_B', body],
    ['chat_A', { ...body, text: 'Different' }],
    ['chat_A', { ...body, mode: 'start' }]
  ])
    await assert.rejects(store.prepare(thread, changed));
  assert.deepEqual(await fs.readFile(f.file), before);
});

test('only exact complete server receipt acknowledges; uncertainty and forged tuples retain original', async (t) => {
  const f = await fixture(t),
    store = f.open(),
    record = await store.prepare('chat_A', delivery());
  for (const changed of [
    { state: 'pending' },
    { state: 'uncertain' },
    { state: 'rejected' },
    { operation: 'send:chat_B' },
    { fingerprint: '0'.repeat(64) },
    { id: 'foreign_intent_12345' }
  ]) {
    await assert.rejects(
      store.acknowledge(record.intentId, { receipt: { ...receipt(record), ...changed } })
    );
    assert.deepEqual(f.open().get(record.intentId), record);
  }
  assert.equal(await store.acknowledge(record.intentId, { receipt: receipt(record) }), true);
  assert.deepEqual(f.open().list(), []);
  assert.equal(await store.acknowledge(record.intentId, { receipt: receipt(record) }), false);
});

test('failed media validation and bounded capacity preserve all previously prepared records', async (t) => {
  const f = await fixture(t, { maxRecords: 1 }),
    store = f.open();
  await store.prepare('chat_A', delivery());
  const before = await fs.readFile(f.file);
  await assert.rejects(store.prepare('chat_A', delivery({ requestId: 'synthetic_other_12345' })));
  assert.deepEqual(await fs.readFile(f.file), before);
  const second = new f.ComposerIntents({ runtime: f.runtime, cipher: f.cipher });
  await assert.rejects(
    second.prepare(
      'chat_A',
      delivery({
        requestId: 'synthetic_photo_12345',
        attachments: ['11111111-1111-4111-8111-111111111111']
      }),
      {
        validateAndPinMedia: async () => {
          throw Error('missing synthetic image');
        }
      }
    )
  );
  await assert.rejects(
    second.prepare(
      'chat_A',
      delivery({
        requestId: 'synthetic_photo_12345',
        attachments: ['11111111-1111-4111-8111-111111111111']
      })
    )
  );
  assert.deepEqual(await fs.readFile(f.file), before);
});

test('missing cipher, plaintext, tampered bytes, unsupported schema and wrong key fail closed', async (t) => {
  const f = await fixture(t);
  assert.throws(() => new f.ComposerIntents({ runtime: f.runtime }));
  await fs.writeFile(f.file, '{"records":[]}');
  assert.throws(() => f.open());
  writeProtectedFile(f.file, Buffer.from(JSON.stringify({ format: 999, records: [] })), f.cipher);
  assert.throws(() => f.open());
  await fs.rm(f.file);
  await f.open().prepare('chat_A', delivery());
  assert.throws(() =>
    f.readComposerIntents(f.file, { cipher: new StorageCipher(Buffer.alloc(32, 18)) })
  );
  const bytes = await fs.readFile(f.file);
  bytes[bytes.length - 1] ^= 1;
  await fs.writeFile(f.file, bytes);
  assert.throws(() => f.open());
});

test('concurrent preparations serialize durably and invalid deliveries publish no file', async (t) => {
  const f = await fixture(t),
    store = f.open();
  for (const invalid of [
    delivery({ mode: 'invalid' }),
    delivery({ mode: 'steer' }),
    delivery({ text: '' }),
    delivery({ attachments: [{}] }),
    delivery({ requestId: '../bad' })
  ])
    await assert.rejects(store.prepare('chat_A', invalid));
  assert.deepEqual(await fs.readdir(f.runtime), []);
  await Promise.all([
    store.prepare('chat_A', delivery()),
    store.prepare('chat_B', delivery({ requestId: 'synthetic_other_12345' }))
  ]);
  assert.equal(f.open().list().length, 2);
});

test('caller mutation during media validation cannot retarget the durable delivery', async (t) => {
  const f = await fixture(t),
    store = f.open();
  const body = delivery({
    mode: 'steer',
    expectedTurnId: 'original_turn',
    attachments: ['11111111-1111-4111-8111-111111111111']
  });
  let release, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const pin = new Promise((resolve) => {
    release = resolve;
  });
  const prepared = store.prepare('chat_A', body, {
    validateAndPinMedia: async () => {
      entered();
      await pin;
    }
  });
  await started;
  body.text = 'Changed';
  body.expectedTurnId = 'new_turn';
  body.attachments.length = 0;
  release();
  const record = await prepared;
  assert.equal(record.delivery.text, 'Synthetic message');
  assert.equal(record.delivery.expectedTurnId, 'original_turn');
  assert.equal(f.open().get(record.intentId).delivery.attachments.length, 1);
});

test('size overflow retains old data and a failed atomic publication fences subsequent writes', async (t) => {
  const f = await fixture(t),
    store = f.open();
  const record = await store.prepare('chat_A', delivery());
  const bytes = await fs.readFile(f.file);
  const bounded = new f.ComposerIntents({ runtime: f.runtime, cipher: f.cipher, maxBytes: 512 });
  await assert.rejects(
    bounded.prepare(
      'chat_A',
      delivery({ requestId: 'synthetic_other_12345', text: 'x'.repeat(1000) })
    )
  );
  assert.deepEqual(await fs.readFile(f.file), bytes);
  const originalSeal = f.cipher.seal;
  f.cipher.seal = () => {
    throw Error('Synthetic publication failure');
  };
  await assert.rejects(store.acknowledge(record.intentId, { receipt: receipt(record) }));
  f.cipher.seal = originalSeal;
  await assert.rejects(store.prepare('chat_B', delivery({ requestId: 'synthetic_later_12345' })));
  assert.deepEqual(await fs.readFile(f.file), bytes);
  assert.deepEqual(f.open().get(record.intentId), record);
});
