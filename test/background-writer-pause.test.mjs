import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { StateMaintenance } from '../src/state-maintenance.mjs';
import { AutomaticMaintenance } from '../src/automatic-maintenance.mjs';
import { UploadLifecycle } from '../src/upload-lifecycle.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-background-pause-'));
  t.after(() => { const actual = fs.realpathSync(root); assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(actual).startsWith('bridge-background-pause-')); fs.rmSync(actual, { recursive: true }); });
  return root;
}
function maintenanceFixture() {
  let held = false, advances = 0, restarts = 0, idle = 0, collects = 0;
  const gate = deferred(), entered = deferred();
  const service = { maintenance: false, queues: { suspended: false }, queueOperations: new Map(), waitingQueues: new Set(['synthetic']), advanceQueue: () => { advances++; } };
  const scheduler = { started: true, stop() { this.started = false; }, start() { this.started = true; restarts++; }, whenIdle: async () => {}, storage: {} };
  const journal = { inflight: new Map(), writing: Promise.resolve(), run: async (_id, _operation, _body, action) => action() };
  const maintenance = new StateMaintenance({ journal, scheduler, service: () => service, isSuspended: () => held, onIdle: () => { idle++; }, uploadLifecycle: { collect: async () => { collects++; entered.resolve(); await gate.promise; return {}; } } });
  return { maintenance, service, scheduler, gate, entered, hold() { held = true; }, unhold() { held = false; }, get counts() { return { advances, restarts, idle, collects }; } };
}

test('maintenance finishing under an external barrier cannot reopen queues or scheduler', async () => {
  const f = maintenanceFixture(), work = f.maintenance.run('synthetic-request', 'cleanup-uploads');
  await f.entered.promise; f.hold(); f.gate.resolve(); await work;
  assert.equal(f.service.maintenance, true);
  assert.equal(f.service.queues.suspended, true);
  assert.equal(f.scheduler.started, false);
  assert.deepEqual(f.counts, { advances: 0, restarts: 0, idle: 0, collects: 1 });
  f.unhold(); f.maintenance.resumeAfterSuspension();
  assert.equal(f.service.maintenance, false);
  assert.equal(f.service.queues.suspended, false);
  assert.equal(f.scheduler.started, true, 'backup-owned prior scheduler enablement must survive barrier capture while it was temporarily stopped');
  assert.deepEqual(f.counts, { advances: 1, restarts: 1, idle: 1, collects: 1 });
});

test('an already suspended maintenance port refuses new automatic writes', async () => {
  const f = maintenanceFixture(); f.hold(); f.gate.resolve();
  await assert.rejects(f.maintenance.run('synthetic-request', 'cleanup-uploads', { automatic: true }));
  assert.equal(f.counts.collects, 0);
});

test('automatic backup pause preserves prior enablement and cannot undo terminal Stop', async t => {
  let calls = 0;
  const maintenance = { runtime: directory(t), journal: new EventEmitter(), restoreBlocked: false, busy: false, run: async () => { calls++; throw Error('Synthetic backup boundary'); } };
  const automatic = new AutomaticMaintenance(maintenance);
  automatic.start(); const snapshot = automatic.pause(); await automatic.pending;
  assert.equal(calls, 0);
  automatic.resume(snapshot); await automatic.pending; assert.equal(calls, 1);
  const stopped = automatic.pause(); automatic.stop(); automatic.resume(stopped); automatic.wake();
  await automatic.pending; assert.equal(calls, 1);
});

test('disabled automatic backup is not enabled by a pause-release cycle', async t => {
  const automatic = new AutomaticMaintenance({ runtime: directory(t), journal: new EventEmitter(), restoreBlocked: false, busy: false }, { enabled: false });
  const snapshot = automatic.pause(); automatic.resume(snapshot);
  assert.equal(automatic.started, undefined); assert.equal(automatic.pending, undefined); automatic.stop();
});

test('automatic backup queued before pause cannot start if release precedes its microtask', async t => {
  let calls = 0;
  const automatic = new AutomaticMaintenance({ runtime: directory(t), journal: new EventEmitter(), restoreBlocked: false, busy: false, run: async () => { calls++; throw Error('Synthetic backup boundary'); } });
  automatic.start(); const pending = automatic.pending, snapshot = automatic.pause(); automatic.resume(snapshot);
  await pending; assert.equal(calls, 0, 'old queued backup must not gain fresh authority after release');
  automatic.wake(); await automatic.pending; assert.equal(calls, 1); automatic.stop();
});

test('upload expiry queued before pause cannot invoke maintenance after pause or resume', async t => {
  const callbacks = [], cleared = []; let calls = 0;
  const lifecycle = new UploadLifecycle({ runtime: directory(t), cipher: new StorageCipher(crypto.randomBytes(32)), now: () => 100, graceMs: 1, setTimer: callback => { callbacks.push(callback); return callbacks.length; }, clearTimer: timer => cleared.push(timer) });
  lifecycle.load = () => ({ records: { '11111111-2222-4333-8444-555555555555': { releasedAt: 0 } } });
  lifecycle.guard = () => null;
  lifecycle.start(async () => { calls++; });
  const oldTimer = callbacks[0]; oldTimer();
  const pending = lifecycle.pending, snapshot = lifecycle.pause(); lifecycle.resume(snapshot);
  await pending; assert.equal(calls, 0, 'old queued onDue must remain cancelled even if release happens before its microtask');
  callbacks.at(-1)(); await lifecycle.pending; assert.equal(calls, 1);
  const held = lifecycle.pause(); lifecycle.stop(); lifecycle.resume(held);
  assert.equal(lifecycle.closed, true); assert.equal(lifecycle.timer, null);
  oldTimer(); await Promise.resolve(); assert.equal(calls, 1);
  assert.ok(cleared.length > 0);
});
