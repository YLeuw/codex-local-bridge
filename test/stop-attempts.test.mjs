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

test('explicit new Stop preserves unknown original and blocks every same-target retry while pending', () => {
  const model = setup(),
    original = model.begin('A', 'old');
  model.failure(original);
  const originalBytes = JSON.stringify(original.body),
    fresh = model.beginNew('A', 'old');
  assert.ok(fresh);
  assert.notEqual(fresh.body.requestId, original.body.requestId);
  assert.equal(JSON.stringify(original.body), originalBytes);
  assert.equal(original.status, 'unknown');
  assert.strictEqual(model.find('A', 'old'), original);
  assert.equal(model.canRetry(original.body.requestId), false);
  assert.equal(model.retry(original.body.requestId), null);
  assert.equal(model.beginNew('A', 'old'), null);
  assert.equal(model.begin('A', 'old'), null);
  assert.equal(model.forThread('A').length, 2);
  model.failure(fresh);
  assert.equal(model.canRetry(original.body.requestId), true);
  assert.equal(model.canRetry(fresh.body.requestId), true);
  assert.strictEqual(model.retry(original.body.requestId), original);
  assert.equal(model.canRetry(fresh.body.requestId), false);
});
test('successful explicit new Stop never quietly settles an older unknown original', () => {
  const model = setup(),
    original = model.begin('A', 'old');
  model.failure(original);
  const fresh = model.beginNew('A', 'old'),
    staleFresh = saved(fresh);
  model.success(fresh);
  model.recover('A', [staleFresh]);
  assert.deepEqual(model.forThread('A'), [original]);
  assert.strictEqual(model.find('A', 'old'), original);
  assert.equal(model.canRetry(original.body.requestId), true);
  const another = model.beginNew('A', 'old');
  assert.notEqual(another.body.requestId, fresh.body.requestId);
  assert.notEqual(another.body.requestId, original.body.requestId);
});
test('explicit new goal Stop preserves raw legacy omitted original and independent targets', () => {
  const model = setup(),
    legacy = { requestId: 'saved_legacy_original_12345' };
  model.recover('A', [{ threadId: 'A', body: legacy, receipt: { state: 'uncertain' } }]);
  const fresh = model.beginNew('A', null);
  assert.ok(fresh);
  assert.equal(fresh.body.turnId, null);
  assert.equal(Object.hasOwn(model.find('A', null).body, 'turnId'), false);
  assert.equal(model.canRetry(legacy.requestId), false);
  assert.ok(model.beginNew('B', null));
  assert.ok(model.beginNew('A', 'another-turn'));
  model.failure(fresh);
  assert.equal(JSON.stringify(model.retry(legacy.requestId).body), JSON.stringify(legacy));
});
test('explicit new identity collision cannot replace any original or revive settled IDs', () => {
  const id = 'synthetic_fixed_stop_12345',
    model = new StopAttempts(() => id),
    original = model.begin('A', 'old');
  model.failure(original);
  assert.throws(() => model.beginNew('A', 'old'), /unique/);
  assert.deepEqual(model.forThread('A'), [original]);
  model.success(original);
  assert.throws(() => model.beginNew('A', 'old'), /unique/);
  assert.deepEqual(model.forThread('A'), []);
  assert.equal(model.canRetry('missing'), false);
});

test('multiple saved unknown Stops remain distinct through explicit new success and later receipt reconciliation', () => {
  const model = setup(),
    one = {
      threadId: 'A',
      body: { turnId: 'old', requestId: 'saved_original_one_12345' },
      receipt: { state: 'uncertain' }
    },
    two = {
      threadId: 'A',
      body: { requestId: 'saved_original_two_12345', turnId: 'old' },
      receipt: { state: 'pending' }
    };
  const originalBytes = [JSON.stringify(one.body), JSON.stringify(two.body)];
  model.recover('A', [one, two]);
  const fresh = model.beginNew('A', 'old');
  assert.equal(model.canRetry(one.body.requestId), false);
  assert.equal(model.canRetry(two.body.requestId), false);
  model.success(fresh);
  assert.deepEqual(
    model.forThread('A').map((attempt) => JSON.stringify(attempt.body)),
    originalBytes
  );
  model.recover('A', [{ ...one, receipt: { state: 'complete' } }]);
  assert.equal(model.forThread('A').length, 1);
  assert.equal(model.find('A', 'old').body.requestId, two.body.requestId);
  assert.equal(model.canRetry(two.body.requestId), true);
  model.recover('A', [one]);
  assert.equal(model.forThread('A').length, 1);
  assert.equal(JSON.stringify(model.retry(two.body.requestId).body), originalBytes[1]);
});

test('older complete recovery cannot release an explicit fresh same-target pending Stop', () => {
  const model = setup(),
    original = model.begin('A', 'old');
  model.failure(original);
  const fresh = model.beginNew('A', 'old'),
    freshBody = JSON.stringify(fresh.body);
  model.recover('A', [saved(original, 'complete')]);
  assert.strictEqual(model.pendingFor('A', 'old'), fresh);
  assert.strictEqual(model.find('A', 'old'), fresh);
  assert.equal(fresh.status, 'pending');
  assert.equal(JSON.stringify(fresh.body), freshBody);
  assert.equal(model.beginNew('A', 'old'), null);
  assert.equal(model.retry(fresh.body.requestId), null);
  assert.equal(model.canRetry(fresh.body.requestId), false);
  model.recover('A', [saved(original, 'pending')]);
  model.recover('A', [saved(original, 'uncertain')]);
  assert.deepEqual(model.forThread('A'), [fresh]);
  assert.strictEqual(model.pendingFor('A', 'old'), fresh);
});
test('older pending recovery preserves both unresolved original and fresh pending identity', () => {
  const model = setup(),
    original = model.begin('A', 'old');
  model.failure(original);
  const fresh = model.beginNew('A', 'old'),
    originalBody = JSON.stringify(original.body),
    freshBody = JSON.stringify(fresh.body);
  model.recover('A', [saved(original, 'pending')]);
  assert.strictEqual(model.pendingFor('A', 'old'), fresh);
  assert.strictEqual(model.find('A', 'old'), original);
  assert.equal(original.status, 'unknown');
  assert.equal(fresh.status, 'pending');
  assert.equal(model.canRetry(original.body.requestId), false);
  assert.equal(model.retry(original.body.requestId), null);
  assert.equal(JSON.stringify(original.body), originalBody);
  assert.equal(JSON.stringify(fresh.body), freshBody);
  model.success(fresh);
  assert.deepEqual(model.forThread('A'), [original]);
  assert.equal(model.canRetry(original.body.requestId), true);
});
