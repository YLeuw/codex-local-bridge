import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { MessageScheduler, deliveryId } from '../src/scheduler.mjs';
import { BridgeService } from '../src/service.mjs';

function receipts(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-receipt-consumer-'));
  const file = path.join(directory, 'receipts.cbe');
  const cipher = new StorageCipher(crypto.randomBytes(32));
  const append = fs.promises.appendFile.bind(fs.promises);
  let writes = 0;
  t.mock.method(fs.promises, 'appendFile', async (target, bytes, options) => {
    if (target === file && ++writes === 2)
      throw Object.assign(new Error('Synthetic completion write failure'), { code: 'ENOSPC' });
    return append(target, bytes, options);
  });
  t.after(() => {
    t.mock.restoreAll();
    const resolved = fs.realpathSync(directory);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-receipt-consumer-'));
    fs.rmSync(resolved, { recursive: true });
  });
  return {
    journal: new Journal(file, { cipher, autoCompact: false }),
    reopen: () => new Journal(file, { cipher, autoCompact: false })
  };
}

test('a scheduled action accepted before its receipt write fails remains unknown across scheduler recovery', async (t) => {
  const f = receipts(t);
  let saved = { version: 1, jobs: [] };
  const storage = {
    read: () => structuredClone(saved),
    assertUnchanged() {},
    write: (value) => {
      saved = { version: 1, ...structuredClone(value) };
    }
  };
  const now = () => Date.parse('2026-12-12T10:00:00Z');
  let calls = 0;
  const configuration = (journal) => ({
    storage,
    now,
    receipt: (id) => journal.entries.get(id),
    deliver: (job, id) =>
      journal.run(id, `send:${job.threadId}`, { mode: job.mode, text: job.text }, async () => {
        calls++;
        return { status: 'queued', queuedId: 'original-accepted' };
      })
  });
  const scheduler = new MessageScheduler(configuration(f.journal));
  const job = scheduler.create({
    threadId: 'synthetic-thread',
    text: 'Synthetic scheduled instruction',
    mode: 'queue',
    timing: 'now',
    timeZone: 'Europe/Amsterdam'
  });
  await scheduler.tick();
  assert.equal(calls, 1);
  assert.equal(
    scheduler.get(job.id).status,
    'unknown',
    'An accepted action is not a known delivery failure'
  );
  assert.ok(['pending', 'uncertain'].includes(f.journal.entries.get(deliveryId(job.id)).state));
  const recovered = new MessageScheduler(configuration(f.reopen()));
  await recovered.tick();
  assert.equal(recovered.get(job.id).status, 'unknown');
  assert.equal(calls, 1, 'Scheduler recovery must not submit an uncertain action again');
  assert.equal(recovered.get(job.id).id, job.id);
});

test('Stop already applied before completion persistence fails keeps its queue paused without another interrupt', async (t) => {
  const f = receipts(t);
  const rpc = new EventEmitter();
  rpc.epoch = 1;
  let interrupts = 0;
  rpc.request = async (method, params) => {
    if (method === 'thread/goal/get') return { goal: null };
    if (method === 'turn/interrupt') {
      assert.deepEqual(params, { threadId: 'synthetic-thread', turnId: 'original-turn' });
      interrupts++;
      return {};
    }
    throw new Error(`Unexpected request ${method}`);
  };
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => service.dispose());
  service.attach = async () => {};
  service.active.set('synthetic-thread', { id: 'original-turn' });
  service.activeTurn = async () => ({ id: 'original-turn' });
  const id = 'synthetic_stop_request_123';
  const input = { turnId: 'original-turn' };
  const action = () => service.stop('synthetic-thread', input.turnId);
  await assert.rejects(
    f.journal.run(id, 'stop:synthetic-thread', input, action),
    (error) => error.code === 'delivery_unknown'
  );
  assert.equal(interrupts, 1);
  assert.equal(service.pausedQueues.has('synthetic-thread'), true);
  await assert.rejects(
    f.reopen().run(id, 'stop:synthetic-thread', input, action),
    (error) => error.code === 'delivery_unknown'
  );
  assert.equal(interrupts, 1);
  assert.equal(service.pausedQueues.has('synthetic-thread'), true);
});
