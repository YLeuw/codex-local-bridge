import test from 'node:test';
import assert from 'node:assert/strict';
import { createOracle, stepOracle, assertObservations } from './helpers/lifecycle-oracle.mjs';
import { createAdapter } from './helpers/lifecycle-model-adapter.mjs';

const fold = (trace) => trace.reduce((state, event) => stepOracle(state, event), createOracle());

// Test-only bad adapters exercise the independent checker; they are not claims
// of production failures. Safety alone cannot establish eligible progress.
test('eligible-progress checking rejects a silent accepted-intent drop', () => {
  const state = fold(['queue-confirmed-1', 'deadline']);
  const bad = { effects: [], calls: [], events: [] };
  assert.equal(assertObservations(state, bad), true);
  assert.throws(
    () => assertObservations(state, bad, { eligibleProgress: true }),
    error => error.invariantId === 'finite-eligible-progress',
    'An independent finite eligible-progress requirement rejects this bad adapter'
  );
});

test('pre-grace observations cannot replace checks at the deadline', () => {
  const state = fold(['queue-confirmed-1', 'deadline']);
  const base = { owner: 'A1', threadId: 'thread', generation: 0 };
  const start = { ...base, eventIndex: 2, method: 'thread/queue/start', queuedSubmissionId: 'queued_1' };
  const effects = [{ ...start, requestId: 'request_1', accepted: true, ack: 'acknowledged' }];
  const check = (idle, head) => assertObservations(state, { effects, calls: [
    { ...base, eventIndex: idle, method: 'activeTurn' },
    { ...base, eventIndex: head, method: 'thread/queue/list' },
    start
  ] }, { requireFreshReads: true });
  assert.equal(check(2, 2), true);
  for (const [idle, head] of [[1, 1], [1, 2], [2, 1]])
    assert.throws(() => check(idle, head), error => error.invariantId === 'current-observation-generation');
});

test('effect ownership alone cannot establish that its prerequisite read was refreshed', () => {
  const state = fold([
    'queue-confirmed-1',
    'read-hold',
    'owner-replace',
    'read-release',
    'deadline'
  ]);
  const bad = {
    calls: [
      { eventIndex: 2, method: 'activeTurn', owner: 'A1', threadId: 'thread', generation: 0 },
      { eventIndex: 5, method: 'thread/queue/list', owner: 'B2', threadId: 'thread', generation: 0 },
      {
        eventIndex: 5,
        generation: 0,
        method: 'thread/queue/start',
        owner: 'B2',
        threadId: 'thread',
        queuedSubmissionId: 'queued_1'
      }
    ],
    effects: [
      {
        eventIndex: 5,
        method: 'thread/queue/start',
        queuedSubmissionId: 'queued_1',
        requestId: 'request_1',
        owner: 'B2',
        accepted: true,
        ack: 'acknowledged'
      }
    ],
    events: []
  };
  assert.equal(assertObservations(state, bad), true);
  assert.throws(
    () => assertObservations(state, bad, { requireFreshReads: true }),
    error => error.invariantId === 'current-observation-generation'
  );
  assert.equal(
    bad.calls.some((call) => call.method === 'activeTurn' && call.owner === 'B2'),
    false,
    'No current-owner active observation preceded this injected stale-read dispatch'
  );
  // This is a missing necessary observation, not an invented effect.basis or
  // a claim that the latest port call proves which result the SUT consumed.
});

async function replay(t, trace, checkpoints = () => {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const adapter = createAdapter({ clock: { tick: (ms) => t.mock.timers.tick(ms) } });
  let state = createOracle();
  try {
    for (const [index, event] of trace.entries()) {
      state = stepOracle(state, event);
      await adapter.step(event);
      const observed = adapter.snapshot();
      assertObservations(state, observed, { eligibleProgress: true, requireFreshReads: true });
      checkpoints(observed, index, event);
    }
    const observed = adapter.snapshot();
    assert.ok(observed.calls.length <= 128);
    return observed;
  } finally {
    adapter.dispose();
    t.mock.timers.reset();
  }
}

test(
  'finite eligible accepted work must actually activate its original head',
  { timeout: 30000 },
  async (t) => {
    const observed = await replay(t, ['queue-confirmed-1', 'deadline']);
    assert.deepEqual(
      observed.effects.map((effect) => ({
        id: effect.queuedSubmissionId,
        accepted: effect.accepted
      })),
      [{ id: 'queued_1', accepted: true }]
    );
    assert.deepEqual(observed.diagnostics.pendingIds, []);
    assert.equal(observed.calls.filter((call) => call.method === 'thread/queue/start').length, 1);
  }
);

test(
  'a lost activation acknowledgement retains one accepted effect across finite reconciliation',
  { timeout: 30000 },
  async (t) => {
    const observed = await replay(t, [
      'queue-confirmed-1',
      'start-ack-lost',
      'deadline',
      'restart',
      'reconcile-original',
      'deadline'
    ]);
    assert.deepEqual(
      observed.effects.map((effect) => ({
        id: effect.queuedSubmissionId,
        accepted: effect.accepted,
        ack: effect.ack
      })),
      [{ id: 'queued_1', accepted: true, ack: 'lost' }]
    );
    assert.equal(observed.calls.filter((call) => call.method === 'thread/queue/start').length, 1);
  }
);

test(
  'a second confirmed Queue retains finite progress for the original accepted head',
  { timeout: 30000 },
  async (t) => {
    const observed = await replay(t, ['queue-confirmed-1', 'queue-confirmed-2', 'deadline']);
    assert.deepEqual(
      observed.effects.map(effect => ({ id: effect.queuedSubmissionId, accepted: effect.accepted })),
      [{ id: 'queued_1', accepted: true }]
    );
    assert.deepEqual(observed.diagnostics.pendingIds, ['queued_2']);
  }
);

test(
  'a released retired-owner read cannot activate until fresh recovery observations occur',
  { timeout: 30000 },
  async (t) => {
    const trace = [
      'queue-confirmed-1',
      'read-hold',
      'owner-replace',
      'owner-replace',
      'read-release',
      'deadline',
      'restart',
      'deadline'
    ];
    const observed = await replay(t, trace, (snapshot, index) => {
      if (index <= 5)
        assert.deepEqual(
          snapshot.effects,
          [],
          'Retired read and its old deadline confer no authority'
        );
    });
    assert.deepEqual(
      observed.effects.map((effect) => ({
        id: effect.queuedSubmissionId,
        owner: effect.owner,
        eventIndex: effect.eventIndex
      })),
      [{ id: 'queued_1', owner: 'A3', eventIndex: 8 }]
    );
    const startIndex = observed.calls.findIndex((call) => call.method === 'thread/queue/start');
    const precedingCalls = observed.calls.slice(0, startIndex);
    for (const method of ['activeTurn', 'thread/queue/list'])
      assert.ok(
        precedingCalls.some(
          (call) => call.method === method && call.owner === 'A3' && call.eventIndex >= 7
        ),
        'Fresh recovery must obtain current-owner ' + method + ' evidence before activation'
      );
  }
);
