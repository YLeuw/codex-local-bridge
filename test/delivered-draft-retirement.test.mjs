import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { BridgeDrafts } from '../src/editor-drafts.mjs';
import { StorageCipher, readProtectedFile, writeProtectedFile } from '../src/protected-storage.mjs';

const text = 'Synthetic delivered draft';
const photo = '11111111-1111-4111-8111-111111111111';
function fixture(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'delivered-draft-'));
  t.after(() => {
    const actual = fs.realpathSync(runtime);
    assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('delivered-draft-'));
    fs.rmSync(actual, { recursive: true, force: true });
  });
  const cipher = new StorageCipher(Buffer.alloc(32, 27)),
    pendingWrites = new Set();
  let maintenance = false;
  const options = { runtime, cipher, pendingWrites, isMaintenance: () => maintenance };
  return {
    runtime,
    cipher,
    pendingWrites,
    options,
    store: new BridgeDrafts(options),
    maintain: (value) => {
      maintenance = value;
    },
    reopen: () => new BridgeDrafts(options)
  };
}
const saved = (store, id, revision = null, changes = {}) =>
  store.save(id, { text, attachments: [photo], expectedRevision: revision, ...changes });
const retire = (store, id, draft, changes = {}) =>
  store.retireDelivered(id, {
    text: draft.text,
    attachments: [...draft.attachments],
    expectedRevision: draft.revision,
    ...changes
  });

test('matching delivered draft retires durably as protected empty content without touching another chat', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  await saved(f.store, 'chat_B');
  const otherBytes = fs.readFileSync(f.store.file('chat_B'));
  const result = await retire(f.store, 'chat_A', original);
  assert.equal(result.retired, true);
  assert.equal(result.draft.text, '');
  assert.deepEqual(result.draft.attachments, []);
  assert.notEqual(result.draft.revision, original.revision);
  assert.deepEqual(f.reopen().read('chat_A').draft, result.draft);
  const bytes = fs.readFileSync(f.store.file('chat_A'));
  assert.equal(bytes.subarray(0, 8).toString(), 'CBSTORE1');
  assert.equal(JSON.parse(readProtectedFile(f.store.file('chat_A'), f.cipher)).text, '');
  assert.deepEqual(fs.readFileSync(f.store.file('chat_B')), otherBytes);
  assert.equal(f.pendingWrites.size, 0);
});

for (const changes of [{ text: 'Newer deliberate text' }, { attachments: [] }]) {
  test('different newer content survives unchanged while original delivery can be acknowledged', async (t) => {
    const f = fixture(t),
      original = (await saved(f.store, 'chat_A')).draft;
    const newer = (await saved(f.store, 'chat_A', original.revision, changes)).draft;
    const bytes = fs.readFileSync(f.store.file('chat_A'));
    const result = await retire(f.store, 'chat_A', original);
    assert.equal(result.retired, true);
    assert.deepEqual(result.draft, newer);
    assert.deepEqual(fs.readFileSync(f.store.file('chat_A')), bytes);
    assert.deepEqual(f.reopen().read('chat_A').draft, newer);
  });
}

test('same text and photos under a newer revision require explicit current confirmation', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  const newer = (await saved(f.store, 'chat_A', original.revision)).draft;
  const bytes = fs.readFileSync(f.store.file('chat_A'));
  const result = await retire(f.store, 'chat_A', original);
  assert.equal(result.retired, false);
  assert.deepEqual(result.draft, newer);
  assert.deepEqual(fs.readFileSync(f.store.file('chat_A')), bytes);
  assert.equal((await retire(f.store, 'chat_A', newer)).retired, true);
});

