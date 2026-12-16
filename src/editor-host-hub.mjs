import { EventEmitter } from 'node:events';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { SecureChannel, encryptedProtocol } from '../public/channel-crypto.js';
import { HttpError } from './journal.mjs';
import { validateInput } from './input-security.mjs';
import auth from '../editor-owner/editor-channel-auth.cjs';
import operations from '../editor-owner/queue-operations.cjs';
import drafts from '../editor-owner/draft-operations.cjs';
import admission from '../editor-owner/native-admission.cjs';
import { validReviewReply, validateReviewRequest } from './native-review.mjs';

const normalize = (file) =>
  process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const validId = (value) =>
  typeof value === 'string' &&
  /^[a-zA-Z0-9_-]{1,120}$/.test(value) &&
  !['__proto__', 'constructor', 'prototype'].includes(value);
const codes = {
  invalid_native_queue_operation: 400,
  native_queue_conflict: 409,
  native_queue_busy: 409,
  native_queue_unsupported: 409,
  native_queue_unavailable: 503,
  delivery_unknown: 502
};
const unavailable = (mutating) =>
  new HttpError(
    mutating ? 502 : 503,
    mutating
      ? 'Queue change could not be confirmed. Refresh before retrying.'
      : 'The native queue connection is unavailable.',
    mutating ? 'delivery_unknown' : 'native_queue_unavailable'
  );

