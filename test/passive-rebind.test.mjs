import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { ThreadStreams } from '../src/thread-streams.mjs';

async function until(test) {
  const end = Date.now() + 2500;
  while (!test()) {
    if (Date.now() > end) assert.fail('Expected a pushed state change');
    await delay(10);
  }
}

async function setup(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stream-rebind-'));
  const dir = path.join(root, 'transcripts'),
    file = path.join(dir, 'events.jsonl');
  await fs.mkdir(dir);
  await fs.writeFile(file, 'old');
  const events = [],
    reads = [];
  let revision = 0;
  async function snapshot() {
    return {
      thread: { id: 'saved', path: file },
      historyView: 'saved',
      controlled: false,
      items: [{ id: 'row', text: await fs.readFile(file, 'utf8') }]
    };
  }
  const streams = new ThreadStreams({
    interval: 5,
    reconcileMs: 40,
    revision: () => ++revision,
    includeActivity: false,
    read: async (id, { connect }) => {
      reads.push(connect ? 'connect' : 'read');
      return snapshot();
    },
    readSaved: async () => {
      reads.push('passive');
      return snapshot();
    },
    ...options
  });
  t.after(async () => {
    streams.stop();
    const resolved = await fs.realpath(root);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('stream-rebind-'));
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  });
  const off = streams.subscribe('saved', (event) => events.push(event));
  await until(() => events.length >= 2);
  return {
    dir,
    file,
    events,
    reads,
    streams,
    off,
    latest: () => events.at(-1)?.params.detail?.items[0].text
  };
}

test('replacing a saved directory rebinds the passive observer without reopening the thread', async (t) => {
  const f = await setup(t, { retryOnError: false });
  await fs.rename(f.dir, f.dir + '-old');
  await until(() => f.events.some((event) => event.method === 'bridge/streamError'));
  await fs.mkdir(f.dir);
  await fs.writeFile(f.file, 'restored');
  await until(() => f.latest() === 'restored');
  await fs.appendFile(f.file, ' again');
  await until(() => f.latest() === 'restored again');
  await until(() => {
    const watch = f.streams.watches.get('saved');
    return !watch.busy && !watch.timer && !watch.dirty;
  });
  assert.equal(f.reads.filter((r) => r === 'connect').length, 1);
  const count = f.reads.length;
  await delay(120);
  assert.equal(f.reads.length, count);
  f.off();
  assert.equal(f.streams.watches.size, 0);
});

test('lost watches report stale, rebind once and ignore late close events from retired handles', async (t) => {
  const handles = [];
  function watch(target, options, callback) {
    const handle = Object.assign(new EventEmitter(), {
      target,
      callback,
      closed: false,
      close() {
        this.closed = true;
      }
    });
    handles.push(handle);
    return handle;
  }
  const f = await setup(t, { watch });
  const first = handles.find((h) => h.target === f.dir);
  assert.ok(first, 'a testable filesystem watch must be registered');
  first.emit('error', Object.assign(Error('PRIVATE_PATH'), { code: 'EACCES' }));
  await until(() => f.events.some((e) => e.method === 'bridge/streamError'));
  await until(() => handles.some((h) => !h.closed && h.target === first.target && h !== first));
  const next = handles.find((h) => !h.closed && h.target === first.target && h !== first);
  first.emit('close');
  assert.equal(next.closed, false);
  await fs.writeFile(f.file, 'new');
  next.callback('change', path.basename(f.file));
  await until(() => f.latest() === 'new');
  assert.equal(f.reads.filter((r) => r === 'connect').length, 1);
  assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE_PATH/);
  f.off();
  assert.ok(handles.every((h) => h.closed));
});

test('permission loss retries watch registration without polling saved content', async (t) => {
  let allowed = false,
    attempts = 0;
  const handles = [];
  function watch(target) {
    if (path.basename(target) === 'transcripts') {
      attempts++;
      if (!allowed) throw Object.assign(Error('PRIVATE_DIRECTORY'), { code: 'EACCES' });
    }
    const handle = Object.assign(new EventEmitter(), {
      closed: false,
      close() {
        this.closed = true;
      }
    });
    handles.push(handle);
    return handle;
  }
  const f = await setup(t, { watch });
  await until(() => attempts >= 2);
  const count = f.reads.length;
  await until(() => attempts >= 4);
  assert.equal(f.reads.length, count);
  assert.ok(f.events.some((e) => e.method === 'bridge/streamError'));
  assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE_DIRECTORY/);
  await fs.writeFile(f.file, 'after permissions');
  allowed = true;
  await until(() => f.latest() === 'after permissions');
  f.off();
  assert.ok(handles.every((h) => h.closed));
});

test('closing the final viewer cancels a pending watch retry', async (t) => {
  let attempts = 0;
  const f = await setup(t, {
    watch() {
      attempts++;
      throw new Error('Unavailable');
    }
  });
  const watch = f.streams.watches.get('saved');
  assert.ok(watch.bindRetry);
  f.off();
  assert.equal(watch.bindRetry, null);
  const count = attempts;
  await delay(120);
  assert.equal(attempts, count);
});

test('a saved read failure never retries as a connection attempt', async (t) => {
  const f = await setup(t);
  await fs.unlink(f.file);
  f.streams.invalidate('saved', 0);
  await until(() => f.events.some((e) => e.method === 'bridge/streamError'));
  await fs.writeFile(f.file, 'returned');
  await until(() => f.latest() === 'returned');
  assert.equal(f.reads.filter((r) => r === 'connect').length, 1);
});
