import test from 'node:test';
import assert from 'node:assert/strict';
import { enumerateTraces, shrinkTrace } from './helpers/lifecycle-exploration.mjs';
import { createOracle, enabledEvents, stepOracle, assertObservations, assertPassiveAuthorization, INVARIANTS } from './helpers/lifecycle-oracle.mjs';
import { createAdapter } from './helpers/lifecycle-model-adapter.mjs';

const families = {
  'owner/read': ['read-hold', 'owner-replace', 'read-release', 'read-timeout', 'deadline'],
  'Stop/read': ['read-hold', 'stop-ack', 'stop-uncertain', 'read-release', 'queue-confirmed-2', 'deadline'],
  'restart/receipt': ['start-ack-lost', 'deadline', 'restart', 'observe-different-turn', 'native-user-intent'],
  'timeout/reconcile': ['read-hold', 'read-timeout', 'reconcile-original', 'read-release', 'deadline'],
};
function fold(trace) {
  let state = createOracle();
  for (const event of trace) {
    if (!enabledEvents(state, event)) return null;
    state = stepOracle(state, event);
  }
  return state;
}
async function replay(trace, clock) {
  const adapter = createAdapter({ clock });
  let state = createOracle();
  try {
    for (const event of trace) {
      assert.ok(enabledEvents(state, event), `Illegal trace ${JSON.stringify(trace)}`);
      state = stepOracle(state, event);
      await adapter.step(event);
      assertObservations(state, adapter.snapshot(), { eligibleProgress: true, requireFreshReads: true });
    }
    return { state, snapshot: adapter.snapshot() };
  } finally { adapter.dispose(); }
}
async function counterexamples(failures, run) {
  const shortest = new Map();
  for (const failure of failures) if (!shortest.has(failure.invariantId) || shortest.get(failure.invariantId).trace.length > failure.trace.length) shortest.set(failure.invariantId, failure);
  const reduced = [];
  for (const { trace, invariantId, message } of shortest.values()) {
    // At most five inputs per generated trace. Replay each legal deletion
    // in a fresh adapter before giving the synchronous reducer its verdicts.
    assert.ok(trace.length <= 5);
    const outcomes = new Map();
    for (let mask = 0; mask < 2 ** trace.length; mask++) {
      const candidate = trace.filter((_, index) => mask & (1 << index));
      const key = JSON.stringify(candidate);
      if (outcomes.has(key)) continue;
      if (!fold(candidate)) {
        outcomes.set(key, { status: 'invalid' });
        continue;
      }
      try {
        await run(candidate);
        outcomes.set(key, { status: 'pass' });
      } catch (error) {
        if (!error.invariantId) throw error;
        outcomes.set(key, { status: 'fail', invariantId: error.invariantId });
      }
    }
    const result = shrinkTrace(trace, candidate => outcomes.get(JSON.stringify(candidate)), { invariantId });
    reduced.push({ ...result, originalTrace: trace, message });
  }
  return reduced;
}

test('generated failures replay legal deletions and preserve the original invariant', async () => {
  const trace = ['queue-confirmed-1', 'queue-confirmed-2', 'observe-old-completion', 'deadline'];
  const run = async candidate => {
    assert.ok(fold(candidate));
    if (!candidate.includes('deadline')) return;
    throw Object.assign(new Error('seed'), {
      invariantId: candidate.includes('queue-confirmed-2') ? 'progress' : 'different'
    });
  };
  const [failure] = await counterexamples([{ trace, invariantId: 'progress' }], run);
  assert.deepEqual(failure.trace, ['queue-confirmed-1', 'queue-confirmed-2', 'deadline']);
  assert.equal(failure.conclusive, true);
  assert.equal(failure.candidatesChecked, 16);
});

test('bounded independent lifecycle families', { timeout: 30_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clock = { tick: ms => t.mock.timers.tick(ms) };
  const seen = new Set(), coverage = [], failures = [];
  let maximumObservedCalls = 0;
  try {
    for (const [family, alphabet] of Object.entries(families)) {
      const generated = enumerateTraces({ alphabet, maxDepth: 4, maxTraces: 384,
        enabled: (prefix, event) => {
          if (prefix.filter(e => e === event).length >= (event === 'owner-replace' ? 2 : 1)) return false;
          const state = fold(['queue-confirmed-1', ...prefix]);
          return !!state && enabledEvents(state, event);
        } });
      coverage.push({ family, count: generated.traces.length, truncated: generated.truncated });
      for (const tail of generated.traces) {
        const trace = ['queue-confirmed-1', ...tail], key = JSON.stringify(trace);
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const result = await replay(trace, clock);
          maximumObservedCalls = Math.max(maximumObservedCalls, result.snapshot.calls.length);
        }
        catch (error) {
          if (!error.invariantId) throw error;
          failures.push({ invariantId: error.invariantId, trace, message: error.message });
        }
      }
    }
    assert.ok(seen.size <= 2048);
    t.diagnostic(JSON.stringify({ coverage, uniqueTraces: seen.size, maximumEvents: 5, maximumCalls: 128, maximumObservedCalls, virtualTimeOnly: true }));
    const reduced = await counterexamples(failures, candidate => replay(candidate, clock));
    assert.deepEqual(reduced, [], `Production counterexamples: ${JSON.stringify(reduced)}`);
  } finally { t.mock.timers.reset(); }
});