test('absent and deliberately empty drafts are safe without minting a new empty revision', async (t) => {
  const f = fixture(t);
  const absent = await f.store.retireDelivered('chat_A', {
    text,
    attachments: [photo],
    expectedRevision: null
  });
  assert.equal(absent.retired, true);
  assert.equal(absent.draft.text, '');
  assert.deepEqual(absent.draft.attachments, []);
  assert.equal(typeof absent.draft.revision, 'string');
  assert.deepEqual(
    f.reopen().read('chat_A').draft,
    absent.draft,
    'durable empty marker prevents later native draft adoption'
  );
  assert.equal(fs.readFileSync(f.store.file('chat_A')).subarray(0, 8).toString(), 'CBSTORE1');
  const empty = (
    await saved(f.store, 'chat_A', absent.draft.revision, { text: '', attachments: [] })
  ).draft;
  const bytes = fs.readFileSync(f.store.file('chat_A'));
  const result = await f.store.retireDelivered('chat_A', {
    text,
    attachments: [photo],
    expectedRevision: 'old_revision'
  });
  assert.equal(result.retired, true);
  assert.deepEqual(result.draft, empty);
  assert.deepEqual(fs.readFileSync(f.store.file('chat_A')), bytes);
});

test('retirement never asks a native composer to read or compare-and-set', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  let calls = 0;
  const forbidden = () => {
    calls++;
    throw Error('Native composer must not be used by retirement');
  };
  const store = new BridgeDrafts({
    ...f.options,
    native: { read: forbidden, snapshot: forbidden, compareAndSet: forbidden }
  });
  const result = await retire(store, 'chat_A', original);
  assert.equal(result.retired, true);
  assert.equal(calls, 0);
  assert.equal(f.reopen().read('chat_A').draft.text, '');
});

test('maintenance and failed protected publication never produce retirement authority', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  assert.equal(typeof f.store.retireDelivered, 'function');
  const bytes = fs.readFileSync(f.store.file('chat_A'));
  f.maintain(true);
  await assert.rejects(async () => retire(f.store, 'chat_A', original));
  assert.deepEqual(fs.readFileSync(f.store.file('chat_A')), bytes);
  f.maintain(false);
  const seal = f.cipher.seal;
  f.cipher.seal = () => {
    throw Error('Synthetic atomic publication failure');
  };
  await assert.rejects(async () => retire(f.store, 'chat_A', original));
  f.cipher.seal = seal;
  assert.deepEqual(fs.readFileSync(f.store.file('chat_A')), bytes);
  assert.deepEqual(f.reopen().read('chat_A').draft, original);
  assert.equal(f.pendingWrites.size, 0);
});

test('retirement waits for same-chat native-sensitive save and captures its input before waiting', async (t) => {
  const f = fixture(t);
  let entered,
    release,
    calls = 0;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const store = new BridgeDrafts({
    ...f.options,
    native: {
      read: () => ({ text: '', revision: 'native_0' }),
      compareAndSet: async () => {
        calls++;
        entered();
        await held;
        return { applied: true, revision: 'native_1' };
      }
    }
  });
  const saving = saved(store, 'chat_A', null, { attachments: [], nativeRevision: 'native_0' });
  await started;
  const original = JSON.parse(readProtectedFile(store.file('chat_A'), f.cipher));
  const input = { text: original.text, attachments: [], expectedRevision: original.revision };
  const retiring = store.retireDelivered('chat_A', input);
  input.text = 'Mutated after request';
  input.attachments.push(photo);
  assert.equal(f.pendingWrites.size, 2);
  assert.equal(JSON.parse(readProtectedFile(store.file('chat_A'), f.cipher)).text, text);
  release();
  await saving;
  const result = await retiring;
  assert.equal(result.retired, true);
  assert.equal(result.draft.text, '');
  assert.equal(calls, 1, 'only the explicit save may call native compare-and-set');
  assert.equal(f.pendingWrites.size, 0);
  assert.equal(f.reopen().read('chat_A').draft.text, '');
});

