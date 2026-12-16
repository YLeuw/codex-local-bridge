import test from 'node:test';
import assert from 'node:assert/strict';
import { ThreadStreams } from '../src/thread-streams.mjs';
import { LiveMetrics } from '../src/live-metrics.mjs';

test('outcome counts use the latest receipt state and refresh after five seconds', () => {
  let time = 0;
  const metrics = new LiveMetrics(new Map(), () => time);
  const entries = new Map([
    ['secret-id', { state: 'pending', text: 'secret-text' }],
    ['other', { state: 'uncertain', error: 'secret-error' }]
  ]);
  const first = metrics.snapshot(entries);
  assert.deepEqual(first.receipts, {
    pending: 1,
    uncertain: 1,
    oldestPendingMs: null,
    unknownAge: 1
  });
  assert.doesNotMatch(JSON.stringify(first), /secret/);
  entries.set('secret-id', { state: 'complete' });
  entries.set('other', { state: 'rejected' });
  time = 4999;
  assert.deepEqual(metrics.snapshot(entries).receipts, first.receipts);
  time = 5000;
  assert.deepEqual(metrics.snapshot(entries).receipts, {
    pending: 0,
    uncertain: 0,
    oldestPendingMs: null,
    unknownAge: 0
  });
});

test('pending age survives a restart and never treats unknown times as fresh work', () => {
  const start = Date.UTC(2026, 0, 1);
  let time = 0;
  const metrics = new LiveMetrics(
    new Map(),
    () => time,
    () => start + time
  );
  const iso = (ms) => new Date(start + ms).toISOString();
  const entries = new Map([
    ['secret-old', { state: 'pending', requestedAt: iso(-60000), at: iso(-1) }],
    ['secret-legacy', { state: 'pending', at: iso(-30000) }],
    ['secret-future', { state: 'pending', requestedAt: iso(10000) }],
    ['secret-bad', { state: 'pending', requestedAt: 'secret-invalid' }],
    ['secret-complete', { state: 'complete', requestedAt: iso(-120000) }],
    ['secret-unknown', { state: 'uncertain', requestedAt: iso(-120000) }]
  ]);
  const first = metrics.snapshot(entries);
  assert.deepEqual(first.receipts, {
    pending: 4,
    uncertain: 1,
    oldestPendingMs: 60000,
    unknownAge: 2
  });
  assert.doesNotMatch(JSON.stringify(first), /secret|2025-|2026-/);
  entries.delete('secret-old');
  time = 4999;
  assert.deepEqual(metrics.snapshot(entries).receipts, first.receipts);
  time = 5000;
  assert.equal(metrics.snapshot(entries).receipts.oldestPendingMs, 35000);
  time = 10000;
  assert.equal(metrics.snapshot(entries).receipts.unknownAge, 1);
});

test('catch-up distribution counts each completed read cycle once across bucket boundaries', () => {
  let time = 0;
  const streams = new ThreadStreams({ clock: () => time });
  for (const ms of [0, 25, 26, 100, 101, 250, 251, 1000, 1001, 5000, 5001, 60000]) {
    const watch = {};
    streams.metrics.start(watch);
    time += ms;
    streams.metrics.start(watch);
    streams.metrics.ready(watch);
    streams.metrics.ready(watch);
  }
  assert.deepEqual(streams.metrics.snapshot().catchUpMs.counts, [2, 2, 2, 2, 2, 2]);
});

test('live metrics distinguish missing queues from empty queues and count visible rows only once', async (t) => {
  let time = 100;
  const rows = [{ id: 'secret-id', input: 'secret-prompt' }];
  let queue = { data: rows, nextCursor: 'secret-cursor' };
  const streams = new ThreadStreams({
    read: async () => ({ controlled: true, queue }),
    revision: () => 1,
    clock: () => time
  });
  t.after(() => streams.stop());
  const first = Promise.withResolvers();
  const off = streams.subscribe('secret-thread', first.resolve);
  await first.promise;
  const other = streams.subscribe('secret-thread', () => {});
  time = 350;
  const metrics = streams.metrics.snapshot();
  assert.deepEqual(metrics.queue, {
    observed: 1,
    unavailable: 0,
    partial: 1,
    depth: 1,
    oldestObservedMs: 250
  });
  assert.doesNotMatch(JSON.stringify(metrics), /secret/);
  off();
  other();
  assert.deepEqual(streams.metrics.snapshot().queue, {
    observed: 0,
    unavailable: 0,
    partial: 0,
    depth: 0,
    oldestObservedMs: null
  });
  for (const value of [undefined, { data: [] }, { data: [], error: 'secret-error' }]) {
    queue = value;
    const seen = Promise.withResolvers();
    const close = streams.subscribe('next', seen.resolve);
    await seen.promise;
    const result = streams.metrics.snapshot().queue;
    assert.equal(result.unavailable, value && !value.error ? 0 : 1);
    assert.equal(result.observed, value ? 1 : 0);
    assert.equal(result.oldestObservedMs, null);
    close();
  }
});

test('metrics coalesce repeated invalidations and bucket latency without caller-supplied labels', async (t) => {
  let time = 0;
  const waiting = Promise.withResolvers();
  const streams = new ThreadStreams({
    read: () => waiting.promise,
    revision: () => 1,
    clock: () => time
  });
  t.after(() => streams.stop());
  const first = Promise.withResolvers();
  streams.subscribe('secret-thread', first.resolve);
  for (let i = 0; i < 20; i++) streams.invalidate('secret-thread');
  time = 180;
  waiting.resolve({ controlled: true, queue: { data: [] } });
  await first.promise;
  const metrics = streams.metrics;
  for (let i = 0; i < 1000; i++) metrics.closed('secret-' + i);
  metrics.closed('pressure');
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.coalesced, 19);
  assert.equal(snapshot.disconnects.other, 1000);
  assert.equal(snapshot.disconnects.pressure, 1);
  assert.deepEqual(snapshot.catchUpMs.counts, [0, 0, 1, 0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret/);
  snapshot.disconnects.other = 0;
  assert.equal(metrics.snapshot().disconnects.other, 1000);
});
