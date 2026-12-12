import test from 'node:test';
import assert from 'node:assert/strict';
import { SecureChannel } from '../src/channel-crypto.mjs';

const MiB = 1024 * 1024;

// Admission policy under test: include active encryption in 64 outstanding
// operations and 32 MiB of serialized plaintext. These are not RSS limits,
// a latency benchmark, or evidence that native work has executed.
async function pair() {
  const sender = new SecureChannel('client'),
    receiver = new SecureChannel('server');
  await sender.handshake(await receiver.handshake(await sender.offer()));
  return { sender, receiver };
}

function holdFirstEncryption(t) {
  const original = crypto.subtle.encrypt.bind(crypto.subtle);
  let release,
    calls = 0;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.mock.method(crypto.subtle, 'encrypt', async (...args) => {
    calls++;
    if (calls === 1) await gate;
    return original(...args);
  });
  return {
    release: () => release(),
    get calls() {
      return calls;
    }
  };
}

const drainMicrotasks = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
};

async function admissionOutcome(t, frames, admittedCount) {
  const { sender, receiver } = await pair(),
    held = holdFirstEncryption(t);
  const attempts = frames.map((frame) => {
    const state = { status: 'pending' };
    const promise = sender.seal(frame);
    // Install both handlers before inspecting refusal, avoiding unhandled
    // rejection and observing only the existing public promise contract.
    promise.then(
      () => {
        state.status = 'fulfilled';
      },
      (error) => {
        state.status = 'rejected';
        state.error = error;
      }
    );
    return { promise, state };
  });
  let results;
  try {
    await drainMicrotasks();
    assert.equal(held.calls, 1, 'Only the first encryption is active while its gate is held');
    assert.equal(
      attempts.filter(({ state }) => state.status === 'rejected').length,
      frames.length - admittedCount,
      'Overflow must refuse before waiting behind held encryption'
    );
    assert.deepEqual(
      attempts.map(({ state }) => state.status),
      frames.map((_, index) => (index < admittedCount ? 'pending' : 'rejected')),
      'Admission includes the active operation and preserves FIFO admission'
    );
    for (const { state } of attempts.slice(admittedCount)) assert.ok(state.error instanceof Error);
  } finally {
    held.release();
    results = await Promise.allSettled(attempts.map(({ promise }) => promise));
  }
  assert.deepEqual(
    results.map(({ status }) => status),
    frames.map((_, index) => (index < admittedCount ? 'fulfilled' : 'rejected'))
  );
  for (let index = 0; index < admittedCount; index++) {
    assert.deepEqual(await receiver.open(results[index].value), frames[index]);
  }
  assert.equal(held.calls, admittedCount, 'Rejected frames never enter encryption');
  const fresh = { id: 10000, body: { text: 'fresh after drain' } };
  assert.deepEqual(
    await receiver.open(await sender.seal(fresh)),
    fresh,
    'Drained capacity is reusable and refusals consume no wire sequence'
  );
}

test('held crypto refuses frame-count overflow before encryption and preserves admitted order', async (t) => {
  const frames = Array.from({ length: 128 }, (_, id) => ({
    id,
    tag: 'count workload',
    binary: new Uint8Array(64 * 1024).fill(id)
  }));
  await admissionOutcome(t, frames, 64);
});

test('held crypto counts serialized plaintext bytes while preserving a full-size image', async (t) => {
  const frames = Array.from({ length: 3 }, (_, id) => ({
    id,
    tag: 'byte workload',
    binary: new Uint8Array(16 * MiB).fill(id + 1)
  }));
  const { binary, ...metadata } = frames[0];
  const serializedBytes = 4 + Buffer.byteLength(JSON.stringify(metadata)) + binary.length;
  assert.ok(serializedBytes < 32 * MiB && serializedBytes * 2 > 32 * MiB);
  await admissionOutcome(t, frames, 1);
});

test('ordinary 16 MiB image transfer remains supported', async () => {
  const { sender, receiver } = await pair();
  const frame = { id: 1, tag: 'ordinary image', binary: new Uint8Array(16 * MiB).fill(137) };
  assert.deepEqual(await receiver.open(await sender.seal(frame)), frame);
});
