import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RequestLifecycle } from '../src/request-lifecycle.mjs';

const params = () => ({
  threadId: 'fixture-thread', turnId: 'fixture-turn', serverName: 'fixture_browser',
  environmentId: null, mode: 'form',
  _meta: {
    codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'],
    tool_name: 'navigate_page', tool_annotations: { readOnlyHint: false },
    tool_description: 'Navigate the synthetic fixture.',
    tool_params: { pageId: 7, type: 'url', url: 'https://example.test/fixture', timeout: 30000 },
    tool_params_display: [{ name: 'url', value: 'misleading display value', display_name: 'url' }]
  },
  message: 'Allow fixture_browser to run navigate_page?',
  requestedSchema: { type: 'object', properties: {} }
});

function fixture(value = params(), rpcId = JSON.stringify(['owner', 'fixture-owner', 0])) {
  const rpc = { epoch: 1, sent: [], async respond(id, result) { this.sent.push({ id, result }); } };
  const life = new RequestLifecycle({ rpc, savedQuestions: new EventEmitter(), requestScope: 'fixture-engine',
    read: async () => { throw Error('Must not acquire another chat'); },
    send: async () => { throw Error('Must not send a prompt'); } });
  const message = { id: rpcId, method: 'mcpServer/elicitation/request', params: value };
  life.receive(message);
  const request = life.views(value.threadId)[0];
  return { rpc, life, message, request };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const decision of ['accept', 'decline']) {
  test(`explicit MCP ${decision} responds once to the original owner and waits for native confirmation`, async t => {
    const { rpc, life, message, request } = fixture();
    t.after(() => life.dispose());
    life.receive(structuredClone(message));
    assert.equal(life.views('fixture-thread')[0].id, request.id);
    assert.equal(rpc.sent.length, 0, 'Receiving or replaying a request never answers it');
    const outcome = life.answer(request.id, { threadId: 'fixture-thread', requestId: 'fixture-receipt', decision })
      .then(result => ({ result }), error => ({ error }));
    await tick();
    assert.deepEqual(rpc.sent, [{ id: message.id, result: decision === 'accept'
      ? { action: 'accept', content: null } : { action: 'decline', content: null } }]);
    assert.equal(life.views('fixture-thread')[0].status, 'sending');
    await assert.rejects(life.answer(request.id, { decision }), error => error.code === 'delivery_unknown');
    life.resolve(message.id);
    assert.deepEqual(await outcome, { result: { status: 'answered' } });
    assert.equal(life.views('fixture-thread').length, 0);
    assert.equal(rpc.sent.length, 1);
  });
}

test('MCP tool answers cannot add persistence, form content, permissions, or a foreign chat', async t => {
  const { rpc, life, request } = fixture(); t.after(() => life.dispose());
  for (const body of [
    { decision: 'acceptForSession' }, { decision: 'cancel' }, { decision: 'accept', scope: 'session' },
    { decision: 'accept', _meta: { persist: 'always' } }, { decision: 'accept', content: { arbitrary: true } },
    { decision: 'accept', permissions: {} }, { decision: 'accept', answers: {} },
    { decision: 'accept', threadId: 'foreign-thread' }
  ]) await assert.rejects(life.answer(request.id, body));
  assert.equal(rpc.sent.length, 0); assert.equal(life.views('fixture-thread')[0].status, 'pending');
});

test('generic, nonempty, malformed, or unrecognized MCP elicitation remains unsupported', async () => {
  const variants = [
    p => { delete p._meta; }, p => { p._meta.codex_approval_kind = 'future'; },
    p => { p.mode = 'url'; }, p => { p.requestedSchema.properties = { secret: { type: 'string' } }; },
    p => { p.requestedSchema.required = ['secret']; }, p => { p.requestedSchema = []; },
    p => { p._meta.tool_name = ''; }, p => { p._meta.tool_params = null; },
    p => { p.serverName = ''; }
  ];
  for (const change of variants) {
    const value = params(); change(value); const { rpc, life, request } = fixture(value);
    try { await assert.rejects(life.answer(request.id, { decision: 'accept' }));
      await assert.rejects(life.answer(request.id, { decision: 'decline' }));
      assert.equal(rpc.sent.length, 0); assert.equal(life.views('fixture-thread')[0].status, 'pending');
    } finally { life.dispose(); }
  }
});

test('unverified or resolved MCP callback cannot be answered through a stale card', async t => {
  const { rpc, life, message, request } = fixture(); t.after(() => life.dispose());
  life.snapshot({ ownerId: 'fixture-owner', threadIds: ['fixture-thread'], requestIds: [], complete: false });
  await assert.rejects(life.answer(request.id, { decision: 'accept' }));
  assert.equal(life.views('fixture-thread')[0].status, 'unverified');
  life.receive(structuredClone(message));
  assert.equal(life.views('fixture-thread')[0].status, 'pending');
  life.snapshot({ ownerId: 'other-owner', threadIds: ['fixture-thread'], requestIds: [], complete: true });
  assert.equal(life.views('fixture-thread')[0].id, request.id);
  life.resolve(message.id);
  await assert.rejects(life.answer(request.id, { decision: 'accept' }), error => error.code === 'request_resolved');
  assert.equal(rpc.sent.length, 0);
});

test('uncertain MCP delivery stays uncertain and does not retry the original native response', async t => {
  const { rpc, life, request } = fixture(); t.after(() => life.dispose());
  rpc.respond = async (id, result) => { rpc.sent.push({ id, result }); throw Error('fixture write uncertain'); };
  const outcome = life.answer(request.id, { decision: 'accept' }).catch(error => error);
  await tick();
  assert.match((await outcome).message, /fixture write uncertain/);
  assert.equal(life.views('fixture-thread')[0].status, 'unknown');
  await assert.rejects(life.answer(request.id, { decision: 'accept' }), error => error.code === 'delivery_unknown');
  assert.equal(rpc.sent.length, 1);
});
