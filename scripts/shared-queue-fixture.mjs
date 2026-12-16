// The disposable server is held in an active turn throughout this test.
// Notifications are invalidations. Only a fresh list establishes membership.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function requireResult(condition, reason) {
  if (!condition) throw Error(reason);
}

async function list(client, threadId) {
  const rows = [];
  let cursor;
  do {
    const page = await client.rpc('thread/queue/list', { threadId, limit: 1, cursor });
    requireResult(page.data.length <= 1 && rows.length < 8, 'queue pagination bound');
    rows.push(...page.data);
    cursor = page.nextCursor;
    requireResult(!cursor || page.data.length === 1, 'empty cursor page');
  } while (cursor);
  requireResult(new Set(rows.map((row) => row.id)).size === rows.length, 'duplicate page identity');
  return rows;
}

const text = (value) => ({ type: 'text', text: value, text_elements: [] });
function changed(client, threadId) {
  return client.take(
    (frame) => frame.method === 'thread/queue/changed' && frame.params.threadId === threadId,
    'queue notification'
  );
}
async function add(client, threadId, input) {
  const clientUserMessageId = crypto.randomUUID();
  const { queuedSubmission: row } = await client.rpc('thread/queue/add', {
    threadId,
    clientUserMessageId,
    input,
    responsesapiClientMetadata: { fixture: 'retained' }
  });
  requireResult(
    row.clientUserMessageId === clientUserMessageId &&
      typeof row.id === 'string' &&
      row.id.length > 0,
    'missing queue identities'
  );
  return row;
}
function matches(row, original) {
  return row?.id === original.id && row.clientUserMessageId === original.clientUserMessageId;
}

