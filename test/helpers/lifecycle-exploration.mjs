// Test-only, synchronous tools. Callbacks replay each supplied history from a
// fresh fixture and must treat opaque event values as immutable. Array copies
// isolate callback edits; event objects deliberately keep their identity.
// No state hashing: equal observations need not imply equal in-flight state.

function boundedInteger(value, name, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
}

/**
 * Enumerate legal prefixes in depth-first preorder, using supplied alphabet
 * order. Includes the empty prefix. Depth defines the domain; truncated means
 * an additional legal prefix was actually found beyond maxTraces.
 * enabled(prefix, event) must synchronously return a boolean; fixture errors
 * propagate rather than silently removing legal branches.
 */
export function enumerateTraces({ alphabet, enabled, maxDepth = 10, maxTraces = 2048 }) {
  if (!Array.isArray(alphabet)) throw new TypeError('alphabet must be an array');
  if (new Set(alphabet).size !== alphabet.length)
    throw new TypeError('alphabet entries must be distinct');
  if (typeof enabled !== 'function') throw new TypeError('enabled must be a function');
  boundedInteger(maxDepth, 'maxDepth', 0, 10);
  boundedInteger(maxTraces, 'maxTraces', 1, 2048);
  const events = [...alphabet];
  const traces = [];
  let truncated = false;

  function visit(prefix) {
    if (traces.length === maxTraces) {
      truncated = true;
      return;
    }
    traces.push([...prefix]);
    if (prefix.length === maxDepth) return;
    for (const event of events) {
      const legal = enabled([...prefix], event);
      if (legal && typeof legal.then === 'function') {
        // Consume rejected async fixtures without treating them as legal edges.
        Promise.resolve(legal).catch(() => {});
      }
      if (typeof legal !== 'boolean') throw new TypeError('enabled must return a boolean');
      if (legal) visit([...prefix, event]);
      if (truncated) return;
    }
  }

  visit([]);
  return { traces, truncated, limits: { maxDepth, maxTraces } };
}

function checkedOutcome(check, trace) {
  try {
    const outcome = check([...trace]);
    if (outcome && typeof outcome.then === 'function') {
      Promise.resolve(outcome).catch(() => {});
      return { status: 'fixture-error', reason: 'asynchronous checker is unsupported' };
    }
    if (outcome && typeof outcome === 'object') {
      const status = outcome.status;
      if (['pass', 'invalid', 'timeout', 'fixture-error'].includes(status)) {
        return { status };
      }
      if (status === 'fail') {
        const invariantId = outcome.invariantId;
        if (typeof invariantId === 'string' && invariantId.length > 0) {
          return { status: 'fail', invariantId };
        }
      }
    }
    return { status: 'fixture-error', reason: 'malformed checker outcome' };
  } catch {
    return { status: 'fixture-error', reason: 'checker threw' };
  }
}

// Index combinations preserve causal order. Equal-valued events remain separate
// deletion possibilities; neither events nor observed runtime states are hashed.
function* subsequences(trace, size, start = 0, prefix = []) {
  if (size === 0) {
    yield prefix;
    return;
  }
  for (let index = start; index <= trace.length - size; index += 1) {
    yield* subsequences(trace, size - 1, index + 1, [...prefix, trace[index]]);
  }
}

/**
 * Check the original first, then all proper deletion subsequences shortest
 * first, breaking ties by retained index order. check(trace) returns either
 * {status:'fail', invariantId} (a VALID failing execution) or status pass,
 * invalid, timeout, fixture-error. Invalid causal histories must be rejected by
 * the checker before reporting a property failure. Throws/malformed/async
 * outcomes are fixture errors. Timeouts are explicit adapter outcomes; this
 * synchronous helper cannot interrupt a hung checker.
 *
 * exhaustive describes structural candidate coverage. conclusive additionally
 * requires no fixture errors/timeouts, permitting a shortest-length claim
 * within this input's deletion domain. A capped result is only best-so-far.
 * not-counterexample means the original did not establish the requested failure
 * (including inconclusive outcomes); it never claims the property holds.
 */
export function shrinkTrace(trace, check, { invariantId, maxCandidates = 1024 }) {
  if (!Array.isArray(trace)) throw new TypeError('trace must be an array');
  if (typeof check !== 'function') throw new TypeError('check must be a function');
  if (typeof invariantId !== 'string' || invariantId.length === 0) {
    throw new TypeError('invariantId must be a nonempty string');
  }
  boundedInteger(trace.length, 'trace length', 0, 10);
  boundedInteger(maxCandidates, 'maxCandidates', 1, 1024);
  const original = [...trace];
  const outcomes = {
    sameInvariant: 0,
    pass: 0,
    invalid: 0,
    timeout: 0,
    fixtureError: 0,
    otherInvariant: 0
  };
  let candidatesChecked = 0;
  function evaluate(candidate) {
    return evaluateOutcome(checkedOutcome(check, candidate));
  }

  // Capture the normalized original outcome without invoking the fixture twice.
  const originalOutcome = checkedOutcome(check, original);
  const originalMatches = evaluateOutcome(originalOutcome);
  function evaluateOutcome(outcome) {
    candidatesChecked += 1;
    const category =
      outcome.status === 'fail'
        ? outcome.invariantId === invariantId
          ? 'sameInvariant'
          : 'otherInvariant'
        : outcome.status === 'fixture-error'
          ? 'fixtureError'
          : outcome.status;
    outcomes[category] += 1;
    return outcome.status === 'fail' && outcome.invariantId === invariantId;
  }
  if (!originalMatches) {
    return {
      status: 'not-counterexample',
      trace: null,
      invariantId,
      originalOutcome,
      truncated: false,
      candidatesChecked,
      exhaustive: false,
      conclusive: false,
      outcomes
    };
  }

  let best = [...original];
  search: for (let size = 0; size < original.length; size += 1) {
    for (const candidate of subsequences(original, size)) {
      if (candidatesChecked === maxCandidates) break search;
      if (evaluate(candidate) && candidate.length < best.length) best = [...candidate];
    }
  }
  const exhaustive = candidatesChecked === 2 ** original.length;
  return {
    status: 'counterexample',
    trace: best,
    invariantId,
    originalOutcome,
    truncated: !exhaustive,
    candidatesChecked,
    exhaustive,
    conclusive: exhaustive && outcomes.timeout === 0 && outcomes.fixtureError === 0,
    outcomes
  };
}
