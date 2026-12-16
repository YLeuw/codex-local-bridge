import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

test('protected overdue photo reaches the real Queue input once, and missing media never sends just a caption', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scheduled-photo-'));
  const original = process.env.CODEX_BRIDGE_DATA_DIR;
  process.env.CODEX_BRIDGE_DATA_DIR = root;
  t.after(async () => {
    if (original === undefined) delete process.env.CODEX_BRIDGE_DATA_DIR;
    else process.env.CODEX_BRIDGE_DATA_DIR = original;
    const dir = await fs.realpath(root);
    assert.equal(path.dirname(dir), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('scheduled-photo-'));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const { RUNTIME } = await import('../src/config.mjs');
  assert.equal(RUNTIME, root);
  const { StorageCipher, isProtected } = await import('../src/protected-storage.mjs');
  const { MessageScheduler, deliveryId, deliverScheduled } = await import('../src/scheduler.mjs');
  const { ScheduleStore } = await import('../src/schedule-integrity.mjs');
  const { Journal } = await import('../src/journal.mjs');
  const { BridgeService } = await import('../src/service.mjs');
  const { configureUploadStorage, uploadImage } = await import('../src/uploads.mjs');
  const cipher = new StorageCipher(crypto.randomBytes(32));
  configureUploadStorage(cipher);
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    'base64'
  );
  const image = await uploadImage(bytes);
  const file = path.join(root, 'schedules.json'),
    signing = path.join(root, 'schedule-signing-key.pem');
  const owner = 'b'.repeat(64),
    rpc = new EventEmitter(),
    calls = [];
  rpc.beginDelivery = async (id, { expectedOwner }) => {
    assert.equal(expectedOwner, owner);
    return (action) => action(owner);
  };
  rpc.request = async (method, params) => {
    // Queue advancement checks the current turn after admission.
    if (method === 'thread/read') return { thread: { id: 'fixture', status: { type: 'active' } } };
    if (method === 'thread/turns/list') return { data: [{ id: 'active', status: 'inProgress' }] };
    calls.push({ method, params });
    return { queuedSubmission: { id: 'photo-row' } };
  };
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => service.dispose());
  service.attach = async () => {};
  let now = Date.UTC(2026, 0, 1);
  function restart() {
    const journal = new Journal(path.join(root, 'receipts.jsonl'), { cipher });
    return new MessageScheduler({
      file,
      storage: new ScheduleStore(file, signing, { cipher }),
      now: () => now,
      requireOwner: true,
      receipt: (id) => journal.entries.get(id),
      deliver: (job, id) => deliverScheduled(journal, service, job, id)
    });
  }
  const input = {
    threadId: 'fixture',
    text: 'Synthetic caption',
    mode: 'queue',
    attachments: [image.id],
    timeZone: 'UTC',
    dueLocal: '2026-01-01T00:01'
  };
  const job = restart().create(input, undefined, owner);
  assert.ok(isProtected(await fs.readFile(file)));
  const upload = path.join(root, 'uploads', image.id);
  assert.ok(isProtected(await fs.readFile(upload)));
  now += 120000;
  const second = restart();
  await second.tick();
  assert.equal(second.get(job.id).status, 'delivered');
  await restart().tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'thread/queue/add');
  assert.equal(calls[0].params.clientUserMessageId, deliveryId(job.id));
  const [caption, photo] = calls[0].params.input;
  assert.equal(caption.text, input.text);
  assert.equal(photo.type, 'image');
  assert.equal(photo.url, 'data:image/png;base64,' + bytes.toString('base64'));
  const missing = restart().create({ ...input, timing: 'now' }, undefined, owner);
  await fs.unlink(upload);
  const last = restart();
  await last.tick();
  assert.equal(last.get(missing.id).status, 'failed');
  assert.equal(calls.length, 1);
});
