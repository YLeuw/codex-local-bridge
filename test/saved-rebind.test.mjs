import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RolloutActivity } from '../src/thread-streams.mjs';
import { SavedQuestions } from '../src/saved-questions.mjs';

const event = (payload) => JSON.stringify({ type: 'event_msg', payload }) + '\n';
const message = (message) => event({ type: 'user_message', message });
const start = (turn_id) => event({ type: 'task_started', turn_id });

test(
  'Windows short aliases for the same directory retain saved access',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    await fs.writeFile(f.file, message('alias'));
    const short = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:FIXTURE_DIR).ShortPath'
      ],
      { windowsHide: true, env: { ...process.env, FIXTURE_DIR: f.dir }, encoding: 'utf8' }
    ).trim();
    assert.ok(path.isAbsolute(short));
    const reader = new SavedQuestions();
    await reader.read(
      { id: 'thread', path: path.join(short, 'rollout.jsonl') },
      { timeline: true }
    );
    assert.equal(reader.files.get('thread').timeline.page().items[0].item.content[0].text, 'alias');
  }
);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'saved-rebind-'));
  t.after(async () => {
    const dir = await fs.realpath(root);
    assert.equal(path.dirname(dir), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('saved-rebind-'));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const dir = path.join(root, 'current');
  await fs.mkdir(dir);
  const file = path.join(dir, 'rollout.jsonl');
  const reader = new SavedQuestions(),
    activity = new RolloutActivity();
  return {
    root,
    dir,
    file,
    reader,
    async scan() {
      await reader.read({ id: 'thread', path: file }, { timeline: true });
      return reader.files
        .get('thread')
        .timeline.page()
        .items.map((r) => r.item.content[0].text);
    },
    async status() {
      return activity.read(file, await fs.stat(file));
    }
  };
}

test('split UTF-8 bytes survive multiple notifications without publishing incomplete JSON', async (t) => {
  const f = await fixture(t);
  const bytes = Buffer.from(start('turn-🌍') + message('hé🌍'));
  const pivot = bytes.indexOf('🌍') + 1;
  await fs.writeFile(f.file, bytes.subarray(0, pivot));
  assert.equal((await f.status()).activeTurn, undefined);
  assert.deepEqual(await f.scan(), []);
  await fs.appendFile(f.file, bytes.subarray(pivot, bytes.lastIndexOf('🌍') + 2));
  assert.equal((await f.status()).activeTurn.id, 'turn-🌍');
  assert.deepEqual(await f.scan(), []);
  await fs.appendFile(f.file, bytes.subarray(bytes.lastIndexOf('🌍') + 2));
  assert.deepEqual(await f.scan(), ['hé🌍']);
});

for (const mode of ['replace', 'regrow', 'truncate']) {
  test(
    mode + ' discards stale activity, unfinished bytes and previous projected rows',
    async (t) => {
      const f = await fixture(t);
      await fs.writeFile(f.file, start('old') + message('before') + '{"type":');
      assert.deepEqual(await f.scan(), ['before']);
      const previous = f.reader.files.get('thread').timeline.page();
      assert.equal((await f.status()).activeTurn.id, 'old');
      const text = mode === 'truncate' ? 'new' : 'replacement'.repeat(40);
      if (mode === 'replace') {
        const other = path.join(f.dir, 'next.jsonl');
        await fs.writeFile(other, message(text));
        await fs.rename(other, f.file);
      } else await fs.writeFile(f.file, message(text));
      assert.deepEqual(await f.scan(), [text]);
      const current = f.reader.files.get('thread').timeline.since(previous);
      assert.equal(current.partialItems, false);
      assert.notEqual(current.savedGeneration, previous.savedGeneration);
      assert.equal(current.items[0].item.content[0].text, text);
      assert.equal((await f.status()).activeTurn, undefined);
      await fs.appendFile(f.file, message('after'));
      assert.deepEqual(await f.scan(), ['after', text]);
      const delta = f.reader.files.get('thread').timeline.since(current);
      assert.equal(delta.partialItems, true);
      assert.equal(delta.items.length, 1);
    }
  );
}

test('redirecting the watched directory cannot publish another transcript or its status', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(f.file, message('public'));
  await f.scan();
  await f.status();
  const other = path.join(f.root, 'unrelated');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'rollout.jsonl'), start('foreign') + message('foreign'));
  await fs.rename(f.dir, path.join(f.root, 'previous'));
  await fs.symlink(other, f.dir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.scan(), /transcript/i);
  await assert.rejects(f.status(), /transcript/i);
  assert.doesNotMatch(JSON.stringify(f.reader.files.get('thread').timeline.page()), /foreign/);
});
