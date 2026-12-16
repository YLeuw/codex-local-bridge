// @ts-check
import { EventEmitter } from 'node:events';
import { queueRowHash } from './journal.mjs';
/** @typedef {import('./lifecycle-contracts.js').QueuePorts} QueuePorts */

/** @param {Set<string>} seen @param {string|null|undefined} next */
function continuation(seen, next) {
  if (next == null) return;
  if (typeof next !== 'string' || !next || seen.has(next) || seen.size >= 100)
    throw Error('Invalid recovery continuation');
  seen.add(next);
  return next;
}

// Owns queue intent and deadlines; agent execution stays behind the supplied RPC.
export class QueueLifecycle extends EventEmitter {
  /** @param {QueuePorts} ports */
  constructor(ports) {
    super();
    this.rpc = ports.rpc;
    this.config = ports.config;
    this.getEditorQueue = ports.getEditorQueue;
    this.getEditorHosts = ports.getEditorHosts;
    this.activeTurn = ports.activeTurn;
    this.verifyTarget = ports.verifyTarget;
    this.attach = ports.attach;
    this.isDisposed = ports.isDisposed;
    /** @type {Set<string>} */
    this.waitingQueues = new Set();
    /** @type {Set<string>} */
    this.acceptedQueueThreads = new Set();
    /** @type {Map<string,Promise<unknown>>} */
    this.queueOperations = new Map();
    /** @type {Map<string,{timer:ReturnType<typeof setTimeout>,queuedId:string,ownerEpoch?:string|number}>} */
    this.queueTimers = new Map();
    this.queueIdleMs = ports.queueIdleMs;
    /** @type {Set<string>} */
    this.pausedQueues = new Set();
    /** @type {Map<string,string>} */
    this.stoppedQueueTurns = new Map();
    /** @type {Set<string>} */
    this.unresolvedStops = new Set();
    /** @type {Map<string,number>} */
    this.queueIntentVersions = new Map();
    /** @type {Promise<void>|null} */
    this.queueRecovery = null;
    this.recoveringQueues = false;
    /** @type {Set<string>} */
    this.nativeFallbackIds = new Set();
    /** @type {Set<string>} */
    this.nativeFallbackThreads = new Set();
    /** @type {Map<string, Map<string,string>>} */
    this.queueOwners = new Map();
    /** @type {Set<string>} */
    this.automaticHolds = new Set();
    this.closed = false;
    this.suspended = false;
  }
  get disposed() {
    return this.closed || this.isDisposed();
  }
  get editorQueue() {
    return this.getEditorQueue();
  }
  get editorHosts() {
    return this.getEditorHosts();
  }
  /** @param {string} id @param {string|undefined} turnId */
  started(id, turnId) {
    this.cancelQueueDeadline(id);
    if (
      this.pausedQueues.has(id) &&
      !this.unresolvedStops.has(id) &&
      turnId &&
      turnId !== this.stoppedQueueTurns.get(id)
    ) {
      this.resumeQueue(id);
      if (this.acceptedQueueThreads.has(id)) this.waitingQueues.add(id);
    }
  }
  /** @param {string} id */
  changed(id) {
    if (this.pausedQueues.has(id)) return;
    this.waitingQueues.add(id);
    this.advanceQueue(id);
  }
  /** @param {string} id */
  idle(id) {
    if (this.waitingQueues.has(id)) this.advanceQueue(id);
  }
  /** @param {string} id @param {string|undefined} turnId @param {string|undefined} status */
  completed(id, turnId, status) {
    if (status === 'completed') this.idle(id);
    else this.pauseQueue(id, turnId);
  }
  disconnect() {
    for (const id of this.queueTimers.keys()) this.cancelQueueDeadline(id);
  }
  dispose() {
    this.closed = true;
    this.disconnect();
    this.waitingQueues.clear();
    this.acceptedQueueThreads.clear();
    this.queueOwners.clear();
    this.automaticHolds.clear();
    this.unresolvedStops.clear();
    this.removeAllListeners();
  }
  /** @template T @param {string} id @param {()=>Promise<T>} action @returns {Promise<T>} */
  withQueue(id, action) {
    const previous = this.queueOperations.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    this.queueOperations.set(id, next);
    return next.finally(() => {
      if (this.queueOperations.get(id) === next) this.queueOperations.delete(id);
    });
  }

  /** @param {string} id */
  queueCanAdvance(id) {
    return (
      !this.disposed &&
      !this.suspended &&
      !this.recoveringQueues &&
      this.waitingQueues.has(id) &&
      !this.pausedQueues.has(id)
    );
  }

