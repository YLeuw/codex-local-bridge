import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readMessageText } from '../src/message-text.mjs';

const threadId = 'synthetic_thread',
  turnId = 'synthetic_turn',
  itemId = 'synthetic_item';
const row = (item) => ({
  turnId,
  item: { id: itemId, type: 'agentMessage', text: 'full answer', ...item }
});
function reader(pages) {
  const calls = [];
  const rpc = {
    epoch: 1,
    async request(method, params) {
      calls.push({ method, params });
      return pages.shift();
    }
  };
  return {
    rpc,
    calls,
    read: (extra) => readMessageText({ rpc, threadId, turnId, itemId, ...extra })
  };
}
test('full copy reads authoritative unclipped message, returns only text and identity metadata', async () => {
  const text = 'long synthetic answer '.repeat(2000),
    f = reader([{ data: [row({ text, privatePath: '/not-public', toolOutput: 'private' })] }]);
  const r = await f.read();
  assert.equal(r.text, text);
  assert.equal(r.revision, crypto.createHash('sha256').update(text).digest('hex'));
  assert.deepEqual(
    Object.keys(r).sort(),
    ['threadId', 'turnId', 'itemId', 'nativeId', 'role', 'text', 'revision'].sort()
  );
  assert.equal(f.calls[0].method, 'thread/items/list');
  assert.equal(f.calls[0].params.turnId, turnId);
});
test('trusted alias projection resolves identity but cannot replace native text with clipped UI text', async () => {
  const f = reader([{ data: [row({ id: 'native_item', text: 'original full text' })] }]);
  const r = await f.read({ resolveItem: (item) => ({ ...item, id: itemId, text: 'clipped' }) });
  assert.equal(r.text, 'original full text');
  assert.equal(r.nativeId, 'native_item');
});
test('user copy joins public text parts without exposing attachments or native paths', async () => {
  const f = reader([
    {
      data: [
        row({
          type: 'userMessage',
          content: [
            { type: 'text', text: 'first' },
            { type: 'localImage', path: '/private/image' },
            { type: 'text', text: 'second' }
          ]
        })
      ]
    }
  ]);
  const r = await f.read();
  assert.equal(r.text, 'first\nsecond');
  assert.equal(r.role, 'user');
  assert.equal('path' in r, false);
});
test('turn-filtered pagination locates a later message and rejects ambiguous aliases', async () => {
  const f = reader([{ data: [row({ id: 'other' })], nextCursor: 'page2' }, { data: [row({})] }]);
  assert.equal((await f.read()).text, 'full answer');
  assert.equal(f.calls[1].params.cursor, 'page2');
  assert.ok(f.calls.every((c) => c.params.turnId === turnId));
  const duplicate = reader([{ data: [row({ id: 'one' }), row({ id: 'two' })] }]);
  await assert.rejects(duplicate.read({ resolveItem: (i) => ({ ...i, id: itemId }) }), /ambiguous/);
});
for (const item of [
  { channel: 'analysis' },
  { phase: 'analysis' },
  { hidden: true },
  { internal: true },
  { visibility: 'private' },
  { type: 'commandExecution', aggregatedOutput: 'secret' },
  {
    type: 'userMessage',
    content: [{ type: 'text', text: '<environment_context>private</environment_context>' }]
  },
  { type: 'userMessage', source: 'harness', content: [{ type: 'text', text: 'private' }] },
  {
    type: 'userMessage',
    content: [{ type: 'text', text: 'private' }],
    internal_chat_message_metadata_passthrough: {
      content_item_metadata: [{ provenance: { type: 'harness' } }]
    }
  }
])
  test('nonpublic message source is refused ' + JSON.stringify(Object.keys(item)), async () => {
    await assert.rejects(reader([{ data: [row(item)] }]).read(), /Public message not found/);
  });
test('unavailable, foreign-turn and malformed histories never substitute another message', async () => {
  for (const result of [
    { data: [] },
    { data: [{ ...row({}), turnId: 'foreign' }] },
    { data: null }
  ])
    await assert.rejects(reader([result]).read());
});
test('owner changes during a read invalidate the result', async () => {
  const rpc = {
    epoch: 1,
    async request() {
      this.epoch++;
      return { data: [row({})] };
    }
  };
  await assert.rejects(readMessageText({ rpc, threadId, turnId, itemId }), /owner changed/);
});
test('one MiB UTF-8 limit and request/cursor budgets fail closed', async () => {
  await assert.rejects(
    reader([{ data: [row({ text: 'é'.repeat(524289) })] }]).read(),
    /full-text limit/
  );
  const cyclic = reader([
    { data: [], nextCursor: 'same' },
    { data: [], nextCursor: 'same' }
  ]);
  await assert.rejects(cyclic.read(), /cursor did not advance/);
  let calls = 0;
  const rpc = {
    async request() {
      calls++;
      return { data: [], nextCursor: 'page' + calls };
    }
  };
  await assert.rejects(readMessageText({ rpc, threadId, turnId, itemId }), /inspection limit/);
  assert.equal(calls, 64);
});
test('unsupported item endpoint falls back to full native turns under the same request budget', async () => {
  const calls = [];
  const rpc = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'thread/items/list')
        throw Object.assign(Error('thread/items/list not supported'), { code: -32601 });
      return { data: [{ id: turnId, itemsView: 'full', items: [row({}).item] }] };
    }
  };
  assert.equal((await readMessageText({ rpc, threadId, turnId, itemId })).text, 'full answer');
  assert.equal(calls[1].params.itemsView, 'full');
});
test('browser paths and malformed identifiers are rejected before native calls', async () => {
  for (const extra of [
    { itemId: '../../file' },
    { turnId: '/private' },
    { threadId: 42 },
    { resolveItem: { id: itemId } }
  ]) {
    const f = reader([]);
    await assert.rejects(f.read(extra));
    assert.equal(f.calls.length, 0);
  }
});
