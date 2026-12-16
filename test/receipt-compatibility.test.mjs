import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Journal } from '../src/journal.mjs';
import { StorageCipher, loadStorageCipher, protectedPurpose } from '../src/protected-storage.mjs';
import { readReceiptFile } from '../src/receipt-store.mjs';

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const released = fileURLToPath(new URL('./fixtures/released-reader-v1.0.2/', import.meta.url));
const key = Buffer.alloc(32, 29);
async function fixture(t, { actualRuntime = false, composerReader = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'receipt-compatibility-'));
  t.after(async () => {
    const actual = await fs.realpath(root);
    assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('receipt-compatibility-'));
    // Bound busy-file disposal of this owned fixture without retrying its assertions.
    await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const payload = path.join(root, 'payload'),
    data = path.join(root, 'data');
  await fs.mkdir(path.join(payload, 'src'), { recursive: true });
  await fs.mkdir(path.join(payload, 'bin'));
  await fs.mkdir(data);
  const provenance = JSON.parse(await fs.readFile(path.join(released, 'provenance.json')));
  for (const name of ['protected-storage.mjs', 'receipt-store.mjs']) {
    const bytes = await fs.readFile(path.join(released, name));
    assert.equal(digest(bytes), provenance.files[name].sha256);
    await fs.writeFile(path.join(payload, 'src', name), bytes);
  }
  if (composerReader)
    for (const name of [
      'composer-intents.mjs',
      'validation.mjs',
      'journal.mjs',
      'queue-dispatch.mjs',
      'schedule-integrity.mjs'
    ])
      await fs.copyFile(
        fileURLToPath(new URL('../src/' + name, import.meta.url)),
        path.join(payload, 'src', name)
      );
  await fs.cp(
    fileURLToPath(new URL('../node_modules/@bufbuild/protobuf/', import.meta.url)),
    path.join(payload, 'node_modules/@bufbuild/protobuf'),
    { recursive: true }
  );
  // Launcher-port fixture; no executable runs from this synthetic payload.
  if (actualRuntime) await fs.copyFile(process.execPath, path.join(payload, 'bin/node.exe'));
  else await fs.writeFile(path.join(payload, 'bin/node.exe'), 'synthetic-runtime-sentinel');
  const files = [];
  async function inventory(directory, prefix = '') {
    for (const row of await fs.readdir(directory, { withFileTypes: true })) {
      const name = prefix + row.name,
        file = path.join(directory, row.name);
      if (row.isDirectory()) await inventory(file, name + '/');
      else {
        const bytes = await fs.readFile(file);
        files.push({ name, bytes: bytes.length, sha256: digest(bytes) });
      }
    }
  }
  await inventory(payload);
  const manifest = Buffer.from(
    JSON.stringify({
      format: 1,
      version: '1.0.2',
      sourceCommit: provenance.sourceCommit,
      distribution: 'source-only',
      dataSchema: 1,
      files
    })
  );
  await fs.writeFile(path.join(payload, 'payload-manifest.json'), manifest);
  return {
    payload,
    data,
    expectedManifest: digest(manifest),
    file: path.join(data, 'receipts.jsonl'),
    journal: () =>
      new Journal(path.join(data, 'receipts.jsonl'), {
        cipher: new StorageCipher(key),
        autoCompact: false
      })
  };
}
const protector = (bytes) => Buffer.from(bytes);

async function refuseBeforeDispatch(journal, id, operation, input) {
  const { withQueueDispatch } = await import('../src/queue-dispatch.mjs');
  await assert.rejects(
    journal.run(id, operation, input, () =>
      withQueueDispatch(() => {
        throw new Error('Synthetic stale queue revision');
      })
    ),
    { code: 'queue_action_rejected' }
  );
}

