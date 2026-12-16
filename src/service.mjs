import { EventEmitter } from 'node:events';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError, recordQueueOwner, queueRowHash } from './journal.mjs';
import { SavedQuestions } from './saved-questions.mjs';
import { supportsQueueTarget } from '../editor-owner/native-admission.cjs';
import { QueueLifecycle } from './queue-lifecycle.mjs';
import { RequestLifecycle } from './request-lifecycle.mjs';
import { checkId, checkText } from './validation.mjs';
export { checkId, checkText } from './validation.mjs';
import { messageInput, readUploadedImage } from './uploads.mjs';
import { RUNTIME } from './config.mjs';
import { ItemHistory } from './item-history.mjs';
import { mergeHistory } from './merge-history.mjs';
import {
  visibleChildEvent,
  visibleChildItem,
  nativeAgentLinks,
  ChildOutputVisibility
} from './child-output.mjs';
import { ThreadStatus } from './thread-status.mjs';
import fs from 'node:fs/promises';
import { nativeFallbackInput } from './native-fallback-input.mjs';
import { queueControls, inputRevision, editableQueueText } from './queue-controls.mjs';
import { withQueueDispatch } from './queue-dispatch.mjs';
import { nativeReviewOwner, validateReviewRequest } from './native-review.mjs';
import { isContinuableNativeReview, isNativePrecaution } from '../public/review-state.js';
import { nativeModels, modelSettingsRevision, selectedModelSettings } from './model-settings.mjs';

const textInput = (text) => [{ type: 'text', text, text_elements: [] }];
export function limitOutput(value) {
  if (Array.isArray(value)) return value.map(limitOutput);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, limitOutput(v)]));
  if (typeof value === 'string' && value.length > 18000)
    return value.slice(0, 9000) + '\n[…display shortened…]\n' + value.slice(-9000);
  return value;
}

