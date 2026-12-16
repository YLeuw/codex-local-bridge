import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MessageScheduler } from '../src/scheduler.mjs';
import { BridgeSupervisor } from '../src/chat-supervisor.mjs';
import { StorageCipher, readProtectedFile, writeProtectedFile } from '../src/protected-storage.mjs';

function fixture(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-passive-writer-'));
  const cipher = new StorageCipher(crypto.randomBytes(32));
  t.after(() => { const actual = fs.realpathSync(runtime); assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir())); assert.ok(path.basename(actual).startsWith('bridge-passive-writer-')); fs.rmSync(actual, { recursive: true }); });
  return { runtime, cipher };
}
function scheduler(t) {
  const f = fixture(t), file = path.join(f.runtime, 'synthetic-schedules.cbe'), timers = [], calls = [];
  const job = { id: 'synthetic-job', threadId: 'synthetic-thread', text: 'Synthetic scheduled instruction', mode: 'queue', dueAt: new Date(0).toISOString(), createdAt: new Date(0).toISOString(), status: 'scheduled' };
  writeProtectedFile(file, Buffer.from(JSON.stringify({ version: 1, jobs: [job] })), f.cipher);
  const store = { read: () => JSON.parse(readProtectedFile(file, f.cipher)), assertUnchanged() {}, write: value => writeProtectedFile(file, Buffer.from(JSON.stringify({ version: 1, ...value })), f.cipher) };
  t.mock.method(globalThis, 'setTimeout', callback => { const timer = { callback, unref() {} }; timers.push(timer); return timer; });
  t.mock.method(globalThis, 'clearTimeout', () => {});
  const scheduler = new MessageScheduler({ storage: store, now: () => 1, prepare: async () => { calls.push('prepare'); }, deliver: async () => { calls.push('deliver'); return { status: 'queued' }; } });
  t.after(() => scheduler.stop());
  return { scheduler, timers, calls, file };
}

for (const restart of [false, true]) {
  test(`retired scheduler timer cannot prepare or deliver after Stop${restart ? ' and restart' : ''}`, async t => {
    const f = scheduler(t); f.scheduler.start(); const retired = f.timers.at(-1), before = fs.readFileSync(f.file);
    f.scheduler.stop(); if (restart) f.scheduler.start();
    await retired.callback();
    assert.deepEqual(f.calls, []); assert.deepEqual(fs.readFileSync(f.file), before);
    if (restart) { await f.timers.at(-1).callback(); assert.deepEqual(f.calls, ['prepare', 'deliver']); }
  });
}

for (const restart of [false, true]) {
  test(`Stop during editor preparation preserves overdue Queue${restart ? ' and re-arms after restart' : ''}`, async t => {
    const f = scheduler(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const prepare = f.scheduler.prepare;
    f.scheduler.prepare = async job => {
      entered.resolve();
      await release.promise;
      assert.equal(job.mode, 'queue');
      return prepare(job);
    };
    const before = fs.readFileSync(f.file);
    f.scheduler.start();
    const retired = f.timers.at(-1);
    const preparing = retired.callback();
    await entered.promise;
    f.scheduler.stop();
    if (restart) f.scheduler.start();
    release.resolve();
    await preparing;
    assert.deepEqual(f.calls, ['prepare']);
    assert.deepEqual(fs.readFileSync(f.file), before);
    assert.equal(f.timers.length, restart ? 2 : 1);
    if (!restart) return;
    await retired.callback();
    assert.deepEqual(f.calls, ['prepare']);
    await f.timers.at(-1).callback();
    assert.deepEqual(f.calls, ['prepare', 'prepare', 'deliver']);
    const stored = f.scheduler.jobs.get('synthetic-job');
    assert.equal(stored.status, 'delivered');
    assert.equal(stored.result.status, 'queued');
  });
}

test('a later Stop cancels a deferred restart without adding duplicate idle listeners', async t => {
  const f = scheduler(t);
  const release = Promise.withResolvers();
  f.scheduler.prepare = () => release.promise;
  f.scheduler.start();
  const preparing = f.timers.at(-1).callback();
  f.scheduler.stop();
  f.scheduler.start();
  f.scheduler.start();
  assert.equal(f.scheduler.listenerCount('idle'), 1);
  f.scheduler.stop();
  assert.equal(f.scheduler.listenerCount('idle'), 0);
  release.resolve();
  await preparing;
  assert.equal(f.timers.length, 1);
  assert.deepEqual(f.calls, []);
  assert.equal(f.scheduler.jobs.get('synthetic-job').status, 'scheduled');
});

test('explicit manual scheduler tick remains available independently of timer enablement', async t => {
  const f = scheduler(t); f.scheduler.stop(); await f.scheduler.tick();
  assert.deepEqual(f.calls, ['prepare', 'deliver']);
});

test('supervisor passive metadata persists only after the external barrier is released', t => {
  const f = fixture(t); let held = false;
  const supervisor = new BridgeSupervisor({ ...f, service: () => null, emit: () => {}, isMaintenance: () => held });
  const group = { parentThreadId: 'synthetic-parent', workers: [{ slot: 1, state: 'running', threadId: 'synthetic-child', statusKnown: true }], closed: false };
  supervisor.groups = [group]; supervisor.save(); const original = fs.readFileSync(supervisor.file);
  held = true; group.workers[0].state = 'observed'; supervisor.changed(group, true);
  assert.equal(supervisor.dirty, true); supervisor.flush();
  assert.deepEqual(fs.readFileSync(supervisor.file), original, 'held flush must not mutate encrypted supervisor bytes');
  assert.equal(supervisor.dirty, true);
  held = false; supervisor.flush();
  assert.equal(supervisor.dirty, false);
  assert.equal(JSON.parse(readProtectedFile(supervisor.file, f.cipher)).groups[0].workers[0].state, 'observed');
});