for (const family of ['queue', 'native-cleanup', 'native-fallback']) {
  test(`${family} refusal survives compaction and only the identical retry can dispatch once`, async (t) => {
    const f = await fixture(t);
    const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
    const keyFile = path.join(f.data, 'storage-key.dpapi');
    await fs.writeFile(keyFile, key);
    const id = 'synthetic_request_12345';
    const operation = family + ':fixture';
    const input = { queuedId: 'row1', action: 'start' };
    const journal = f.journal();
    await refuseBeforeDispatch(journal, id, operation, input);
    const fingerprint = journal.entries.get(id).fingerprint;
    async function checkReaders(oldReadable) {
      const before = await fs.readFile(f.file);
      const options = { ...f, protect: protector };
      const readable = { compatible: true, receiptState: 'readable' };
      if (oldReadable) assert.deepEqual(await inspectTargetReceipts(options), readable);
      else await assert.rejects(inspectTargetReceipts(options), /receipt compatibility/i);
      assert.deepEqual(await fs.readFile(f.file), before);
      assert.deepEqual(
        await inspectTargetReceipts({
          ...options,
          payload: fileURLToPath(new URL('../', import.meta.url))
        }),
        readable
      );
      assert.deepEqual(await fs.readFile(f.file), before);
      assert.deepEqual(await fs.readFile(keyFile), key);
    }
    await checkReaders(false);
    await journal.compact();
    await checkReaders(false);
    const reopened = f.journal();
    const record = reopened.entries.get(id);
    assert.equal(record.state, 'rejected');
    assert.equal(record.fingerprint, fingerprint);
    assert.equal(record.reconciliation.kind, 'queue-validation-before-dispatch');
    let calls = 0;
    const dispatch = async () => ({ accepted: ++calls });
    await assert.rejects(reopened.run(id, operation, { ...input, queuedId: 'row2' }, dispatch), {
      status: 409
    });
    assert.equal(calls, 0);
    assert.deepEqual(await reopened.run(id, operation, input, dispatch), { accepted: 1 });
    // The full journal still contains the original refusal until ordinary compaction.
    await checkReaders(false);
    await reopened.compact();
    await checkReaders(true);
    const final = f.journal();
    assert.equal(final.entries.get(id).fingerprint, fingerprint);
    assert.deepEqual(await final.run(id, operation, input, dispatch), { accepted: 1 });
    assert.equal(calls, 1);
  });
}

test(
  'Windows verified rollback accepts a DPAPI journal then refuses the same journal after queue rejection',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t, { actualRuntime: true });
    const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
    const cipher = loadStorageCipher(f.data, { create: true });
    const journal = new Journal(f.file, { cipher, autoCompact: false });
    await journal.run('synthetic_accepted_12345', 'send:fixture', {}, async () => ({ ok: true }));
    assert.equal((await assertReceiptCompatibility(f)).receiptState, 'readable');
    await refuseBeforeDispatch(journal, 'synthetic_refused_12345', 'native-fallback:fixture', {});
    const keyFile = path.join(f.data, 'storage-key.dpapi');
    const before = await fs.readFile(f.file);
    const keyBefore = await fs.readFile(keyFile);
    await assert.rejects(assertReceiptCompatibility(f), /receipt compatibility/i);
    assert.deepEqual(await fs.readFile(f.file), before);
    assert.deepEqual(await fs.readFile(keyFile), keyBefore);
  }
);

async function pendingIntent(f, { dpapi = false } = {}) {
  const { ComposerIntents } = await import('../src/composer-intents.mjs');
  if (!dpapi) await fs.writeFile(path.join(f.data, 'storage-key.dpapi'), key);
  const cipher = dpapi ? loadStorageCipher(f.data, { create: true }) : new StorageCipher(key);
  await new ComposerIntents({ runtime: f.data, cipher }).prepare('synthetic_chat', {
    requestId: 'synthetic_intent_12345',
    text: 'Synthetic pending message',
    mode: 'queue',
    attachments: []
  });
  return path.join(f.data, 'composer-intents.cbe');
}

test('old target without a composer reader refuses pending intents even with no receipts', async (t) => {
  const f = await fixture(t),
    intentFile = await pendingIntent(f);
  const before = await fs.readFile(intentFile);
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  await assert.rejects(inspectTargetReceipts({ ...f, protect: protector }), /compatibility/i);
  const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
  let launched = false;
  await assert.rejects(
    assertReceiptCompatibility({
      ...f,
      launch: async () => {
        launched = true;
        return { code: 0, stdout: '{"compatible":true,"receiptState":"empty"}', stderr: '' };
      }
    }),
    /compatibility/i
  );
  assert.equal(launched, false);
  assert.deepEqual(await fs.readFile(intentFile), before);
});

