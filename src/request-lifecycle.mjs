// @ts-check
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { HttpError } from './journal.mjs';
import { checkId } from './validation.mjs';
import { validateQuestionAnswers } from './saved-questions.mjs';
import { reviewPermissions, approvalChoices } from '../public/permission-profile.js';
import { mcpToolApproval } from '../public/mcp-tool-approval.js';
/** @typedef {import('./lifecycle-contracts.js').RequestPorts} RequestPorts */
/** @param {import('./lifecycle-contracts.js').RpcId} id */
const requestKey = (id) => JSON.stringify(id);
/** @param {import('./lifecycle-contracts.js').RpcId} id
 * @returns {['owner',string,import('./lifecycle-contracts.js').RpcId]|null} */
function nativeScope(id) {
  if (typeof id !== 'string') return null;
  try {
    const value = JSON.parse(id);
    if (
      Array.isArray(value) &&
      value.length === 3 &&
      value[0] === 'owner' &&
      typeof value[1] === 'string' &&
      (typeof value[2] === 'string' || (typeof value[2] === 'number' && Number.isFinite(value[2])))
    )
      return ['owner', value[1], value[2]];
  } catch {}
  return null;
}

/** @param {import('./lifecycle-contracts.js').RequestRecord} request
 * @param {import('./lifecycle-contracts.js').RequestEnvelope | undefined} native */
function sameEditorQuestion(request, native) {
  return Boolean(
    nativeScope(request.rpcId) &&
    native &&
    native.id === request.rpcId &&
    native.method === request.method &&
    JSON.stringify(native.params) === JSON.stringify(request.params)
  );
}

export class RequestLifecycle extends EventEmitter {
  /** @param {RequestPorts} ports */
  constructor(ports) {
    super();
    this.rpc = ports.rpc;
    this.savedQuestions = ports.savedQuestions;
    this.read = ports.read;
    this.send = ports.send;
    this.requestScope = ports.requestScope;
    /** @type {Map<string,import('./lifecycle-contracts.js').RequestRecord>} */
    this.approvals = new Map();
    /** @type {WeakMap<import('./lifecycle-contracts.js').RequestRecord,Promise<import('./lifecycle-contracts.js').AnswerGuard>>} */
    this.answerOwners = new WeakMap();
    /** @type {WeakMap<import('./lifecycle-contracts.js').RequestRecord,'unverified'|'unknown'>} */
    this.replayStatus = new WeakMap();
    /** @type {Map<string,string>} */
    this.requestIds = new Map();
    /** @type {Map<string,{resolve:(value:{status:string})=>void,reject:(reason:unknown)=>void}>} */
    this.answering = new Map();
    /** @param {{threadId:string,id:string}} params */
    this.savedResolved = (params) =>
      this.emit('event', { method: 'bridge/requestResolved', params });
    this.savedQuestions.on('resolved', this.savedResolved);
  }
  /** @param {RequestPorts} ports */
  rebind(ports) {
    // The editor hub outlives the fallback. Preserve timers, confirmation
    // promises and uncertain outcomes only for callbacks it still owns.
    this.savedQuestions.off('resolved', this.savedResolved);
    this.removeAllListeners('event');
    this.rpc = ports.rpc;
    this.disconnect();
    this.savedQuestions = ports.savedQuestions;
    this.savedQuestions.on('resolved', this.savedResolved);
    this.read = ports.read;
    this.send = ports.send;
    this.requestScope = ports.requestScope;
  }
  /** @param {import('./lifecycle-contracts.js').RequestEnvelope} m */
  receive(m) {
    // Replays retain the card and draft. A changed callback or engine scope
    // receives a different browser ID, even if a native request ID is reused.
    const key = requestKey(m.id),
      previous = this.requestIds.get(key),
      existing = previous ? this.approvals.get(previous) : undefined;
    if (
      existing &&
      existing.method === m.method &&
      JSON.stringify(existing.params) === JSON.stringify(m.params)
    ) {
      // Fresh native replay verifies an unsent card without changing its identity
      // or retrying any response that is sending or has an uncertain outcome.
      if (existing.status === 'unverified') {
        existing.status = 'pending';
        this.emit('event', { method: 'bridge/approval', params: { threadId: m.params?.threadId } });
      }
      return;
    }
    if (previous) {
      this.approvals.delete(previous);
      this.answering
        .get(previous)
        ?.reject(new HttpError(409, 'This question has changed. Refresh the chat.'));
    }
    const id =
      'request_' +
      crypto
        .createHash('sha256')
        .update(JSON.stringify([this.requestScope, m.id, m.method, m.params]))
        .digest('hex')
        .slice(0, 40);
    this.requestIds.set(key, id);
    /** @type {import('./lifecycle-contracts.js').RequestRecord} */
    const record = {
      id,
      rpcId: m.id,
      method: m.method,
      params: m.params,
      status: 'pending',
      receivedAt: new Date().toISOString()
    };
    this.approvals.set(id, record);
    if (this.rpc.captureAnswer) {
      // Capture failure must never become an unhandled rejection while the
      // operator reads the card. Do not recapture under a different account.
      this.answerOwners.set(
        record,
        this.rpc.captureAnswer(m.id, m).catch((error) => {
          if (this.approvals.get(id) === record && this.rememberReplayFailure(record, error)) {
            this.emit('event', {
              method: 'bridge/approval',
              params: { threadId: m.params?.threadId }
            });
          }
          return async () => {
            throw error;
          };
        })
      );
    }
    this.emit('event', { method: 'bridge/approval', params: { threadId: m.params?.threadId } });
  }
  /** @param {import('./lifecycle-contracts.js').RequestRecord} record @param {unknown} error */
  rememberReplayFailure(record, error) {
    if (!(error instanceof HttpError)) return false;
    if (error.code === 'question_owner_unavailable') this.replayStatus.set(record, 'unverified');
    else if (error.code === 'delivery_unknown') this.replayStatus.set(record, 'unknown');
    else return false;
    return true;
  }

