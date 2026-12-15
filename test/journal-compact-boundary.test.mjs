import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { StorageCipher } from '../src/protected-storage.mjs';
import { Journal } from '../src/journal.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-swap-'));
  t.after(() => {
    const real = fs.realpathSync(root);
    assert.equal(path.dirname(real), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('receipt-swap-'));
    fs.rmSync(real, { recursive: true, force: true });
  });
  const file = path.join(root, 'log');
  const cipher = new StorageCipher(randomBytes(32));
  const open = () => new Journal(file, { cipher, autoCompact: false });
  return { file, open };
}

const complete = 'complete_original_1',
  uncertain = 'uncertain_original_1',
  operation = 'send:fixture';
async function seed(journal) {
  await journal.run(complete, operation, {}, async () => ({ status: 'queued' }));
  await assert.rejects(
    journal.run(uncertain, operation, {}, async () => {
      throw Error('lost reply');
    })
  );
}
async function verify(open) {
  const journal = open();
  let calls = 0;
  const dispatch = async () => calls++;
  assert.deepEqual(await journal.run(complete, operation, {}, dispatch), { status: 'queued' });
  await assert.rejects(journal.run(uncertain, operation, {}, dispatch), {
    code: 'delivery_unknown'
  });
  assert.equal(calls, 0);
}

for (const mode of ['lost replacement confirmation', 'verification read unavailable']) {
  test('encrypted compaction stops queued writes after ' + mode, async (t) => {
    const { open, file } = fixture(t),
      journal = open();
    await seed(journal);
    const rename = fs.promises.rename,
      read = fs.openSync;
    let replaced = false,
      checked = false;
    const replacement = t.mock.method(fs.promises, 'rename', async (from, to) => {
      await rename(from, to);
      if (to !== file) return;
      replaced = true;
      if (mode === 'lost replacement confirmation') throw Error('lost replacement confirmation');
    });
    const check = t.mock.method(fs, 'openSync', (...args) => {
      if (replaced && args[0] === file && mode === 'verification read unavailable' && !checked) {
        checked = true;
        throw Error('verification read unavailable');
      }
      return read(...args);
    });
    let calls = 0;
    const outcomes = await Promise.allSettled([
      journal.compact(),
      journal.run('another_request_1', operation, {}, async () => calls++)
    ]);
    replacement.mock.restore();
    check.mock.restore();
    assert.equal(replaced, true);
    assert.equal(outcomes[0].status, 'rejected');
    assert.equal(calls, 0, 'a stale chain must never authorize delivery');
    assert.equal(outcomes[1].reason.code, 'delivery_unknown');
    await verify(open);
  });
}

test('a refused replacement with the intact original allows new durable work', async (t) => {
  const { open, file } = fixture(t),
    journal = open();
  await seed(journal);
  const original = fs.readFileSync(file);
  const rename = t.mock.method(fs.promises, 'rename', async () => {
    throw Error('refused replacement');
  });
  await assert.rejects(journal.compact(), /refused replacement/);
  rename.mock.restore();
  assert.deepEqual(fs.readFileSync(file), original);
  await journal.run('another_request_1', operation, {}, async () => ({ status: 'queued' }));
  await journal.compact();
  await verify(open);
  assert.deepEqual(
    await open().run('another_request_1', operation, {}, async () => assert.fail('duplicate')),
    { status: 'queued' }
  );
});

test('a live writer rejects rollback to a previously valid encrypted prefix', async (t) => {
  const { open, file } = fixture(t),
    journal = open();
  await seed(journal);
  const prefix = fs.readFileSync(file);
  await journal.run('additional_request_1', operation, {}, async () => ({ status: 'queued' }));
  fs.writeFileSync(file, prefix);
  await assert.rejects(journal.compact(), { code: 'delivery_unknown' });
  let calls = 0;
  await assert.rejects(
    journal.run('another_request_1', operation, {}, async () => calls++),
    { code: 'delivery_unknown' }
  );
  assert.equal(calls, 0);
  assert.deepEqual(fs.readFileSync(file), prefix);
});

for (const damage of ['partial frame', 'changed ciphertext']) {
  test('encrypted compaction refuses ' + damage + ' without appending or executing', async (t) => {
    const { open, file } = fixture(t),
      journal = open();
    await seed(journal);
    const original = fs.readFileSync(file);
    const bytes = Buffer.from(original);
    if (damage === 'changed ciphertext') bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(file, damage === 'partial frame' ? bytes.subarray(0, -1) : bytes);
    const before = fs.readFileSync(file);
    assert.throws(open);
    await assert.rejects(journal.compact());
    let calls = 0;
    await assert.rejects(
      journal.run('another_request_1', operation, {}, async () => calls++),
      { code: 'delivery_unknown' }
    );
    assert.equal(calls, 0);
    assert.deepEqual(fs.readFileSync(file), before);
    fs.writeFileSync(file, original);
    await verify(open);
  });
}
