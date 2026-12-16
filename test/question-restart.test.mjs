import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { OwnerHub, RoutedRpc } from '../src/owner-hub.mjs';
import { RequestLifecycle } from '../src/request-lifecycle.mjs';
import { StorageCipher, isProtected, readProtectedFile } from '../src/protected-storage.mjs';
import { accountFixture } from './editor-account-fixture.mjs';

const original = {
  id: 0,
  method: 'item/commandExecution/requestApproval',
  params: { threadId: 'fixture-thread', command: 'SYNTHETIC_QUESTION_TEXT' }
};
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-question-'));
  const questionFile = path.join(root, 'question-owners.bin');
  const cipher = new StorageCipher(Buffer.alloc(32, 7));
  const answers = [];
  t.after(() => {
    fs.rmSync(questionFile, { force: true });
    fs.rmdirSync(root);
  });
  async function boot({ user = 'fixture-original', replay = true, question = original } = {}) {
    const server = http.createServer();
    const hub = new OwnerHub(server, 'fixture', { questionFile, cipher });
    const rpc = new RoutedRpc(Object.assign(new EventEmitter(), { epoch: 1, ready: true }), hub);
    const lifecycle = new RequestLifecycle({
      rpc,
      savedQuestions: new EventEmitter(),
      requestScope: 'fixture',
      read: async () => {},
      send: async () => assert.fail('unexpected queue')
    });
    rpc.on('request', (m) => lifecycle.receive(m));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/api/owner', {
      headers: { Authorization: 'Bearer fixture' }
    });
    t.after(() => {
      lifecycle.dispose();
      rpc.dispose();
      ws.close();
      hub.close();
      server.close();
    });
    accountFixture(ws, () => user);
    ws.on('answerFrame', (raw) => {
      answers.push(JSON.parse(raw));
      lifecycle.resolve(JSON.stringify(['owner', 'fixture-engine', question.id]));
    });
    await once(ws, 'open');
    const received = once(rpc, 'request');
    ws.send(
      JSON.stringify({
        type: 'hello',
        ownerId: 'fixture-engine',
        threads: ['fixture-thread'],
        requests: replay ? [question] : [],
        requestsComplete: true
      })
    );
    if (!replay) ws.send(JSON.stringify({ type: 'native', message: question }));
    await received;
    const [card] = lifecycle.approvals.values();
    await lifecycle.answerOwners.get(card);
    const answer = (assertDevice) =>
      lifecycle.answer(card.id, { decision: 'decline' }, assertDevice);
    answer.status = () => lifecycle.views('fixture-thread')[0]?.status;
    return answer;
  }
  return { boot, answers, questionFile, cipher };
}

test('restarting under another login cannot take over an outstanding editor response', async (t) => {
  const f = fixture(t);
  await f.boot({ replay: false });
  const changed = await f.boot({ user: 'fixture-other' });
  await assert.rejects(changed(), { code: 'account_changed' });
  assert.deepEqual(f.answers, []);
  const restored = await f.boot();
  await restored();
  assert.deepEqual(f.answers, [{ type: 'answer', id: 0, result: { decision: 'decline' } }]);
});

test('an attempted native response cannot be repeated after a web restart', async (t) => {
  const f = fixture(t);
  const first = await f.boot({ replay: false });
  await first();
  const next = await f.boot();
  assert.equal(next.status(), 'unknown');
  await assert.rejects(next(), { code: 'delivery_unknown' });
  assert.equal(f.answers.length, 1);
});

test('an unrecognized replay stays in the editor even when the account can be read', async (t) => {
  const f = fixture(t);
  const replay = await f.boot();
  assert.equal(replay.status(), 'unverified');
  await assert.rejects(replay(), { code: 'question_owner_unavailable' });
  assert.deepEqual(f.answers, []);
});

test('revocation before the write does not consume an otherwise valid question', async (t) => {
  const f = fixture(t);
  const answer = await f.boot({ replay: false });
  await assert.rejects(
    answer(() => {
      throw Error('revoked');
    }),
    /revoked/
  );
  assert.deepEqual(f.answers, []);
  await (
    await f.boot()
  )();
  assert.equal(f.answers.length, 1);
});

test('corrupt evidence before dispatch keeps the response in the editor', async (t) => {
  const f = fixture(t);
  const answer = await f.boot({ replay: false });
  const damaged = fs.readFileSync(f.questionFile);
  damaged[damaged.length - 1] ^= 1;
  fs.writeFileSync(f.questionFile, damaged);
  await assert.rejects(answer(), { code: 'question_owner_unavailable' });
  const replay = await f.boot();
  assert.equal(replay.status(), 'unverified');
  await assert.rejects(replay(), { code: 'question_owner_unavailable' });
  assert.deepEqual(fs.readFileSync(f.questionFile), damaged);
  assert.deepEqual(f.answers, []);
});

test('protected restart evidence excludes prompt text and cannot authorize changed content', async (t) => {
  const f = fixture(t);
  await f.boot({ replay: false });
  assert.ok(isProtected(fs.readFileSync(f.questionFile)));
  const bytes = readProtectedFile(f.questionFile, f.cipher).toString();
  for (const field of [
    'SYNTHETIC_QUESTION_TEXT',
    'fixture-thread',
    'fixture-original',
    'fixture-engine'
  ])
    assert.equal(bytes.includes(field), false);
  const changed = await f.boot({
    question: { ...original, params: { ...original.params, command: 'other' } }
  });
  await assert.rejects(changed(), { code: 'question_owner_unavailable' });
  assert.deepEqual(f.answers, []);
});
