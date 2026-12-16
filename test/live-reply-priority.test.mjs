import test from 'node:test';
import assert from 'node:assert/strict';
import { SecureChannel } from '../src/channel-crypto.mjs';
import { exercise } from '../scripts/live-reply-benchmark.mjs';

test(
  'Queue replies pass queued tool output without losing events or reordering actions',
  { timeout: 20000 },
  async () => {
    const result = await exercise({ batches: 4, burst: 24 });
    assert.equal(result.total, 96);
    assert.equal(result.elapsed.stop.length, 4);
    for (const count of result.ahead.queue)
      assert.ok(count < 24, 'Queue reply waited behind every event');
  }
);

test('only consecutive empty list refreshes collapse and ownership changes remain ordered', async () => {
  const result = await exercise({ batches: 2, burst: 5, invalidations: true });
  assert.deepEqual(result.refreshes, [
    {},
    { statusUnavailableFor: 'fixture' },
    {},
    {},
    { statusUnavailableFor: 'fixture' },
    {}
  ]);
  assert.equal(result.total, 10);
});

test('server gives waiting events a turn after four replies and preserves each lane in wire order', async () => {
  const sender = new SecureChannel('server'),
    receiver = new SecureChannel('client');
  await receiver.handshake(await sender.handshake(await receiver.offer()));
  const wire = [];
  const send = (id, reply = false) =>
    sender.seal({ id }, { reply }).then((bytes) => wire.push(bytes));
  const pending = [send('active'), send('first'), send('second')];
  for (let i = 0; i < 9; i++) pending.push(send(i, true));
  await Promise.all(pending);
  const ids = [];
  for (const bytes of wire) ids.push((await receiver.open(bytes)).id);
  assert.deepEqual(ids, ['active', 0, 1, 2, 3, 'first', 4, 5, 6, 7, 'second', 8]);
});

test('client submissions cannot jump ahead even if marked as replies', async () => {
  const sender = new SecureChannel('client'),
    receiver = new SecureChannel('server');
  await sender.handshake(await receiver.handshake(await sender.offer()));
  const wire = [];
  await Promise.all(
    [0, 1, 2].map((id) =>
      sender.seal({ id }, { reply: id === 2 }).then((bytes) => wire.push(bytes))
    )
  );
  const ids = [];
  for (const bytes of wire) ids.push((await receiver.open(bytes)).id);
  assert.deepEqual(ids, [0, 1, 2]);
});
