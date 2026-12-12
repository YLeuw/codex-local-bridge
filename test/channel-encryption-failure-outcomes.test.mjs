import test from 'node:test';
import assert from 'node:assert/strict';
import { SecureChannel } from '../src/channel-crypto.mjs';

const MiB = 1024 * 1024;

test('charged encryption failure settles admitted work and releases capacity without resetting sequence', async (t) => {
  const sender = new SecureChannel('client'),
    receiver = new SecureChannel('server');
  await sender.handshake(await receiver.handshake(await sender.offer()));

  // Exercise both count and byte release. A leaked charge for the failed
  // 16 MiB frame would prevent the next batch from admitting its first image.
  const frames = Array.from({ length: 64 }, (_, id) => ({
    id,
    binary: new Uint8Array(id === 0 ? 16 * MiB : 224 * 1024).fill(id)
  }));
  const totalBytes = frames.reduce(
    (sum, { binary, ...metadata }) =>
      sum + 4 + Buffer.byteLength(JSON.stringify(metadata)) + binary.length,
    0
  );
  assert.ok(totalBytes < 32 * MiB && totalBytes + 16 * MiB > 32 * MiB);

  let release,
    entered,
    calls = 0;
  const gate = new Promise((resolve) => (release = resolve)),
    started = new Promise((resolve) => (entered = resolve)),
    original = crypto.subtle.encrypt.bind(crypto.subtle),
    failure = Error('synthetic encryption failure after admission');
  t.mock.method(crypto.subtle, 'encrypt', async (...args) => {
    if (++calls === 1) {
      entered();
      await gate;
      throw failure;
    }
    return original(...args);
  });

  const pending = Promise.allSettled(frames.map((frame) => sender.seal(frame)));
  try {
    await started;
  } finally {
    release();
  }
  const first = await pending;
  assert.deepEqual(
    first.map((value) => value.status),
    ['rejected', ...Array(63).fill('fulfilled')]
  );
  assert.equal(first[0].reason, failure);

  // A failure has consumed its nonce/sequence. Successful later encryption
  // is not evidence that the peer may accept a skipped record on this channel.
  await assert.rejects(receiver.open(first[1].value), /Out-of-order/);

  const fresh = await Promise.allSettled(frames.map((frame) => sender.seal(frame)));
  assert.deepEqual(
    fresh.map((value) => value.status),
    Array(64).fill('fulfilled')
  );
  assert.equal(
    calls,
    128,
    'Every admitted operation settles, including a fresh full-capacity batch'
  );
  await assert.rejects(receiver.open(fresh[0].value), /Out-of-order/);
});