export class BridgeService extends EventEmitter {
  async readReview(id) {
    checkId(id);
    const owner = await nativeReviewOwner(this.editorHosts, id);
    return { review: owner?.review || null };
  }
  async reviewPresentation(id, turn) {
    if (!isNativePrecaution(turn)) return false;
    const explanation = turn.error?.misalignment?.detailedExplanation;
    if (typeof explanation === 'string' && explanation.trim() && !isContinuableNativeReview(turn))
      return false;
    try {
      const { review } = await this.readReview(id);
      // Ordinary turn summaries can omit the entire misalignment object.
      // The matching native review supplies the authoritative continuation state.
      if (review?.turnId === turn.id && review.canContinue === true) return true;
    } catch {
      // A connection failure does not turn a known paused review into an ended
      // chat. Action availability is checked independently by the native adapter.
    }
    return isContinuableNativeReview(turn);
  }
  async confirmReview(id, body) {
    const request = {
      threadId: id,
      turnId: body.turnId,
      revision: body.revision,
      acknowledged: body.acknowledged,
      action: body.action ?? 'continue'
    };
    validateReviewRequest(request);
    const owner = await nativeReviewOwner(this.editorHosts, id);
    if (
      !owner ||
      !owner.review.canContinue ||
      owner.review.turnId !== request.turnId ||
      owner.review.revision !== request.revision
    )
      throw new HttpError(409, 'The native review changed. Read the current findings again.');
    if (request.action === 'send-to-chat' && owner.review.canSendToChat !== true)
      throw new HttpError(409, 'This native connection cannot send the full review findings yet.');
    return this.editorHosts.request(owner.file, 'confirmReview', request);
  }
  constructor(
    rpc,
    config,
    {
      savedQuestions = new SavedQuestions(),
      previousService,
      requestScope = crypto.randomUUID(),
      queueIdleMs = 60000,
      editorQueue,
      editorDrafts,
      bridgeDrafts,
      editorHosts,
      journal,
      statusOptions
    } = {}
  ) {
    super();
    this.disposed = false;
    this.rpcListeners = [];
    const listen = (event, listener) => {
      rpc.on(event, listener);
      this.rpcListeners.push([event, listener]);
    };
    this.rpc = rpc;
    this.config = config;
    this.subscribed = new Map();
    // The upstream state index can lag a successful creation. Retain only
    // bounded metadata until it appears there; never store the prompt here.
    this.recentCreations = new Map();
    this.savedQuestions = savedQuestions;
    this.editorQueue = editorQueue;
    this.editorHosts = editorHosts;
    this.journal = journal;
    this.editorDrafts = editorDrafts;
    this.bridgeDrafts = bridgeDrafts;
    this.legacyHistory = new Set();
    this.historyThreads = new Map();
    this.itemHistory = new ItemHistory(rpc, {
      completeTurn: (id, turn) => this.recoverProjectedTurn(id, turn)
    });
    this.queues = new QueueLifecycle({
      rpc,
      config,
      getEditorQueue: () => this.editorQueue,
      getEditorHosts: () => this.editorHosts,
      queueIdleMs,
      activeTurn: (id) => this.activeTurn(id, () => {}, true),
      verifyTarget: (id) => this.requireQueueTarget(id),
      attach: async (id) => {
        await this.requireQueueTarget(id);
        return this.attach(id);
      },
      isDisposed: () => this.disposed
    });
    this.queues.on('event', (event) => this.emit('event', event));
    this.settings = new Map();
    this.mediaItems = new Map();
    const requestPorts = {
      rpc,
      savedQuestions,
      requestScope,
      read: (id) => this.read(id),
      send: (id, input) => this.send(id, input)
    };
    if (
      rpc.hub &&
      previousService?.rpc.hub === rpc.hub &&
      !previousService.disposed &&
      !previousService.requestsTransferred
    ) {
      this.requests = previousService.requests;
      this.requests.rebind(requestPorts);
      previousService.requestsTransferred = true;
    } else {
      this.requests = new RequestLifecycle(requestPorts);
    }
    this.requests.on('event', (event) => this.emit('event', event));
    this.active = new Map();
    this.completedTurnEvidence = new Map();
    this.liveItems = new Map();
    this.agentLinks = new Map();
    this.childVisibility = new ChildOutputVisibility();
    this.threadStatuses = new ThreadStatus(rpc, {
      describe: async (id) => {
        const [goal, turns] = await Promise.allSettled([
          rpc.request('thread/goal/get', { threadId: id }, 2000),
          rpc.request(
            'thread/turns/list',
            { threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' },
            2000
          )
        ]);
        const summary = {};
        if (goal.status === 'fulfilled') summary.goalStatus = goal.value?.goal?.status || null;
        if (turns.status === 'fulfilled') {
          const latest = turns.value?.data?.[0];
          summary.reviewRequired = await this.reviewPresentation(id, latest);
        }
        return summary;
      },
      changed: () => this.emit('event', { method: 'bridge/statusesChanged', params: {} }),
      ...statusOptions,
      evidence: (id) => ({
        active: this.active.get(id),
        completed: this.completedTurnEvidence.get(id)
      }),
      review: (id, turn) => this.reviewPresentation(id, turn)
    });
    listen('routeChanged', (id) => {
      this.threadStatuses.unavailable(id);
      this.childVisibility.forget(id);
      this.completedTurnEvidence.delete(id);
      this.subscribed.delete(id);
      this.active.delete(id);
      this.liveItems.delete(id);
      this.settings.delete(id);
      this.emit('event', {
        method: 'bridge/ownerChanged',
        params: { threadId: id, connected: Boolean(rpc.hub?.routes.has(id)) }
      });
    });
    listen('notification', (m) => {
      // Legacy mirrors duplicate native item events, sometimes with a full tool result.
      if (m.method.startsWith('codex/event/')) return;
      const p = m.params || {};
      if (m.method === 'thread/archived') this.recentCreations.delete(p.threadId);
      if (m.method === 'thread/name/updated' && this.recentCreations.has(p.threadId))
        this.recentCreations.get(p.threadId).name =
          typeof p.threadName === 'string' ? p.threadName : 'New chat';
      if (m.method === 'thread/settings/updated' && p.threadId)
        this.settings.set(p.threadId, p.threadSettings);
      if (m.method === 'turn/started' && p.threadId) this.queues.started(p.threadId, p.turn?.id);
      if (m.method === 'thread/queue/changed' && p.threadId) this.queues.changed(p.threadId);
      if (m.method === 'thread/status/changed' && ['idle', 'notLoaded'].includes(p.status?.type)) {
        this.active.delete(p.threadId);
        if (p.status.type === 'idle') this.queues.idle(p.threadId);
      }
      if (m.method === 'turn/started' && p.threadId) this.active.set(p.threadId, p.turn);
      if (
        m.method === 'turn/completed' &&
        p.threadId &&
        this.active.get(p.threadId)?.id === p.turn?.id
      )
        this.active.delete(p.threadId);
      if (m.method === 'turn/started' && p.threadId) this.completedTurnEvidence.delete(p.threadId);
      if (
        m.method === 'turn/completed' &&
        p.threadId &&
        p.turn?.id &&
        !this.active.has(p.threadId)
      ) {
        this.completedTurnEvidence.delete(p.threadId);
        this.completedTurnEvidence.set(p.threadId, p.turn.id);
        while (this.completedTurnEvidence.size > 1000)
          this.completedTurnEvidence.delete(this.completedTurnEvidence.keys().next().value);
      }
      if (m.method === 'turn/completed' && p.threadId)
        this.queues.completed(p.threadId, p.turn?.id, p.turn?.status);
      if (p.threadId && m.method === 'item/started' && p.item?.id) {
        let live = this.liveItems.get(p.threadId);
        if (!live) this.liveItems.set(p.threadId, (live = new Map()));
        live.set(p.item.id, { item: limitOutput(p.item), turnId: p.turnId });
        if (p.turnId && !this.active.has(p.threadId))
          this.active.set(p.threadId, { id: p.turnId, status: 'inProgress' });
      }
      if (p.threadId && m.method === 'item/completed' && p.item?.id) {
        let live = this.liveItems.get(p.threadId);
        if (!live) this.liveItems.set(p.threadId, (live = new Map()));
        live.set(p.item.id, { item: limitOutput(p.item), turnId: p.turnId });
      }
      if (p.threadId && ['item/agentMessage/delta', 'item/plan/delta'].includes(m.method)) {
        let live = this.liveItems.get(p.threadId);
        if (!live) this.liveItems.set(p.threadId, (live = new Map()));
        const entry = live.get(p.itemId) || {
          item: {
            id: p.itemId,
            type: m.method === 'item/plan/delta' ? 'plan' : 'agentMessage',
            text: ''
          },
          turnId: p.turnId
        };
        entry.item.text = limitOutput((entry.item.text || '') + (p.delta || ''));
        live.set(p.itemId, entry);
      }
      if (p.threadId && m.method === 'item/commandExecution/outputDelta') {
        const entry = this.liveItems.get(p.threadId)?.get(p.itemId);
        if (entry)
          entry.item.aggregatedOutput = limitOutput(
            (entry.item.aggregatedOutput || '') + (p.delta || '')
          );
      }
      const live = this.liveItems.get(p.threadId);
      while (live?.size > 60) live.delete(live.keys().next().value);
      while (this.liveItems.size > 100) this.liveItems.delete(this.liveItems.keys().next().value);
      if (m.method === 'serverRequest/resolved') this.requests.resolve(p.requestId);
      if (p.item?.type === 'collabAgentToolCall') this.rememberAgents(p.threadId, p.item);
      const output = visibleChildEvent(
        m,
        (item) => this.publicItem(p.threadId, item, p.turnId),
        this.childVisibility
      );
      for (const link of this.agentLinks.get(p.threadId)?.values() || []) {
        if (output)
          this.emit('event', {
            method: 'bridge/agentOutput',
            params: {
              threadId: link.parentThreadId,
              childThreadId: p.threadId,
              itemId: link.itemId,
              output
            }
          });
      }
      this.threadStatuses.notify(m);
      this.emit('event', m);
    });
    listen('request', (m) => this.requests.receive(m));
    listen('requestsSnapshot', (snapshot) => this.requests.snapshot(snapshot));
    // An owner can reconnect before backend recovery constructs this service.
    // Restore its still-pending callbacks after installing the live listener.
    for (const request of rpc.pendingRequests?.() || []) this.requests.receive(request);
    listen('disconnected', () => {
      this.queues.disconnect();
      this.requests.disconnect();
      this.subscribed.clear();
      this.threadStatuses.unavailable();
      this.childVisibility.clear();
      this.completedTurnEvidence.clear();
      this.active.clear();
      this.liveItems.clear();
      this.emit('event', { method: 'bridge/disconnected', params: {} });
    });
  }

  // Compatibility accessors keep current callers on one state owner. New code
  // should use the queue/request component rather than adding service maps.
  get waitingQueues() {
    return this.queues.waitingQueues;
  }
  get acceptedQueueThreads() {
    return this.queues.acceptedQueueThreads;
  }
  get queueOperations() {
    return this.queues.queueOperations;
  }
  get queueTimers() {
    return this.queues.queueTimers;
  }
  get pausedQueues() {
    return this.queues.pausedQueues;
  }
  get stoppedQueueTurns() {
    return this.queues.stoppedQueueTurns;
  }
  get queueIntentVersions() {
    return this.queues.queueIntentVersions;
  }
  get queueRecovery() {
    return this.queues.queueRecovery;
  }
  get recoveringQueues() {
    return this.queues.recoveringQueues;
  }
  get nativeFallbackIds() {
    return this.queues.nativeFallbackIds;
  }
  get nativeFallbackThreads() {
    return this.queues.nativeFallbackThreads;
  }
  get queueIdleMs() {
    return this.queues.queueIdleMs;
  }
  get approvals() {
    return this.requests.approvals;
  }
  get requestIds() {
    return this.requests.requestIds;
  }
  get answering() {
    return this.requests.answering;
  }

  async list(cursor, search) {
    const result = await this.rpc.request('thread/list', {
      limit: 50,
      cursor: cursor || null,
      sortKey: 'updated_at',
      sourceKinds: [],
      currentAccountOnly: true,
      useStateDbOnly: true,
      ...(search ? { searchTerm: search.slice(0, 200) } : {})
    });
    for (const row of result.data) this.recentCreations.delete(row.id);
    const recent = cursor
      ? []
      : [...this.recentCreations.values()]
          .reverse()
          .filter(
            (row) => !search || row.name.toLowerCase().includes(search.slice(0, 200).toLowerCase())
          );
    const data = await this.threadStatuses.rows([...recent, ...result.data]);
    return {
      ...result,
      data: data.map((t) => ({
        id: t.id,
        name: t.name,
        preview: t.preview?.slice(0, 180),
        cwd: t.cwd,
        status: t.status,
        statusKnown: t.statusKnown,
        statusStale: t.statusStale,
        statusCheckedAt: t.statusCheckedAt,
        statusObservedAt: t.statusObservedAt,
        statusFileUnavailable: t.statusFileUnavailable,
        statusObserved: t.statusObserved,
        statusSource: t.statusSource,
        goalStatus: t.goalStatus,
        reviewRequired: t.reviewRequired,
        approvals: this.approvalViews(t.id).map((request) => ({
          method: request.method,
          status: request.status
        })),
        updatedAt: t.updatedAt,
        source: t.source
      }))
    };
  }

  async attach(id) {
    checkId(id);
    const ownerEpoch = this.rpc.epochFor?.(id) ?? this.rpc.epoch;
    const assertCurrent = () => {
      if (this.disposed)
        throw new HttpError(503, 'The Bridge connection changed. Refresh before retrying.');
      if ((this.rpc.epochFor?.(id) ?? this.rpc.epoch) !== ownerEpoch)
        throw new HttpError(
          409,
          'The chat connection changed. Refresh before retrying.',
          'owner_changed'
        );
    };
    assertCurrent();
    if (this.subscribed.get(id) === ownerEpoch) return;
    const settingsAtStart = this.settings.get(id);
    try {
      const resumed = await this.rpc.request('thread/resume', { threadId: id, excludeTurns: true });
      assertCurrent();
      // A newer native notification or attachment already has the current settings.
      if (
        this.settings.get(id) === settingsAtStart &&
        (resumed.collaborationMode || resumed.model || resumed.reasoningEffort !== undefined)
      )
        this.settings.set(id, {
          ...this.settings.get(id),
          ...(resumed.collaborationMode ? { collaborationMode: resumed.collaborationMode } : {}),
          ...(resumed.model ? { model: resumed.model } : {}),
          ...(resumed.cwd !== undefined ? { cwd: resumed.cwd } : {}),
          ...(resumed.approvalPolicy !== undefined
            ? { approvalPolicy: resumed.approvalPolicy }
            : {}),
          ...(resumed.approvalsReviewer !== undefined
            ? { approvalsReviewer: resumed.approvalsReviewer }
            : {}),
          ...(resumed.sandbox !== undefined ? { sandboxPolicy: resumed.sandbox } : {}),
          ...(resumed.activePermissionProfile !== undefined
            ? { activePermissionProfile: resumed.activePermissionProfile }
            : {}),
          ...(resumed.reasoningEffort !== undefined ? { effort: resumed.reasoningEffort } : {}),
          ...(resumed.serviceTier !== undefined ? { serviceTier: resumed.serviceTier } : {})
        });
      this.subscribed.set(id, ownerEpoch);
      this.emit('event', { method: 'bridge/settingsChanged', params: { threadId: id } });
    } catch (e) {
      // A stale writer refusal must not authorize Queue's other-owner fallback.
      assertCurrent();
      if (/active writer|another app|writer lock/i.test(e.message))
        throw new HttpError(
          409,
          'VS Code owns this chat. Its live connection is reconnecting; queued messages remain available here.',
          'other_owner'
        );
      throw e;
    }
  }

  async requireQueueTarget(id) {
    if (!this.rpc.queueTarget) return;
    const thread = await this.rpc.queueTarget(id);
    this.assertQueueTarget(id, thread);
  }

  assertQueueTarget(id, thread) {
    if (!supportsQueueTarget(thread, id))
      throw new HttpError(
        409,
        'This chat cannot accept queued work. Its messages were kept.',
        'queue_target_unavailable'
      );
  }

  async activeTurn(id, assertCurrent = () => {}, forQueue = false) {
    assertCurrent();
    const { thread } = await this.rpc.request('thread/read', { threadId: id, includeTurns: false });
    assertCurrent();
    if (forQueue) this.assertQueueTarget(id, thread);
    if (['idle', 'notLoaded'].includes(thread?.status?.type)) {
      this.active.delete(id);
      return null;
    }
    if (this.active.has(id)) return this.active.get(id);
    const turns = await this.rpc.request('thread/turns/list', {
      threadId: id,
      limit: 3,
      sortDirection: 'desc',
      itemsView: 'notLoaded'
    });
    assertCurrent();
    return turns.data.find((t) => t.status === 'inProgress') || null;
  }

  async history(id, cursor) {
    checkId(id);
    if (cursor?.startsWith('saved:')) {
      let timeline = this.savedQuestions.files?.get(id)?.timeline;
      if (!timeline) {
        const { thread } = await this.rpc.request('thread/read', {
          threadId: id,
          includeTurns: false
        });
        await this.savedQuestions.read(thread, { timeline: true });
        timeline = this.savedQuestions.files.get(id)?.timeline;
      }
      if (!timeline) throw new HttpError(409, 'Saved history is currently unavailable.');
      return timeline.page(cursor);
    }
    if (!cursor?.startsWith('legacy:') && (cursor || !this.legacyHistory.has(id))) {
      try {
        const page = await this.itemHistory.list({
          threadId: id,
          limit: 50,
          sortDirection: 'desc',
          ...(cursor ? { cursor } : {})
        });
        return { items: page.data, nextCursor: page.nextCursor, historyView: 'full' };
      } catch (e) {
        if (!/not supported|unknown method/i.test(e.message)) throw e;
        this.legacyHistory.add(id);
        if (this.legacyHistory.size > 200)
          this.legacyHistory.delete(this.legacyHistory.values().next().value);
      }
    }
    const page = await this.rpc.request('thread/turns/list', {
      threadId: id,
      limit: 12,
      sortDirection: 'desc',
      itemsView: 'summary',
      ...(cursor?.startsWith('legacy:') ? { cursor: cursor.slice(7) } : {})
    });
    return {
      items: page.data.flatMap((t) =>
        [...(t.items || [])].reverse().map((item) => ({ item, turnId: t.id }))
      ),
      nextCursor: page.nextCursor ? 'legacy:' + page.nextCursor : null,
      historyView: 'summary'
    };
  }

  async recoverProjectedTurn(id, turn) {
    if (
      turn.status !== 'completed' ||
      !turn.items?.length ||
      !turn.items.every(
        (item) => ['userMessage', 'agentMessage'].includes(item.type) && /^item-\d+$/.test(item.id)
      )
    )
      return turn;
    try {
      let thread = this.historyThreads.get(id),
        file = this.savedQuestions.files?.get(id);
      if (!thread && file?.path) thread = { id, path: file.path };
      if (!thread) {
        ({ thread } = await this.rpc.request('thread/read', { threadId: id, includeTurns: false }));
        this.rememberHistoryThread(thread);
      }
      if (!thread?.path?.endsWith('.jsonl')) return turn;
      await this.savedQuestions.read(thread, { timeline: true });
      return this.savedQuestions.files.get(id)?.timeline?.projectedTools.recover(turn) || turn;
    } catch {
      return turn;
    } // Native history remains usable if local saved data is unavailable.
  }
  rememberHistoryThread(thread) {
    if (!thread?.id) return;
    this.historyThreads.set(thread.id, { id: thread.id, path: thread.path });
    while (this.historyThreads.size > 100)
      this.historyThreads.delete(this.historyThreads.keys().next().value);
  }

  async read(id, cursor, { connect = true } = {}) {
    checkId(id);
    let { thread } = await this.rpc.request('thread/read', { threadId: id, includeTurns: false });
    this.rememberHistoryThread(thread);
    let controlled = this.subscribed.get(id) === (this.rpc.epochFor?.(id) ?? this.rpc.epoch);
    try {
      // Reading a phone page must never acquire a saved chat's writer. We
      // subscribe only inside an existing editor owner or a loaded fallback.
      const alreadyOwned =
        this.rpc.hub?.routes.has(id) || ['idle', 'active'].includes(thread.status?.type);
      if (!supportsQueueTarget(thread, id)) controlled = false;
      else if (connect && alreadyOwned && !this.rpc.hub?.disputed?.has(id)) {
        await this.attach(id);
        controlled = true;
      }
      if (connect && thread.status?.type === 'notLoaded')
        ({ thread } = await this.rpc.request('thread/read', { threadId: id, includeTurns: false }));
    } catch (e) {
      if (e.code !== 'other_owner') throw e;
    }
    const [turns, goalReply, queue, savedApprovals, nativeHistory] = await Promise.all([
      this.rpc.request('thread/turns/list', {
        threadId: id,
        limit: 8,
        sortDirection: 'desc',
        itemsView: 'notLoaded'
      }),
      this.rpc.request('thread/goal/get', { threadId: id }),
      this.queue(id, undefined, thread).catch(() => ({
        data: [],
        nextCursor: null,
        error: 'The queue could not be refreshed. Reconnecting…'
      })),
      this.savedQuestions.read(thread, { timeline: !controlled }).catch(() => []),
      controlled ? this.history(id, cursor) : null
    ]);
    const timeline = !controlled && this.savedQuestions.files?.get(id)?.timeline;
    const history =
      nativeHistory ??
      (timeline?.messageCount && (!cursor || cursor.startsWith('saved:'))
        ? timeline.page(cursor)
        : await this.history(id, cursor));
    const identify = (entry) =>
      entry.item
        ? { ...entry, item: this.identifyItem(id, entry.item, entry.turnId) }
        : this.identifyItem(id, entry);
    let entries = history.items.map(identify);
    const activeTurn = controlled
      ? this.active.get(id) ||
        (thread.status?.type === 'active'
          ? turns.data.find((t) => t.status === 'inProgress')
          : null) ||
        null
      : null;
    if (!cursor && controlled) {
      const live = this.liveItems.get(id);
      if (live?.size) {
        const recovered = new Set(
          entries.map((entry) => (entry.item || entry).bridgeRecoveredTurn).filter(Boolean)
        );
        entries = mergeHistory(
          entries,
          [...live.values()]
            .reverse()
            .filter(
              (entry) =>
                !recovered.has(entry.turnId) ||
                ['userMessage', 'agentMessage', 'plan'].includes(entry.item.type)
            )
            .map(identify)
        );
      }
      const latestUser = this.savedQuestions.files?.get(id)?.latestUser;
      if (latestUser && !entries.some((r) => (r.item || r).type === 'userMessage'))
        entries.push({ item: latestUser });
    }
    return limitOutput({
      thread,
      controlled,
      activeTurn,
      nativeIdentityRefresh: history.items.some((entry) =>
        /^item-\d+$/.test((entry.item || entry).id)
      ),
      nativeDraft: this.editorDrafts?.read(id) || null,
      goal: goalReply.goal || null,
      settings: this.settings.get(id) || null,
      modelSettingsRevision: modelSettingsRevision(this.settings.get(id)),
      turns: turns.data,
      reviewRequired: await this.reviewPresentation(id, turns.data?.[0]),
      historyView: history.historyView,
      items: entries.map((entry) =>
        entry.item
          ? { ...entry, item: this.publicItem(id, entry.item, entry.turnId) }
          : this.publicItem(id, entry)
      ),
      nextCursor: history.nextCursor,
      queue,
      approvals: this.approvalViews(id).concat(savedApprovals)
    });
  }

  rememberAgents(parentThreadId, item) {
    let changed = false;
    for (const child of nativeAgentLinks(item)) {
      if (child === parentThreadId) continue;
      let links = this.agentLinks.get(child);
      if (!links) this.agentLinks.set(child, (links = new Map()));
      if (!links.has(parentThreadId)) changed = true;
      links.set(parentThreadId, { parentThreadId, itemId: item.id });
      while (links.size > 12) links.delete(links.keys().next().value);
    }
    while (this.agentLinks.size > 100) this.agentLinks.delete(this.agentLinks.keys().next().value);
    if (changed)
      this.emit('event', {
        method: 'bridge/childLinksChanged',
        params: { threadId: parentThreadId }
      });
  }
  async transcript(id, cursor) {
    checkId(id);
    const { thread } = await this.rpc.request('thread/read', { threadId: id, includeTurns: false });
    this.rememberHistoryThread(thread);
    // No attach, resume, goal or queue calls on this observation path.
    await this.savedQuestions.read(thread, { timeline: true });
    let history;
    try {
      history = await this.history(id, cursor);
    } catch (error) {
      const timeline = this.savedQuestions.files?.get(id)?.timeline;
      if (!timeline || (cursor && !cursor.startsWith('saved:'))) throw error;
      history = timeline.page(cursor);
    }
    const savedTimeline = this.savedQuestions.files?.get(id)?.timeline;
    if (!cursor && !history.items.length && savedTimeline?.rows.length)
      history = savedTimeline.page();
    const identify = (entry) =>
      entry.item
        ? { ...entry, item: this.identifyItem(id, entry.item, entry.turnId) }
        : { item: this.identifyItem(id, entry) };
    const entries = mergeHistory(
      this.childVisibility
        .snapshot(id, history.items, (item, turnId) => this.publicItem(id, item, turnId))
        .map(identify),
      this.childVisibility.current(id).reverse().map(identify)
    );
    return {
      thread: {
        id: thread.id,
        name: thread.name || thread.agentNickname || 'Codex agent',
        status: thread.status
      },
      items: entries
        .map((entry) => {
          const safe = visibleChildItem(entry.item || entry, (item) =>
            this.publicItem(id, item, entry.turnId)
          );
          return safe
            ? { turnId: entry.turnId, item: safe }
            : (entry.item || entry).type === 'userMessage'
              ? {
                  promptBoundary: true,
                  item: { id: (entry.item || entry).id, type: 'userMessage', content: [] }
                }
              : null;
        })
        .filter(Boolean),
      nextCursor: history.nextCursor
    };
  }
  async toolDetails(id, rowId) {
    checkId(id);
    let file = this.savedQuestions.files.get(id);
    if (!file?.timeline) {
      const { thread } = await this.rpc.request('thread/read', {
        threadId: id,
        includeTurns: false
      });
      await this.savedQuestions.read(thread, { timeline: true });
      file = this.savedQuestions.files.get(id);
    }
    if (!file?.timeline) throw new HttpError(404, 'Saved tool details are unavailable.');
    return file.timeline.details(file.path, rowId);
  }

  async image(id, rowId, index) {
    checkId(id);
    if (!Number.isSafeInteger(index) || index < 0 || index > 20)
      throw new HttpError(400, 'Invalid image.');
    if (/^draft-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(rowId)) {
      const draft = this.bridgeDrafts?.read(id)?.draft;
      const attachment =
        index === 0 && draft?.attachments.includes(rowId.slice(6)) ? rowId.slice(6) : null;
      if (!attachment) throw new HttpError(404, 'Draft image unavailable.');
      return readUploadedImage(attachment);
    }
    if (rowId.startsWith('saved-row-')) {
      await this.toolDetails(id, rowId);
      const file = this.savedQuestions.files.get(id);
      return file.timeline.image(file.path, rowId, index);
    }
    if (!this.mediaItems.has(id + '/' + rowId)) await this.read(id, undefined, { connect: false });
    const item = this.mediaItems.get(id + '/' + rowId);
    const imageContent =
      item?.type === 'userMessage'
        ? item.content.filter((c) => ['localImage', 'image'].includes(c.type))[index]
        : null;
    const data = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(
      imageContent?.url || ''
    );
    if (data) return { mime: data[1], bytes: Buffer.from(data[2], 'base64') };
    const imagePath = item?.type === 'imageView' ? item.path : imageContent?.path;
    if (!imagePath) throw new HttpError(404, 'Image unavailable.');
    const fs = await import('node:fs/promises');
    const actualPath = await fs.realpath(imagePath);
    let uploadRoot;
    try {
      uploadRoot = await fs.realpath(path.join(RUNTIME, 'uploads'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
    // Historical native items can retain a Bridge upload's original localImage
    // path. Only that canonical UUID namespace may use server-side decryption.
    if (
      uploadRoot &&
      normalize(path.dirname(actualPath)) === normalize(uploadRoot) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(path.basename(actualPath))
    )
      return readUploadedImage(path.basename(actualPath));
    const bytes = await fs.readFile(imagePath);
    if (bytes.length > 32 * 1024 * 1024)
      throw new HttpError(413, 'This image is too large to display.');
    const mime =
      bytes[0] === 137
        ? 'image/png'
        : bytes[0] === 255
          ? 'image/jpeg'
          : bytes.subarray(8, 12).toString() === 'WEBP'
            ? 'image/webp'
            : null;
    if (!mime) throw new HttpError(415, 'Unsupported image.');
    return { bytes, mime };
  }
  identifyItem(threadId, item, turnId) {
    if (
      item.type === 'userMessage' &&
      typeof item.clientId === 'string' &&
      item.clientId &&
      !item.id.startsWith('saved-row-')
    )
      return {
        ...item,
        id:
          'bridge-user-' +
          crypto
            .createHash('sha256')
            .update(JSON.stringify([threadId, item.clientId]))
            .digest('hex')
            .slice(0, 40),
        bridgeIdentity: true
      };
    const id =
      this.savedQuestions.files
        ?.get(threadId)
        ?.messageIds?.resolve(
          item.type === 'agentMessage' && Number.isSafeInteger(item.bridgeProjectedOrdinal)
            ? { ...item, id: 'item-' + item.bridgeProjectedOrdinal }
            : item,
          turnId
        ) || item.id;
    return id === item.id ||
      (item.bridgeProjectedOrdinal && id === 'item-' + item.bridgeProjectedOrdinal)
      ? item
      : { ...item, id, bridgeLegacyId: item.id };
  }
  publicItem(threadId, item, turnId) {
    if (item.type === 'collabAgentToolCall') {
      this.rememberAgents(threadId, item);
      return {
        id: item.id,
        type: item.type,
        tool: item.tool,
        status: item.status,
        receiverThreadIds: nativeAgentLinks(item)
      };
    }
    item = this.identifyItem(threadId, item, turnId);
    if (turnId && !['userMessage', 'agentMessage'].includes(item.type))
      item = { ...item, bridgeTurnId: turnId };
    if (
      item.type === 'imageView' ||
      (item.type === 'userMessage' &&
        item.content?.some((c) => ['localImage', 'image'].includes(c.type)))
    ) {
      this.mediaItems.set(threadId + '/' + item.id, item);
      while (this.mediaItems.size > 100)
        this.mediaItems.delete(this.mediaItems.keys().next().value);
      if (item.type === 'imageView') return { ...item, path: undefined };
      let index = 0;
      return {
        ...item,
        content: item.content.map((c) =>
          ['localImage', 'image'].includes(c.type)
            ? {
                type: 'image',
                url: '/api/threads/' + threadId + '/media/' + item.id + '/' + index++
              }
            : c
        )
      };
    }
    return item;
  }
  async readSaved(previous) {
    const { thread } = previous;
    if (this.subscribed.get(thread.id) === (this.rpc.epochFor?.(thread.id) ?? this.rpc.epoch))
      return this.read(thread.id, null, { connect: false });
    const savedApprovals = await this.savedQuestions.read(thread, { timeline: true });
    const timeline = this.savedQuestions.files.get(thread.id)?.timeline;
    if (!timeline?.messageCount) return this.read(thread.id, null, { connect: false });
    const [queue, { goal }] = await Promise.all([
      this.queue(thread.id),
      this.rpc.request('thread/goal/get', { threadId: thread.id })
    ]);
    const history =
      Number.isSafeInteger(previous.savedVersion) && previous.savedVersion <= timeline.version
        ? timeline.updates(previous.savedVersion)
        : timeline.page();
    return {
      ...previous,
      ...history,
      items: history.items.map((entry) =>
        entry.item
          ? { ...entry, item: this.publicItem(thread.id, entry.item, entry.turnId) }
          : this.publicItem(thread.id, entry)
      ),
      queue,
      nativeDraft: this.editorDrafts?.read(thread.id) || null,
      goal: goal || null,
      approvals: this.approvalViews(thread.id).concat(savedApprovals)
    };
  }

  approvalViews(threadId) {
    return this.requests.views(threadId);
  }

  async queue(id, cursor, thread) {
    checkId(id);
    if (!thread && this.rpc.queueTarget && !this.rpc.hub?.disputed?.has(id))
      thread = await this.rpc.queueTarget(id);
    const result = await this.rpc.request('thread/queue/list', {
      threadId: id,
      limit: 50,
      ...(cursor ? { cursor } : {})
    });
    if (!cursor && !result.data.length && !result.nextCursor) this.nativeFallbackThreads.delete(id);
    const native = !cursor && this.editorQueue ? await this.editorQueue.read(id) : [];
    const scope =
      this.config.nativeQueueControls !== false && native.length && this.editorHosts
        ? await this.editorQueue.scope(id)
        : null;
    const nativeControls =
      this.config.nativeQueueControls !== false &&
      !!scope &&
      this.editorHosts.status(scope.file).writable;
    const failedIds = new Set(((await this.editorQueue?.failed?.(id)) || []).map((row) => row.id));
    const handoffPending =
      failedIds.size > 0 || scope?.ids.some((value) => this.nativeFallbackIds.has(value));
    const nativeView =
        this.config.nativeServerQueue === true ? this.editorHosts?.serverQueueStatus?.(id) : null,
      local = native
        .filter((q) => !this.nativeFallbackIds.has(q.clientUserMessageId))
        .map((q) => ({ ...q, nativeFailure: failedIds.has(q.clientUserMessageId) })),
      external = result.data || [];
    // The verified native coordinator displays server entries before its local
    // composer entries. Keep that same group order once attachment is observed.
    const rows = nativeView?.observed ? [...external, ...local] : [...local, ...external];
    const nativeDispatch =
      this.config.nativeQueuedDispatch === true &&
      nativeControls &&
      this.editorHosts.status(scope.file).nativeDispatchVersion === 1;
    const disputed =
      this.rpc.hub?.disputed?.has(id) || (thread && !supportsQueueTarget(thread, id));
    const controlledRows = queueControls(rows, {
      nativeControls,
      nativeDispatch,
      nativeRevision: scope?.revision,
      nativeReorder: !handoffPending
    });
    return {
      data: controlledRows.map((q) => ({
        id: q.id,
        clientUserMessageId: q.clientUserMessageId,
        controls: disputed ? undefined : q.controls,
        ...(q.source !== 'editor' && this.queues.needsAccountReview(id, q.id)
          ? { needsAccountReview: true }
          : {}),
        ...(q.source ? { source: q.source } : {}),
        input: this.publicItem(id, { id: q.id, type: 'userMessage', content: q.input }).content,
        ...(q.source === 'editor'
          ? {
              nativeControls: !disputed && nativeControls && !q.nativeFailure,
              nativeDispatch: !disputed && nativeDispatch && !q.nativeFailure,
              ...(scope ? { nativeRevision: scope.revision } : {})
            }
          : {})
      })),
      nextCursor: result.nextCursor || null,
      ...(nativeView ? { nativeView } : {}),
      ...(this.editorQueue?.errors.size
        ? { error: 'The queue could not be refreshed. Your messages are kept.' }
        : {})
    };
  }

  async create({ workspace, title, text, model, effort, planMode = false }, { onCreated } = {}) {
    checkText(text);
    if (typeof planMode !== 'boolean') throw new HttpError(400, 'Choose a plan mode.');
    if (
      typeof workspace !== 'string' ||
      (title != null && typeof title !== 'string') ||
      (model != null && typeof model !== 'string')
    )
      throw new HttpError(400, 'Workspace, title and model must be text.');
    const cwd = this.config.workspaces.find(
      (w) => path.resolve(w).toLowerCase() === path.resolve(String(workspace || '')).toLowerCase()
    );
    if (!cwd) throw new HttpError(400, 'Choose a configured workspace.');
    let selection;
    if (model || effort !== undefined) {
      const catalogue = await nativeModels(this.rpc);
      selection = selectedModelSettings(
        {
          model,
          effort:
            effort ?? catalogue.data.find((row) => row.model === model)?.defaultReasoningEffort,
          expectedRevision: modelSettingsRevision(null)
        },
        null,
        catalogue
      );
    }
    const started = await this.rpc.request('thread/start', {
      cwd,
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      historyMode: 'paginated',
      ...(selection ? { model: selection.model } : {})
    });
    const id = started.thread.id;
    this.subscribed.set(id, this.rpc.epoch);
    try {
      // Supervisors bind the real thread before its first turn can emit output.
      // This callback is internal, never supplied by a browser request.
      onCreated?.(id);
      if (title?.trim())
        await this.rpc.request('thread/name/set', {
          threadId: id,
          name: title.trim().slice(0, 160)
        });
      this.settings.set(id, {
        ...this.settings.get(id),
        model: started.model || model,
        effort: started.reasoningEffort ?? null,
        ...(started.collaborationMode ? { collaborationMode: started.collaborationMode } : {})
      });
      if (selection) {
        const saved = this.settings.get(id);
        await this.rpc.request('thread/settings/update', { threadId: id, ...selection });
        if (this.settings.get(id) === saved) this.settings.set(id, { ...saved, ...selection });
      }
      let collaborationMode;
      if (planMode) {
        collaborationMode = await this.setPlanMode(id, true, { returnMode: true });
      }
      const result = await this.rpc.request('turn/start', {
        threadId: id,
        input: textInput(text),
        ...(collaborationMode ? { collaborationMode } : {})
      });
      this.recentCreations.set(id, {
        id,
        name: title?.trim().slice(0, 160) || 'New chat',
        cwd,
        status: { type: 'active' },
        updatedAt: Math.floor(Date.now() / 1000)
      });
      while (this.recentCreations.size > 100)
        this.recentCreations.delete(this.recentCreations.keys().next().value);
      this.emit('event', { method: 'bridge/threadsChanged', params: {} });
      return { threadId: id, turnId: result.turn.id, status: result.turn.status };
    } catch (e) {
      e.threadId = id;
      throw e;
    }
  }

  preflightNativeFallback(id, row) {
    const options = row.submissionOptions;
    const serverDefaults =
      options?.permissionSelection?.kind === 'server-default' &&
      Object.keys(options.permissionSelection).length === 1 &&
      options.permissionProfileId == null;
    if (
      options?.shouldSendPermissionOverrides ||
      options?.permissionProfileId != null ||
      (options?.permissionSelection != null && !serverDefaults) ||
      (options?.usePermissionSelection && !serverDefaults)
    )
      throw new HttpError(
        409,
        'Retry this message in VS Code to preserve its permission selection.'
      );
    return nativeFallbackInput(row, {
      collaborationMode: this.settings.get(id)?.collaborationMode,
      serviceTier: this.settings.get(id)?.serviceTier
    });
  }

  async nativeRecoveryGuard(id, row, reviewedRevision) {
    if (!this.rpc.beginDelivery) return (operation) => operation();
    const expectedOwner = await this.editorQueue?.failedOwner?.(id, row);
    if (!expectedOwner && !reviewedRevision)
      throw new HttpError(
        409,
        'The original account is unknown. Open the queue and choose Review retry, or check the message in VS Code.',
        'account_unavailable'
      );
    const guard = await this.rpc.beginDelivery(id, {
      expectedOwner: expectedOwner ?? undefined,
      durable: true
    });
    return (operation) =>
      guard((owner) => {
        if (
          this.disposed ||
          this.maintenance ||
          this.pausedQueues.has(id) ||
          !this.editorQueue.stillFailed(id, row, reviewedRevision)
        )
          throw new HttpError(409, 'The native queue changed or paused before fallback delivery.');
        return operation(owner);
      });
  }

  async fallbackNative(id, row, guard) {
    return withQueueDispatch((mark) =>
      this.withQueue(id, () => this.fallbackNativeLocked(id, row, guard, mark))
    );
  }

  async reconcileNativeFallback(id, row, result, ownerDigest) {
    if (
      !['queued', 'already_delivered'].includes(result?.status) ||
      !this.editorQueue ||
      !this.editorHosts ||
      this.config.nativeQueueControls === false
    )
      return;
    return this.withQueue(id, async () => {
      if (this.disposed) return;
      const current = (await this.editorQueue.failed(id)).find((value) => value.id === row.id);
      if (!current) return;
      if (JSON.stringify(current) !== JSON.stringify(row))
        throw new HttpError(
          409,
          'The native message changed after handoff. Its edited copy was kept.',
          'native_queue_conflict'
        );
      const scope = await this.editorQueue.scope(id);
      if (!scope || !scope.ids.includes(row.id) || !this.editorHosts.status(scope.file).writable)
        return;
      if (this.rpc.beginDelivery && !ownerDigest)
        throw new HttpError(
          409,
          'The original account is unknown. Check the failed copy in VS Code.',
          'account_unavailable'
        );
      if (ownerDigest && !this.rpc.beginDelivery)
        throw new HttpError(503, 'Cannot verify the original account.', 'account_unavailable');
      const guard = ownerDigest
        ? await this.rpc.beginDelivery(id, { expectedOwner: ownerDigest })
        : (operation) => operation();
      const remove = () =>
        withQueueDispatch((dispatch) =>
          guard(() => {
            if (this.disposed || this.maintenance)
              throw new HttpError(
                409,
                'Cleanup paused while the connection changed.',
                'owner_changed'
              );
            return dispatch(() =>
              this.editorHosts.request(scope.file, 'mutate', {
                threadId: id,
                expectedRevision: scope.revision,
                kind: 'remove',
                id: row.id
              })
            );
          })
        );
      if (this.journal) {
        const requestId =
          'native_cleanup_' +
          crypto
            .createHash('sha256')
            .update(JSON.stringify([id, row.id, scope.revision]))
            .digest('hex');
        await this.journal.run(
          requestId,
          'native-cleanup:' + id,
          { id: row.id, revision: scope.revision },
          remove,
          { surface: 'native_queue_reconciliation' }
        );
      } else await remove();
      await this.editorQueue.load(scope.file);
      this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
    });
  }

  acceptedSubmission(id, queuedId, ownerDigest) {
    this.queues.rememberOwner(id, queuedId, ownerDigest);
    return recordQueueOwner({ threadId: id, queuedId, status: 'queued' }, ownerDigest);
  }

  async fallbackNativeLocked(id, row, guard, mark) {
    checkId(id);
    checkId(row.id);
    if (this.disposed)
      throw new HttpError(503, 'The Bridge connection changed. Refresh before retrying.');
    const input = this.preflightNativeFallback(id, row);
    const dispatch = guard ?? (await this.nativeRecoveryGuard(id, row));
    // A prior handoff can sit beyond the first page. A duplicate identity
    // proves presence, not the account that originally submitted the row.
    const seen = new Set();
    let queueCursor;
    do {
      const existing = await this.rpc.request('thread/queue/list', {
        threadId: id,
        limit: 100,
        ...(queueCursor ? { cursor: queueCursor } : {})
      });
      const queued = existing.data.find((q) => q.clientUserMessageId === row.id);
      if (queued)
        return dispatch(() => {
          this.waitingQueues.add(id);
          return { threadId: id, queuedId: queued.id, status: 'queued' };
        });
      queueCursor = existing.nextCursor;
      if (
        queueCursor &&
        (typeof queueCursor !== 'string' || seen.has(queueCursor) || seen.size >= 100)
      )
        throw new HttpError(
          409,
          'Could not verify the full queue. Check the original message before retrying.'
        );
      seen.add(queueCursor);
    } while (queueCursor);
    // Scan native user message identities before submitting a failed UI record.
    let cursor,
      pages = 0;
    do {
      const page = await this.rpc.request('thread/turns/list', {
        threadId: id,
        limit: 50,
        itemsView: 'summary',
        sortDirection: 'desc',
        ...(cursor ? { cursor } : {})
      });
      if (
        page.data.some((turn) =>
          (turn.items || []).some(
            (item) =>
              item.type === 'userMessage' &&
              (item.clientId === row.id || item.clientUserMessageId === row.id)
          )
        )
      )
        return dispatch((ownerDigest) =>
          recordQueueOwner({ threadId: id, status: 'already_delivered' }, ownerDigest)
        );
      cursor = page.nextCursor;
      if (++pages > 100 && cursor)
        throw new HttpError(
          409,
          'Could not establish whether the native message was already delivered.'
        );
    } while (cursor);
    // Re-check the native failure immediately before the single durable add.
    await this.requireQueueTarget(id);
    const current = (await this.editorQueue.failed(id)).find((q) => q.id === row.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(row))
      throw new HttpError(409, 'The native queue changed before fallback delivery.');
    try {
      await dispatch(() => this.attach(id));
    } catch (error) {
      if (error.code !== 'other_owner') throw error;
    }
    // Reads can race a mode change; validate again immediately before submission.
    await this.requireQueueTarget(id);
    this.preflightNativeFallback(id, row);
    if (
      row.submissionOptions?.collaborationMode?.mode === 'plan' &&
      this.settings.get(id)?.collaborationMode?.mode !== 'plan'
    )
      throw new HttpError(409, 'Retry this message in VS Code to preserve its Plan mode.');
    if (this.disposed)
      throw new HttpError(503, 'The Bridge connection changed. Refresh before retrying.');
    const accepted = await dispatch(async (ownerDigest) => {
      if (this.disposed || this.maintenance)
        throw new HttpError(409, 'The native queue changed before fallback delivery.');
      const result = await mark(() =>
        this.rpc.request('thread/queue/add', {
          threadId: id,
          input,
          clientUserMessageId: row.id,
          ...(row.responsesapiClientMetadata
            ? { responsesapiClientMetadata: row.responsesapiClientMetadata }
            : {})
        })
      );
      return this.acceptedSubmission(id, result.queuedSubmission.id, ownerDigest);
    });
    this.waitingQueues.add(id);
    this.acceptedQueueThreads.add(id);
    this.nativeFallbackIds.add(row.id);
    this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
    return accepted;
  }

  async send(
    id,
    { text = '', mode = 'auto', expectedTurnId, requestId, attachments = [] },
    { collaborationMode, expectedOwner } = {}
  ) {
    checkId(id);
    const queueIntentVersion = this.queueIntentVersions.get(id) || 0;
    if (typeof text !== 'string') checkText(text);
    if (text.trim() || !Array.isArray(attachments) || !attachments.length) checkText(text);
    if (!['auto', 'steer', 'start', 'queue'].includes(mode))
      throw new HttpError(400, 'Invalid delivery mode.');
    if (expectedOwner !== undefined && !this.rpc.beginDelivery)
      throw new HttpError(
        503,
        'Cannot verify the scheduled account on this connection.',
        'account_unavailable'
      );
    const dispatch = this.rpc.beginDelivery
      ? await this.rpc.beginDelivery(id, { expectedOwner })
      : (operation) => operation();
    const input = await messageInput(text, attachments);
    if (mode === 'queue') {
      await this.requireQueueTarget(id);
      if (
        this.config.nativeQueueAdmission === true &&
        typeof this.editorHosts?.admitQueue === 'function'
      ) {
        try {
          const result = await dispatch(() =>
            this.editorHosts.admitQueue({
              threadId: id,
              id: requestId,
              text,
              attachments
            })
          );
          this.acceptedQueueThreads.add(id);
          if (
            !this.pausedQueues.has(id) ||
            (this.queueIntentVersions.get(id) || 0) === queueIntentVersion
          )
            this.resumeQueue(id);
          this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
          return { threadId: id, queuedId: result.messageId, status: 'queued', source: 'native' };
        } catch (error) {
          // These are known refusals before native admission. An uncertain
          // acknowledgement must remain in the journal and must never fall
          // through to a second submission via the app-server queue.
          if (
            !['native_queue_unsupported', 'native_queue_unavailable', 'native_queue_busy'].includes(
              error.code
            )
          )
            throw error;
        }
      }
      // Explicit phone input may start a fallback; merely viewing never does.
      try {
        await dispatch(() => this.attach(id));
      } catch (error) {
        if (error.code !== 'other_owner') throw error;
      }
      // Attachment may wait for the editor. Re-read before committing the
      // submission, then let dispatch recheck the account and connection.
      await this.requireQueueTarget(id);
      const accepted = await dispatch(async (ownerDigest) => {
        const result = await this.rpc.request('thread/queue/add', {
          threadId: id,
          input,
          clientUserMessageId: requestId
        });
        return this.acceptedSubmission(id, result.queuedSubmission.id, ownerDigest);
      });
      this.acceptedQueueThreads.add(id);
      this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
      // Queue is accepted before attempting activation. A stopped or unloaded
      // chat can start its queued message; another app's writer is left alone.
      this.waitingQueues.add(id);
      // A Stop observed while this Queue was in flight keeps the work paused.
      if (
        !this.pausedQueues.has(id) ||
        (this.queueIntentVersions.get(id) || 0) === queueIntentVersion
      )
        this.resumeQueue(id);
      this.advanceQueue(id);
      // Queue acceptance is durable independently of native view attachment.
      // This only connects its existing native coordinator; it never resends.
      if (this.config.nativeServerQueue === true)
        this.editorHosts?.observeServerQueue?.(id).catch(() => {});
      return accepted;
    }
    await dispatch(() => this.attach(id));
    // The engine atomically checks expectedTurnId, including a turn switch in flight.
    const current =
      mode === 'steer' && expectedTurnId
        ? { id: checkId(expectedTurnId) }
        : await this.activeTurn(id);
    if (mode === 'steer' || (mode === 'auto' && current)) {
      if (!current)
        throw new HttpError(409, 'No response is running. Steer was not sent.', 'no_active_turn');
      if (expectedTurnId && current.id !== expectedTurnId)
        throw new HttpError(
          409,
          'The active response changed. Refresh before sending this instruction.',
          'turn_changed'
        );
      const result = await dispatch(() =>
        this.rpc.request('turn/steer', {
          threadId: id,
          expectedTurnId: current.id,
          input,
          clientUserMessageId: requestId
        })
      );
      return { threadId: id, turnId: result.turnId, status: 'steered' };
    }
    if (current) throw new HttpError(409, 'This chat is already running. Choose Steer or Queue.');
    const result = await dispatch(() =>
      this.rpc.request('turn/start', {
        threadId: id,
        input,
        clientUserMessageId: requestId,
        ...(collaborationMode ? { collaborationMode } : {})
      })
    );
    return { threadId: id, turnId: result.turn.id, status: result.turn.status };
  }

  withQueue(...args) {
    return this.queues.withQueue(...args);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.threadStatuses.close();
    for (const [event, listener] of this.rpcListeners) this.rpc.off(event, listener);
    this.rpcListeners = [];
    this.recentCreations.clear();
    if (!this.requestsTransferred) this.requests.dispose();
    this.queues.dispose();
    this.removeAllListeners();
  }
  queueCanAdvance(...args) {
    return this.queues.queueCanAdvance(...args);
  }

  pauseQueue(...args) {
    return this.queues.pauseQueue(...args);
  }
  resumeQueue(...args) {
    return this.queues.resumeQueue(...args);
  }

  cancelQueueDeadline(...args) {
    return this.queues.cancelQueueDeadline(...args);
  }

  advanceQueue(...args) {
    return this.queues.advanceQueue(...args);
  }

  recoverQueues(...args) {
    return this.queues.recoverQueues(...args);
  }

  restoreQueues(...args) {
    return this.queues.restoreQueues(...args);
  }

  async findQueued(id, queuedId) {
    let cursor;
    do {
      const page = await this.rpc.request('thread/queue/list', { threadId: id, limit: 50, cursor });
      const item = page.data.find((q) => q.id === queuedId);
      if (item) return item;
      cursor = page.nextCursor;
    } while (cursor);
    throw new HttpError(409, 'This message has already left the queue.');
  }

  async changeQueued(id, body) {
    return withQueueDispatch((dispatch) => this.changeQueuedAttempt(id, body, dispatch));
  }

  async changeQueuedAttempt(id, body, dispatch) {
    checkId(id);
    if (this.rpc.hub?.disputed?.has(id))
      throw new HttpError(
        409,
        'Open this chat in its original editor before changing the queue.',
        'owner_changed'
      );
    await this.requireQueueTarget(id);
    if (body.queueRevision !== undefined) body = { ...body, nativeRevision: body.queueRevision };
    if (typeof body.queuedId === 'string' && body.queuedId.startsWith('editor-'))
      return this.changeNativeQueued(id, body, dispatch);
    const epoch = this.rpc.epochFor?.(id) ?? this.rpc.epoch;
    const authorize = async (ids) => {
      const owners = this.queues.queueOwners.get(id);
      const known = new Set(ids.map((key) => owners?.get(key)).filter(Boolean));
      if (known.size > 1)
        throw new HttpError(409, 'This order spans different Codex accounts.', 'account_changed');
      if (known.size && !this.rpc.beginDelivery)
        throw new HttpError(503, 'Cannot verify the queued account.', 'account_unavailable');
      if (this.disposed || (this.rpc.epochFor?.(id) ?? this.rpc.epoch) !== epoch)
        throw new HttpError(
          409,
          'The chat connection changed. Refresh before retrying.',
          'owner_changed'
        );
      const manualReview = !known.size && ['start', 'steer'].includes(body.action);
      const guard = this.rpc.beginDelivery
        ? await this.rpc.beginDelivery(id, {
            expectedOwner: known.values().next().value,
            durable: manualReview
          })
        : (operation) => operation();
      return async (operation) => {
        await this.requireQueueTarget(id);
        return guard(() => dispatch(operation));
      };
    };
    if (body.action === 'reorder')
      return this.withQueue(id, async () => {
        if (!Number.isSafeInteger(body.position) || body.position < 1)
          throw new HttpError(400, 'Enter a positive queue position.');
        if (
          !Array.isArray(body.expectedOrder) ||
          !body.expectedOrder.length ||
          body.expectedOrder.length > 2000 ||
          new Set(body.expectedOrder).size !== body.expectedOrder.length
        )
          throw new HttpError(400, 'A current queue order is required.');
        body.expectedOrder.forEach(checkId);
        checkId(body.queuedId);
        const rows = [];
        let cursor;
        do {
          const page = await this.rpc.request('thread/queue/list', {
            threadId: id,
            limit: 100,
            ...(cursor ? { cursor } : {})
          });
          rows.push(...page.data);
          cursor = page.nextCursor;
          if (rows.length > 2000)
            throw new HttpError(409, 'This queue is too large to reorder here.');
        } while (cursor);
        const order = rows.map((q) => q.id);
        if (
          body.expectedOrder.some((value, index) => order[index] !== value) ||
          body.position > body.expectedOrder.length ||
          !body.expectedOrder.includes(body.queuedId)
        )
          throw new HttpError(409, 'The queue changed. Check its current order and try again.');
        const submit = await authorize(order);
        const from = order.indexOf(body.queuedId);
        order.splice(from, 1);
        order.splice(body.position - 1, 0, body.queuedId);
        await submit(() =>
          this.rpc.request('thread/queue/reorder', {
            threadId: id,
            queuedSubmissionIds: order
          })
        );
        this.cancelQueueDeadline(id);
        this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
        if (this.waitingQueues.has(id)) queueMicrotask(() => this.advanceQueue(id));
        return { status: 'reordered', queuedId: body.queuedId, position: body.position };
      });
    const queuedSubmissionId = checkId(body.queuedId),
      params = { threadId: id, queuedSubmissionId };
    return this.withQueue(id, async () => {
      const guarded = await authorize([queuedSubmissionId]);
      const review = this.queues.needsAccountReview(id, queuedSubmissionId);
      const checkReviewedInput = (submission) => {
        if (review && body.queueRevision !== inputRevision(submission.input))
          throw new HttpError(
            409,
            'Review the latest queued message before sending.',
            'queue_revision_conflict'
          );
      };
      const hold = queueRowHash(id, queuedSubmissionId);
      const submit = (operation) =>
        guarded(() => {
          if (body.action === 'start' || body.action === 'steer')
            this.queues.automaticHolds.add(hold);
          return operation();
        });
      if (body.action === 'delete') {
        const { deleted } = await submit(() => this.rpc.request('thread/queue/delete', params));
        if (!deleted) throw new HttpError(409, 'This message has already left the queue.');
      } else if (body.action === 'edit') {
        checkText(body.text);
        const { input } = await this.findQueued(id, queuedSubmissionId);
        const text = editableQueueText(input);
        if (
          text === null ||
          text !== body.expectedText ||
          (body.queueRevision !== undefined && inputRevision(input) !== body.queueRevision)
        ) {
          throw new HttpError(409, 'The queued message changed. Reopen it before editing.');
        }
        await submit(() =>
          this.rpc.request('thread/queue/update', {
            ...params,
            input: input.map((part) => (part.type === 'text' ? { ...part, text: body.text } : part))
          })
        );
      } else if (body.action === 'start') {
        await this.attach(id);
        if (review) checkReviewedInput(await this.findQueued(id, queuedSubmissionId));
        await submit(() => this.rpc.request('thread/queue/start', params));
        this.waitingQueues.add(id);
        this.resumeQueue(id);
      } else if (body.action === 'steer') {
        const expectedTurnId = checkId(body.expectedTurnId);
        await this.attach(id);
        const submission = await this.findQueued(id, queuedSubmissionId);
        checkReviewedInput(submission);
        // Use the same client message identity that Codex records on delivery.
        // A rejected steer leaves the user's pending instruction intact.
        await submit(() =>
          this.rpc.request('turn/steer', {
            threadId: id,
            expectedTurnId,
            input: submission.input,
            clientUserMessageId: submission.clientUserMessageId,
            ...(submission.responsesapiClientMetadata
              ? { responsesapiClientMetadata: submission.responsesapiClientMetadata }
              : {})
          })
        );
        await submit(() => this.rpc.request('thread/queue/delete', params));
      } else throw new HttpError(400, 'Unknown queue action.');
      if (['start', 'steer', 'delete'].includes(body.action))
        this.queues.automaticHolds.delete(hold);
      this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
      return { status: body.action, queuedId: queuedSubmissionId };
    });
  }

  async changeNativeQueued(id, body, dispatch) {
    if (this.config.nativeQueueControls === false)
      throw new HttpError(
        409,
        'Native queue editing is disabled in this Bridge configuration.',
        'native_queue_unsupported'
      );
    if (!['edit', 'delete', 'reorder', 'start', 'steer'].includes(body.action))
      throw new HttpError(400, 'Unknown native queue action.');
    const nativeDispatch = ['start', 'steer'].includes(body.action);
    if (nativeDispatch && this.config.nativeQueuedDispatch !== true)
      throw new HttpError(
        409,
        'Send this native queued message in VS Code.',
        'native_queue_unsupported'
      );
    if (typeof body.nativeRevision !== 'string' || !/^[a-f0-9]{64}$/.test(body.nativeRevision))
      throw new HttpError(400, 'A current native queue revision is required.');
    const rawId = checkId(body.queuedId.slice(7));
    return this.withQueue(id, async () => {
      const scope = await this.editorQueue?.scope(id);
      if (!scope || !this.editorHosts?.status(scope.file).writable)
        throw new HttpError(
          409,
          'Native queue controls are unavailable.',
          'native_queue_unavailable'
        );
      if (scope.revision !== body.nativeRevision || !scope.ids.includes(rawId))
        throw new HttpError(
          409,
          'The queue changed in VS Code. Refresh before editing.',
          'native_queue_conflict'
        );
      const failed = await this.editorQueue.failed(id);
      if (
        this.nativeFallbackIds.has(rawId) ||
        failed.some((row) => row.id === rawId) ||
        (body.action === 'reorder' &&
          (scope.ids.some((value) => this.nativeFallbackIds.has(value)) || failed.length))
      )
        throw new HttpError(
          409,
          'A native failure is being reconciled. Refresh before editing.',
          'native_queue_busy'
        );
      // Passive lookup verifies this local backend knows the thread. Never
      // resume it or request the primary editor's writer to change its queue.
      const { thread } = await this.rpc.request('thread/read', {
        threadId: id,
        includeTurns: false
      });
      if (thread?.id !== id) throw new HttpError(409, 'The local chat could not be confirmed.');
      if (nativeDispatch) {
        const expectedTurnId = body.action === 'steer' ? checkId(body.expectedTurnId) : undefined;
        const result = await dispatch(() =>
          this.editorHosts.request(scope.file, 'dispatch', {
            threadId: id,
            id: rawId,
            expectedRevision: body.nativeRevision,
            action: body.action,
            ...(body.action === 'steer' ? { expectedTurnId } : {})
          })
        );
        await this.editorQueue.load(scope.file);
        this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
        return { status: body.action, queuedId: body.queuedId, turnId: result.turnId };
      }
      const params = {
        threadId: id,
        expectedRevision: body.nativeRevision,
        kind: body.action === 'delete' ? 'remove' : body.action
      };
      if (body.action === 'edit') {
        checkText(body.text);
        params.id = rawId;
        params.text = body.text;
      } else if (body.action === 'delete') params.id = rawId;
      else {
        const order = scope.ids.map((value) => 'editor-' + value);
        if (
          !Array.isArray(body.expectedOrder) ||
          JSON.stringify(body.expectedOrder) !== JSON.stringify(order) ||
          !Number.isSafeInteger(body.position) ||
          body.position < 1 ||
          body.position > order.length
        )
          throw new HttpError(
            409,
            'The native queue order changed. Refresh before moving it.',
            'native_queue_conflict'
          );
        params.order = [...scope.ids];
        params.order.splice(params.order.indexOf(rawId), 1);
        params.order.splice(body.position - 1, 0, rawId);
      }
      const result = await dispatch(() => this.editorHosts.request(scope.file, 'mutate', params));
      await this.editorQueue.load(scope.file);
      this.emit('event', { method: 'bridge/queueChanged', params: { threadId: id } });
      return { status: body.action, queuedId: body.queuedId, nativeRevision: result.revision };
    });
  }

  async stop(id, turnId) {
    checkId(id);
    if (turnId) checkId(turnId);
    const ownerEpoch = this.rpc.epochFor?.(id) ?? this.rpc.epoch;
    const assertCurrent = () => {
      if (!this.disposed && (this.rpc.epochFor?.(id) ?? this.rpc.epoch) === ownerEpoch) return;
      throw new HttpError(
        503,
        'The original Stop may have completed before its connection changed. Check its saved receipt before retrying.',
        'delivery_unknown'
      );
    };
    const awaitCurrent = async (operation) => {
      let result;
      try {
        result = await operation;
      } catch (error) {
        assertCurrent();
        throw error;
      }
      assertCurrent();
      return result;
    };
    // The local queue must honor Stop while native ownership/goal reads wait.
    // Exact turn validation below still prevents interrupting a replacement.
    this.pauseQueue(id, turnId);
    assertCurrent();
    await awaitCurrent(this.attach(id));
    const known = this.active.get(id);
    // A native turn notification already supplies the exact interrupt target.
    // The engine also checks turnId if a new turn wins the race to interrupt.
    const [{ goal }, observedTurn] = await awaitCurrent(
      Promise.all([
        this.rpc.request('thread/goal/get', { threadId: id }),
        turnId && known?.id === turnId ? known : this.activeTurn(id, assertCurrent)
      ])
    );
    if (turnId && turnId !== observedTurn?.id)
      throw new HttpError(
        409,
        'That response is no longer active. Refresh the chat.',
        'turn_changed'
      );
    const goalPaused = goal?.status === 'active';
    // Stop is an explicit user action. Pause the goal before interrupting, so
    // its next automatic continuation cannot immediately restart the work.
    if (goalPaused) {
      assertCurrent();
      await awaitCurrent(
        this.rpc.request('thread/goal/set', { threadId: id, status: 'paused', origin: 'user' })
      );
    }
    const current = goalPaused
      ? await awaitCurrent(this.activeTurn(id, assertCurrent))
      : observedTurn;
    if (!current && goalPaused) {
      this.pauseQueue(id);
      return { threadId: id, status: 'goal_paused', goalPaused: true };
    }
    if (!current || (turnId && current.id !== turnId) || (!turnId && !goalPaused))
      throw new HttpError(
        409,
        'That response is no longer active. Refresh the chat.',
        'turn_changed'
      );
    this.pauseQueue(id, current.id);
    assertCurrent();
    try {
      // The reply is scoped to the owner that admitted this exact interrupt.
      // Its successful ACK settles that original request even after a handoff;
      // no further routed operation or cache mutation follows this boundary.
      await this.rpc.request('turn/interrupt', { threadId: id, turnId: current.id });
    } catch (error) {
      assertCurrent();
      throw error;
    }
    return { threadId: id, turnId: current.id, status: 'stop_requested', goalPaused };
  }

  async resumeGoal(id) {
    checkId(id);
    await this.attach(id);
    const { goal } = await this.rpc.request('thread/goal/get', { threadId: id });
    if (!goal || !['paused', 'blocked'].includes(goal.status))
      throw new HttpError(409, 'This chat does not have a paused or blocked goal.');
    await this.rpc.request('thread/goal/set', { threadId: id, status: 'active', origin: 'user' });
    const current = await this.activeTurn(id);
    if (current) return { threadId: id, turnId: current.id, status: 'goal_resumed' };
    const result = await this.rpc.request('turn/start', {
      threadId: id,
      input: textInput(
        'Resume work toward the existing active goal. Keep its full objective and verify completion before marking it complete.'
      )
    });
    return { threadId: id, turnId: result.turn.id, status: 'goal_resumed' };
  }

  async goal(id, body) {
    checkId(id);
    await this.attach(id);
    if (body.action === 'delete') {
      await this.rpc.request('thread/goal/clear', { threadId: id, origin: 'user' });
    } else if (body.action === 'resume') return this.resumeGoal(id);
    else if (body.action === 'pause') {
      await this.rpc.request('thread/goal/set', { threadId: id, status: 'paused', origin: 'user' });
      const current = await this.activeTurn(id);
      if (current) await this.rpc.request('turn/interrupt', { threadId: id, turnId: current.id });
    } else if (body.action === 'edit') {
      checkText(body.objective);
      if (
        body.tokenBudget != null &&
        (!Number.isSafeInteger(body.tokenBudget) || body.tokenBudget < 1)
      )
        throw new HttpError(400, 'Enter a positive token budget.');
      await this.rpc.request('thread/goal/set', {
        threadId: id,
        objective: body.objective,
        origin: 'user',
        ...(body.tokenBudget != null ? { tokenBudget: body.tokenBudget } : {})
      });
    } else throw new HttpError(400, 'Unknown goal action.');
    this.threadStatuses.notify({ method: 'bridge/goalChanged', params: { threadId: id } });
    this.emit('event', { method: 'bridge/goalChanged', params: { threadId: id } });
    return { threadId: id, status: body.action };
  }

  async setModelSettings(id, body) {
    checkId(id);
    const catalogue = await nativeModels(this.rpc, id);
    selectedModelSettings(body, this.settings.get(id), catalogue);
    await this.attach(id);
    const saved = this.settings.get(id);
    const update = selectedModelSettings(body, saved, catalogue);
    await this.rpc.request('thread/settings/update', { threadId: id, ...update });
    if (this.settings.get(id) === saved) this.settings.set(id, { ...saved, ...update });
    this.emit('event', { method: 'bridge/settingsChanged', params: { threadId: id } });
    return { model: update.model, effort: update.effort };
  }

  async setPlanMode(id, enabled, { returnMode = false } = {}) {
    checkId(id);
    if (typeof enabled !== 'boolean') throw new HttpError(400, 'Choose a plan mode.');
    await this.attach(id);
    const saved = this.settings.get(id);
    const model =
      saved?.collaborationMode?.settings?.model ||
      saved?.model ||
      (await this.rpc.request('thread/read', { threadId: id, includeTurns: false })).thread.model ||
      this.config.model;
    if (typeof model !== 'string' || !model.trim() || model.length > 200)
      throw new HttpError(
        409,
        'The current model is unavailable. Reconnect before changing Plan mode.'
      );
    const mode = {
      mode: enabled ? 'plan' : 'default',
      settings: {
        model,
        reasoning_effort:
          saved?.collaborationMode?.settings?.reasoning_effort ?? saved?.effort ?? null,
        developer_instructions: null
      }
    };
    await this.rpc.request('thread/settings/update', { threadId: id, collaborationMode: mode });
    // A native settings notification may already contain a later choice.
    if (this.settings.get(id) === saved)
      this.settings.set(id, { ...saved, collaborationMode: mode });
    this.emit('event', { method: 'bridge/settingsChanged', params: { threadId: id } });
    return returnMode ? mode : { planMode: enabled };
  }

  async implementPlan(id, { planId, turnId }) {
    checkId(id);
    checkId(planId);
    checkId(turnId);
    if (!this.journal) throw new HttpError(503, 'Durable delivery storage is unavailable.');
    const executionId =
      'plan_' +
      crypto
        .createHash('sha256')
        .update(JSON.stringify([id, turnId, planId]))
        .digest('hex');
    const execute = async () => {
      const collaborationMode = await this.setPlanMode(id, false, { returnMode: true });
      return this.send(
        id,
        {
          text: 'Please implement the plan.',
          mode: 'start',
          requestId: executionId
        },
        { collaborationMode }
      );
    };
    const deliver = () =>
      this.journal.run(executionId, 'plan-implementation:' + id, { planId, turnId }, execute);
    if (this.journal.entries.has(executionId) || this.journal.inflight.has(executionId))
      return deliver();
    // The browser supplies identities, never a trusted "ready" flag or plan text.
    const detail = await this.read(id);
    const latest = detail.turns[0];
    const plan = detail.items.find((entry) => {
      const item = entry.item || entry;
      return (
        ['plan', 'userMessage'].includes(item.type) &&
        (entry.turnId || item.bridgeTurnId) === turnId
      );
    });
    if (
      detail.activeTurn ||
      latest?.id !== turnId ||
      latest?.status !== 'completed' ||
      (plan?.item || plan)?.type !== 'plan' ||
      (plan?.item || plan)?.id !== planId
    )
      throw new HttpError(409, 'The plan changed or work is running. Refresh before implementing.');
    return deliver();
  }

  async archive(id) {
    checkId(id);
    await this.rpc.request('thread/archive', { threadId: id });
    this.recentCreations.delete(id);
    this.cancelQueueDeadline(id);
    this.waitingQueues.delete(id);
    this.acceptedQueueThreads.delete(id);
    this.emit('event', { method: 'bridge/threadsChanged', params: {} });
    return { threadId: id, status: 'archived' };
  }

  answer(id, body, assertDevice) {
    if (this.disposed || this.requestsTransferred)
      return Promise.reject(new HttpError(503, 'Connection changed. Refresh the question.'));
    return this.requests.answer(id, body, assertDevice);
  }
}
