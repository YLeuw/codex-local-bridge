import test from 'node:test';
import assert from 'node:assert/strict';
import { WriterBarrier } from '../src/writer-barrier.mjs';

const first = '11111111-2222-4333-8444-555555555555';
const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const settle = () => new Promise(setImmediate);

test('acquisition suspends synchronously and duplicate admission shares the original drain/result', async () => {
  const gate = deferred(), snapshot = { schedulerStarted: false, privateValue: 'not public' };
  let suspended = 0, drained = 0, restored;
  const barrier = new WriterBarrier({ suspend: () => { suspended++; return snapshot; }, drain: () => { drained++; return gate.promise; }, resume: value => { restored = value; } });
  const pending = barrier.acquire(first);
  assert.equal(suspended, 1); assert.equal(barrier.status().state, 'acquiring');
  assert.equal(barrier.acquire(first), pending);
  await assert.rejects(barrier.acquire(other), error => error.code === 'writer_barrier_busy');
  gate.resolve(); const value = await pending;
  assert.equal(drained, 1); assert.deepEqual(value, { id: first, state: 'held' });
  assert.equal(await barrier.acquire(first), value);
  assert.deepEqual(barrier.status(), { id: first, state: 'held' });
  await barrier.release(first); assert.equal(restored, snapshot);
  assert.deepEqual(barrier.status(), { state: 'idle' });
  await assert.rejects(barrier.acquire(first), error => error.code === 'writer_barrier_released');
});

test('failed drain retains the barrier until matching authorized release', async () => {
  let resumed = 0;
  const barrier = new WriterBarrier({ suspend: () => 'prior', drain: async () => { throw Error('Synthetic drain failure'); }, resume: () => { resumed++; } });
  await assert.rejects(barrier.acquire(first), error => error.code === 'writer_barrier_failed');
  assert.deepEqual(barrier.status(), { id: first, state: 'failed' });
  await assert.rejects(barrier.release(other), error => error.code === 'writer_barrier_mismatch');
  assert.equal(resumed, 0); await barrier.release(first); assert.equal(resumed, 1);
});

test('timeout remains held and late drain completion cannot revive released authority', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = deferred(); let signal, resumed = 0;
  const barrier = new WriterBarrier({ timeoutMs: 100, suspend: () => null, drain: options => { signal = options.signal; return gate.promise; }, resume: () => { resumed++; } });
  const pending = assert.rejects(barrier.acquire(first), error => error.code === 'writer_barrier_timeout');
  await settle(); t.mock.timers.tick(100); await pending;
  assert.equal(signal.aborted, true); assert.equal(barrier.status().state, 'failed');
  await barrier.release(first); gate.resolve(); await settle();
  assert.equal(resumed, 1); assert.deepEqual(barrier.status(), { state: 'idle' });
});

test('release during acquisition cancels its waiter and fences completion from a newer barrier', async () => {
  const gates = [deferred(), deferred()]; let index = 0, suspends = 0;
  const barrier = new WriterBarrier({ suspend: () => ++suspends, drain: () => gates[index++].promise, resume: () => {} });
  const cancelled = assert.rejects(barrier.acquire(first), error => error.code === 'writer_barrier_cancelled');
  await settle(); await barrier.release(first); await cancelled;
  const current = barrier.acquire(other); await settle(); gates[0].resolve(); await settle();
  assert.deepEqual(barrier.status(), { id: other, state: 'acquiring' });
  assert.equal(suspends, 2); gates[1].resolve(); await current; await barrier.release(other);
});

test('concurrent releases restore once and new admission cannot enter during restoration', async () => {
  const gate = deferred(); let resumes = 0;
  const barrier = new WriterBarrier({ suspend: () => ({ wasEnabled: true }), drain: async () => {}, resume: () => { resumes++; return gate.promise; } });
  await barrier.acquire(first); const releasing = barrier.release(first);
  assert.equal(barrier.release(first), releasing);
  await assert.rejects(barrier.acquire(other), error => error.code === 'writer_barrier_busy');
  await assert.rejects(barrier.acquire(first), error => error.code === 'writer_barrier_releasing');
  gate.resolve(); await releasing; assert.equal(resumes, 1);
});

test('failed restoration stays failed and can be explicitly retried without another suspend', async () => {
  let attempts = 0, suspends = 0;
  const barrier = new WriterBarrier({ suspend: () => ++suspends, drain: async () => {}, resume: () => { if (++attempts === 1) throw Error('Synthetic release failure'); } });
  await barrier.acquire(first); await assert.rejects(barrier.release(first));
  await assert.rejects(barrier.acquire(first), error => error.code === 'writer_barrier_releasing');
  assert.equal(barrier.status().state, 'failed'); await barrier.release(first);
  assert.equal(suspends, 1); assert.equal(attempts, 2); assert.equal(barrier.status().state, 'idle');
});

test('invalid admission never suspends and status never exposes prior enablement data', async () => {
  let suspends = 0;
  const barrier = new WriterBarrier({ suspend: () => { suspends++; return { secret: 'private' }; }, drain: async () => {}, resume: () => {} });
  await assert.rejects(barrier.acquire('not-an-opaque-uuid'));
  await assert.rejects(barrier.acquire(first+'\n'));
  assert.equal(suspends, 0); await barrier.acquire(first);
  assert.deepEqual(Object.keys(barrier.status()).sort(), ['id', 'state']);
  await barrier.release(first);
});