// Dedicated authenticated loopback channel. It carries named queue operations,
// never arbitrary native methods or source code. The phone keeps its own WSS.
export class EditorHostHub extends EventEmitter {
  constructor(
    server,
    token,
    {
      allowedQueueFiles,
      requestTimeout = 30000,
      serverQueues = false,
      protectedUploads = false,
      readUpload
    } = {}
  ) {
    if (typeof token !== 'string' || !token)
      throw Error('An editor channel authentication key is required.');
    super();
    this.token = token;
    this.allowedQueueFiles = allowedQueueFiles;
    this.requestTimeout = requestTimeout;
    this.serverQueues = serverQueues;
    this.protectedUploads = protectedUploads;
    this.readUpload = readUpload;
    this.hosts = new Map();
    this.activationGeneration = 0;
    this.nonces = new Map();
    this.sequence = 0;
    this.requestedServerQueues = new Set();
    this.serverObservers = new Map();
    this.serverDirty = new Set();
    this.observationStatus = new Map();
    this.closed = false;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 512 * 1024,
      perMessageDeflate: false,
      handleProtocols: (protocols) => (protocols.has(encryptedProtocol) ? encryptedProtocol : false)
    });
    server.on('upgrade', (req, socket, head) => {
      if (req.url !== auth.endpoint) return;
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress),
        nonce = auth.verifyUpgrade(token, req.headers);
      const offered = (req.headers['sec-websocket-protocol'] || '')
        .split(',')
        .map((value) => value.trim());
      if (
        !local ||
        req.headers.origin ||
        !nonce ||
        this.nonces.has(nonce) ||
        !offered.includes(encryptedProtocol) ||
        this.wss.clients.size >= 32
      ) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      this.nonces.set(nonce, Date.now());
      while (this.nonces.size > 4096) this.nonces.delete(this.nonces.keys().next().value);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.accept(ws, nonce);
        this.wss.emit('connection', ws, req);
      });
    });
  }
  accept(ws, nonce) {
    const channel = new SecureChannel('server');
    let offer,
      reply,
      authenticated = false,
      host,
      alive = true,
      decoding = 0,
      receiving = Promise.resolve();
    const ready = setTimeout(() => {
      if (!host) ws.terminate();
    }, 10000);
    ready.unref();
    const heartbeat = setTimeout(function idlePing() {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
      heartbeat.refresh();
    }, 30000);
    heartbeat.unref();
    const received = () => {
      alive = true;
      heartbeat.refresh();
    };
    ws.on('pong', received);
    ws.on('error', () => ws.terminate());
    const send = async (frame) => {
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 1024 * 1024)
        throw unavailable(false);
      const bytes = await channel.seal(frame);
      if (ws.readyState !== WebSocket.OPEN) throw unavailable(false);
      ws.send(bytes);
    };
    ws.on('message', (raw, binary) => {
      received();
      if (!binary || ++decoding > 32) return ws.close(1008);
      receiving = receiving
        .then(async () => {
          if (!channel.ready) {
            offer = Buffer.from(raw);
            reply = Buffer.from(await channel.handshake(raw));
            ws.send(reply);
            await send({
              type: 'serverProof',
              proof: auth.channelProof(this.token, 'server', nonce, offer, reply)
            });
            return;
          }
          const frame = await channel.open(raw);
          if (
            this.closed ||
            ws.readyState !== WebSocket.OPEN ||
            (host && this.hosts.get(host.id) !== host)
          )
            return;
          validateInput(frame);
          if (!authenticated) {
            if (
              frame.type !== 'clientProof' ||
              !auth.equal(frame.proof, auth.channelProof(this.token, 'client', nonce, offer, reply))
            )
              throw Error('Invalid client proof');
            authenticated = true;
            offer = reply = null;
            return;
          }
          if (!host) {
            if (
              frame.type !== 'hello' ||
              typeof frame.hostId !== 'string' ||
              !/^[a-f0-9-]{36}$/.test(frame.hostId) ||
              !Number.isSafeInteger(frame.pid) ||
              frame.pid < 1 ||
              typeof frame.queuePath !== 'string' ||
              !path.isAbsolute(frame.queuePath) ||
              typeof frame.writable !== 'boolean' ||
              typeof frame.version !== 'string' ||
              frame.version.length > 100
            )
              throw Error('Invalid editor hello');
            const file = normalize(frame.queuePath),
              allowed = new Set((this.allowedQueueFiles?.() || []).map(normalize));
            if (!allowed.has(file)) throw Error('Wrong native queue profile');
            this.hosts.get(frame.hostId)?.ws.terminate();
            host = {
              id: frame.hostId,
              pid: frame.pid,
              file,
              writable: frame.writable && frame.queueEditingVersion === 2,
              queueEditingVersion: frame.queueEditingVersion === 2 ? 2 : 0,
              serverQueueVersion:
                frame.serverQueueVersion === 1 && frame.queueEditingVersion === 2 ? 1 : 0,
              nativeDispatchVersion:
                frame.nativeDispatchVersion === 1 && frame.queueEditingVersion === 2 ? 1 : 0,
              nativeAdmissionVersion:
                frame.nativeAdmissionVersion === 2 && frame.queueEditingVersion === 2 ? 2 : 0,
              protectedUploadsVersion: frame.protectedUploadsVersion === 1 ? 1 : 0,
              nativeReviewVersion: frame.nativeReviewVersion === 1 ? 1 : 0,
              nativeDraftVersion: frame.nativeDraftVersion === 1 ? 1 : 0,
              version: frame.version,
              companionVersion:
                typeof frame.companionVersion === 'string' && frame.companionVersion.length <= 100
                  ? frame.companionVersion
                  : null,
              ws,
              send,
              pending: new Map()
            };
            this.hosts.set(host.id, host);
            this.activationGeneration++;
            clearTimeout(ready);
            await send({ type: 'helloAck', serverQueueEnabled: this.serverQueues === true });
            this.emit('changed', file);
            return;
          }
          if (frame.type === 'upload') {
            if (
              Object.keys(frame).some(
                (key) => !['type', 'id', 'requestId', 'uploadId'].includes(key)
              ) ||
              !Number.isSafeInteger(frame.id) ||
              frame.id < 1 ||
              !Number.isSafeInteger(frame.requestId) ||
              typeof frame.uploadId !== 'string'
            )
              throw Error('Invalid image request');
            const grant = host.pending.get(frame.requestId);
            if (
              !host.writable ||
              !grant?.admission ||
              !grant.attachments?.includes(frame.uploadId) ||
              grant.usedUploads?.has(frame.uploadId) ||
              typeof this.readUpload !== 'function'
            ) {
              await send({
                type: 'uploadReply',
                id: frame.id,
                uploadId: frame.uploadId,
                error: {
                  code: 'native_queue_unavailable',
                  message: 'Image access was not authorized by the server.'
                }
              });
              return;
            }
            (grant.usedUploads ??= new Set()).add(frame.uploadId);
            try {
              const image = await this.readUpload(frame.uploadId);
              if (
                !image ||
                !['image/png', 'image/jpeg', 'image/webp'].includes(image.mime) ||
                !(image.bytes instanceof Uint8Array) ||
                image.bytes.length > 16 * 1024 * 1024
              )
                throw Error('Invalid server image');
              await send({
                type: 'uploadReply',
                id: frame.id,
                uploadId: frame.uploadId,
                mime: image.mime,
                binary: image.bytes
              });
            } catch {
              await send({
                type: 'uploadReply',
                id: frame.id,
                uploadId: frame.uploadId,
                error: {
                  code: 'native_queue_unavailable',
                  message: 'An attached image is unavailable.'
                }
              });
            }
            return;
          }
          if (frame.type === 'capabilities') {
            const versions = {
              queueEditingVersion: 2,
              serverQueueVersion: 1,
              nativeDispatchVersion: 1,
              nativeAdmissionVersion: 2,
              protectedUploadsVersion: 1,
              nativeReviewVersion: 1,
              nativeDraftVersion: 1
            };
            const keys = Object.keys(frame),
              previous = [host.writable, ...Object.keys(versions).map((key) => host[key])];
            if (
              typeof frame.writable !== 'boolean' ||
              keys.some((key) => !['type', 'writable', ...Object.keys(versions)].includes(key))
            )
              throw Error('Invalid editor capabilities');
            // Older authenticated companions can only revoke capabilities with a
            // short update. Grants require every named, versioned capability.
            const legacy = keys.length === 2 && frame.writable === false;
            if (!legacy) {
              if (
                Object.entries(versions).some(
                  ([key, current]) =>
                    !Object.hasOwn(frame, key) || ![0, current].includes(frame[key])
                ) ||
                frame.nativeReviewVersion !== host.nativeReviewVersion ||
                frame.nativeDraftVersion !== host.nativeDraftVersion ||
                (frame.writable && frame.queueEditingVersion !== 2) ||
                (!frame.writable &&
                  [
                    'serverQueueVersion',
                    'nativeDispatchVersion',
                    'nativeAdmissionVersion',
                    'protectedUploadsVersion'
                  ].some((key) => frame[key] !== 0))
              )
                throw Error('Invalid editor capability versions');
              for (const key of Object.keys(versions)) host[key] = frame[key];
            }
            host.writable = frame.writable && host.queueEditingVersion === 2;
            if (!host.writable) {
              host.serverQueueVersion = 0;
              host.nativeDispatchVersion = 0;
              host.nativeAdmissionVersion = 0;
              host.protectedUploadsVersion = 0;
            }
            if (
              previous.some(
                (value, index) =>
                  value !== [host.writable, ...Object.keys(versions).map((key) => host[key])][index]
              )
            ) {
              this.activationGeneration++;
              this.emit('changed', host.file);
            }
            return;
          }
          if (frame.type !== 'reply' || !Number.isSafeInteger(frame.id))
            throw Error('Invalid editor reply');
          const pending = host.pending.get(frame.id);
          if (!pending) return;
          host.pending.delete(frame.id);
          clearTimeout(pending.timer);
          if (frame.error) {
            const code =
              typeof frame.error.code === 'string' && Object.hasOwn(codes, frame.error.code)
                ? frame.error.code
                : pending.mutating
                  ? 'delivery_unknown'
                  : 'native_queue_unavailable';
            pending.reject(
              new HttpError(
                codes[code],
                typeof frame.error.message === 'string'
                  ? frame.error.message.slice(0, 300)
                  : 'Native queue operation failed.',
                code
              )
            );
            return;
          }
          const result = frame.result;
          const validRevision =
            typeof result?.revision === 'string' && /^[a-f0-9]{64}$/.test(result.revision);
          const valid = pending.draftMethod
            ? drafts.validDraftReply(result, pending.draftMethod, pending.threadId)
            : pending.reviewMethod
              ? validReviewReply(result, pending.reviewMethod, pending.threadId)
              : pending.admission
                ? result?.status === 'queued' &&
                  result.messageId === pending.messageId &&
                  validRevision
                : pending.dispatch
                  ? result?.status === 'sent' &&
                    result.kind === pending.action &&
                    validId(result.turnId) &&
                    result.messageId === pending.messageId
                  : pending.serverMethod
                    ? [0, 1].includes(result?.serverQueueVersion) &&
                      typeof result.ownsThread === 'boolean' &&
                      typeof result.observed === 'boolean' &&
                      (!result.observed || (result.ownsThread && result.serverQueueVersion === 1))
                    : pending.mutating
                      ? result?.status === 'updated' && validRevision
                      : validRevision &&
                        Array.isArray(result.ids) &&
                        result.ids.length <= 1000 &&
                        result.ids.every(validId) &&
                        new Set(result.ids).size === result.ids.length &&
                        result.count === result.ids.length;
          valid ? pending.resolve(result) : pending.reject(unavailable(pending.mutating));
        })
        .catch(() => ws.close(1008))
        .finally(() => {
          decoding--;
        });
    });
    ws.on('close', () => {
      clearTimeout(ready);
      clearTimeout(heartbeat);
      if (!host) return;
      if (this.hosts.get(host.id) === host) {
        this.hosts.delete(host.id);
        this.activationGeneration++;
      }
      for (const pending of host.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(unavailable(pending.mutating));
      }
      host.pending.clear();
      this.emit('changed', host.file);
    });
  }
  status(file) {
    const hosts = [...this.hosts.values()].filter(
      (host) => host.file === normalize(file) && host.ws.readyState === WebSocket.OPEN
    );
    return {
      writable: hosts.length === 1 && hosts[0].writable,
      nativeDispatchVersion:
        hosts.length === 1 && hosts[0].writable && hosts[0].nativeDispatchVersion === 1 ? 1 : 0,
      reason:
        hosts.length > 1
          ? 'native_queue_ambiguous'
          : hosts.length === 1 && !hosts[0].writable
            ? 'native_queue_unsupported'
            : hosts.length === 0
              ? 'native_queue_unavailable'
              : null
    };
  }
  request(file, method, params) {
    if (
      ![
        'snapshot',
        'mutate',
        'dispatch',
        'admit',
        'serverQueueInfo',
        'observeServerQueue',
        'reviewSnapshot',
        'confirmReview',
        'draftSnapshot',
        'draftCompareAndSet'
      ].includes(method)
    )
      return Promise.reject(new HttpError(400, 'Unknown native queue operation.'));
    try {
      validateInput(params);
      if (!validId(params.threadId)) throw new HttpError(400, 'Invalid chat ID.');
      if (method === 'mutate') operations.validateQueueRequest(params);
      else if (method === 'dispatch') operations.validateDispatchRequest(params);
      else if (method === 'admit') admission.validateAdmission(params);
      else if (method === 'confirmReview') validateReviewRequest(params);
      else if (method === 'draftCompareAndSet') drafts.validateDraftRequest(params);
      else if (Object.keys(params).length !== 1)
        throw new HttpError(400, 'Invalid native queue snapshot.');
    } catch (error) {
      return Promise.reject(error);
    }
    const drafting = ['draftSnapshot', 'draftCompareAndSet'].includes(method),
      reviewing = drafting || ['reviewSnapshot', 'confirmReview'].includes(method),
      reviewHosts = [...this.hosts.values()].filter(
        (h) =>
          h.file === normalize(file) &&
          (drafting ? h.nativeDraftVersion === 1 : h.nativeReviewVersion === 1) &&
          h.ws.readyState === WebSocket.OPEN
      );
    if (reviewing && reviewHosts.length !== 1)
      return Promise.reject(
        new HttpError(409, 'The native review connection is missing or ambiguous.')
      );
    const status = this.status(file);
    if (!reviewing && !status.writable)
      return Promise.reject(
        new HttpError(
          status.reason === 'native_queue_unavailable' ? 503 : 409,
          status.reason === 'native_queue_ambiguous'
            ? 'More than one editor host uses this native queue profile.'
            : 'Native queue controls are unavailable.',
          status.reason
        )
      );
    const host = reviewing
        ? reviewHosts[0]
        : [...this.hosts.values()].find(
            (host) => host.file === normalize(file) && host.ws.readyState === WebSocket.OPEN
          ),
      mutating = ['mutate', 'dispatch', 'admit', 'confirmReview', 'draftCompareAndSet'].includes(
        method
      );
    if (['reviewSnapshot', 'confirmReview'].includes(method) && host.nativeReviewVersion !== 1)
      return Promise.reject(new HttpError(409, 'This companion cannot relay native reviews.'));
    if (method === 'admit' && host.nativeAdmissionVersion !== 2)
      return Promise.reject(
        new HttpError(
          409,
          'This companion cannot admit native queued messages.',
          'native_queue_unsupported'
        )
      );
    if (
      method === 'admit' &&
      this.protectedUploads &&
      params.attachments?.length &&
      host.protectedUploadsVersion !== 1
    )
      return Promise.reject(
        new HttpError(
          409,
          'This companion cannot receive protected images.',
          'native_queue_unsupported'
        )
      );
    if (method === 'dispatch' && host.nativeDispatchVersion !== 1)
      return Promise.reject(
        new HttpError(
          409,
          'This companion cannot send native queued messages.',
          'native_queue_unsupported'
        )
      );
    const serverMethod = ['serverQueueInfo', 'observeServerQueue'].includes(method);
    if (serverMethod && host.serverQueueVersion !== 1)
      return Promise.reject(
        new HttpError(
          409,
          'This companion cannot observe the server queue.',
          'native_queue_unsupported'
        )
      );
    if (host.pending.size >= 16)
      return Promise.reject(new HttpError(429, 'Too many native queue requests.'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        host.pending.delete(id);
        reject(unavailable(mutating));
      }, this.requestTimeout);
      timer.unref();
      host.pending.set(id, {
        resolve,
        reject,
        timer,
        mutating,
        serverMethod,
        draftMethod: drafting ? method : null,
        reviewMethod: ['reviewSnapshot', 'confirmReview'].includes(method) ? method : null,
        threadId: params.threadId,
        dispatch: method === 'dispatch',
        admission: method === 'admit',
        action: params.action,
        messageId: params.id,
        ...(method === 'admit' ? { attachments: params.attachments } : {})
      });
      host.send({ type: 'request', id, method, params }).catch(() => {
        if (!host.pending.delete(id)) return;
        clearTimeout(timer);
        reject(unavailable(mutating));
      });
    });
  }
  async draftSnapshot(threadId) {
    if (!validId(threadId)) throw new HttpError(400, 'Invalid chat ID.');
    const connected = [...this.hosts.values()].filter(
      (host) => host.ws.readyState === WebSocket.OPEN
    );
    if (connected.some((host) => host.nativeDraftVersion !== 1))
      throw new HttpError(
        409,
        'A connected editor cannot verify live draft ownership.',
        'native_queue_conflict'
      );
    const hosts = connected;
    const files = [...new Set(hosts.map((host) => host.file))];
    const replies = await Promise.all(
      files.map(async (file) => ({
        file,
        result: await this.request(file, 'draftSnapshot', { threadId })
      }))
    );
    const owners = replies.filter((reply) => reply.result.draft);
    if (owners.length > 1)
      throw new HttpError(
        409,
        'More than one native composer shows this chat.',
        'native_queue_conflict'
      );
    return owners.length ? { ...owners[0].result, file: owners[0].file } : { draft: null };
  }
  // Both lookups establish uniqueness across profiles. An unchanged path or
  // draft revision cannot prove that the set of possible owners stayed fixed.
  requireCurrentEditors(generation) {
    if (generation !== this.activationGeneration)
      throw new HttpError(
        409,
        'Connected editors changed during lookup. Refresh before retrying.',
        'native_queue_conflict'
      );
  }
  async draftCompareAndSet(threadId, body) {
    const request = { threadId, ...body };
    drafts.validateDraftRequest(request);
    const generation = this.activationGeneration;
    const owner = await this.draftSnapshot(threadId);
    this.requireCurrentEditors(generation);
    if (!owner.draft)
      throw new HttpError(503, 'No live native composer is available.', 'native_queue_unavailable');
    if (!owner.draft.canWriteText || owner.draft.revision !== request.expectedRevision)
      return { applied: false, conflict: true };
    return this.request(owner.file, 'draftCompareAndSet', request);
  }
  async admitQueue(params) {
    admission.validateAdmission(params);
    if (this.closed) throw unavailable(false);
    const generation = this.activationGeneration;
    const candidates = [...this.hosts.values()].filter(
      (host) =>
        host.nativeAdmissionVersion === 2 &&
        host.serverQueueVersion === 1 &&
        host.writable &&
        host.ws.readyState === WebSocket.OPEN
    );
    // Image support may refuse the operation, but must never hide a competing
    // native owner. Recheck the selected host's support in request before send.
    if (
      this.protectedUploads &&
      params.attachments?.length &&
      !candidates.some((host) => host.protectedUploadsVersion === 1)
    )
      throw new HttpError(
        409,
        'No companion supports protected image admission.',
        'native_queue_unsupported'
      );
    const files = [...new Set(candidates.map((host) => host.file))];
    if (!files.length)
      throw new HttpError(
        409,
        'No companion supports native queue admission.',
        'native_queue_unsupported'
      );
    const replies = await Promise.allSettled(
      files.map(async (file) => ({
        file,
        result: await this.request(file, 'serverQueueInfo', { threadId: params.threadId })
      }))
    );
    // Any unreadable competing host leaves ownership ambiguous. Do not select
    // the first responder or guess from a stale native queue file.
    if (replies.some((reply) => reply.status === 'rejected'))
      throw new HttpError(
        503,
        'Native queue ownership could not be established.',
        'native_queue_unavailable'
      );
    const owners = replies.map((reply) => reply.value).filter(({ result }) => result.ownsThread);
    if (owners.length > 1)
      throw new HttpError(
        409,
        'More than one native editor owns this chat.',
        'native_queue_conflict'
      );
    if (owners.length !== 1)
      throw new HttpError(
        503,
        'This chat has no attached native queue owner.',
        'native_queue_unavailable'
      );
    this.requireCurrentEditors(generation);
    return this.request(owners[0].file, 'admit', params);
  }
  restoreServerQueues(entries) {
    for (const entry of entries)
      if (
        entry.state === 'complete' &&
        /^send:[a-zA-Z0-9_-]{1,120}$/.test(entry.operation || '') &&
        entry.result?.status === 'queued' &&
        validId(entry.result.threadId)
      )
        this.rememberServerQueue(entry.result.threadId);
  }
  rememberServerQueue(id) {
    this.requestedServerQueues.delete(id);
    this.requestedServerQueues.add(id);
    while (this.requestedServerQueues.size > 1000)
      this.requestedServerQueues.delete(this.requestedServerQueues.values().next().value);
  }
  serverQueueStatus(id) {
    return (
      this.observationStatus.get(id) || {
        observed: false,
        reason: this.requestedServerQueues.has(id) ? 'waiting_for_companion' : 'not_requested'
      }
    );
  }
  observeServerQueue(threadId) {
    if (!validId(threadId)) return Promise.reject(new HttpError(400, 'Invalid chat ID.'));
    if (this.closed) return Promise.resolve({ observed: false });
    this.rememberServerQueue(threadId);
    this.serverDirty.add(threadId);
    if (this.serverObservers.has(threadId)) return this.serverObservers.get(threadId);
    const operation = Promise.resolve()
      .then(async () => {
        let result = { observed: false, reason: 'no_supported_companion' };
        while (this.serverDirty.delete(threadId) && !this.closed) {
          const files = [
            ...new Set(
              [...this.hosts.values()]
                .filter((host) => host.serverQueueVersion === 1 && this.status(host.file).writable)
                .map((host) => host.file)
            )
          ];
          const replies = await Promise.allSettled(
            files.map(async (file) => ({
              file,
              result: await this.request(file, 'serverQueueInfo', { threadId })
            }))
          );
          const owners = replies
            .filter(
              (reply) =>
                reply.status === 'fulfilled' &&
                reply.value.result.serverQueueVersion === 1 &&
                reply.value.result.ownsThread
            )
            .map((reply) => reply.value);
          result = {
            observed: false,
            reason: files.length ? 'no_attached_native_owner' : 'no_supported_companion'
          };
          if (owners.length > 1) result.reason = 'ambiguous_native_owner';
          else if (!this.closed && owners.length === 1)
            try {
              result = await this.request(owners[0].file, 'observeServerQueue', { threadId });
              if (!result.observed)
                result = { ...result, reason: 'unsupported_queue_or_existing_adapter' };
            } catch (error) {
              result = {
                observed: false,
                reason: Object.hasOwn(codes, error?.code) ? error.code : 'native_queue_unavailable'
              };
            }
        }
        if (!this.closed) {
          const previous = this.observationStatus.get(threadId);
          this.observationStatus.delete(threadId);
          this.observationStatus.set(threadId, result);
          while (this.observationStatus.size > 1000)
            this.observationStatus.delete(this.observationStatus.keys().next().value);
          if (previous?.observed !== result.observed) this.emit('serverQueueObserved', threadId);
        }
        return result;
      })
      .finally(() => {
        if (this.serverObservers.get(threadId) === operation) this.serverObservers.delete(threadId);
      });
    this.serverObservers.set(threadId, operation);
    return operation;
  }
  replayServerQueues() {
    if (this.closed) return Promise.resolve();
    this.serverReplayRequested = true;
    if (this.serverReplay) return this.serverReplay;
    const operation = Promise.resolve()
      .then(async () => {
        while (this.serverReplayRequested && !this.closed) {
          this.serverReplayRequested = false;
          // Historical receipts must not flood the native channel's bounded
          // request window. Reconnects coalesce into this one serial drain.
          for (const id of [...this.requestedServerQueues]) {
            if (this.closed) break;
            await this.observeServerQueue(id).catch(() => {});
          }
        }
      })
      .finally(() => {
        if (this.serverReplay === operation) this.serverReplay = null;
      });
    this.serverReplay = operation;
    return operation;
  }
  close() {
    this.closed = true;
    this.serverDirty.clear();
    for (const host of this.hosts.values()) host.ws.terminate();
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }
}
