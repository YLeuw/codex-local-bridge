import test from 'node:test';
import assert from 'node:assert/strict';
import { enumerateTraces, shrinkTrace } from './helpers/lifecycle-exploration.mjs';

// Frozen independent enumeration oracle: expected traces are specified directly.
test('enumeration includes exactly seven binary prefixes through depth two', () => {
  const result = enumerateTraces({
    alphabet: ['a', 'b'],
    enabled: () => true,
    maxDepth: 2,
    maxTraces: 7
  });
  assert.deepEqual(result, {
    traces: [[], ['a'], ['a', 'a'], ['a', 'b'], ['b'], ['b', 'a'], ['b', 'b']],
    truncated: false,
    limits: { maxDepth: 2, maxTraces: 7 }
  });
});

test('enumeration only marks truncation when an additional legal prefix exists', () => {
  const options = { alphabet: ['a', 'b'], enabled: () => true, maxDepth: 2 };
  const capped = enumerateTraces({ ...options, maxTraces: 6 });
  assert.deepEqual(capped.traces, [[], ['a'], ['a', 'a'], ['a', 'b'], ['b'], ['b', 'a']]);
  assert.equal(capped.truncated, true);
  assert.equal(enumerateTraces({ ...options, maxDepth: 0, maxTraces: 1 }).truncated, false);
  assert.equal(enumerateTraces({ ...options, alphabet: [], maxTraces: 1 }).truncated, false);
  assert.equal(
    enumerateTraces({ ...options, enabled: () => false, maxTraces: 1 }).truncated,
    false
  );
});

test('enumeration preserves supplied alphabet order and causal enabledness', () => {
  assert.deepEqual(
    enumerateTraces({
      alphabet: ['b', 'a'],
      enabled: () => true,
      maxDepth: 1,
      maxTraces: 3
    }).traces,
    [[], ['b'], ['a']]
  );
  const result = enumerateTraces({
    alphabet: ['finish', 'start'],
    maxDepth: 3,
    maxTraces: 20,
    enabled: (prefix, event) =>
      event === 'start' ? prefix.length === 0 : prefix.length === 1 && prefix[0] === 'start'
  });
  assert.deepEqual(result.traces, [[], ['start'], ['start', 'finish']]);
  assert.equal(result.truncated, false);
});

test('enumeration retains distinct histories with equal visible state', () => {
  // Both starts look idle to an observer, but only one has a hidden completion.
  const result = enumerateTraces({
    alphabet: ['start-pending', 'start-settled', 'complete'],
    maxDepth: 2,
    maxTraces: 8,
    enabled: (prefix, event) =>
      prefix.length === 0
        ? event !== 'complete'
        : prefix.length === 1 && prefix[0] === 'start-pending' && event === 'complete'
  });
  assert.deepEqual(result.traces, [
    [],
    ['start-pending'],
    ['start-pending', 'complete'],
    ['start-settled']
  ]);
  assert.equal(result.truncated, false);
});

test('enumeration freezes the bounded domain at ten events and 2048 prefixes', () => {
  const complete = enumerateTraces({
    alphabet: ['a', 'b'],
    enabled: () => true,
    maxDepth: 10,
    maxTraces: 2048
  });
  assert.equal(complete.traces.length, 2047);
  assert.equal(complete.truncated, false);
  assert.equal(Math.max(...complete.traces.map((trace) => trace.length)), 10);
  const capped = enumerateTraces({
    alphabet: ['a', 'b', 'c'],
    enabled: () => true,
    maxDepth: 10,
    maxTraces: 2048
  });
  assert.equal(capped.traces.length, 2048);
  assert.equal(capped.truncated, true);
  for (const [field, values] of [
    ['maxDepth', [-1, 11, 1.5, NaN]],
    ['maxTraces', [0, 2049, 1.5, NaN]]
  ]) {
    for (const value of values) {
      assert.throws(() =>
        enumerateTraces({
          alphabet: [],
          enabled: () => true,
          maxDepth: 1,
          maxTraces: 1,
          [field]: value
        })
      );
    }
  }
});

test('enumeration propagates fixture errors and rejects nonboolean enabledness', () => {
  const error = new Error('synthetic fixture error');
  assert.throws(
    () =>
      enumerateTraces({
        alphabet: ['a'],
        enabled: () => {
          throw error;
        },
        maxDepth: 1,
        maxTraces: 2
      }),
    (caught) => caught === error
  );
  assert.throws(
    () => enumerateTraces({ alphabet: ['a'], enabled: () => 'yes', maxDepth: 1, maxTraces: 2 }),
    TypeError
  );
});

// Shrinking oracle tests are appended below by the assigned shrinking reviewer.

// Frozen independent shrinking oracles. These synthetic bad adapters are not
// production regressions; every expected causal minimum is specified literally.
const failure = (invariantId) => ({ status: 'fail', invariantId });
const pass = () => ({ status: 'pass' });
const invalid = () => ({ status: 'invalid' });

