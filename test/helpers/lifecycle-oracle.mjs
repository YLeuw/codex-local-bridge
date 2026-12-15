// Independent finite specification: inputs and public port effects only.
// No production imports, implementation maps, real timers, or submission API.
export const THREAD_ID = 'thread';
export const REQUEST_IDS = Object.freeze(['request_1', 'request_2']);
export const QUEUED_IDS = Object.freeze(['queued_1', 'queued_2']);
export const OWNERS = Object.freeze(['A1', 'B2', 'A3']);
export const EVENT_ALPHABET = Object.freeze([
  'queue-confirmed-1', 'queue-confirmed-2', 'stop-ack', 'stop-uncertain',
  'read-hold', 'read-release', 'read-timeout', 'owner-replace', 'restart',
  'reconcile-original', 'observe-old-completion', 'observe-different-turn',
  'native-user-intent', 'native-new-completion', 'deadline', 'start-ack-lost'
]);
export const INVARIANTS = Object.freeze({
  budget: 'bounded-port-calls',
  identity: 'original-accepted-identity',
  replay: 'accepted-effect-at-most-once',
  intent: 'stop-requires-new-authorization',
  uncertain: 'uncertain-stop-requires-reconciliation',
  owner: 'current-owner-only',
  generation: 'current-observation-generation',
  deadline: 'virtual-idle-grace',
  progress: 'finite-eligible-progress',
  passive: 'passive-observation-is-not-intent',
  submission: 'activation-never-enqueues'
});
export const ORACLE_CONTRACT = Object.freeze({
  version: 1, maxDepth: 10, maxTraces: 2048, maxCalls: 128, idleMs: 10,
  threadId: THREAD_ID, requestIds: REQUEST_IDS, queuedIds: QUEUED_IDS,
  owners: OWNERS, alphabet: EVENT_ALPHABET,
  effect: 'eventIndex, method, queuedSubmissionId, owner, accepted, ack; optional basis {owner,intentVersion}',
  note: 'Queue confirmation imports a pre-existing accepted row/receipt. Accepted effects and lost acknowledgments are separate facts. Journal durability is outside this model.'
});

const copy = (value) => structuredClone(value);
function view(state) {
  const { history, ...rest } = state;
  return copy(rest);
}
function violation(invariantId, message, contractAmbiguity = false) {
  const error = new Error(`${invariantId}: ${message}`);
  error.invariantId = invariantId;
  error.contractAmbiguity = contractAmbiguity;
  throw error;
}

export function createOracle({ maxCalls = ORACLE_CONTRACT.maxCalls } = {}) {
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 128)
    throw new RangeError('maxCalls must be an integer from 1 through 128');
  const state = {
    trace: [], eventIndex: 0, owner: OWNERS[0], ownerIndex: 0, now: 0,
    receipts: [], pendingIds: [], authorized: false, intentVersion: 0,
    stop: null, activeTurn: null, trustedNativeIntent: false, nativeIntentIndex: null,
    held: null, heldUsed: false, readFault: false, ackLossArmed: false,
    ackLossUsed: false, ambiguity: false, dueAt: null, maxCalls, history: []
  };
  state.history.push(view(state));
  return state;
}

/** Legal inputs deliberately bound identity, owner lifetimes and held work. */
export function enabledEvents(state, event) {
  if (event === undefined) return EVENT_ALPHABET.filter((item) => enabledEvents(state, item));
  if (!EVENT_ALPHABET.includes(event) || state.eventIndex >= ORACLE_CONTRACT.maxDepth) return false;
  switch (event) {
    case 'queue-confirmed-1': return !state.pendingIds.includes(QUEUED_IDS[0]);
    case 'queue-confirmed-2': return state.pendingIds.includes(QUEUED_IDS[0]) && !state.pendingIds.includes(QUEUED_IDS[1]);
    case 'stop-ack':
    case 'stop-uncertain': return state.pendingIds.length > 0 && !state.stop;
    case 'read-hold': return state.pendingIds.length > 0 && state.authorized && !state.activeTurn && !state.heldUsed && !state.readFault;
    case 'read-release':
    case 'read-timeout': return state.held !== null;
    case 'owner-replace': return state.ownerIndex < OWNERS.length - 1 && state.pendingIds.length > 0;
    case 'restart': return state.pendingIds.length > 0 && !state.trace.includes(event);
    case 'reconcile-original': return state.pendingIds.length > 0 && (state.stop?.kind === 'uncertain' || state.readFault || state.ackLossUsed);
    case 'observe-old-completion': return state.pendingIds.length > 0 && !state.trace.includes(event);
    case 'observe-different-turn': return state.stop !== null && !state.trace.includes(event);
    case 'native-user-intent': return state.pendingIds.length > 0 && !state.trustedNativeIntent;
    case 'native-new-completion': return state.activeTurn === 'native-new';
    case 'deadline': return state.pendingIds.length > 0 && state.trace.filter((item) => item === event).length < 2;
    case 'start-ack-lost': return state.pendingIds.length > 0 && !state.ackLossUsed;
    default: return false;
  }
}