  /** @param {import('./lifecycle-contracts.js').RequestSnapshot} snapshot */
  snapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
    const { ownerId, threadIds, requestIds, complete } = snapshot;
    // Inventories certify only their original engine, never the current chat route.
    // Malformed or unspecified completeness is not an authoritative empty list.
    if (
      typeof ownerId !== 'string' ||
      !ownerId.trim() ||
      ownerId.length > 100 ||
      !Array.isArray(threadIds) ||
      !Array.isArray(requestIds) ||
      typeof complete !== 'boolean'
    )
      return;
    for (const id of threadIds) if (typeof id !== 'string') return;
    const threads = new Set(threadIds),
      pending = new Set();
    for (const id of requestIds) {
      if (nativeScope(id)?.[1] !== ownerId) return;
      pending.add(requestKey(id));
    }
    for (const [id, request] of this.approvals) {
      const scope = nativeScope(request.rpcId);
      if (
        scope?.[1] !== ownerId ||
        !threads.has(request.params?.threadId) ||
        pending.has(requestKey(request.rpcId))
      )
        continue;
      if (!complete) {
        if (request.status === 'pending') {
          request.status = 'unverified';
          this.emit('event', {
            method: 'bridge/approval',
            params: { threadId: request.params.threadId }
          });
        }
        continue;
      }
      this.approvals.delete(id);
      this.requestIds.delete(requestKey(request.rpcId));
      this.answering.get(id)?.resolve({ status: 'answered' });
      this.emit('event', {
        method: 'bridge/requestResolved',
        params: { threadId: request.params.threadId, id }
      });
    }
  }
  /** @param {import('./lifecycle-contracts.js').RpcId} requestId */
  resolve(requestId) {
    const key = requestKey(requestId),
      id = this.requestIds.get(key);
    if (!id) return;
    const request = this.approvals.get(id);
    this.approvals.delete(id);
    this.requestIds.delete(key);
    this.answering.get(id)?.resolve({ status: 'answered' });
    this.emit('event', {
      method: 'bridge/requestResolved',
      params: { threadId: request?.params?.threadId, id }
    });
  }
  disconnect() {
    // RoutedRpc emits disconnected for the fallback transport. Native editors
    // have independent sockets and can still be awaiting an explicit answer.
    const live = new Map((this.rpc.pendingRequests?.() ?? []).map((m) => [requestKey(m.id), m]));
    for (const [id, request] of this.approvals) {
      const key = requestKey(request.rpcId);
      if (sameEditorQuestion(request, live.get(key))) continue;
      this.approvals.delete(id);
      this.requestIds.delete(key);
      this.answering
        .get(id)
        ?.reject(
          new HttpError(
            503,
            'Connection lost while sending the answer. Reconnect and check the question before trying again.',
            'delivery_unknown'
          )
        );
    }
    this.requestScope = crypto.randomUUID();
  }
  dispose() {
    this.savedQuestions.off('resolved', this.savedResolved);
    for (const pending of this.answering.values())
      pending.reject(
        new HttpError(
          503,
          'Connection changed while sending the answer. Refresh before retrying.',
          'delivery_unknown'
        )
      );
    this.removeAllListeners();
  }
  /** @param {string} threadId */
  views(threadId) {
    return [...this.approvals.values()]
      .filter((request) => request.params?.threadId === threadId)
      .map((record) => {
        const { rpcId, ...request } = record;
        const offline =
          request.status === 'pending' && this.rpc.canRespond && !this.rpc.canRespond(rpcId);
        return {
          ...request,
          status: this.replayStatus.get(record) ?? (offline ? 'offline' : request.status)
        };
      });
  }
  /**
   * @param {string} id
   * @param {import('./lifecycle-contracts.js').AnswerBody} body
   * @param {()=>void} [assertDevice]
   */
  async answer(id, body, assertDevice) {
    // A retry can reach a freshly recovered web process before its first
    // snapshot. Rehydrate the owning chat rather than dismissing its question.
    if (body.threadId && !this.approvals.has(String(id))) await this.read(checkId(body.threadId));
    if (id.startsWith('saved_')) {
      const result = await this.savedQuestions.answer(
        id,
        body,
        (/** @type {string} */ threadId, /** @type {string} */ text) => {
          assertDevice?.();
          return this.send(threadId, { text, mode: 'queue', requestId: body.requestId });
        }
      );
      this.emit('event', { method: 'bridge/approval', params: { threadId: result.threadId } });
      return result;
    }
    const request = this.approvals.get(String(id));
    if (!request)
      throw new HttpError(
        409,
        'This question was already answered or is no longer pending.',
        'request_resolved'
      );
    if (body.threadId && request.params?.threadId !== body.threadId)
      throw new HttpError(400, 'This question belongs to a different chat.');
    if (request.status !== 'pending')
      throw new HttpError(
        409,
        'An answer was already sent. Waiting for Codex to confirm it; refresh before trying again.',
        'delivery_unknown'
      );
    let response;
    if (
      ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(
        request.method
      )
    ) {
      if (
        !approvalChoices(request.params).some(
          (/** @type {{decision:string}} */ choice) => choice.decision === body.decision
        )
      )
        throw new HttpError(400, 'Choose an available approval response.');
      response = { decision: body.decision };
    } else if (request.method === 'item/permissions/requestApproval') {
      if (
        !['accept', 'decline'].includes(body.decision || '') ||
        (body.scope && body.scope !== 'turn') ||
        body.permissions !== undefined
      )
        throw new HttpError(400, 'Choose Allow for this turn or Decline.');
      const review = reviewPermissions(request.params.permissions);
      if (body.decision === 'accept' && !review.supported)
        throw new HttpError(
          409,
          'Review this permission format in the originating Codex app. Decline remains available here.'
        );
      response = {
        permissions: body.decision === 'accept' ? structuredClone(review.grant) : {},
        scope: 'turn'
      };
    } else if (request.method === 'item/tool/requestUserInput') {
      response = { answers: validateQuestionAnswers(request.params.questions || [], body) };
    } else if (
      request.method === 'mcpServer/elicitation/request' &&
      mcpToolApproval(request.params)
    ) {
      if (
        !['accept', 'decline'].includes(body.decision || '') ||
        Object.keys(body).some((key) => !['decision', 'threadId', 'requestId'].includes(key))
      )
        throw new HttpError(400, 'Choose Allow once or Decline without additional access.');
      // Native MCP uses action, not command-approval decision. No response _meta
      // means one call: request _meta.persist only advertises wider UI choices.
      response = { action: body.decision, content: null };
    } else
      throw new HttpError(409, 'This tool request must be handled in its originating IDE client.');
    request.status = 'sending';
    let attempted = false;
    // A successful WebSocket write only confirms transport delivery. Keep the
    // card until the backend closes the request, including answers from VS Code.
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    /** @type {Promise<{status:string}>} */
    const confirmed = new Promise((resolve, reject) => {
      this.answering.set(id, { resolve, reject });
      timer = setTimeout(
        () =>
          reject(
            new HttpError(
              504,
              attempted
                ? 'Answer sent, but confirmation has not arrived. Check the chat before trying again.'
                : 'Could not verify the account in time. No answer was sent.',
              attempted ? 'delivery_unknown' : 'account_unavailable'
            )
          ),
        15000
      );
    });
    // Attach the rejection handler before writing: disconnect can race the write.
    const outcome = confirmed.finally(() => {
      clearTimeout(timer);
      this.answering.delete(id);
    });
    const pending = this.answering.get(id);
    const epoch = this.rpc.epoch;
    /** @param {()=>void} [beforeWrite] */
    const write = async (beforeWrite) => {
      if (this.answering.get(id) !== pending || request.status !== 'sending') return;
      if (
        this.approvals.get(id) !== request ||
        (this.rpc.epoch !== epoch &&
          !this.rpc.pendingRequests?.().some((native) => sameEditorQuestion(request, native)))
      )
        return;
      // The signed phone can be revoked while the account probe is pending.
      assertDevice?.();
      beforeWrite?.();
      attempted = true;
      return this.rpc.respond(request.rpcId, response);
    };
    const guard = this.answerOwners.get(request);
    Promise.resolve()
      .then(async () => (guard ? (await guard)(write) : write()))
      .catch((e) => pending?.reject(e));
    this.emit('event', {
      method: 'bridge/approval',
      params: { threadId: request.params?.threadId }
    });
    try {
      return await outcome;
    } catch (e) {
      request.status = attempted ? 'unknown' : 'pending';
      if (!attempted && this.rememberReplayFailure(request, e))
        this.emit('event', {
          method: 'bridge/approval',
          params: { threadId: request.params?.threadId }
        });
      throw e;
    }
  }
}