test('supported target reads pending intents passively; tamper and wrong key refuse unchanged', async (t) => {
  const f = await fixture(t, { composerReader: true }),
    intentFile = await pendingIntent(f);
  const before = await fs.readFile(intentFile);
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  assert.deepEqual(await inspectTargetReceipts({ ...f, protect: protector }), {
    compatible: true,
    receiptState: 'empty'
  });
  await fs.writeFile(path.join(f.data, 'storage-key.dpapi'), Buffer.alloc(32, 99));
  await assert.rejects(inspectTargetReceipts({ ...f, protect: protector }), /compatibility/i);
  await fs.writeFile(path.join(f.data, 'storage-key.dpapi'), key);
  const malformed = new StorageCipher(key).seal(
    Buffer.from('{"format":999,"records":[]}'),
    protectedPurpose(intentFile)
  );
  await fs.writeFile(intentFile, malformed);
  await assert.rejects(inspectTargetReceipts({ ...f, protect: protector }), /compatibility/i);
  assert.deepEqual(await fs.readFile(intentFile), malformed);
  await fs.writeFile(intentFile, before);
  assert.deepEqual((await fs.readdir(f.data)).sort(), [
    'composer-intents.cbe',
    'storage-key.dpapi'
  ]);
});

test('composer intent presence cannot bypass validation as plaintext or a directory', async (t) => {
  const f = await fixture(t, { composerReader: true });
  const intentFile = path.join(f.data, 'composer-intents.cbe');
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  await fs.writeFile(intentFile, '{"format":1,"records":[]}');
  await assert.rejects(inspectTargetReceipts(f), /compatibility/i);
  assert.equal(await fs.readFile(intentFile, 'utf8'), '{"format":1,"records":[]}');
  await fs.rm(intentFile);
  await fs.mkdir(intentFile);
  await assert.rejects(inspectTargetReceipts(f), /compatibility/i);
  await fs.rm(intentFile, { recursive: true });
  const destination = path.join(f.data, 'synthetic-link-target');
  await fs.mkdir(destination);
  await fs.symlink(destination, intentFile, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(inspectTargetReceipts(f), /compatibility/i);
  assert.deepEqual(await fs.readdir(destination), []);
});

test(
  'Windows verified default child reads protected pending composer intent without receipts',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t, { actualRuntime: true, composerReader: true });
    const intentFile = await pendingIntent(f, { dpapi: true });
    const before = await fs.readFile(intentFile),
      keyBefore = await fs.readFile(path.join(f.data, 'storage-key.dpapi'));
    const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
    assert.deepEqual(await assertReceiptCompatibility({ ...f, timeoutMs: 30000 }), {
      compatible: true,
      receiptState: 'empty'
    });
    assert.deepEqual(await fs.readFile(intentFile), before);
    assert.deepEqual(await fs.readFile(path.join(f.data, 'storage-key.dpapi')), keyBefore);
    const corrupt = Buffer.from(before);
    corrupt[corrupt.length - 1] ^= 1;
    await fs.writeFile(intentFile, corrupt);
    await assert.rejects(assertReceiptCompatibility({ ...f, timeoutMs: 30000 }), /compatibility/i);
    assert.deepEqual(await fs.readFile(intentFile), corrupt);
    assert.deepEqual(await fs.readFile(path.join(f.data, 'storage-key.dpapi')), keyBefore);
  }
);

test('valid legacy encrypted receipts requiring migration refuse without rewriting', async (t) => {
  const f = await fixture(t);
  const cipher = new StorageCipher(key);
  const record = {
    id: 'synthetic_legacy_12345',
    fingerprint: 'b'.repeat(64),
    operation: 'send:fixture',
    state: 'complete',
    result: { status: 'queued' }
  };
  await fs.writeFile(path.join(f.data, 'storage-key.dpapi'), key);
  const bytes = cipher.seal(Buffer.from(JSON.stringify(record) + '\n'), protectedPurpose(f.file));
  await fs.writeFile(f.file, bytes);
  const { pathToFileURL } = await import('node:url');
  const oldReader = await import(pathToFileURL(path.join(f.payload, 'src/receipt-store.mjs')).href);
  for (const reader of [readReceiptFile, oldReader.readReceiptFile]) {
    const parsed = reader(f.file, { cipher });
    assert.equal(parsed.needsRewrite, true);
    assert.equal(parsed.entries.get(record.id).state, 'complete');
  }
  assert.throws(() => f.journal(), /legacy receipts require migration/i);
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  await assert.rejects(
    inspectTargetReceipts({ ...f, protect: protector }),
    /receipt compatibility/i
  );
  assert.deepEqual(await fs.readFile(f.file), bytes);
  assert.deepEqual(await fs.readFile(path.join(f.data, 'storage-key.dpapi')), key);
  assert.deepEqual((await fs.readdir(f.data)).sort(), ['receipts.jsonl', 'storage-key.dpapi']);
});

