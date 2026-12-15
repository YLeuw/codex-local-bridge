import { QueueLifecycle } from '../../src/queue-lifecycle.mjs';

const THREAD = 'thread';
const OWNERS = ['A1', 'B2', 'A3'];
export const IDLE_MS = 10;

// The fixture owns observations, receipts and accepted effects independently of
// QueueLifecycle. It never reads its waiting, paused or in-flight state maps.
export function createAdapter({ clock, fault, loaded = true } = {}) {
  if (!clock || typeof clock.tick !== 'function')
    throw new TypeError('createAdapter requires a mock clock with tick(ms)');
  const calls = [], effects = [], events = [], receipts = [], rows = [], inputs = [];
  const errors = [];
  let eventIndex = 0, ownerIndex = 0, generation = 0, now = 0;
  let latest = { id: 'old', status: 'completed' }, active = null;
  let held = null, holdNextRead = false, loseNextAck = fault === 'lost-ack';
  let stopTarget = 'old';
  let lifecycle;
  const owner = () => OWNERS[ownerIndex];
  const record = (method, params = {}) => {
    if (calls.length >= 128) {
      const error = new Error('Trace exceeded 128 supplied lifecycle port calls');
      error.invariantId = 'adapter-port-bound';
      errors.push(error);
      throw error;
    }
    const call = { eventIndex, method, owner: owner(), generation, now, ...params };
    calls.push(call);
    return call;
  };
  const stamp = () => new Date(eventIndex * 1000).toISOString();
  const receipt = (id, operation, state, result) => ({
    id, operation: `${operation}:${THREAD}`, state, requestedAt: stamp(), at: stamp(), result
  });
  function makeLifecycle() {
    const instance = new QueueLifecycle({
      rpc: {
        get epoch() { return owner(); },
        epochFor: () => owner(),
        async request(method, params) {
          const call = record(method, params);
          let reply;
          if (method === 'thread/loaded/list') reply = { data: loaded ? [THREAD] : [], nextCursor: null };
          else if (method === 'thread/turns/list') reply = { data: [{ ...latest }] };
          else if (method === 'thread/queue/list') {
            reply = { data: rows.map(row => ({ ...row })), nextCursor: null };
          } else if (method === 'thread/queue/start') {
            const rowIndex = rows.findIndex(row => row.id === params.queuedSubmissionId);
            const accepted = rowIndex >= 0;
            const row = accepted ? rows.splice(rowIndex, 1)[0] : null;
            const ack = accepted && loseNextAck ? 'lost' : 'acknowledged';
            const effect = {
              ...call, queuedSubmissionId: params.queuedSubmissionId,
              requestId: row?.clientUserMessageId,
              accepted, ack
            };
            effects.push(effect);
            if (accepted) {
              active = { id: `effect_${params.queuedSubmissionId}` };
              latest = { ...active, status: 'inProgress' };
            }
            if (ack === 'lost') {
              loseNextAck = false;
              throw new Error('Synthetic accepted activation lost its acknowledgement');
            }
            reply = accepted ? { turn: { ...active } } : { alreadyStarted: true };
          } else throw new Error(`Unexpected lifecycle RPC: ${method}`);
          return reply;
        }
      },
      config: {},
      getEditorQueue: () => undefined,
      getEditorHosts: () => undefined,
      activeTurn: async threadId => {
        const call = record('activeTurn', { threadId });
        const reply = active ? { ...active } : null;
        if (holdNextRead) {
          holdNextRead = false;
          return new Promise((resolve, reject) => { held = { resolve, reject, reply, call }; });
        }
        return reply;
      },
      attach: async threadId => { record('attach', { threadId }); },
      isDisposed: () => false,
      queueIdleMs: IDLE_MS
    });
    instance.on('event', event => events.push({ eventIndex, ...event }));
    return instance;
  }
  lifecycle = makeLifecycle();
  // Bounded microtask draining, rather than a real timer or live actor.
  async function settle() {
    for (let i = 0; i < 80; i++) await Promise.resolve();
    if (errors.length) throw errors[0];
  }
  function recover() {
    lifecycle.recoverQueues(receipts.map(entry => structuredClone(entry))).catch(error => errors.push(error));
  }
  async function step(event) {
    eventIndex++;
    inputs.push({ eventIndex, event, owner: owner(), generation, now });
    const queued = /^queue-confirmed-([12])$/.exec(event);
    if (queued) {
      const index = queued[1], requestId = `request_${index}`, queuedId = `queued_${index}`;
      if (receipts.some(entry => entry.id === requestId)) throw new Error('Original queue identity already confirmed');
      // Input represents an already accepted external queue entry, not an add RPC.
      rows.push({ id: queuedId, clientUserMessageId: requestId });
      receipts.push(receipt(requestId, 'send', 'complete', { threadId: THREAD, queuedId, status: 'queued' }));
      lifecycle.resumeQueue(THREAD);
      lifecycle.changed(THREAD);
    } else switch (event) {
      case 'stop-ack':
      case 'stop-uncertain': {
        const state = event === 'stop-ack' ? 'complete' : 'uncertain';
        stopTarget = latest.id;
        receipts.push(receipt('stop_original', 'stop', state,
          state === 'complete' ? { threadId: THREAD, turnId: latest.id, status: 'stop_requested' } : undefined));
        lifecycle.pauseQueue(THREAD, latest.id);
        // Recovery is the public port for restoring unresolved Stop authority.
        if (state === 'uncertain') recover();
        break;
      }
      case 'read-hold':
        if (held || holdNextRead) throw new Error('Only one held read is allowed');
        holdNextRead = true;
        lifecycle.changed(THREAD);
        break;
      case 'read-release':
      case 'read-timeout': {
        if (!held) throw new Error('No read is held');
        const pending = held;
        held = null;
        if (event === 'read-release') pending.resolve(pending.reply);
        else pending.reject(new Error('Synthetic passive read timeout'));
        break;
      }
      case 'owner-replace':
        if (ownerIndex === OWNERS.length - 1) throw new Error('Owner lifetime bound exceeded');
        ownerIndex++;
        lifecycle.disconnect();
        break;
      case 'restart':
        lifecycle.dispose();
        generation++;
        lifecycle = makeLifecycle();
        recover();
        break;
      case 'reconcile-original': {
        const original = [...receipts].reverse().find(entry => entry.operation === `stop:${THREAD}` && entry.state === 'uncertain');
        if (original) {
          original.state = 'complete';
          original.at = stamp();
          original.result = { threadId: THREAD, turnId: stopTarget, status: 'stop_requested' };
        }
        recover();
        break;
      }
      case 'observe-old-completion':
        if (!active) latest = { id: 'old', status: 'completed' };
        lifecycle.completed(THREAD, 'old', 'completed');
        break;
      case 'observe-different-turn':
        latest = { id: 'different', status: 'completed' };
        recover();
        break;
      case 'native-user-intent':
        active = { id: 'native-new' };
        latest = { ...active, status: 'inProgress' };
        lifecycle.started(THREAD, active.id);
        break;
      case 'native-new-completion':
        active = null;
        latest = { id: 'native-new', status: 'completed' };
        lifecycle.completed(THREAD, latest.id, latest.status);
        break;
      case 'start-ack-lost': loseNextAck = true; break;
      case 'deadline':
        now += IDLE_MS;
        clock.tick(IDLE_MS);
        break;
      default: throw new Error(`Unknown lifecycle input: ${event}`);
    }
    await settle();
    return snapshot();
  }
  function snapshot() {
    return structuredClone({ effects, calls, events, receipts, inputs,
      diagnostics: { eventIndex, owner: owner(), generation, now, held: !!held,
        readArmed: holdNextRead, pendingIds: rows.map(row => row.id) } });
  }
  function dispose() {
    lifecycle.dispose();
    if (held) { held.reject(new Error('Fixture disposed')); held = null; }
  }
  return { step, snapshot, dispose };
}