test('malformed protected null draft cannot be mistaken for absent storage and authorize acknowledgment', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  writeProtectedFile(f.store.file('chat_A'), Buffer.from('null'), f.cipher);
  const bytes = fs.readFileSync(f.store.file('chat_A'));
  await assert.rejects(async () => retire(f.store, 'chat_A', original));
  assert.deepEqual(fs.readFileSync(f.store.file('chat_A')), bytes);
  assert.equal(f.pendingWrites.size, 0);
});

test('only an actual empty publication carries the exact cleared revision proof', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  const cleared = await retire(f.store, 'chat_A', original);
  assert.equal(Object.hasOwn(cleared, 'clearedFrom'), true);
  assert.equal(cleared.clearedFrom, original.revision);
  assert.equal(Object.hasOwn(await retire(f.store, 'chat_A', original), 'clearedFrom'), false);
  const absent = await f.store.retireDelivered('chat_B', {
    text,
    attachments: [photo],
    expectedRevision: null
  });
  assert.equal(Object.hasOwn(absent, 'clearedFrom'), true);
  assert.equal(absent.clearedFrom, null);
  const previous = (await saved(f.store, 'chat_C')).draft;
  await saved(f.store, 'chat_C', previous.revision, { text: 'Newer deliberate text' });
  const unchanged = await retire(f.store, 'chat_C', previous);
  assert.equal(unchanged.retired, true);
  assert.equal(Object.hasOwn(unchanged, 'clearedFrom'), false);
});

test('actual queued newer save wins before old retirement and keeps its protected revision unchanged', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  await saved(f.store, 'chat_B');
  const otherBytes = fs.readFileSync(f.store.file('chat_B'));
  const saving = saved(f.store, 'chat_A', original.revision, {
    text: 'Newer deliberate input',
    attachments: []
  });
  const retiring = retire(f.store, 'chat_A', original);
  const newer = (await saving).draft;
  const newerBytes = fs.readFileSync(f.store.file('chat_A'));
  const result = await retiring;
  assert.equal(result.retired, true);
  assert.deepEqual(result.draft, newer);
  assert.equal(Object.hasOwn(result, 'clearedFrom'), false);
  assert.deepEqual(fs.readFileSync(f.store.file('chat_A')), newerBytes);
  assert.deepEqual(f.reopen().read('chat_A').draft, newer);
  assert.deepEqual(fs.readFileSync(f.store.file('chat_B')), otherBytes);
});

test('actual retirement wins before queued stale save and old revision cannot overwrite durable empty copy', async (t) => {
  const f = fixture(t),
    original = (await saved(f.store, 'chat_A')).draft;
  await saved(f.store, 'chat_B');
  const otherBytes = fs.readFileSync(f.store.file('chat_B'));
  let nativeCalls = 0;
  const forbidden = () => {
    nativeCalls++;
    throw Error('A stale save must fail before native delivery');
  };
  const store = new BridgeDrafts({
    ...f.options,
    native: { read: () => null, compareAndSet: forbidden }
  });
  const retiring = retire(store, 'chat_A', original);
  const saving = saved(store, 'chat_A', original.revision, {
    text: 'Stale late save',
    attachments: []
  });
  const rejected = assert.rejects(
    saving,
    (error) => error.status === 409 && error.code === 'draft_conflict'
  );
  const result = await retiring;
  const emptyBytes = fs.readFileSync(store.file('chat_A'));
  await rejected;
  assert.equal(result.retired, true);
  assert.equal(result.clearedFrom, original.revision);
  assert.notEqual(result.draft.revision, original.revision);
  assert.equal(result.draft.text, '');
  assert.deepEqual(fs.readFileSync(store.file('chat_A')), emptyBytes);
  assert.deepEqual(f.reopen().read('chat_A').draft, result.draft);
  assert.deepEqual(fs.readFileSync(store.file('chat_B')), otherBytes);
  assert.equal(nativeCalls, 0);
  assert.equal(f.pendingWrites.size, 0);
});