test(
  'Windows default child unlocks its own synthetic DPAPI receipt without changing storage',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t, { actualRuntime: true });
    const cipher = loadStorageCipher(f.data, { create: true });
    const journal = new Journal(f.file, { cipher, autoCompact: false });
    await journal.run('synthetic_dpapi_12345', 'send:fixture', {}, async () => ({
      status: 'queued'
    }));
    const receiptBytes = await fs.readFile(f.file);
    const keyFile = path.join(f.data, 'storage-key.dpapi');
    const keyBytes = await fs.readFile(keyFile);
    const files = (await fs.readdir(f.data)).sort();
    const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
    assert.deepEqual(await assertReceiptCompatibility({ ...f, timeoutMs: 30000 }), {
      compatible: true,
      receiptState: 'readable'
    });
    assert.deepEqual(await fs.readFile(f.file), receiptBytes);
    assert.deepEqual(await fs.readFile(keyFile), keyBytes);
    assert.deepEqual((await fs.readdir(f.data)).sort(), files);
  }
);

test('actual frozen target reader accepts old receipts and refuses unsupported new records without rewriting bytes', async (t) => {
  const f = await fixture(t);
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  await fs.writeFile(path.join(f.data, 'storage-key.dpapi'), key);
  const journal = f.journal();
  await journal.run('synthetic_accepted_12345', 'send:fixture', {}, async () => ({
    status: 'queued'
  }));
  const before = await fs.readFile(f.file);
  assert.deepEqual(await inspectTargetReceipts({ ...f, protect: protector }), {
    compatible: true,
    receiptState: 'readable'
  });
  await journal.append({
    id: 'synthetic_rejection_1234',
    fingerprint: 'a'.repeat(64),
    operation: 'queue:fixture',
    state: 'rejected',
    error: 'Synthetic rejection',
    reconciliation: { kind: 'queue-validation-before-dispatch' }
  });
  const unsupported = await fs.readFile(f.file);
  await assert.rejects(
    inspectTargetReceipts({ ...f, protect: protector }),
    /receipt compatibility/i
  );
  assert.deepEqual(await fs.readFile(f.file), unsupported);
  assert.ok(unsupported.length > before.length);
});

test('empty first install creates no key; protected state without the original key refuses unchanged', async (t) => {
  const f = await fixture(t);
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  assert.deepEqual(await inspectTargetReceipts(f), { compatible: true, receiptState: 'empty' });
  assert.deepEqual(await fs.readdir(f.data), []);
  await fs.writeFile(path.join(f.data, 'storage-policy.json'), '{}');
  await assert.rejects(inspectTargetReceipts(f), /receipt compatibility/i);
  assert.deepEqual(await fs.readdir(f.data), ['storage-policy.json']);
});

test('wrong key and corrupt tail refuse without changing receipt or key bytes', async (t) => {
  const f = await fixture(t);
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  const wrong = Buffer.alloc(32, 31);
  await fs.writeFile(path.join(f.data, 'storage-key.dpapi'), wrong);
  await f
    .journal()
    .run('synthetic_accepted_12345', 'send:fixture', {}, async () => ({ status: 'queued' }));
  const bytes = await fs.readFile(f.file);
  await assert.rejects(
    inspectTargetReceipts({ ...f, protect: protector }),
    /receipt compatibility/i
  );
  assert.deepEqual(await fs.readFile(f.file), bytes);
  assert.deepEqual(await fs.readFile(path.join(f.data, 'storage-key.dpapi')), wrong);
  await fs.writeFile(path.join(f.data, 'storage-key.dpapi'), key);
  await fs.appendFile(f.file, Buffer.from([1, 2, 3]));
  const corrupt = await fs.readFile(f.file);
  await assert.rejects(
    inspectTargetReceipts({ ...f, protect: protector }),
    /receipt compatibility/i
  );
  assert.deepEqual(await fs.readFile(f.file), corrupt);
});

test('host verifies target bytes before launch and passes only paths with bounded launcher policy', async (t) => {
  const f = await fixture(t);
  const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
  const calls = [];
  const launch = async (value) => {
    calls.push(value);
    return { code: 0, stdout: '{"compatible":true,"receiptState":"empty"}\n' };
  };
  assert.deepEqual(await assertReceiptCompatibility({ ...f, launch }), {
    compatible: true,
    receiptState: 'empty'
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executable, path.join(f.payload, 'bin/node.exe'));
  assert.ok(calls[0].args.every((value) => path.isAbsolute(value)));
  assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs <= 30000);
  assert.ok(calls[0].maxOutputBytes <= 65536);
  await fs.appendFile(path.join(f.payload, 'src/receipt-store.mjs'), '\n// changed bytes');
  await assert.rejects(assertReceiptCompatibility({ ...f, launch }), /receipt compatibility/i);
  assert.equal(calls.length, 1, 'Modified target must not execute');
});