  /** @param {string} id @param {string} [turnId] */
  pauseQueue(id, turnId) {
    this.queueIntentVersions.set(id, (this.queueIntentVersions.get(id) || 0) + 1);
    this.waitingQueues.delete(id);
    this.pausedQueues.add(id);
    if (turnId) this.stoppedQueueTurns.set(id, turnId);
    this.cancelQueueDeadline(id);
  }

  /** @param {string} id */
  resumeQueue(id) {
    this.queueIntentVersions.set(id, (this.queueIntentVersions.get(id) || 0) + 1);
    const paused = this.pausedQueues.delete(id);
    this.stoppedQueueTurns.delete(id);
    this.unresolvedStops.delete(id);
    if (paused) this.emit('event', { method: 'bridge/queueResumed', params: { threadId: id } });
  }

  /** @param {string} id */
  cancelQueueDeadline(id) {
    clearTimeout(this.queueTimers.get(id)?.timer);
    this.queueTimers.delete(id);
  }

  /** @param {string} id @param {string} queuedId @param {string|undefined|null} digest */
  rememberOwner(id, queuedId, digest) {
    if (!digest) return;
    const rows = this.queueOwners.get(id) ?? new Map();
    rows.set(queuedId, digest);
    this.queueOwners.set(id, rows);
  }

  /** @param {string} id @param {string} queuedId */
  needsAccountReview(id, queuedId) {
    return Boolean(this.rpc.beginDelivery && !this.queueOwners.get(id)?.has(queuedId));
  }

  /** @param {string} id @param {string} queuedId @param {()=>boolean} current */
  async startHead(id, queuedId, current) {
    if (this.needsAccountReview(id, queuedId))
      throw Error('Check the Codex account and queued message before choosing Send now.');
    if (this.automaticHolds.has(queueRowHash(id, queuedId)))
      throw Error(
        'A manual delivery may already have reached Codex. Check the original chat before resending.'
      );
    const expectedOwner = this.queueOwners.get(id)?.get(queuedId);
    const start = async () => {
      // A Stop or handoff can arrive during the account lookup.
      if (current())
        await this.rpc.request('thread/queue/start', {
          threadId: id,
          queuedSubmissionId: queuedId
        });
    };
    if (!expectedOwner) return start();
    if (!this.rpc.beginDelivery)
      throw Error('Cannot verify the queued account on this connection.');
    const dispatch = await this.rpc.beginDelivery(id, { expectedOwner });
    if (this.verifyTarget && current()) await this.verifyTarget(id);
    await dispatch(start);
  }

  /** @param {string} id */
  advanceQueue(id) {
    const intentVersion = this.queueIntentVersions.get(id) || 0;
    const ownerEpoch = this.rpc.epochFor?.(id) ?? this.rpc.epoch;
    const current = () =>
      this.queueCanAdvance(id) &&
      (this.queueIntentVersions.get(id) || 0) === intentVersion &&
      (this.rpc.epochFor?.(id) ?? this.rpc.epoch) === ownerEpoch;
    this.withQueue(id, async () => {
      if (!current()) return;
      const active = await this.activeTurn(id);
      if (!current()) return;
      if (active) {
        this.cancelQueueDeadline(id);
        return;
      }
      const { data } = await this.rpc.request('thread/queue/list', { threadId: id, limit: 1 });
      // Stop and an explicit later Queue may both happen while a read waits.
      // A resumed boolean state does not authorize an older read to act again.
      if (!current()) return;
      if (!data.length) {
        this.waitingQueues.delete(id);
        this.acceptedQueueThreads.delete(id);
        this.nativeFallbackThreads.delete(id);
        this.cancelQueueDeadline(id);
        return;
      }
      // Another row's receipt cannot authorize the head, even on a failed native queue.
      if (this.needsAccountReview(id, data[0].id)) {
        this.cancelQueueDeadline(id);
        return;
      }
      if (
        this.nativeFallbackIds.has(data[0].clientUserMessageId || '') ||
        this.nativeFallbackThreads.has(id)
      ) {
        this.cancelQueueDeadline(id);
        await this.startHead(id, data[0].id, current);
        return;
      }
      const deadline = this.queueTimers.get(id);
      if (deadline?.queuedId === data[0].id && deadline.ownerEpoch === ownerEpoch) return;
      this.cancelQueueDeadline(id);
      // The native consumer gets a full idle minute before the Bridge helps.
      // Atomically start the existing submission so two clients cannot duplicate it.
      const queuedId = data[0].id;
      const timer = setTimeout(() => {
        if (this.queueTimers.get(id)?.timer !== timer) return;
        this.queueTimers.delete(id);
        if (!current()) return;
        this.withQueue(id, async () => {
          if (!current()) return;
          const active = await this.activeTurn(id);
          if (!current() || active) return;
          const page = await this.rpc.request('thread/queue/list', { threadId: id, limit: 1 });
          if (!current() || page.data[0]?.id !== queuedId) return;
          await this.startHead(id, queuedId, current);
        }).catch((e) =>
          this.emit('event', {
            method: 'bridge/queueDeferred',
            params: { threadId: id, message: e.message }
          })
        );
      }, this.queueIdleMs);
      timer.unref?.();
      this.queueTimers.set(id, { timer, queuedId, ownerEpoch });
    }).catch((error) => {
      if (current())
        this.emit('event', {
          method: 'bridge/queueDeferred',
          params: {
            threadId: id,
            message:
              error?.code === 'account_changed'
                ? 'Return to the original Codex account and workspace to start this queued message.'
                : 'Could not verify queue activation. Check the original chat before retrying.'
          }
        });
    });
  }