/** Fold authorized inputs into an external receipt/intent ledger. */
export function stepOracle(previous, event) {
  if (!enabledEvents(previous, event)) throw new Error(`Illegal lifecycle event: ${event}`);
  const state = copy(previous);
  state.eventIndex++;
  state.trace.push(event);
  const authorize = () => {
    state.authorized = true;
    state.intentVersion++;
    state.stop = null;
    state.readFault = false;
    state.ambiguity = false;
    state.dueAt = state.now + ORACLE_CONTRACT.idleMs;
  };
  if (event.startsWith('queue-confirmed-')) {
    const index = Number(event.slice(-1)) - 1;
    state.pendingIds.push(QUEUED_IDS[index]);
    state.receipts.push({
      requestId: REQUEST_IDS[index], state: 'complete', operation: `send:${THREAD_ID}`,
      requestedAt: state.eventIndex, result: { status: 'queued', threadId: THREAD_ID, queuedId: QUEUED_IDS[index] }
    });
    authorize();
  } else switch (event) {
    case 'stop-ack':
    case 'stop-uncertain': {
      const uncertain = event === 'stop-uncertain';
      const turnId = state.activeTurn || 'old';
      state.stop = { kind: uncertain ? 'uncertain' : 'ack', requestId: 'stop_original', turnId, eventIndex: state.eventIndex };
      state.receipts.push({ requestId: 'stop_original', operation: `stop:${THREAD_ID}`,
        state: uncertain ? 'uncertain' : 'complete', requestedAt: state.eventIndex,
        result: uncertain ? undefined : { status: 'stop_requested', threadId: THREAD_ID, turnId } });
      state.authorized = false;
      state.intentVersion++;
      state.dueAt = null;
      state.ambiguity = false;
      break;
    }
    case 'read-hold':
      state.held = { owner: state.owner, intentVersion: state.intentVersion, eventIndex: state.eventIndex };
      state.heldUsed = true;
      break;
    case 'read-release': state.held = null; break;
    case 'read-timeout':
      // Only this observation failed. An already authorized idle deadline may
      // obtain a fresh observation; timeout never proves a mutation failed.
      state.held = null;
      state.readFault = true;
      break;
    case 'owner-replace':
      state.owner = OWNERS[++state.ownerIndex];
      state.dueAt = state.now + ORACLE_CONTRACT.idleMs;
      break;
    case 'restart':
      // Receipt recovery preserves identities and Stop; it does not submit work.
      state.dueAt = state.now + ORACLE_CONTRACT.idleMs;
      break;
    case 'reconcile-original':
      state.readFault = false;
      if (state.stop?.kind === 'uncertain') {
        state.stop.kind = 'ack';
        const receipt = state.receipts.find((item) => item.requestId === state.stop.requestId);
        receipt.state = 'complete';
        receipt.result = { status: 'stop_requested', threadId: THREAD_ID, turnId: state.stop.turnId };
        if (state.nativeIntentIndex > state.stop.eventIndex) authorize();
      }
      state.dueAt = state.now + ORACLE_CONTRACT.idleMs;
      break;
    case 'observe-old-completion': break;
    case 'observe-different-turn':
      // Existing implementation may treat this observation as a new native
      // intent after acknowledged Stop. Keep that policy ambiguity isolated.
      if (state.stop?.kind === 'ack') state.ambiguity = true;
      break;
    case 'native-user-intent':
      state.trustedNativeIntent = true;
      state.nativeIntentIndex = state.eventIndex;
      state.activeTurn = 'native-new';
      if (state.stop?.kind !== 'uncertain') authorize();
      break;
    case 'native-new-completion':
      state.activeTurn = null;
      state.dueAt = state.now + ORACLE_CONTRACT.idleMs;
      break;
    case 'deadline': state.now += ORACLE_CONTRACT.idleMs; break;
    case 'start-ack-lost': state.ackLossArmed = true; state.ackLossUsed = true; break;
  }
  state.history.push(view(state));
  return state;
}

function atEffect(state, effect) {
  const index = effect.eventIndex;
  if (!Number.isInteger(index) || index < 1 || index > state.eventIndex)
    violation(INVARIANTS.identity, 'Effect must identify its causal input index');
  return state.history[index];
}