for (const result of [
  { code: 1, stdout: 'PRIVATE_FIXTURE' },
  { code: 0, stdout: '{"compatible":true,"receiptState":"readable","secret":"PRIVATE_FIXTURE"}' },
  { code: 0, stdout: 'x'.repeat(9000) }
]) {
  test('host refuses invalid or oversized verdict without exposing child output', async (t) => {
    const f = await fixture(t);
    const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
    await assert.rejects(
      assertReceiptCompatibility({ ...f, launch: async () => result }),
      (error) => {
        assert.match(error.message, /receipt compatibility/i);
        assert.doesNotMatch(error.message, /PRIVATE_FIXTURE|xxxx/);
        return true;
      }
    );
  });
}

test('real verified target runtime reads empty state without inherited Node output writes and refuses a missing key', async (t) => {
  const f = await fixture(t, { actualRuntime: true });
  const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
  const coverage = path.join(path.dirname(f.payload), 'unwanted-coverage');
  const previous = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = coverage;
  try {
    assert.deepEqual(await assertReceiptCompatibility(f), {
      compatible: true,
      receiptState: 'empty'
    });
    assert.deepEqual(await fs.readdir(f.data), []);
    assert.equal(
      await fs.stat(coverage).then(
        () => true,
        (error) => {
          if (error.code !== 'ENOENT') throw error;
          return false;
        }
      ),
      false,
      'Read-only target probe must not inherit Node coverage output settings'
    );
    await f
      .journal()
      .run('synthetic_accepted_12345', 'send:fixture', {}, async () => ({ status: 'queued' }));
    const bytes = await fs.readFile(f.file);
    await assert.rejects(assertReceiptCompatibility(f), /receipt compatibility/i);
    assert.deepEqual(await fs.readFile(f.file), bytes);
    assert.deepEqual(await fs.readdir(f.data), ['receipts.jsonl']);
  } finally {
    if (previous === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = previous;
  }
});

test('a hung launcher cannot report compatibility or expose private error output', async (t) => {
  const f = await fixture(t);
  const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
  await assert.rejects(
    assertReceiptCompatibility({ ...f, timeoutMs: 20, launch: () => new Promise(() => {}) }),
    /receipt compatibility/i
  );
  assert.deepEqual(await fs.readdir(f.data), []);
});

test('non-file original key is refused without replacing it', async (t) => {
  const f = await fixture(t);
  const { inspectTargetReceipts } = await import('../scripts/receipt-compatibility-probe.mjs');
  await fs.mkdir(path.join(f.data, 'storage-key.dpapi'));
  await assert.rejects(
    inspectTargetReceipts({ ...f, protect: protector }),
    /receipt compatibility/i
  );
  assert.equal((await fs.lstat(path.join(f.data, 'storage-key.dpapi'))).isDirectory(), true);
});

test('a target without its own declared protobuf dependency cannot borrow another installation decoder', async (t) => {
  const f = await fixture(t);
  const { assertReceiptCompatibility } = await import('../src/receipt-compatibility.mjs');
  const dependencies = await fs.realpath(path.join(f.payload, 'node_modules'));
  assert.equal(path.dirname(dependencies), await fs.realpath(f.payload));
  assert.equal(path.basename(dependencies), 'node_modules');
  await fs.rm(dependencies, { recursive: true });
  const file = path.join(f.payload, 'payload-manifest.json');
  const manifest = JSON.parse(await fs.readFile(file));
  manifest.files = manifest.files.filter((row) => !row.name.startsWith('node_modules/'));
  const bytes = Buffer.from(JSON.stringify(manifest));
  await fs.writeFile(file, bytes);
  let launches = 0;
  await assert.rejects(
    assertReceiptCompatibility({
      ...f,
      expectedManifest: digest(bytes),
      launch: async () => {
        launches++;
        return { code: 0, stdout: '{"compatible":true,"receiptState":"empty"}' };
      }
    }),
    /receipt compatibility/i
  );
  assert.equal(
    launches,
    0,
    'Target dependency completeness must be established before executing the reader'
  );
});
