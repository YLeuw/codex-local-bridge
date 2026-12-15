import test from 'node:test';
import assert from 'node:assert/strict';
import { QueueLifecycle } from '../src/queue-lifecycle.mjs';

const threadId = 'synthetic-proxy-thread';
const requestId = 'original-queue-request';
const queuedId = 'original-queued-submission';
const stopIntent = Object.freeze({ requestId: 'original-stop-request', turnId: 'old' });
const idleMs = 60_000;

// Freeze this different-turn recovery case independently of lifecycle state:
// acknowledged Stop permits one original activation; unresolved Stop permits none.
const cases = Object.freeze([
  Object.freeze({ state: 'complete', label: 'acknowledged', activations: 1 }),
  Object.freeze({ state: 'pending', label: 'pending', activations: 0 }),
  Object.freeze({ state: 'uncertain', label: 'uncertain', activations: 0 }),
]);

function fixture(stopState) {
  const receipts = [
    {
      id: requestId, state: 'complete', operation: `send:${threadId}`,
      requestedAt: '2026-01-01T00:00:01.000Z',
      result: { status: 'queued', threadId, queuedId },
    },
    {
      id: stopIntent.requestId, state: stopState, operation: `stop:${threadId}`,
      requestedAt: '2026-01-01T00:00:02.000Z',
      // The original intent targets old; an unresolved receipt has no confirmed result.
      result: stopState === 'complete'
        ? { status: 'stop_requested', threadId, turnId: stopIntent.turnId }
        : undefined,
    },
  ];
  const rows = [{ id: queuedId, clientUserMessageId: requestId }];
  const calls = [], attempts = [], acceptedEffects = [];
  const lifecycle = new QueueLifecycle({
    rpc: {
      epoch: 'synthetic-owner-A1',
      epochFor: () => 'synthetic-owner-A1',
      async request(method, params) {
        calls.push({ method, params: structuredClone(params) });
        if (method === 'thread/loaded/list') return { data: [], nextCursor: null };
        if (method === 'thread/queue/list') return { data: structuredClone(rows) };
        // COMPATIBILITY.md documents a new authoritative native turn as a proxy.
        // This synthetic current-route history establishes no human-action provenance.
        if (method === 'thread/turns/list')
          return { data: [{ id: 'different', status: 'completed' }] };
        if (method === 'thread/queue/start') {
          attempts.push(structuredClone(params));
          const index = rows.findIndex(row => row.id === params.queuedSubmissionId);
          if (index < 0) throw new Error('Original submission was already consumed');
          const [original] = rows.splice(index, 1);
          acceptedEffects.push({ threadId: params.threadId, queuedId: original.id,
            requestId: original.clientUserMessageId });
          return { turn: { id: 'synthetic-follow-up' } };
        }
        throw new Error(`Unexpected fixture RPC: ${method}`);
      },
    },
    config: {},
    getEditorQueue: () => undefined,
    getEditorHosts: () => undefined,
    // Keep later observations idle: non-repetition must depend on consuming the
    // original external row, rather than a permanently active synthetic turn.
    activeTurn: async () => { calls.push({ method: 'activeTurn' }); return null; },
    attach: async () => { calls.push({ method: 'attach' }); },
    isDisposed: () => false,
    queueIdleMs: idleMs,
  });
  return { lifecycle, calls, attempts, acceptedEffects,
    recover: () => lifecycle.recoverQueues(structuredClone(receipts)) };
}

// Recovery schedules advancement without awaiting it; drain only microtasks.
async function settle() {
  for (let index = 0; index < 80; index++) await Promise.resolve();
}

for (const scenario of cases) {
  test(`${scenario.label} Stop with passive different-turn history permits ${scenario.activations} original activation(s)`, { timeout: 30_000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(scenario.state);
    const expectedEffects = scenario.activations
      ? [{ threadId, queuedId, requestId }] : [];
    const expectedAttempts = scenario.activations
      ? [{ threadId, queuedSubmissionId: queuedId }] : [];
    const assertOutcome = () => {
      assert.deepEqual(f.acceptedEffects, expectedEffects);
      // Record attempts before backend acceptance, so fixture consumption cannot
      // conceal a repeated dispatch that the backend subsequently rejects.
      assert.deepEqual(f.attempts, expectedAttempts);
    };
    try {
      await f.recover();
      await settle();
      assert.deepEqual(f.attempts, [], 'History alone cannot skip idle grace');
      assert.ok(f.calls.some(call => call.method === 'thread/turns/list'), 'Exercise actual recovery history read');
      t.mock.timers.tick(idleMs - 1);
      await settle();
      assert.deepEqual(f.attempts, [], 'No activation before the complete virtual grace');
      t.mock.timers.tick(1);
      await settle();
      assertOutcome();

      for (let repeat = 0; repeat < 3; repeat++) {
        await f.recover();
        f.lifecycle.completed(threadId, stopIntent.turnId, 'completed');
        f.lifecycle.changed(threadId);
        f.lifecycle.idle(threadId);
        await settle();
        t.mock.timers.tick(idleMs);
        await settle();
        assertOutcome();
      }
      assert.equal(f.calls.filter(call => call.method === 'attach').length, 0,
        'Unloaded-thread recovery observes without acquiring a writer');
      assert.ok(f.calls.length <= 128, 'Keep the synthetic port trace bounded');
      assert.ok(f.calls.every(call => ['thread/loaded/list', 'thread/queue/list',
        'thread/turns/list', 'thread/queue/start', 'activeTurn'].includes(call.method)),
      'Recovery activates existing submissions without creating input');
    } finally {
      f.lifecycle.dispose();
      t.mock.timers.reset();
    }
  });
}
