import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Journal } from '../src/journal.mjs';
import { StorageCipher, journalMagic } from '../src/protected-storage.mjs';

const requestId = 'synthetic_request_123456';
const operation = 'send:synthetic-thread';
const input = { text: 'Synthetic unsent instruction', mode: 'queue' };
const diskError = () =>
  Object.assign(new Error('Synthetic receipt storage failure'), { code: 'ENOSPC' });
const unknownDelivery = (error) => {
  assert.equal(
    error.code,
    'delivery_unknown',
    'Consumers must retain the original delivery identity'
  );
  assert.equal(error.status, 503);
  assert.doesNotMatch(error.message, /Synthetic receipt storage failure|ENOSPC/);
  return true;
};

function fixture(t, inject) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-journal-boundary-'));
  const file = path.join(directory, 'receipts.cbe');
  const cipher = new StorageCipher(crypto.randomBytes(32));
  const append = fs.promises.appendFile.bind(fs.promises);
  let writes = 0;
  t.mock.method(fs.promises, 'appendFile', async (target, bytes, options) => {
    if (target !== file) return append(target, bytes, options);
    return inject({
      ordinal: ++writes,
      bytes,
      options,
      append: (value = bytes) => append(target, value, options)
    });
  });
  t.after(() => {
    t.mock.restoreAll();
    const resolved = fs.realpathSync(directory);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-journal-boundary-'));
    fs.rmSync(resolved, { recursive: true });
  });
  return {
    file,
    cipher,
    journal: new Journal(file, { cipher, autoCompact: false }),
    reopen: () => new Journal(file, { cipher, autoCompact: false })
  };
}

for (const stage of ['backend', 'first reply', 'concurrent reply', 'replay']) {
  test(
    'editing the ' + stage + ' cannot change a completed receipt or its compacted copy',
    async (t) => {
      const f = fixture(t, ({ append }) => append());
      const original = { status: 'queued', detail: { ids: ['one', 'two'] } };
      const backend = structuredClone(original);
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      let calls = 0;
      const dispatch = async () => {
        calls++;
        entered.resolve();
        await release.promise;
        return backend;
      };
      const send = (journal = f.journal) => journal.run(requestId, operation, input, dispatch);
      const first = send();
      await entered.promise;
      const concurrent = send();
      await assert.rejects(
        f.journal.run(requestId, operation, { ...input, text: 'Different' }, dispatch),
        { status: 409 }
      );
      release.resolve();
      const replies = {
        backend,
        'first reply': await first,
        'concurrent reply': await concurrent,
        replay: await send()
      };
      replies[stage].detail.ids.pop();
      for (const [name, reply] of Object.entries(replies)) {
        if (name !== stage) assert.deepEqual(reply, original, name + ' shared a mutable result');
      }
      assert.deepEqual(await send(), original);
      assert.deepEqual(await send(f.reopen()), original);
      await f.journal.compact();
      assert.deepEqual(await send(f.reopen()), original);
      assert.equal(calls, 1);
    }
  );
}

test('a lost client reply after durable completion returns the original receipt on retry', async (t) => {
  const f = fixture(t, ({ append }) => append());
  const expected = { status: 'queued', queuedId: 'original-accepted' };
  let dispatches = 0;
  const dispatch = async () => {
    dispatches++;
    return { ...expected };
  };
  const dropReply = async () => {
    await f.journal.run(requestId, operation, input, dispatch);
    assert.equal(f.reopen().entries.get(requestId).state, 'complete');
    throw Error('Client disconnected before receiving the reply');
  };
  await assert.rejects(dropReply(), /Client disconnected/);
  const reopened = f.reopen();
  await assert.rejects(reopened.run(requestId, operation, { ...input, mode: 'steer' }, dispatch), {
    status: 409
  });
  assert.deepEqual(await reopened.run(requestId, operation, input, dispatch), expected);
  assert.equal(dispatches, 1);
});

test('mutation during receipt flush cannot alter the reply or the next compacted snapshot', async (t) => {
  const result = { status: 'queued', ids: ['one'] };
  const f = fixture(t, async ({ ordinal, append }) => {
    if (ordinal === 2) result.ids.push('late');
    await append();
  });
  const reply = await f.journal.run(requestId, operation, input, async () => result);
  assert.deepEqual(reply.ids, ['one']);
  await f.journal.compact();
  assert.deepEqual(f.reopen().entries.get(requestId).result.ids, ['one']);
});

test('a rejected pending write prevents any backend action', async (t) => {
  const f = fixture(t, async ({ ordinal, append }) => {
    if (ordinal === 1) throw diskError();
    await append();
  });
  let calls = 0;
  await assert.rejects(
    f.journal.run(requestId, operation, input, async () => ++calls),
    unknownDelivery
  );
  assert.equal(calls, 0);
  assert.equal(f.journal.entries.has(requestId), false);
  assert.equal(f.journal.inflight.size, 0);
});

