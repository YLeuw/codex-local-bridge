import test from 'node:test';
import assert from 'node:assert/strict';
import { SecureChannel } from '../src/channel-crypto.mjs';

test('queued encryption preserves the frame and image bytes supplied at seal time', async (t) => {
  const client = new SecureChannel('client'),
    server = new SecureChannel('server');
  await client.handshake(await server.handshake(await client.offer()));

  let release, entered;
  const gate = new Promise((resolve) => (release = resolve)),
    started = new Promise((resolve) => (entered = resolve)),
    encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  let first = true;
  t.mock.method(crypto.subtle, 'encrypt', async (...args) => {
    if (first) {
      first = false;
      entered();
      await gate;
    }
    return encrypt(...args);
  });

  const pending = [];
  try {
    pending.push(client.seal({ id: 1, body: { text: 'held filler' } }));
    await started;
    const frame = {
      id: 2,
      body: { text: 'original' },
      binary: Uint8Array.of(137, 80, 78, 71)
    };
    pending.push(client.seal(frame));
    // Both nested metadata and the caller-owned binary buffer remain mutable.
    frame.body.text = 'changed after admission'.repeat(1024);
    frame.binary.fill(9);
    release();

    const records = await Promise.all(pending);
    assert.deepEqual(await server.open(records[0]), { id: 1, body: { text: 'held filler' } });
    const queued = await server.open(records[1]);

    const later = { id: 3, body: { text: 'new work after drain' } };
    assert.deepEqual(await server.open(await client.seal(later)), later);
    assert.equal(queued.body.text.length, 8, 'Queued metadata retains its admitted text length');
    assert.deepEqual(queued, {
      id: 2,
      body: { text: 'original' },
      binary: Uint8Array.of(137, 80, 78, 71)
    });
  } finally {
    release();
    await Promise.allSettled(pending);
  }
});