  /** @param {Iterable<import('./lifecycle-contracts.js').QueueReceipt>} entries */
  recoverQueues(entries) {
    if (this.queueRecovery) return this.queueRecovery;
    this.recoveringQueues = true;
    const recoveryVersions = new Map();
    const recovery = this.restoreQueues([...entries], recoveryVersions).catch((error) => {
      for (const id of this.waitingQueues)
        if (recoveryVersions.get(id) === (this.queueIntentVersions.get(id) || 0))
          this.pauseQueue(id);
      throw error;
    });
    this.queueRecovery = recovery.finally(() => {
      this.recoveringQueues = false;
      this.queueRecovery = null;
      for (const id of this.waitingQueues) if (!this.pausedQueues.has(id)) this.advanceQueue(id);
    });
    return this.queueRecovery;
  }

  /**
   * @param {import('./lifecycle-contracts.js').QueueReceipt[]} entries
   * @param {Map<string,number>} [recoveryVersions]
   */
  async restoreQueues(entries, recoveryVersions = new Map()) {
    // A web restart can drop the completion listener while Codex is still
    // running. Only resume observing queues this Bridge previously accepted.
    /** @type {Map<string,{paused:boolean,turnId?:string,unresolved?:boolean}>} */
    const intents = new Map();
    const ordered = entries
      .filter(
        (entry) =>
          entry.state === 'complete' ||
          (['pending', 'uncertain'].includes(entry.state) && entry.operation?.startsWith('stop:'))
      )
      .sort((a, b) =>
        String(a.requestedAt || a.at || '').localeCompare(String(b.requestedAt || b.at || ''))
      );
    for (const entry of ordered) {
      const match = /^(stop|send|queue|goal|resume-goal):([a-zA-Z0-9_-]{1,120})$/.exec(
        entry.operation || ''
      );
      if (!match) continue;
      const [, operation, id] = match,
        status = entry.result?.status;
      if (operation === 'stop' && entry.state !== 'complete')
        // The Stop may already have reached Codex. Its result/target is not
        // confirmed, so passive native activity cannot clear this pause.
        intents.set(id, { paused: true, unresolved: true });
      else if (operation === 'stop' && ['stop_requested', 'goal_paused'].includes(status || ''))
        intents.set(id, { paused: true, turnId: entry.result?.turnId });
      else if (
        intents.has(id) &&
        ((operation === 'send' && status === 'queued') ||
          (operation === 'queue' && status === 'start') ||
          status === 'goal_resumed')
      )
        intents.set(id, { ...intents.get(id), paused: false });
    }
    for (const [id, intent] of intents)
      if (intent.paused) {
        if (intent.unresolved) this.unresolvedStops.add(id);
        else this.unresolvedStops.delete(id);
        this.pauseQueue(id, intent.turnId);
      } else this.resumeQueue(id);
    /** @type {Map<string,Set<string>>} */
    const accepted = new Map();
    for (const { state, result, ownerDigest, queueRowHash: held } of entries) {
      if (held && (state === 'pending' || state === 'uncertain')) this.automaticHolds.add(held);
      if (
        state !== 'complete' ||
        result?.status !== 'queued' ||
        typeof result.threadId !== 'string' ||
        typeof result.queuedId !== 'string'
      )
        continue;
      // Remember the explicit Bridge Queue even if its native owner reconnects
      // after the loaded-thread snapshot. This alone never starts a message;
      // a later authoritative new native turn can re-arm its idle observer.
      this.acceptedQueueThreads.add(result.threadId);
      this.rememberOwner(result.threadId, result.queuedId, ownerDigest);
      const ids = accepted.get(result.threadId) || new Set();
      ids.add(result.queuedId);
      accepted.set(result.threadId, ids);
    }
    // A broad lookup failure belongs to this recovery attempt, not to an
    // explicit Queue that arrived while its reads were still outstanding.
    for (const id of new Set([...this.waitingQueues, ...accepted.keys()]))
      recoveryVersions.set(id, this.queueIntentVersions.get(id) || 0);
    const nativeFailures = new Set((await this.editorQueue?.failedThreads?.()) || []);
    if (this.disposed) return;
    if (!accepted.size && !nativeFailures.size) return;
    const inspected = new Set();
    /** @param {string} id @param {boolean} observeQueue @param {boolean} loaded @param {()=>boolean} current */
    const inspect = async (id, observeQueue, loaded, current) => {
      try {
        if (loaded && observeQueue) {
          try {
            await this.attach(id);
          } catch (error) {
            if (
              error &&
              typeof error === 'object' &&
              'code' in error &&
              error.code === 'other_owner'
            )
              return;
            throw error;
          }
        }
        const { data } = await this.rpc.request('thread/turns/list', {
          threadId: id,
          limit: 1,
          sortDirection: 'desc',
          itemsView: 'notLoaded'
        });
        if (!current()) return;
        const latest = data[0],
          intent = intents.get(id),
          explicitResume =
            intent?.paused === false &&
            (intent.unresolved || intent.turnId === latest?.id) &&
            latest?.status === 'interrupted';
        if (latest && !['completed', 'inProgress'].includes(latest.status) && !explicitResume) {
          this.pauseQueue(id, latest.id);
          return;
        }
        if (
          intent?.paused &&
          intent.turnId &&
          latest?.id !== intent.turnId &&
          ['completed', 'inProgress'].includes(latest?.status)
        )
          this.resumeQueue(id);
        if (observeQueue && !this.pausedQueues.has(id)) {
          this.waitingQueues.add(id);
          this.advanceQueue(id);
        }
      } catch (error) {
        if (!current()) return;
        this.pauseQueue(id);
        this.emit('event', {
          method: 'bridge/queueDeferred',
          params: {
            threadId: id,
            message: 'Could not verify the native queue state. Its messages remain paused.'
          }
        });
      }
    };
    // Recovery can find a receipt on any page. This only re-arms observation.
    // Activation still reads the current head and checks that row's own account.
    /** @param {string} id @param {boolean} loaded */
    const recoverOne = async (id, loaded) => {
      if (inspected.has(id) || (!accepted.has(id) && !nativeFailures.has(id))) return;
      inspected.add(id);
      const intent = this.queueIntentVersions.get(id) || 0;
      const owner = this.rpc.epochFor?.(id) ?? this.rpc.epoch;
      const current = () =>
        !this.disposed &&
        (this.queueIntentVersions.get(id) || 0) === intent &&
        (this.rpc.epochFor?.(id) ?? this.rpc.epoch) === owner;
      const ids = accepted.get(id);
      let found = false;
      if (ids) {
        const seen = new Set();
        /** @type {string|null|undefined} */
        let cursor;
        try {
          do {
            const page = await this.rpc.request('thread/queue/list', {
              threadId: id,
              limit: 50,
              ...(cursor ? { cursor } : {})
            });
            if (!current()) return;
            found = page.data.some((row) => ids.has(row.id));
            if (found) break;
            cursor = continuation(seen, page.nextCursor);
          } while (cursor);
        } catch {
          if (!current()) return;
          this.pauseQueue(id);
          this.emit('event', {
            method: 'bridge/queueDeferred',
            params: {
              threadId: id,
              message: 'Could not verify the saved queue. Its messages remain paused.'
            }
          });
          return;
        }
      }
      if (!found && !nativeFailures.has(id)) return;
      if (loaded && found && this.config.nativeServerQueue === true)
        this.editorHosts?.observeServerQueue?.(id).catch(() => {});
      // A native queue may outlive its editor. Read history passively in that case.
      await inspect(id, found, loaded, current);
    };
    const loadedPages = new Set();
    /** @type {string|null|undefined} */
    let cursor;
    do {
      if (this.disposed) return;
      const page = await this.rpc.request('thread/loaded/list', { cursor, limit: 100 });
      for (const id of page.data) {
        if (this.disposed) return;
        await recoverOne(id, true);
      }
      cursor = continuation(loadedPages, page.nextCursor);
    } while (cursor);
    for (const id of new Set([...nativeFailures, ...accepted.keys()])) {
      if (this.disposed) return;
      await recoverOne(id, false);
    }
  }
}