for (const failUncertain of [false, true]) {
  test(`accepted action with failed complete${failUncertain ? ' and uncertain' : ''} writes cannot execute again`, async (t) => {
    const f = fixture(t, async ({ ordinal, append }) => {
      if (ordinal === 2 || (failUncertain && ordinal === 3)) throw diskError();
      await append();
    });
    let calls = 0;
    const action = async () => {
      calls++;
      return { status: 'queued', queuedId: 'original-accepted' };
    };
    await assert.rejects(f.journal.run(requestId, operation, input, action), unknownDelivery);
    assert.equal(calls, 1, 'The backend already accepted the original action');
    assert.ok(['pending', 'uncertain'].includes(f.journal.entries.get(requestId).state));
    await assert.rejects(
      f.journal.run(requestId, operation, input, action),
      (error) => error.code === 'delivery_unknown'
    );
    const reopened = f.reopen();
    assert.ok(fs.readFileSync(f.file).subarray(0, 8).equals(journalMagic));
    await assert.rejects(
      reopened.run(requestId, operation, input, action),
      (error) => error.code === 'delivery_unknown'
    );
    assert.equal(calls, 1);
  });
}

test('complete bytes written before an ambiguous append rejection never authorize another execution', async (t) => {
  let durableCompleteBytes;
  const f = fixture(t, async ({ ordinal, append }) => {
    await append();
    if (ordinal === 2) {
      durableCompleteBytes = fs.readFileSync(f.file);
      throw diskError();
    }
  });
  let calls = 0;
  const action = async () => {
    calls++;
    return { status: 'queued', queuedId: 'original-accepted' };
  };
  await assert.rejects(f.journal.run(requestId, operation, input, action), unknownDelivery);
  await assert.rejects(f.journal.run(requestId, operation, input, action));
  assert.deepEqual(
    fs.readFileSync(f.file),
    durableCompleteBytes,
    'Do not corrupt a potentially committed completion with a stale-tail uncertainty frame'
  );
  const reopened = f.reopen();
  assert.deepEqual(await reopened.run(requestId, operation, input, action), {
    status: 'queued',
    queuedId: 'original-accepted'
  });
  assert.equal(calls, 1);
});

test('a partial pending append prevents a different action from dispatching over the damaged prefix', async (t) => {
  const f = fixture(t, async ({ ordinal, bytes, append }) => {
    if (ordinal === 1) {
      await append(bytes.subarray(0, 20));
      throw diskError();
    }
    await append();
  });
  let calls = 0;
  await assert.rejects(
    f.journal.run(requestId, operation, input, async () => ++calls),
    unknownDelivery
  );
  assert.equal(calls, 0);
  assert.throws(f.reopen, /damaged|authentication|reconcile/i);
  const damagedBytes = fs.readFileSync(f.file);
  const outcome = await f.journal
    .run(
      'different_request_12345',
      operation,
      { text: 'Other synthetic instruction' },
      async () => ++calls
    )
    .then(
      () => null,
      (error) => error
    );
  assert.equal(
    calls,
    0,
    'An already running journal must not execute a different action after its durable chain was partially written'
  );
  assert.ok(outcome instanceof Error, 'Damaged receipt storage must visibly reject delivery');
  unknownDelivery(outcome);
  assert.deepEqual(
    fs.readFileSync(f.file),
    damagedBytes,
    'Do not append to an ambiguously damaged prefix'
  );
});

test('a full pending record followed by an append rejection cannot execute on same-process retry', async (t) => {
  const f = fixture(t, async ({ ordinal, append }) => {
    await append();
    if (ordinal === 1) throw diskError();
  });
  let calls = 0;
  const action = async () => ++calls;
  await assert.rejects(f.journal.run(requestId, operation, input, action), unknownDelivery);
  assert.equal(calls, 0);
  const originalBytes = fs.readFileSync(f.file);
  const outcome = await f.journal.run(requestId, operation, input, action).then(
    () => null,
    (error) => error
  );
  assert.equal(
    calls,
    0,
    'Ambiguous full pending persistence must not look like a brand-new identity'
  );
  assert.ok(outcome instanceof Error);
  unknownDelivery(outcome);
  assert.deepEqual(fs.readFileSync(f.file), originalBytes);
  await assert.rejects(
    f.reopen().run(requestId, operation, input, action),
    (error) => error.code === 'delivery_unknown'
  );
  assert.equal(calls, 0);
});

test('a queued pending write cannot dispatch after an earlier completion poisons the writer', async (t) => {
  let entered, release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const completing = new Promise((resolve) => {
    entered = resolve;
  });
  const f = fixture(t, async ({ ordinal, append }) => {
    if (ordinal === 2) {
      entered();
      await held;
      throw diskError();
    }
    await append();
  });
  let originalCalls = 0,
    laterCalls = 0;
  const first = f.journal.run(requestId, operation, input, async () => {
    originalCalls++;
    return { status: 'accepted' };
  });
  const firstOutcome = first.then(
    () => null,
    (error) => error
  );
  await completing;
  const originalBytes = fs.readFileSync(f.file);
  const second = f.journal.run(
    'queued_request_1234567',
    operation,
    { text: 'Later synthetic input' },
    async () => ++laterCalls
  );
  const secondOutcome = second.then(
    () => null,
    (error) => error
  );
  release();
  const outcomes = await Promise.all([firstOutcome, secondOutcome]);
  assert.equal(originalCalls, 1);
  assert.equal(
    laterCalls,
    0,
    'A request already waiting on the poisoned writer must never reach its action'
  );
  assert.ok(outcomes.every((outcome) => outcome instanceof Error));
  outcomes.forEach(unknownDelivery);
  assert.deepEqual(fs.readFileSync(f.file), originalBytes);
});