test('passive history stays distinct from trusted native intent', { timeout: 30_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const trace = ['queue-confirmed-1', 'stop-ack', 'observe-different-turn', 'deadline'];
  try {
    // Evaluate the finite deletion set asynchronously, then give the synchronous
    // shrinker only recorded outcomes. Invalid histories cannot become failures.
    const outcomes = new Map();
    for (let mask = 0; mask < 16; mask++) {
      const candidate = trace.filter((_, index) => mask & (1 << index));
      const key = JSON.stringify(candidate);
      if (!fold(candidate)) { outcomes.set(key, { status: 'invalid' }); continue; }
      const result = await replay(candidate, { tick: ms => t.mock.timers.tick(ms) });
      try {
        assertPassiveAuthorization(result.state, result.snapshot);
        outcomes.set(key, { status: 'pass' });
      } catch (error) {
        if (!error.contractAmbiguity) throw error;
        outcomes.set(key, { status: 'fail', invariantId: error.invariantId });
      }
    }
    if (outcomes.get(JSON.stringify(trace)).status === 'fail') {
      const shrunk = shrinkTrace(trace, candidate => outcomes.get(JSON.stringify(candidate)), { invariantId: INVARIANTS.passive, maxCandidates: 16 });
      assert.deepEqual(shrunk.trace, trace);
      t.diagnostic(JSON.stringify({ contractAmbiguity: true, minimalDeletionTrace: shrunk.trace, deletionCandidates: shrunk.candidatesChecked, invariantId: shrunk.invariantId }));
    }
  } finally { t.mock.timers.reset(); }
});

test('targeted owner, receipt, and completion interleavings', { timeout: 30_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const traces = [
    ['queue-confirmed-1', 'read-hold', 'owner-replace', 'owner-replace', 'read-release', 'restart', 'deadline'],
    ['queue-confirmed-1', 'start-ack-lost', 'deadline', 'restart', 'reconcile-original', 'deadline'],
    ['queue-confirmed-1', 'read-hold', 'stop-ack', 'queue-confirmed-2', 'read-release', 'deadline'],
    ['queue-confirmed-1', 'stop-uncertain', 'native-user-intent', 'native-new-completion', 'observe-old-completion', 'deadline'],
    ['queue-confirmed-1', 'stop-uncertain', 'native-user-intent', 'native-new-completion', 'reconcile-original', 'deadline'],
    ['queue-confirmed-1', 'native-user-intent', 'stop-uncertain', 'reconcile-original', 'native-new-completion', 'deadline'],
  ];
  let maximumObservedCalls = 0;
  try {
    for (const trace of traces) {
      const { snapshot } = await replay(trace, { tick: ms => t.mock.timers.tick(ms) });
      maximumObservedCalls = Math.max(maximumObservedCalls, snapshot.calls.length);
      t.diagnostic(JSON.stringify({ trace, effects: snapshot.effects }));
    }
    t.diagnostic(JSON.stringify({ targetedTraces: traces.length, maximumEvents: 7, maximumObservedCalls }));
  } finally { t.mock.timers.reset(); }
});

// Deliberately bad TEST adapter: no production method or state is patched.
const badAdapter = effects => ({ snapshot: () => ({ effects, calls: [], events: [] }) });
test('seeded adapters detect independent invariant violations and shrink causally', () => {
  const state = fold(['queue-confirmed-1', 'deadline']);
  const effect = { eventIndex: 2, method: 'thread/queue/start', queuedSubmissionId: 'queued_1', requestId: 'request_1', owner: 'A1', accepted: true, ack: 'acknowledged' };
  for (const [ledger, effects, id] of [
    [state, [{ ...effect, queuedSubmissionId: 'invented' }], INVARIANTS.identity],
    [state, [{ ...effect, owner: 'B2' }], INVARIANTS.owner],
    [state, [effect, { ...effect }], INVARIANTS.replay],
    [fold(['queue-confirmed-1', 'stop-uncertain', 'deadline']), [{ ...effect, eventIndex: 3 }], INVARIANTS.uncertain],
  ]) assert.throws(() => assertObservations(ledger, badAdapter(effects).snapshot()), error => error.invariantId === id);
  assert.throws(() => assertObservations(state, { effects: [], calls: [{ method: 'thread/queue/add' }] }), error => error.invariantId === INVARIANTS.submission);
  const check = trace => {
    const ledger = fold(trace);
    if (!ledger || !trace.includes('queue-confirmed-1') || !trace.includes('deadline')) return { status: 'invalid' };
    try { assertObservations(ledger, badAdapter([{ ...effect, eventIndex: trace.length, owner: ledger.owner, queuedSubmissionId: 'invented' }]).snapshot()); return { status: 'pass' }; }
    catch (error) { if (!error.invariantId) throw error; return { status: 'fail', invariantId: error.invariantId }; }
  };
  const shrunk = shrinkTrace(['queue-confirmed-1', 'owner-replace', 'deadline'], check, { invariantId: INVARIANTS.identity, maxCandidates: 8 });
  assert.equal(shrunk.status, 'counterexample');
  assert.deepEqual(shrunk.trace, ['queue-confirmed-1', 'deadline']);
});
