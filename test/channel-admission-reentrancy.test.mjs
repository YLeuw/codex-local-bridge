import test from 'node:test';
import assert from 'node:assert/strict';
import { SecureChannel } from '../src/channel-crypto.mjs';

async function pair() {
  const sender = new SecureChannel('client'),
    receiver = new SecureChannel('server');
  await sender.handshake(await receiver.handshake(await sender.offer()));
  return { sender, receiver };
}

test('reentrant serialization cannot admit more than 64 outstanding encryptions', async (t) => {
  const { sender, receiver } = await pair();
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
  const attempts = [];
  const track = (promise, expected) => {
    const state = { status: 'pending', promise, expected };
    promise.then(
      () => {
        state.status = 'fulfilled';
      },
      () => {
        state.status = 'rejected';
      }
    );
    attempts.push(state);
  };
  const outer = { id: 9000, tag: 'outer snapshot' };
  track(
    sender.seal({
      toJSON() {
        for (let id = 0; id < 64; id++) {
          const frame = { id, tag: 'nested snapshot' };
          track(sender.seal(frame), frame);
        }
        return outer;
      }
    }),
    outer
  );
  let results;
  try {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    assert.equal(calls, 1, 'The fixture holds the first active encryption');
    assert.equal(attempts.length, 65);
    assert.equal(
      attempts.filter((a) => a.status === 'rejected').length,
      1,
      'Exactly one attempt must be refused before waiting behind held crypto'
    );
    assert.equal(attempts.filter((a) => a.status === 'pending').length, 64);
  } finally {
    release();
    results = await Promise.allSettled(attempts.map((a) => a.promise));
  }
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 64);
  for (let index = 0; index < results.length; index++) {
    if (results[index].status === 'fulfilled')
      assert.deepEqual(await receiver.open(results[index].value), attempts[index].expected);
  }
  const fresh = { id: 10000, tag: 'capacity after reentrant drain' };
  assert.deepEqual(await receiver.open(await sender.seal(fresh)), fresh);
});

test('serialization errors reject through the Promise contract without consuming sequence', async () => {
  const { sender, receiver } = await pair();
  const sentinel = Error('synthetic serialization failure');
  let checking;
  assert.doesNotThrow(() => {
    checking = sender.seal({
      toJSON() {
        throw sentinel;
      }
    });
  });
  assert.ok(checking instanceof Promise);
  await assert.rejects(checking, (error) => error === sentinel);
  const valid = { id: 1, body: { text: 'first real record' } };
  assert.deepEqual(await receiver.open(await sender.seal(valid)), valid);
});
