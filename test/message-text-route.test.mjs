import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { BridgeService, messageTextRoute } from '../src/service.mjs';

function fixture(t, item = { id: 'item', type: 'agentMessage', text: 'answer' }) {
  const calls = [];
  const rpc = Object.assign(new EventEmitter(), {
    epoch: 1,
    async request(method, params) {
      calls.push({ method, params });
      assert.equal(params.threadId, 'chat');
      if (method === 'thread/read') {
        assert.equal(params.includeTurns, false);
        if (this.changeOwnerOnRead) this.epoch++;
        return { thread: { id: this.threadId ?? 'chat' } };
      }
      assert.equal(method, 'thread/items/list');
      assert.equal(params.turnId, 'turn');
      if (this.changeOwner) this.epoch++;
      return { data: [{ item, turnId: this.turnId ?? 'turn' }] };
    }
  });
  const service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => service.dispose());
  function route(id = 'item', query = '?turnId=turn', method = 'GET') {
    const url = new URL(
      '/api/threads/chat/messages/' + id + '/text' + query,
      'https://example.test'
    );
    return messageTextRoute(service, method, url);
  }
  return { calls, rpc, service, route };
}

test('message text GET returns the complete public message without attaching or clipping', async (t) => {
  const text = 'synthetic answer '.repeat(2000);
  const f = fixture(t, { id: 'item', type: 'agentMessage', text, privatePath: 'private' });
  assert.deepEqual(await f.route(), {
    threadId: 'chat',
    turnId: 'turn',
    itemId: 'item',
    nativeId: 'item',
    role: 'assistant',
    text,
    revision: crypto.createHash('sha256').update(text).digest('hex')
  });
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ['thread/read', 'thread/items/list']
  );
});

test('message text GET uses public user identity and omits attachments', async (t) => {
  const item = {
    id: 'native',
    clientId: 'client',
    type: 'userMessage',
    content: [
      { type: 'localImage', path: 'private' },
      { type: 'text', text: 'caption' }
    ]
  };
  const f = fixture(t, item);
  const id = f.service.publicItem('chat', item, 'turn').id;
  assert.notEqual(id, item.id);
  const result = await f.route(id);
  assert.equal(result.itemId, id);
  assert.equal(result.nativeId, item.id);
  assert.equal(result.text, 'caption');
  assert.equal(JSON.stringify(result).includes('private'), false);
});

test('message text requires one valid turn ID and only handles GET', async (t) => {
  const f = fixture(t);
  for (const query of ['', '?turnId=invalid%2Fid', '?turnId=turn&turnId=other'])
    await assert.rejects(async () => f.route('item', query), { status: 400 });
  assert.equal(f.route('item', '?turnId=turn', 'POST'), undefined);
  assert.equal(f.route('item%2Fother'), undefined);
  assert.equal(f.calls.length, 0);
});

test('message text refuses a mismatched chat, turn or replaced owner', async (t) => {
  const f = fixture(t);
  f.rpc.threadId = 'other';
  await assert.rejects(f.route(), { status: 404 });
  assert.equal(f.calls.length, 1);
  f.rpc.threadId = 'chat';
  f.rpc.changeOwnerOnRead = true;
  await assert.rejects(f.route(), { status: 409 });
  assert.equal(f.calls.length, 2);
  f.rpc.changeOwnerOnRead = false;
  f.rpc.turnId = 'other';
  await assert.rejects(f.route(), { status: 409 });
  f.rpc.turnId = 'turn';
  f.rpc.changeOwner = true;
  await assert.rejects(f.route(), { status: 409 });
});

test('message text excludes private items and applies the saved history redactor', async (t) => {
  const item = { id: 'item', type: 'agentMessage', text: 'sensitive', channel: 'analysis' };
  const f = fixture(t, item);
  await assert.rejects(f.route(), { status: 404 });
  item.channel = 'final';
  f.service.savedQuestions.redact = () => '[access code]';
  const result = await f.route();
  assert.equal(result.text, '[access code]');
  assert.equal(result.revision, crypto.createHash('sha256').update(result.text).digest('hex'));
});
