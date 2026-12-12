import test from 'node:test';
import assert from 'node:assert/strict';
import { StopAttempts } from '../public/stop-attempts.js';
const setup = () => {
  let id = 0;
  return new StopAttempts(() => 'synthetic_stop_' + String(++id).padStart(16, '0'));
};
const saved = (attempt, state = 'uncertain') => ({
  threadId: attempt.threadId,
  body: structuredClone(attempt.body),
  receipt: { state }
});
test('same-target unknown begin retains exact original body and pending duplicate is ignored', () => {
  const model = setup(),
    a = model.begin('A', 'old');
  assert.equal(model.begin('A', 'old'), null);
  assert.strictEqual(model.pendingFor('A', 'old'), a);
  model.failure(a);
  assert.strictEqual(model.begin('A', 'old'), a);
  assert.equal(a.status, 'pending');
  assert.ok(Object.isFrozen(a.body));
  assert.throws(() => (a.body.turnId = 'new'));
  assert.throws(() => (a.threadId = 'B'));
  assert.deepEqual(a.body, { requestId: 'synthetic_stop_0000000000000001', turnId: 'old' });
});
test('another target chat or paused-goal null identity is independent and never retargets original', () => {
  const model = setup(),
    a = model.begin('A', 'old'),
    b = model.begin('B', 'old'),
    c = model.begin('A', 'new'),
    goal = model.begin('A', null);
  assert.notEqual(a.body.requestId, b.body.requestId);
  assert.notEqual(a.body.requestId, c.body.requestId);
  assert.notEqual(c.body.requestId, goal.body.requestId);
  model.failure(a);
  assert.strictEqual(model.find('A', 'old'), a);
  assert.strictEqual(model.find('A', null), goal);
  assert.equal(model.pendingFor('A', 'old'), undefined);
  assert.equal(model.forThread('A').length, 3);
  assert.ok(Object.isFrozen(model.forThread('A')));
});
test('exact explicit retry ignores unknown IDs and pending duplicates', () => {
  const model = setup(),
    a = model.begin('A', 'old');
  assert.equal(model.retry(a.body.requestId), null);
  assert.equal(model.retry('missing'), null);
  model.failure(a);
  assert.strictEqual(model.retry(a.body.requestId), a);
  assert.equal(model.retry(a.body.requestId), null);
});
test('confirmed original permits genuinely new Stop while late recovery cannot resurrect it', () => {
  const model = setup(),
    a = model.begin('A', 'old'),
    stale = saved(a);
  model.success(a);
  model.recover('A', [stale]);
  assert.deepEqual(model.forThread('A'), []);
  const next = model.begin('A', 'old');
  assert.notEqual(next.body.requestId, a.body.requestId);
  model.failure(a);
  assert.equal(next.status, 'pending');
  assert.strictEqual(model.pendingFor('A', 'old'), next);
});
test('recovery imports original pending and uncertain Stop metadata without executing or changing target', () => {
  const model = setup();
  for (const [index, state] of ['pending', 'uncertain'].entries())
    model.recover('A', [
      {
        threadId: 'A',
        body: {
          requestId: 'saved_original_' + index.toString().padStart(16, '0'),
          turnId: index === 0 ? 'old' : null
        },
        receipt: { state }
      }
    ]);
  assert.equal(model.forThread('A').length, 2);
  for (const a of model.forThread('A')) assert.equal(a.status, 'unknown');
  assert.equal(model.pendingFor('A', 'old'), undefined);
  const a = model.find('A', 'old');
  assert.strictEqual(model.retry(a.body.requestId), a);
});
test('complete recovery retires unknown but cannot overwrite own pending response', () => {
  const model = setup(),
    a = model.begin('A', 'old');
  model.recover('A', [saved(a, 'complete')]);
  assert.strictEqual(model.pendingFor('A', 'old'), a);
  assert.equal(a.status, 'pending');
  model.failure(a);
  model.recover('A', [saved(a, 'complete')]);
  assert.deepEqual(model.forThread('A'), []);
  model.recover('A', [saved(a)]);
  assert.deepEqual(model.forThread('A'), []);
});
test('a recovered complete receipt with no local attempt never creates a card', () => {
  const model = setup();
  const entry = {
    threadId: 'A',
    body: { requestId: 'saved_complete_12345', turnId: 'old' },
    receipt: { state: 'complete' }
  };
  model.recover('A', [entry]);
  model.recover('A', [{ ...entry, receipt: { state: 'uncertain' } }]);
  assert.deepEqual(model.forThread('A'), []);
});
test('foreign or conflicting recovery inventory fails without replacing any original identity', () => {
  const model = setup(),
    a = model.begin('A', 'old');
  model.failure(a);
  for (const entries of [
    [{ ...saved(a), threadId: 'B' }],
    [{ ...saved(a), body: { ...a.body, turnId: 'new' } }],
    [{ ...saved(a), receipt: { state: 'unsupported' } }],
    [
      saved(a),
      {
        threadId: 'A',
        body: { requestId: 'malformed', turnId: {} },
        receipt: { state: 'uncertain' }
      }
    ]
  ]) {
    assert.throws(() => model.recover('A', entries));
    assert.strictEqual(model.find('A', 'old'), a);
    assert.deepEqual(model.forThread('A'), [a]);
  }
});
test('caller mutation after recovery cannot alter retained original Stop target', () => {
  const model = setup(),
    entry = {
      threadId: 'A',
      body: { requestId: 'saved_original_12345', turnId: 'old' },
      receipt: { state: 'uncertain' }
    };
  model.recover('A', [entry]);
  entry.body.turnId = 'new';
  entry.threadId = 'B';
  assert.equal(model.find('A', 'old').body.turnId, 'old');
  assert.equal(model.find('A', 'new'), undefined);
});

test('recovered reversed body property order remains byte-identical for exact Journal retry', () => {
  const model = setup();
  const body = { turnId: 'old', requestId: 'saved_reversed_12345' };
  const before = JSON.stringify(body);
  model.recover('A', [{ threadId: 'A', body, receipt: { state: 'uncertain' } }]);
  const original = model.find('A', 'old');
  assert.equal(JSON.stringify(model.retry(original.body.requestId).body), before);
  assert.equal(Object.isFrozen(original.body), true);
});

test('omitted legacy turn target survives recovery without inventing an outbound null field', () => {
  const model = setup(),
    body = { requestId: 'saved_omitted_12345' };
  model.recover('A', [{ threadId: 'A', body, receipt: { state: 'pending' } }]);
  const original = model.find('A', null);
  assert.ok(original);
  assert.equal(Object.hasOwn(original.body, 'turnId'), false);
  assert.equal(JSON.stringify(model.retry(body.requestId).body), JSON.stringify(body));
  assert.strictEqual(model.pendingFor('A', null), original);
  assert.equal(model.begin('A', null), null);
});

test('same request identity cannot accept a changed original property order or target omission', () => {
  const model = setup(),
    original = model.begin('A', 'old');
  model.failure(original);
  assert.throws(() =>
    model.recover('A', [
      {
        threadId: 'A',
        body: { turnId: 'old', requestId: original.body.requestId },
        receipt: { state: 'complete' }
      }
    ])
  );
  assert.strictEqual(model.find('A', 'old'), original);
  assert.equal(original.status, 'unknown');
  const goal = model.begin('A', null);
  model.failure(goal);
  assert.throws(() =>
    model.recover('A', [
      { threadId: 'A', body: { requestId: goal.body.requestId }, receipt: { state: 'complete' } }
    ])
  );
  assert.strictEqual(model.find('A', null), goal);
});