const badAdapters = [
  {
    id: 'accepted-identity',
    trace: ['noise', 'accept', 'noise', 'drop'],
    minimum: ['accept', 'drop'],
    check(events) {
      let accepted = false;
      let present = false;
      for (const event of events) {
        if (event === 'accept') {
          accepted = true;
          present = true;
        }
        if (event === 'drop') {
          if (!accepted) return invalid();
          present = false;
        }
      }
      return accepted && !present ? failure('accepted-identity') : pass();
    }
  },
  {
    id: 'stop-activation',
    trace: ['noise', 'accept', 'stop', 'noise', 'activate'],
    minimum: ['accept', 'stop', 'activate'],
    check(events) {
      let accepted = false;
      let stopped = false;
      let violation = false;
      for (const event of events) {
        if (event === 'accept') accepted = true;
        if (event === 'stop') {
          if (!accepted) return invalid();
          stopped = true;
        }
        if (event === 'activate') {
          if (!accepted) return invalid();
          violation ||= stopped;
        }
      }
      return violation ? failure('stop-activation') : pass();
    }
  },
  {
    id: 'same-id-effect',
    trace: ['accept:id1', 'effect:id1', 'noise', 'effect:id1'],
    minimum: ['accept:id1', 'effect:id1', 'effect:id1'],
    check(events) {
      let accepted = false;
      let effects = 0;
      for (const event of events) {
        if (event === 'accept:id1') accepted = true;
        if (event === 'effect:id1') {
          if (!accepted) return invalid();
          effects += 1;
        }
      }
      return effects > 1 ? failure('same-id-effect') : pass();
    }
  },
  {
    id: 'stale-owner',
    trace: ['owner:a', 'noise', 'owner:b', 'write:a', 'noise'],
    minimum: ['owner:a', 'owner:b', 'write:a'],
    check(events) {
      let owner = null;
      let sawA = false;
      let staleMutation = false;
      for (const event of events) {
        if (event === 'owner:a') {
          owner = 'a';
          sawA = true;
        }
        if (event === 'owner:b') {
          if (!sawA) return invalid();
          owner = 'b';
        }
        if (event === 'write:a') {
          if (!sawA || owner !== 'b') return invalid();
          staleMutation = true;
        }
      }
      return staleMutation ? failure('stale-owner') : pass();
    }
  }
];

for (const adapter of badAdapters) {
  test(`shrinking preserves causal validity and property ID for seeded ${adapter.id} adapter`, () => {
    const before = [...adapter.trace];
    const result = shrinkTrace(adapter.trace, adapter.check, {
      invariantId: adapter.id,
      maxCandidates: 1024
    });
    assert.equal(result.status, 'counterexample');
    assert.deepEqual(result.trace, adapter.minimum);
    assert.equal(result.invariantId, adapter.id);
    assert.equal(result.exhaustive, true);
    assert.equal(result.conclusive, true);
    assert.equal(result.truncated, false);
    assert.equal(result.candidatesChecked, 2 ** adapter.trace.length);
    assert.ok(result.outcomes.invalid > 0);
    assert.deepEqual(adapter.trace, before);
    assert.deepEqual(adapter.check(result.trace), failure(adapter.id));
  });
}

test('shrinking never substitutes a shorter different-property failure', () => {
  const check = (events) =>
    events.includes('a') && events.includes('b')
      ? failure('target')
      : events.includes('a')
        ? failure('other')
        : pass();
  const result = shrinkTrace(['noise', 'a', 'b'], check, {
    invariantId: 'target',
    maxCandidates: 8
  });
  assert.deepEqual(result.trace, ['a', 'b']);
  assert.ok(result.outcomes.otherInvariant > 0);
  assert.ok(result.outcomes.sameInvariant > 0);
});

test('shrinking checks the original first and requires the requested failing property', () => {
  for (const outcome of [
    pass(),
    invalid(),
    { status: 'timeout' },
    { status: 'fixture-error' },
    failure('other')
  ]) {
    const seen = [];
    const result = shrinkTrace(
      ['a', 'b'],
      (events) => {
        seen.push([...events]);
        return outcome;
      },
      { invariantId: 'target', maxCandidates: 1 }
    );
    assert.deepEqual(seen, [['a', 'b']]);
    assert.equal(result.status, 'not-counterexample');
    assert.equal(result.trace, null);
    assert.equal(result.originalOutcome.status, outcome.status);
    assert.equal(result.candidatesChecked, 1);
    assert.equal(result.exhaustive, false);
    assert.equal(result.conclusive, false);
    assert.equal(result.truncated, false);
  }
});

