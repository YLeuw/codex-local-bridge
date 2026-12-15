import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { FormAttempts } from '../public/form-attempts.js';

test('a late successful create is reconciled on the next visible submit instead of making a second chat', async () => {
  const receipts = new Map();
  const forms = new FormAttempts(async (_, body) => {
    if (!receipts.has(body.requestId)) receipts.set(body.requestId, 'chat-' + receipts.size);
    return receipts.get(body.requestId);
  }, randomUUID);
  const fields = { text: 'Create a chat' };
  await forms.submit('/api/threads', fields, { current: () => false });
  assert.equal(await forms.submit('/api/threads', fields), 'chat-0');
  assert.equal(receipts.size, 1);
  assert.equal(forms.size, 0);
});

test('a later confirmed Pause supersedes a lost Resume receipt for that goal only', async () => {
  const receipts = new Map();
  let state = 'paused';
  const forms = new FormAttempts(async (url, body) => {
    if (receipts.has(body.requestId)) return receipts.get(body.requestId);
    state = url.endsWith('/resume-goal') ? 'active' : 'paused';
    receipts.set(body.requestId, state);
    if (receipts.size <= 2) throw Error('reply lost');
    return state;
  }, randomUUID);
  const resume = (thread) =>
    forms.submit('/api/threads/' + thread + '/resume-goal', {}, { entity: 'goal:' + thread });
  await assert.rejects(resume('a'), /reply lost/);
  await assert.rejects(resume('b'), /reply lost/);
  await forms.submit('/api/threads/a/goal', { action: 'pause' }, { entity: 'goal:a' });
  await resume('a');
  assert.equal(state, 'active');
  assert.equal(receipts.size, 4);
  await resume('b');
  assert.equal(receipts.size, 4);
});

test('pending and unconfirmed submissions block automatic build replacement until reconciliation', async () => {
  let calls = 0;
  const forms = new FormAttempts(async () => {
    if (!calls++) throw Error('lost');
  }, randomUUID);
  const pending = forms.submit('/api/schedules', { text: 'Reminder' });
  assert.equal(forms.size, 1);
  await assert.rejects(pending, /lost/);
  assert.equal(forms.size, 1);
  await forms.submit('/api/schedules', { text: 'Reminder' });
  assert.equal(forms.size, 0);
});

test('a late reply after sign-out cannot retire the next session’s identical request', async () => {
  const calls = [];
  const forms = new FormAttempts(
    (url, body) => new Promise((resolve, reject) => calls.push({ body, resolve, reject })),
    randomUUID
  );
  const first = forms.submit('/api/threads', { text: 'Example' });
  await Promise.resolve();
  forms.clear();
  const next = forms.submit('/api/threads', { text: 'Example' });
  await Promise.resolve();
  assert.notEqual(calls[0].body.requestId, calls[1].body.requestId);
  calls[0].resolve({ threadId: 'old' });
  await assert.rejects(first, /session changed/i);
  calls[1].reject(Error('lost'));
  await assert.rejects(next, /lost/);
  const retry = forms.submit('/api/threads', { text: 'Example' });
  await Promise.resolve();
  assert.deepEqual(calls[2].body, calls[1].body);
  calls[2].resolve({ threadId: 'current' });
  assert.equal((await retry).threadId, 'current');
});

for (const [url, operation, input] of [
  ['/api/threads', 'create', { text: 'Start a synthetic chat', workspace: 'fixture' }],
  [
    '/api/schedules',
    'schedule:create',
    { threadId: 'fixture', text: 'Follow up', timing: 'now', dueLocal: '2031-04-04T10:00' }
  ],
  [
    '/api/threads/fixture/goal',
    'goal:fixture',
    { action: 'edit', objective: 'Review', tokenBudget: 500 }
  ]
]) {
  test(
    operation + ' reconciles a lost reply across journal restart without repeating the effect',
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'form-receipt-'));
      t.after(() => {
        const actual = fs.realpathSync(root);
        assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
        assert.ok(path.basename(actual).startsWith('form-receipt-'));
        fs.rmSync(actual, { recursive: true });
      });
      const cipher = new StorageCipher(randomBytes(32));
      const reopen = () => new Journal(path.join(root, 'test.cbe'), { cipher, autoCompact: false });
      let journal = reopen(),
        effects = 0;
      const receipts = [];
      const forms = new FormAttempts(async (target, body) => {
        assert.equal(target, url);
        receipts.push(body);
        const result = await journal.run(body.requestId, operation, body, () => ({
          number: ++effects
        }));
        if (receipts.length === 1) throw Object.assign(Error('lost reply'), { network: true });
        return result;
      }, randomUUID);
      await assert.rejects(forms.submit(url, input), /lost reply/);
      journal = reopen();
      const same = input.timing === 'now' ? { ...input, dueLocal: '2031-04-04T10:01' } : input;
      assert.deepEqual(await forms.submit(url, same), { number: 1 });
      assert.deepEqual(receipts[0], receipts[1]);
      assert.deepEqual(await forms.submit(url, same), { number: 2 });
      assert.notEqual(receipts[2].requestId, receipts[0].requestId);
    }
  );
}

test('duplicate taps join one in-flight request while changed intent and unrelated endpoints stay independent', async () => {
  const calls = [];
  const forms = new FormAttempts(
    (url, body) => new Promise((resolve) => calls.push({ url, body, resolve })),
    randomUUID
  );
  const input = { action: 'edit', objective: 'A' };
  const first = forms.submit('/a', input);
  const same = forms.submit('/a', { ...input });
  input.objective = 'B';
  const changed = forms.submit('/a', input);
  const other = forms.submit('/b', input);
  await Promise.resolve();
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map((c) => c.body.requestId)).size, 3);
  assert.equal(calls[0].body.objective, 'A');
  calls.forEach((c, i) => c.resolve(i));
  assert.deepEqual(await Promise.all([first, same, changed, other]), [0, 0, 1, 2]);
});