export async function activeQueue({ a, b, threadId, turnId, cwd, report, join }) {
  const image = path.join(cwd, 'sample.png');
  await fs.writeFile(
    image,
    Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082',
      'hex'
    )
  );
  const rich = (caption) => [text(caption), { type: 'localImage', path: image }];
  const first = await add(a, threadId, rich('First'));
  const expected = 'data:image/png;base64,' + (await fs.readFile(image)).toString('base64');
  // Drain both sides so A's next event cannot be its own earlier add.
  await Promise.all([changed(a, threadId), changed(b, threadId)]);
  const initial = await list(b, threadId);
  requireResult(initial.length === 1 && matches(initial[0], first), 'first cross-client listing');
  const second = await add(b, threadId, [text('Second'), { type: 'image', url: expected }]);
  await changed(a, threadId);
  const before = await list(a, threadId);
  requireResult(
    before.length === 2 && matches(before[0], first) && matches(before[1], second),
    'second cross-client listing'
  );
  report('both clients observed stable caller and queue IDs across pages');
  const updated = await b.rpc('thread/queue/update', {
    threadId,
    queuedSubmissionId: first.id,
    input: before[0].input.map((part) =>
      part.type === 'text' ? { ...part, text: 'Edited' } : part
    )
  });
  requireResult(matches(updated.queuedSubmission, first), 'update changed identity');
  await a.rpc('thread/queue/reorder', { threadId, queuedSubmissionIds: [second.id, first.id] });
  const after = await list(b, threadId);
  requireResult(
    after.length === 2 && matches(after[0], second) && matches(after[1], first),
    'priority order'
  );
  for (const [label, row] of [
    ['add', first],
    ['list', initial[0]],
    ['update', updated.queuedSubmission],
    ['reorder', after[1]]
  ]) {
    const picture = row.input.find((p) => p.type === 'image');
    requireResult(picture, label + ' missing image');
    requireResult(typeof picture.url === 'string', label + ' missing image URL');
    requireResult(picture.url === expected, label + ' changed PNG bytes');
  }
  requireResult(
    after[1].input.length === 2 &&
      after[1].input.some((p) => p.type === 'text' && p.text === 'Edited'),
    'lost edited caption'
  );
  requireResult(
    after[0].input.some((p) => p.type === 'image' && p.url === expected),
    'lost inline image'
  );
  requireResult(after[1].responsesapiClientMetadata?.fixture === 'retained', 'lost queue metadata');
  report('edit and reorder preserved both PNG payloads and metadata');
  const removed = await b.rpc('thread/queue/delete', { threadId, queuedSubmissionId: second.id });
  requireResult(removed.deleted && (await list(a, threadId)).length === 1, 'delete not reflected');

  // Never consume the RPC reply. A separate observer must establish the outcome
  // from the original client identity without another add.
  const sender = await join('lost_ack');
  const clientUserMessageId = crypto.randomUUID();
  sender.send({
    id: 9001,
    method: 'thread/queue/add',
    params: {
      threadId,
      clientUserMessageId,
      input: [text('Unacknowledged')]
    }
  });
  await changed(sender, threadId);
  sender.ws.close();
  const fresh = await join('reconcile');
  const recovered = await list(fresh, threadId);
  const found = recovered.filter((row) => row.clientUserMessageId === clientUserMessageId);
  requireResult(
    recovered.length === 2 && matches(recovered[0], first) && found.length === 1,
    'uncertain add did not reconcile'
  );
  const current = await a.rpc('thread/read', { threadId, includeTurns: true });
  requireResult(
    current.thread.turns.some((t) => t.id === turnId && t.status === 'inProgress'),
    'active turn changed'
  );
  for (const row of recovered) {
    const reply = await fresh.rpc('thread/queue/delete', { threadId, queuedSubmissionId: row.id });
    requireResult(reply.deleted, 'cleanup deletion failed');
  }
  requireResult((await list(a, threadId)).length === 0, 'queue did not drain');
  fresh.ws.close();
  report(
    'an ignored acknowledgment reconciled once after reconnect without disturbing active work'
  );
  // The Bridge recovery reader requests 50 at a time. Put the only tracked
  // submission just past that boundary and verify it through another client.
  const expectedRows = [];
  for (let i = 0; i < 51; i++) expectedRows.push(await add(a, threadId, [text('Capacity ' + i)]));
  const head = await b.rpc('thread/queue/list', { threadId, limit: 50 });
  requireResult(head.data.length === 50 && Boolean(head.nextCursor), 'missing queue continuation');
  const tail = await b.rpc('thread/queue/list', { threadId, limit: 50, cursor: head.nextCursor });
  requireResult(
    tail.data.length === 1 &&
      !tail.nextCursor &&
      [...head.data, ...tail.data].every((row, i) => matches(row, expectedRows[i])),
    'wrong queue continuation'
  );
  for (const row of expectedRows) {
    const result = await b.rpc('thread/queue/delete', { threadId, queuedSubmissionId: row.id });
    requireResult(result.deleted, 'capacity row removal failed');
  }
  requireResult((await list(a, threadId)).length === 0, 'capacity queue did not drain');
  report('51 active-turn submissions retained order across the 50-row recovery boundary');
}

export async function idleQueue({ a, b, threadId, report }) {
  const row = await add(a, threadId, [text('Consume exactly once')]);
  const { turn } = await b.rpc('thread/queue/start', { threadId, queuedSubmissionId: row.id });
  const done = await a.take(
    (f) => f.method === 'turn/completed' && f.params.turn.id === turn.id,
    'queued completion'
  );
  requireResult(done.params.turn.status === 'completed', 'queue start failed');
  const history = await b.rpc('thread/read', { threadId, includeTurns: true });
  const matching = history.thread.turns.filter((t) =>
    t.items.some(
      (i) => i.type === 'userMessage' && i.content.some((x) => x.text === 'Consume exactly once')
    )
  );
  requireResult(
    matching.length === 1 && matching[0].id === turn.id && (await list(a, threadId)).length === 0,
    'head not consumed exactly once'
  );
  report('explicit idle start consumed one queue head and produced one confirmed history turn');
}