test('shrinking classifies thrown, malformed and asynchronous fixtures without inventing property failures', () => {
  for (const check of [
    () => {
      throw new Error('fixture broke');
    },
    () => null,
    () => ({ status: 'fail' }),
    () => Promise.resolve(failure('target')),
    () => Promise.reject(new Error('async fixture broke'))
  ]) {
    const result = shrinkTrace(['a'], check, { invariantId: 'target', maxCandidates: 2 });
    assert.equal(result.status, 'not-counterexample');
    assert.equal(result.originalOutcome.status, 'fixture-error');
    assert.equal(result.outcomes.fixtureError, 1);
    assert.equal(result.outcomes.sameInvariant, 0);
  }
});

test('shrinking counts invalid, timeout and fixture errors separately and cannot claim conclusive minimality', () => {
  const result = shrinkTrace(
    ['a', 'b'],
    (events) => {
      if (events.length === 2) return failure('target');
      if (events.length === 0) return invalid();
      if (events[0] === 'a') return { status: 'timeout' };
      throw new Error('synthetic fixture failure');
    },
    { invariantId: 'target', maxCandidates: 4 }
  );
  assert.deepEqual(result.trace, ['a', 'b']);
  assert.equal(result.exhaustive, true); // Structural coverage, not successful checks.
  assert.equal(result.conclusive, false);
  assert.equal(result.truncated, false);
  assert.equal(result.outcomes.invalid, 1);
  assert.equal(result.outcomes.timeout, 1);
  assert.equal(result.outcomes.fixtureError, 1);
  assert.equal(result.outcomes.sameInvariant, 1);
});

test('shrinking enumerates index deletion subsequences shortest first with stable ties', () => {
  const seen = [];
  const result = shrinkTrace(
    ['a', 'b', 'c'],
    (events) => {
      seen.push([...events]);
      return events.length >= 1 ? failure('target') : pass();
    },
    { invariantId: 'target', maxCandidates: 8 }
  );
  assert.deepEqual(seen, [
    ['a', 'b', 'c'],
    [],
    ['a'],
    ['b'],
    ['c'],
    ['a', 'b'],
    ['a', 'c'],
    ['b', 'c']
  ]);
  assert.deepEqual(result.trace, ['a']);
});

test('exactly 1024 deletion possibilities are exhaustive while 1023 is explicitly truncated', () => {
  // Repeated values deliberately retain all 1024 index subsets, without hashing.
  const trace = Array(10).fill('same');
  for (const [cap, expectedTruncation] of [
    [1024, false],
    [1023, true]
  ]) {
    let calls = 0;
    const result = shrinkTrace(
      trace,
      (events) => {
        calls += 1;
        return events.length === 10 ? failure('target') : pass();
      },
      { invariantId: 'target', maxCandidates: cap }
    );
    assert.equal(calls, cap);
    assert.equal(result.candidatesChecked, cap);
    assert.equal(result.exhaustive, !expectedTruncation);
    assert.equal(result.truncated, expectedTruncation);
    assert.equal(result.conclusive, !expectedTruncation);
    assert.deepEqual(result.trace, trace);
  }
});

test('empty failing trace has one exhaustive candidate and configured bounds are enforced', () => {
  const result = shrinkTrace([], () => failure('target'), {
    invariantId: 'target',
    maxCandidates: 1
  });
  assert.deepEqual(result.trace, []);
  assert.equal(result.candidatesChecked, 1);
  assert.equal(result.exhaustive, true);
  assert.equal(result.truncated, false);
  for (const maxCandidates of [0, 1025, 1.5, NaN]) {
    assert.throws(() => shrinkTrace([], pass, { invariantId: 'target', maxCandidates }));
  }
  assert.throws(() =>
    shrinkTrace(Array(11).fill('a'), pass, { invariantId: 'target', maxCandidates: 1024 })
  );
});

test('shrinking snapshots outcome fields once before normalization and accounting', () => {
  let statusReads = 0;
  const passing = shrinkTrace(
    ['a'],
    () => ({
      get status() {
        return statusReads++ === 0 ? 'pass' : 'fail';
      }
    }),
    { invariantId: 'target', maxCandidates: 2 }
  );
  assert.deepEqual(passing.originalOutcome, { status: 'pass' });
  assert.equal(passing.outcomes.pass, 1);
  assert.equal(passing.outcomes.otherInvariant, 0);
  assert.equal(statusReads, 1);

  let invariantReads = 0;
  const failing = shrinkTrace(
    [],
    () => ({
      status: 'fail',
      get invariantId() {
        return invariantReads++ === 0 ? 'target' : undefined;
      }
    }),
    { invariantId: 'target', maxCandidates: 1 }
  );
  assert.equal(failing.status, 'counterexample');
  assert.deepEqual(failing.originalOutcome, { status: 'fail', invariantId: 'target' });
  assert.equal(failing.outcomes.sameInvariant, 1);
  assert.equal(invariantReads, 1);
});
