import type { QueuePorts, RequestPorts } from '../../src/lifecycle-contracts.js';

declare const queue: QueuePorts;
queue.rpc.request('thread/queue/start', { threadId: 'fixture', queuedSubmissionId: 'queued' });
// @ts-expect-error Automatic queue activation must not gain a steer operation.
queue.rpc.request('turn/steer', { threadId: 'fixture' });
// @ts-expect-error An active turn port returns a turn identity, not text.
const wrongActiveTurn: QueuePorts['activeTurn'] = async () => 'running';

declare const requests: RequestPorts;
requests.send('fixture', { text: 'answer', mode: 'queue', requestId: 'receipt' });
// @ts-expect-error Saved answers use Queue, never automatic Steer.
requests.send('fixture', { text: 'answer', mode: 'steer', requestId: 'receipt' });
void wrongActiveTurn;

import { queueControls } from '../../src/queue-controls.mjs';
// @ts-expect-error capability readiness must not accept textual booleans.
queueControls([], { nativeControls: 'false' });
// @ts-expect-error queued input must have a concrete input kind.
queueControls([{ id: 'fixture', input: [{ text: 'missing kind' }] }], {});

// @ts-expect-error capability readiness is a boolean, not a numeric flag.
queueControls([], { nativeDispatch: 1 });

// A queue start must identify the original native submission, never reconstructed text.
// @ts-expect-error Missing submission identity must not reach the native write boundary.
queue.rpc.request('thread/queue/start', { threadId: 'fixture' });
// @ts-expect-error Native submission identities are strings, not browser numeric indexes.
queue.rpc.request('thread/queue/start', { threadId: 'fixture', queuedSubmissionId: 1 });
// @ts-expect-error A passive list has no writer-acquisition flag.
queue.rpc.request('thread/queue/list', { threadId: 'fixture', acquireWriter: true });
// @ts-expect-error Loaded-thread pagination is not a request to attach a particular thread.
queue.rpc.request('thread/loaded/list', { threadId: 'fixture' });

import type { QueueObservationRpc, QueueReceipt } from '../../src/lifecycle-contracts.js';
// A full queue port may be narrowed for observation without granting activation.
const observation: QueueObservationRpc = queue.rpc;
observation.request('thread/queue/list', { threadId: 'fixture', limit: 1 });
observation.request('thread/turns/list', {
  threadId: 'fixture',
  itemsView: 'notLoaded',
  sortDirection: 'desc'
});
observation.request('thread/loaded/list', { cursor: null, limit: 100 });
// @ts-expect-error Passive observation cannot activate even a fully identified queued message.
observation.request('thread/queue/start', { threadId: 'fixture', queuedSubmissionId: 'queued' });
// @ts-expect-error An observation port does not expose writer attachment.
observation.attach('fixture');
// @ts-expect-error Delivery uncertainty remains distinct from confirmed completion.
const inventedReceipt: QueueReceipt = { state: 'sent' };
void inventedReceipt;

// @ts-expect-error A passive client cannot be wired into a port that starts work.
const activation: QueuePorts['rpc'] = observation;
// @ts-expect-error A receipt without a state cannot prove a delivery outcome.
const missingState: QueueReceipt = { id: 'synthetic' };
// @ts-expect-error A status flag is not an owner lifetime.
const wrongEpoch: QueueObservationRpc['epochFor'] = () => true;
void activation;
void missingState;
void wrongEpoch;

type Outcomes = Record<QueueReceipt['state'], string>;
const labels: Outcomes = {
  pending: 'waiting',
  complete: 'confirmed',
  uncertain: 'check original',
  rejected: 'refused'
};
// @ts-expect-error A consumer that loses the uncertain outcome is incomplete.
const optimistic: Outcomes = { pending: 'waiting', complete: 'sent', rejected: 'refused' };
void labels;
void optimistic;

import type { RequestSnapshot } from '../../src/lifecycle-contracts.js';
// @ts-expect-error An inventory without its native-engine owner cannot reconcile requests.
const unscopedInventory: RequestSnapshot = { threadIds: ['fixture'], requestIds: [], complete: true };
void unscopedInventory;
const scopedInventory: RequestSnapshot = { ownerId: 'synthetic-engine', threadIds: ['fixture'], requestIds: [], complete: true };
// @ts-expect-error Engine identity cannot be supplied as a numeric request ID.
const numericOwnerInventory: RequestSnapshot = { ownerId: 17, threadIds: ['fixture'], requestIds: [], complete: true };
void scopedInventory;
void numericOwnerInventory;

// @ts-expect-error Missing completeness must not imply a destructive complete inventory.
const incompleteContract: RequestSnapshot = { ownerId: 'synthetic-engine', threadIds: ['fixture'], requestIds: [] };
// @ts-expect-error Completeness is an explicit boolean, never a truthy textual flag.
const textualCompleteness: RequestSnapshot = { ownerId: 'synthetic-engine', threadIds: ['fixture'], requestIds: [], complete: 'true' };
void incompleteContract;
void textualCompleteness;
