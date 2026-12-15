import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';

const id = 'synthetic_request_123456';
const operation = 'send:synthetic-thread';
const input = { text: 'Original synthetic instruction' };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-uncertain-write-'));
  t.after(() => {
    t.mock.restoreAll();
    const resolved = fs.realpathSync(directory);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-uncertain-write-'));
    fs.rmSync(resolved, { recursive: true });
  });
  const file = path.join(directory, 'receipts.cbe');
  const cipher = new StorageCipher(crypto.randomBytes(32));
  const reopen = () => new Journal(file, { cipher, autoCompact: false });
  return { file, cipher, reopen, journal: reopen() };
}

function unknownDelivery(error) {
  assert.equal(error.code, 'delivery_unknown');
  assert.equal(error.status, 503);
  assert.doesNotMatch(error.message, /synthetic|ENOSPC/i);
  return true;
}

async function assertNoReplay(journal, action) {
  await assert.rejects(journal.run(id, operation, input, action), { code: 'delivery_unknown' });
  await assert.rejects(journal.run(id, operation, { text: 'Changed' }, action), {
    status: 409,
    message: /different action/
  });
}

for (const flushed of [false, true]) {
  test(`lost backend ACK and failed uncertain append ${flushed ? 'after' : 'before'} flush never replay`, async (t) => {
    const { file, cipher, reopen, journal } = fixture(t);
    const seal = cipher.seal.bind(cipher);
    const states = [];
    t.mock.method(cipher, 'seal', (bytes, purpose) => {
      states.push(JSON.parse(bytes.toString()).state);
      return seal(bytes, purpose);
    });
    const append = fs.promises.appendFile.bind(fs.promises);
    let writes = 0;
    let flushRequested;
    t.mock.method(fs.promises, 'appendFile', async (target, bytes, options) => {
      if (target !== file || ++writes !== 2) return append(target, bytes, options);
      flushRequested = options.flush;
      if (flushed) await append(target, bytes, options);
      throw new Error('Synthetic ENOSPC');
    });
    let accepted = 0;
    const action = async () => {
      accepted++;
      throw new Error('Synthetic disconnect after acceptance');
    };
    await assert.rejects(journal.run(id, operation, input, action), unknownDelivery);
    assert.equal(flushRequested, true);
    assert.deepEqual(states, ['pending', 'uncertain']);
    await assertNoReplay(journal, action);
    await assert.rejects(
      journal.run('different_request_12345', operation, input, action),
      unknownDelivery
    );
    assert.equal(writes, 2);
    const restarted = reopen();
    assert.equal(restarted.entries.get(id).state, flushed ? 'uncertain' : 'pending');
    await assertNoReplay(restarted, action);
    assert.equal(accepted, 1);
  });
}

test('completion encryption failure after acceptance reports unknown delivery without replay', async (t) => {
  const { cipher, reopen, journal } = fixture(t);
  const seal = cipher.seal.bind(cipher);
  let injected = false;
  t.mock.method(cipher, 'seal', (bytes, purpose) => {
    if (!injected && JSON.parse(bytes.toString()).state === 'complete') {
      injected = true;
      throw new Error('Synthetic private encryption failure');
    }
    return seal(bytes, purpose);
  });
  let accepted = 0;
  const action = async () => ({ accepted: ++accepted });
  const failure = await journal.run(id, operation, input, action).catch((error) => error);
  assert.equal(injected, true);
  await assertNoReplay(journal, action);
  await assertNoReplay(reopen(), action);
  assert.equal(accepted, 1);
  unknownDelivery(failure);
});

for (const state of ['pending', 'uncertain']) {
  test(
    state + ' encryption failure never leaks details or poisons unrelated writes',
    async (t) => {
      const { cipher, journal, reopen } = fixture(t);
      const seal = cipher.seal.bind(cipher);
      let injected = false,
        calls = 0;
      t.mock.method(cipher, 'seal', (bytes, purpose) => {
        if (!injected && JSON.parse(bytes.toString()).state === state) {
          injected = true;
          throw Error('Synthetic private failure');
        }
        return seal(bytes, purpose);
      });
      const action = () => {
        calls++;
        throw Error('Lost original reply');
      };
      const failure = await journal.run(id, operation, input, action).catch((error) => error);
      assert.ok(injected);
      assert.equal(failure.status, 503);
      assert.doesNotMatch(failure.message, /synthetic|private/i);
      if (state === 'pending') {
        assert.equal(calls, 0);
        assert.equal(failure.code, 'receipt_unavailable');
        assert.equal(journal.entries.has(id), false);
      } else {
        unknownDelivery(failure);
        await assertNoReplay(reopen(), action);
        assert.equal(calls, 1);
      }
      const next = 'unrelated_action_123456';
      await journal.run(next, operation, input, () => ({ status: 'accepted' }));
      assert.equal(reopen().entries.get(next).state, 'complete');
    }
  );
}
