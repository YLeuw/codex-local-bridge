import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { MessageScheduler } from '../src/scheduler.mjs';
import { ScheduleStore } from '../src/schedule-integrity.mjs';
import { Journal } from '../src/journal.mjs';

const input = { threadId: 'fixture', text: 'A', mode: 'queue', dueLocal: '2026-12-04T11:00', timeZone: 'UTC' };
const conflict = { status: 409, code: 'schedule_revision_conflict' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-revisions-'));
  t.after(() => {
    const target = fs.realpathSync(dir);
    assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(target), /^bridge-revisions-/);
    fs.rmSync(target, { recursive: true, force: true });
  });
  const open = () => new MessageScheduler({
    storage: new ScheduleStore(path.join(dir, 'schedules.json'), path.join(dir, 'key.pem')),
    now: () => Date.parse('2026-12-04T10:00:00Z')
  });
  return { open, journal: new Journal(path.join(dir, 'journal.jsonl')) };
}

test('web writes require the exact listed revision even after same-clock A-B-A edits', t => {
  const { open } = fixture(t);
  const scheduler = open();
  const { id } = scheduler.create(input);
  const change = (kind, expectedRevision, text) =>
    scheduler.applyWebChange(id, { ...input, text, expectedRevision }, { kind });
  const revision = () => scheduler.list('fixture')[0].revision;
  // Give both A snapshots an identical updatedAt as well as identical fields.
  scheduler.update(id, input);
  const first = revision();
  assert.equal(typeof first, 'string');
  change('update', first, 'B');
  const second = revision();
  change('update', second, 'A');
  const third = revision();
  assert.equal(new Set([first, second, third]).size, 3);
  assert.equal(open().list()[0].revision, third);
  const before = scheduler.storage.export();
  let events = 0;
  scheduler.on('changed', () => events++);
  for (const kind of ['update', 'cancel']) {
    for (const stale of [undefined, null, '', [third], first, second]) {
      assert.throws(() => change(kind, stale, 'C'), conflict);
    }
  }
  assert.equal(events, 0);
  assert.deepEqual(scheduler.storage.export(), before);
  assert.equal(scheduler.get(id).text, 'A');
  assert.equal(change('cancel', third).status, 'cancelled');
  assert.throws(() => change('cancel', third), conflict);
});

test('legacy schedules have stable revisions without a read migration and local edits invalidate them', t => {
  const { open } = fixture(t);
  const scheduler = open();
  const { revision, ...legacy } = scheduler.create(input);
  scheduler.storage.write({ jobs: [legacy] });
  const before = scheduler.storage.export();
  const reopened = open();
  const [listed] = reopened.list();
  assert.ok(listed.revision);
  assert.equal(open().list()[0].revision, listed.revision);
  assert.deepEqual(reopened.storage.export(), before);
  reopened.update(legacy.id, input);
  assert.throws(() => reopened.applyWebChange(legacy.id, { expectedRevision: listed.revision }, { kind: 'cancel' }), conflict);
  assert.equal(reopened.cancel(legacy.id).status, 'cancelled');
});

test('concurrent web writes check the listed revision after the journal append', async t => {
  const { open, journal } = fixture(t);
  const scheduler = open();
  const { id } = scheduler.create(input);
  const expectedRevision = scheduler.list()[0].revision;
  const submit = kind => {
    const body = { ...input, text: 'B', expectedRevision };
    return journal.run('revision_fixture_' + kind, 'schedule:' + kind + ':' + id, body, () => {
      const job = scheduler.applyWebChange(id, body, { kind });
      return { scheduleId: job.id, status: job.status };
    });
  };
  const results = await Promise.allSettled([submit('update'), submit('cancel')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const error = results.find(result => result.status === 'rejected').reason;
  assert.equal(error.status, conflict.status);
  assert.equal(error.code, conflict.code);
  assert.equal(scheduler.storage.export().head.sequence, 2);
});

test('completed schedule writes replay their receipt without checking the superseded revision', async t => {
  const { open, journal } = fixture(t);
  const scheduler = open();
  const { id } = scheduler.create(input);
  const body = { ...input, text: 'B', expectedRevision: scheduler.list()[0].revision };
  const submit = () => journal.run('revision_fixture_01', 'schedule:update:' + id, body, () => {
    const job = scheduler.applyWebChange(id, body, { kind: 'update' });
    return { scheduleId: job.id, status: job.status };
  });
  const result = await submit();
  const head = scheduler.storage.export().head;
  assert.deepEqual(await submit(), result);
  assert.deepEqual(scheduler.storage.export().head, head);
});