/** Assert cumulative external observations; accepted effects survive lost ACK. */
export function assertObservations(state, { effects = [], calls = [], events = [] } = {}, { eligibleProgress = false, requireFreshReads = false } = {}) {
  if (calls.length > state.maxCalls) violation(INVARIANTS.budget, `More than ${state.maxCalls} port calls`);
  for (const call of calls) {
    if (/queue\/(add|enqueue)|turn\/start|turn\/steer|thread\/resume/.test(call.method || ''))
      violation(INVARIANTS.submission, `Unexpected submission/ownership mutation ${call.method}`);
  }
  const accepted = new Set();
  let firstUnusedCall = 0;
  for (const effect of effects) {
    const causal = atEffect(state, effect);
    if (requireFreshReads) {
      // Check necessary observations on the public port. This does not infer
      // which return value the implementation actually consumed.
      const generation = causal.trace.filter(event => event === 'restart').length;
      const matches = call => call.threadId === THREAD_ID && call.owner === causal.owner &&
        call.generation === generation && call.eventIndex <= effect.eventIndex &&
        state.history[call.eventIndex]?.now >= (causal.dueAt ?? causal.now) &&
        state.history[call.eventIndex]?.intentVersion === causal.intentVersion;
      const dispatch = calls.findIndex((call, index) => index >= firstUnusedCall &&
        call.method === 'thread/queue/start');
      const prior = dispatch < 0 ? [] : calls.slice(firstUnusedCall, dispatch).filter(matches);
      const idle = prior.findIndex(call => call.method === 'activeTurn');
      if (idle < 0 || !prior.slice(idle + 1).some(call => call.method === 'thread/queue/list') ||
          !matches(calls[dispatch]) || calls[dispatch].queuedSubmissionId !== effect.queuedSubmissionId ||
          calls[dispatch].eventIndex !== effect.eventIndex)
        violation(INVARIANTS.generation, 'Missing current-owner idle and head reads before dispatch');
      firstUnusedCall = dispatch + 1;
    }
    if (effect.method !== 'thread/queue/start')
      violation(INVARIANTS.submission, `Unexpected effect ${effect.method}`);
    if (!causal.pendingIds.includes(effect.queuedSubmissionId))
      violation(INVARIANTS.identity, 'Activation changed or invented the accepted queued identity');
    if (effect.requestId !== undefined && effect.requestId !== REQUEST_IDS[QUEUED_IDS.indexOf(effect.queuedSubmissionId)])
      violation(INVARIANTS.identity, 'Activation changed the original request-to-queue identity binding');
    if (effect.owner !== causal.owner)
      violation(INVARIANTS.owner, 'Effect reached a retired owner lifetime');
    if (effect.basis && (effect.basis.owner !== causal.owner || effect.basis.intentVersion !== causal.intentVersion))
      violation(INVARIANTS.generation, 'Held observation from an older owner or intent authorized an effect');
    if (causal.stop?.kind === 'uncertain')
      violation(INVARIANTS.uncertain, 'Unresolved Stop cannot authorize activation');
    if (!causal.authorized && !causal.ambiguity)
      violation(INVARIANTS.intent, 'Activation has no newer explicit authorization after Stop');
    if (causal.activeTurn)
      violation(INVARIANTS.deadline, 'Activation while an explicit native turn remains active');
    if (!causal.ambiguity && (causal.dueAt === null || causal.now < causal.dueAt))
      violation(INVARIANTS.deadline, 'Activation before the virtual idle grace elapsed');
    if (accepted.has(effect.queuedSubmissionId))
      violation(INVARIANTS.replay, 'An already accepted effect was repeated, regardless of ACK outcome');
    if (effect.accepted === true) {
      const firstPending = causal.pendingIds.find((id) => !accepted.has(id));
      if (firstPending !== effect.queuedSubmissionId)
        violation(INVARIANTS.identity, 'Activation did not preserve the original accepted head');
      accepted.add(effect.queuedSubmissionId);
    }
    if (!['acknowledged', 'lost', 'timeout'].includes(effect.ack))
      violation(INVARIANTS.identity, 'Effect acceptance and acknowledgment must be recorded separately');
  }
  // Emitted notifications are diagnostics, never an authorization source.
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  if (eligibleProgress) assertFiniteEligibleProgress(state, effects);
  return true;
}

// Finite first-head progress, after the adapter has settled a deadline input.
// This deliberately excludes held/failing observations, ownership replacement,
// recovery, Stop and uncertain acknowledgements. Those paths require their own
// recovery contracts. After a prior accepted activation, its resulting native
// turn's completion is not represented in this oracle, so no later-head
// liveness claim is made. Eligibility comes solely from the independent input
// ledger and observed accepted effects, never production lifecycle maps.
function assertFiniteEligibleProgress(state, effects) {
  const faultFreeEvents = new Set([
    'queue-confirmed-1', 'queue-confirmed-2', 'deadline',
    'observe-old-completion', 'native-user-intent', 'native-new-completion'
  ]);
  if (state.trace.at(-1) !== 'deadline' ||
      !state.trace.every(event => faultFreeEvents.has(event)) ||
      !state.authorized || state.stop || state.activeTurn || state.held ||
      state.readFault || state.dueAt === null || state.now < state.dueAt ||
      effects.some(effect => effect.accepted === true && effect.eventIndex < state.eventIndex)) return;
  const head = state.pendingIds[0];
  if (head && !effects.some(effect => effect.accepted === true &&
      effect.eventIndex === state.eventIndex && effect.queuedSubmissionId === head))
    violation(INVARIANTS.progress, 'Settled fault-free idle deadline did not activate its original accepted head');
}

/** Separately diagnose the acknowledged-Stop/new-observation policy ambiguity. */
export function assertPassiveAuthorization(state, observations = {}) {
  assertObservations(state, observations);
  for (const effect of observations.effects || []) {
    const causal = atEffect(state, effect);
    if (causal.ambiguity && !causal.authorized)
      violation(INVARIANTS.passive, 'Different-turn observation after acknowledged Stop lacks trusted new intent', true);
  }
  return true;
}
