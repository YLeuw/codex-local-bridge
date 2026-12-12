import { StopRequests } from '../../src/stop-requests.mjs';
import { StopAttempts } from '../../public/stop-attempts.js';
declare const stops: StopRequests;
stops.execute(
  'thread_A',
  { requestId: 'synthetic_stop_12345', turnId: 'turn_A' },
  async (original) => ({ turnId: original.turnId })
);
stops.execute('thread_A', { requestId: 'synthetic_stop_12345' }, async () => ({
  status: 'legacy'
}));
// @ts-expect-error Stop targets cannot be boolean flags.
stops.execute('thread_A', { requestId: 'synthetic_stop_12345', turnId: true }, async () => ({
  status: 'stopped'
}));
// @ts-expect-error Delivery identity is required before dispatch.
stops.execute('thread_A', { turnId: 'turn_A' }, async () => ({ status: 'stopped' }));
stops.execute(
  'thread_A',
  { requestId: 'synthetic_stop_12345', turnId: 'turn_A' },
  async (original) => {
    // @ts-expect-error The native action receives immutable original target identity.
    original.turnId = 'replacement';
  }
);
// @ts-expect-error A passive recovery request is scoped to a concrete chat ID.
stops.list(42);
// @ts-expect-error Recovery consumers must not change retained original Stop targets.
stops.list('thread_A').data[0].body.turnId = 'replacement';
// @ts-expect-error A journal port must support durable run and actual receipt entries.
new StopRequests({ journal: { entries: new Map() } });
const attempts = new StopAttempts(() => 'synthetic_stop_12345');
// @ts-expect-error Native turn identity is a string or the explicit goal null target.
attempts.begin('thread_A', false);
const attempt = attempts.begin('thread_A', null);
if (attempt) {
  // @ts-expect-error A Stop retry cannot retarget its original request.
  attempt.body.turnId = 'replacement';
  // @ts-expect-error A browser cannot invent completed delivery state.
  attempt.status = 'complete';
}
attempts.recover('thread_A', [
  {
    threadId: 'thread_A',
    body: { requestId: 'synthetic_stop_12345', turnId: null },
    // @ts-expect-error Only authoritative pending/uncertain/complete receipt states are recoverable.
    receipt: { state: 'delivered' }
  }
]);
import type { StopJournalPort } from '../../src/stop-requests.mjs';
declare const journalPort: StopJournalPort;
new StopRequests({ journal: journalPort });
// @ts-expect-error Recovered rows cannot promise arbitrary completed states.
const impossibleState: 'delivered' = stops.list('thread_A').data[0].receipt.state;
void impossibleState;
// @ts-expect-error Explicit new Stop still requires a concrete string/null native target.
attempts.beginNew('thread_A', false);
// @ts-expect-error Retry availability is queried by original request identity, never an index.
attempts.canRetry(1);
const freshStop = attempts.beginNew('thread_A', 'turn_A');
if (freshStop) {
  // @ts-expect-error Explicit new intent does not make its original body mutable.
  freshStop.body.requestId = 'replacement';
}
