const path = require('node:path'),
  crypto = require('node:crypto');
const { NativeDiscovery } = require('./native-discovery.cjs');
const {
  applyQueueOperation,
  validateQueueRequest,
  validateDispatchRequest,
  queueEditingVersion
} = require('./queue-operations.cjs');
const { NativeServerQueue } = require('./native-server-queue.cjs');
const {
  validateAdmission,
  nativeMessage,
  nativeDefaults,
  supportsQueueTarget
} = require('./native-admission.cjs');
const error = (message, code = 'native_queue_unsupported', status = 409) =>
  Object.assign(new Error(message), { code, status });
const validId = (value) =>
  typeof value === 'string' &&
  /^[a-zA-Z0-9_-]{1,120}$/.test(value) &&
  !['__proto__', 'constructor', 'prototype'].includes(value);
const revision = (json) => crypto.createHash('sha256').update(json).digest('hex');

// Inspector is connected only to this extension host, never to an external
// process or listening port. Discovery runs once per host lifetime. A temporary
// same-process handoff retains only the verified native objects; inspector
// handles and the full-heap query are released before any queue control runs.
class NativeQueueHost {
  subscribeQueueReadiness(listener) {
    this.readinessListeners ??= new Set();
    if (this.closed || typeof listener !== 'function') return () => {};
    this.readinessListeners.add(listener);
    if (this.readinessStatus === 'ready') listener(this.readinessEpoch);
    return () => this.readinessListeners.delete(listener);
  }
  observeQueueReadiness(state) {
    if (this.closed || !['ready', 'unavailable', 'disconnected'].includes(state?.status)) return;
    const previous = this.readinessStatus;
    this.readinessStatus = state.status;
    if (state.status !== 'ready' || previous === 'ready') return;
    this.readinessEpoch = (this.readinessEpoch || 0) + 1;
    for (const listener of this.readinessListeners || [])
      try {
        listener(this.readinessEpoch);
      } catch {}
  }
  async acquireDraftHost() {
    if (this.closed) throw error('The native draft connection is closed.');
    if (!this.getDraftHost) return this.withNative(() => this.draftHost);
    if (this.draftHost) return this.draftHost;
    this.draftPromise ??= Promise.resolve()
      .then(() => this.getDraftHost())
      .then((host) => {
        if (
          !host ||
          typeof host.snapshot !== 'function' ||
          typeof host.compareAndSet !== 'function'
        ) {
          host?.close?.();
          throw error('Live composer discovery is unavailable.');
        }
        if (this.closed) {
          host.close?.();
          throw error('The native draft connection is closed.');
        }
        try {
          host.install?.();
        } catch (failure) {
          host.close?.();
          throw failure;
        }
        this.draftHost = host;
        if (typeof host.subscribeQueueReadiness === 'function')
          try {
            const subscription = host.subscribeQueueReadiness((state) =>
              this.observeQueueReadiness(state)
            );
            this.stopNativeReadiness =
              typeof subscription === 'function'
                ? subscription
                : typeof subscription?.dispose === 'function'
                  ? () => subscription.dispose()
                  : null;
          } catch {}
        if (this.closed) {
          try {
            this.stopNativeReadiness?.();
          } catch {}
          this.stopNativeReadiness = null;
          throw error('The native draft connection is closed.');
        }
        return host;
      })
      .catch((failure) => {
        this.draftPromise = null;
        throw failure;
      });
    return this.draftPromise;
  }
  async draftCapabilities() {
    const host = await this.acquireDraftHost();
    return { nativeDraftVersion: host ? 1 : 0 };
  }
  async draftSnapshot(threadId) {
    if (!validId(threadId)) throw error('Invalid chat ID.', 'invalid_native_queue_operation', 400);
    if (this.getDraftHost) {
      const host = await this.acquireDraftHost();
      return host ? host.snapshot(threadId) : { draft: null };
    }
    return this.withNative(() =>
      this.draftHost ? this.draftHost.snapshot(threadId) : { draft: null }
    );
  }
  async draftCompareAndSet(request) {
    require('./draft-operations.cjs').validateDraftRequest(request);
    if (this.getDraftHost) {
      const host = await this.acquireDraftHost();
      if (!host) throw error('Live composer is unavailable.');
      return host.compareAndSet(request);
    }
    return this.withNative(
      () => {
        if (!this.draftHost) throw error('Live composer is unavailable.');
        return this.draftHost.compareAndSet(request);
      },
      { mutating: true }
    );
  }
  async reviewSnapshot(threadId) {
    return this.withNative((native) => ({
      review: require('./native-review.cjs').readNativeReview(native, threadId)
    }));
  }
  async confirmReview(request) {
    return this.withNative(
      (native) => {
        const contract = require('./native-review.cjs'),
          current = contract.readNativeReview(native, request.threadId);
        if (
          request.acknowledged !== true ||
          !current?.canContinue ||
          current.turnId !== request.turnId ||
          current.revision !== request.revision
        )
          throw error(
            'The native review changed. Read the current findings again.',
            'native_queue_conflict'
          );
        const key = request.threadId + ':' + request.revision;
        this.reviewDecisions ??= new Set();
        if (this.reviewDecisions.has(key))
          throw error(
            'This review decision was already submitted. Check the chat before retrying.',
            'delivery_unknown',
            502
          );
        // Retain uncertain decisions too. A timeout is not permission to submit
        // the same human decision again under a fresh browser request identity.
        this.reviewDecisions.add(key);
        return contract.continueNativeReview(native, request);
      },
      { mutating: true }
    );
  }
  constructor({
    queuePath,
    SessionClass,
    timeoutMs = 30000,
    loadImages,
    admissionReadyMs = 1000,
    createDraftHost,
    getDraftHost,
    closeDraftDiscovery
  }) {
    if (
      typeof queuePath !== 'string' ||
      !path.isAbsolute(queuePath) ||
      path.basename(queuePath) !== 'queued-follow-ups.json'
    )
      throw error('Invalid native queue profile.');
    this.queuePath = path.resolve(queuePath).replaceAll('\\', '/').toLowerCase();
    this.discovery = new NativeDiscovery({ queuePath: this.queuePath, SessionClass, timeoutMs });
    this.timeoutMs = timeoutMs;
    this.loadImages = loadImages;
    this.admissionReadyMs = admissionReadyMs;
    this.admissionTail = null;
    this.createDraftHost = createDraftHost;
    this.getDraftHost = getDraftHost;
    this.closeDraftDiscovery = closeDraftDiscovery;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    const host = this.draftHost;
    this.draftHost = null;
    for (const dispose of [
      () => this.stopNativeReadiness?.(),
      () => {
        this.readinessListeners?.clear();
      },
      () => host?.close(),
      () => this.closeDraftDiscovery?.(),
      () => this.detachServerQueue(),
      () => this.discovery.close()
    ])
      try {
        dispose();
      } catch {}
    this.nativePromise = null;
    this.native = null;
  }
  serverInterface(native) {
    this.validate(native);
    const { manager, coordinator } = native;
    const names = [
      'hasLocalHistorySubscription',
      'getConversation',
      'getConversationCwd',
      'isConversationStreaming',
      'sendRequest',
      'addNotificationCallback',
      'assertHistoryAttached'
    ];
    if (
      !names.every((name) => typeof manager[name] === 'function') ||
      typeof coordinator.setServerQueue !== 'function' ||
      typeof coordinator.options?.onQueueChanged !== 'function' ||
      typeof coordinator.loadMessages !== 'function' ||
      !['serverQueue', 'stopServerQueue'].every(
        (name) => Object.getOwnPropertyDescriptor(coordinator, name)?.writable === true
      )
    )
      return null;
    const current = {
      ...Object.fromEntries(names.map((name) => [name, manager[name]])),
      set: coordinator.setServerQueue,
      load: coordinator.loadMessages,
      changed: coordinator.options.onQueueChanged
    };
    if (
      native.serverMethods &&
      Object.keys(current).some((name) => current[name] !== native.serverMethods[name])
    )
      throw error('The native server queue interface changed.');
    native.serverMethods ??= current;
    return current;
  }
  ownsThread(native, id) {
    const methods = this.serverInterface(native);
    if (!methods) return false;
    const { manager } = native;
    if (
      !methods.hasLocalHistorySubscription.call(manager, id) ||
      !supportsQueueTarget(methods.getConversation.call(manager, id), id)
    )
      return false;
    try {
      methods.assertHistoryAttached.call(manager, id);
      return true;
    } catch {
      return false;
    }
  }
  async serverQueueInfo(threadId) {
    if (!validId(threadId)) throw error('Invalid chat ID.', 'invalid_native_queue_operation', 400);
    return this.withNative(async (native) => ({
      serverQueueVersion: this.serverInterface(native) ? 1 : 0,
      ownsThread: this.ownsThread(native, threadId),
      observed: !!this.serverAttachment?.adapter.isEnabled(threadId)
    }));
  }
  detachServerQueue() {
    const attachment = this.serverAttachment;
    if (!attachment) return;
    this.serverAttachment = null;
    const { native, adapter, stop, methods } = attachment,
      { coordinator } = native,
      threads = [...adapter.threads];
    // Only undo the exact connection we installed. An upstream replacement
    // owns its own lifetime and must survive our helper/socket disposal.
    const ours =
      coordinator.serverQueue === adapter &&
      coordinator.stopServerQueue === stop &&
      ['serverQueue', 'stopServerQueue'].every(
        (name) => Object.getOwnPropertyDescriptor(coordinator, name)?.writable === true
      );
    if (ours) {
      try {
        if (typeof stop === 'function') stop();
      } catch {}
      coordinator.serverQueue = undefined;
      coordinator.stopServerQueue = undefined;
    }
    adapter.dispose();
    if (
      ours &&
      native.manager.disposed === false &&
      coordinator.options?.onQueueChanged === methods.changed
    )
      for (const id of threads)
        try {
          methods.changed.call(coordinator.options, id);
        } catch {}
  }
  async observeServerQueue(threadId) {
    if (!validId(threadId)) throw error('Invalid chat ID.', 'invalid_native_queue_operation', 400);
    return this.withNative(async (native) => {
      const methods = this.serverInterface(native),
        info = {
          serverQueueVersion: methods ? 1 : 0,
          ownsThread: this.ownsThread(native, threadId),
          observed: false
        };
      if (!methods || !info.ownsThread) return info;
      const { manager, coordinator } = native,
        existing = coordinator.serverQueue;
      if (existing && existing !== this.serverAttachment?.adapter) {
        // A future official adapter takes precedence; ask its native loader
        // to refresh instead of replacing it or copying its submissions.
        if (
          typeof existing.isEnabled !== 'function' ||
          typeof existing.read !== 'function' ||
          !existing.isEnabled(threadId)
        )
          return info;
        await methods.load.call(coordinator, threadId, true);
        this.serverInterface(native);
        return {
          ...info,
          observed: coordinator.serverQueue === existing && Array.isArray(existing.read(threadId))
        };
      }
      if (!this.serverAttachment) {
        let adapter;
        const admission = (id) => {
          this.serverInterface(native);
          if (coordinator.serverQueue !== adapter || !this.ownsThread(native, id))
            throw error(
              'The original native queue owner changed.',
              'native_queue_unavailable',
              503
            );
        };
        // setServerQueue subscribes the native coordinator to this adapter.
        // Its callback already publishes the native view update exactly once.
        adapter = new NativeServerQueue({ manager, assertAdmission: admission });
        const attachment = (this.serverAttachment = { native, adapter, methods, stop: null });
        try {
          methods.set.call(coordinator, adapter);
          attachment.stop = coordinator.stopServerQueue;
          if (typeof attachment.stop !== 'function')
            throw error('Native queue notification disposal is unavailable.');
        } catch (failure) {
          attachment.stop = coordinator.stopServerQueue;
          this.detachServerQueue();
          throw failure;
        }
      }
      const attachment = this.serverAttachment;
      const observed = await attachment.adapter.observe(threadId);
      this.serverInterface(native);
      if (this.serverAttachment !== attachment || coordinator.serverQueue !== attachment.adapter)
        throw error('The native server queue connection changed.', 'native_queue_unavailable', 503);
      return { ...info, observed };
    });
  }
  validate(native) {
    const { storage, provider, manager, view, queueStore, coordinator, locks, methods } = native;
    if (
      queueEditingVersion !== 2 ||
      this.closed ||
      !view ||
      manager.disposed !== false ||
      manager.hostId !== 'local' ||
      provider.globalState !== storage ||
      manager.storage !== queueStore ||
      manager.turnCoordinator !== coordinator ||
      provider.queuedSendLocksService !== locks ||
      typeof storage.queuedFollowUpsPath !== 'string' ||
      path.resolve(storage.queuedFollowUpsPath).replaceAll('\\', '/').toLowerCase() !==
        this.queuePath ||
      storage.getStored !== methods.getStored ||
      queueStore.updateQueuedFollowUps !== methods.update ||
      queueStore.loadQueuedFollowUps !== methods.load ||
      coordinator.deferAutomaticTurns !== methods.defer ||
      locks.acquire !== methods.acquire ||
      locks.release !== methods.release ||
      view.globalState !== storage ||
      view.queuedSendLocks !== locks ||
      view.codexMcpConnection !== provider.codexMcpConnection ||
      view.broadcastToAllViews !== methods.refresh ||
      typeof methods.refresh !== 'function'
    )
      throw error('The native queue interface changed. Reconnect before editing.');
  }
  async withNative(callback, { mutating = false } = {}) {
    if (this.closed) throw error('The native queue connection is closed.');
    if (!this.nativePromise) {
      const discovery = Promise.resolve().then(() => this.discover());
      this.nativePromise = discovery;
      discovery.catch((failure) => {
        // A failed read-only discovery has not admitted any user action.
        // Only transient unavailability can be retried; incompatibility stays
        // cached until this native extension identity is replaced.
        if (
          !this.closed &&
          this.nativePromise === discovery &&
          (failure?.code === 'native_queue_unavailable' || failure?.status === 503)
        )
          this.nativePromise = null;
      });
    }
    const native = await this.nativePromise;
    this.validate(native);
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          this.validate(native);
          return callback(native);
        }),
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                error(
                  mutating
                    ? 'Queue change could not be confirmed. Refresh before retrying.'
                    : 'The native queue connection timed out.',
                  mutating ? 'delivery_unknown' : 'native_queue_unavailable',
                  mutating ? 502 : 503
                )
              ),
            this.timeoutMs
          );
          timer.unref();
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async discover() {
    const binding = await this.discovery.discover();
    this.validate(binding);
    this.native = binding;
    if (!this.getDraftHost && this.createDraftHost)
      try {
        this.draftHost = this.createDraftHost(binding);
        this.draftHost.install();
      } catch {
        this.draftHost?.close();
        this.draftHost = null;
      }
    return binding;
  }
  async readRows(native, threadId) {
    this.validate(native);
    const state = (await native.storage.getStored('queued-follow-ups')) ?? {};
    this.validate(native);
    if (typeof state !== 'object' || Array.isArray(state)) throw error('Unsupported native queue');
    const rows = Object.hasOwn(state, threadId) ? state[threadId] : [];
    if (!Array.isArray(rows) || rows.length > 1000) throw error('Unsupported native queue');
    const json = JSON.stringify(rows);
    if (typeof json !== 'string' || json.length > 64 * 1024 * 1024)
      throw error('The native queue is too large or unavailable.');
    return json;
  }
  async snapshot(threadId) {
    if (!validId(threadId)) throw error('Invalid chat ID.', 'invalid_native_queue_operation', 400);
    return this.withNative(async (native) => {
      if (threadId !== 'bridge_queue_capabilities') await native.coordinator.executionReady;
      const json =
          threadId === 'bridge_queue_capabilities' ? '[]' : await this.readRows(native, threadId),
        rows = JSON.parse(json);
      if (
        rows.some((row) => !row || !validId(row.id) || typeof row.text !== 'string') ||
        new Set(rows.map((row) => row.id)).size !== rows.length
      )
        throw error('The native queue format changed.');
      return {
        queueEditingVersion,
        protectedUploadsVersion: 1,
        ...(this.draftHost ? { nativeDraftVersion: 1 } : {}),
        ...(this.serverInterface(native) ? { serverQueueVersion: 1 } : {}),
        ...(this.dispatchInterface(native) ? { nativeDispatchVersion: 1 } : {}),
        ...(this.admissionInterface(native) ? { nativeAdmissionVersion: 2 } : {}),
        revision: revision(json),
        ids: rows.map((row) => row.id),
        count: rows.length
      };
    });
  }
  dispatchInterface(native) {
    this.validate(native);
    const { manager, coordinator } = native,
      execution = coordinator.execution;
    const current = {
      subscription: manager.hasLocalHistorySubscription,
      conversation: manager.getConversation,
      attached: manager.assertHistoryAttached,
      request: manager.sendRequest,
      dispatch: coordinator.sendQueuedMessageNow,
      prepare: execution?.prepare
    };
    if (Object.values(current).some((method) => typeof method !== 'function')) return null;
    if (
      native.dispatchMethods &&
      (native.dispatchMethods.execution !== execution ||
        Object.keys(current).some((key) => native.dispatchMethods[key] !== current[key]))
    )
      throw error('The native dispatch interface changed.');
    return (native.dispatchMethods ??= { ...current, execution });
  }
  admissionInterface(native) {
    const dispatch = this.dispatchInterface(native);
    if (!dispatch) return null;
    const { manager, coordinator } = native,
      current = {
        restore: coordinator.restoreQueuedMessage,
        cwd: manager.getConversationCwd,
        clientReady: coordinator.execution?.isClientReady
      };
    if (Object.values(current).some((method) => typeof method !== 'function')) return null;
    if (
      native.admissionMethods &&
      (native.admissionMethods.dispatch !== dispatch ||
        Object.keys(current).some((key) => native.admissionMethods[key] !== current[key]))
    )
      throw error('The native admission interface changed.');
    return (native.admissionMethods ??= { ...current, dispatch });
  }
  async admit(request, { readImages } = {}) {
    request = validateAdmission(request);
    // Bound image preparation to one admission per extension host. Other native
    // work keeps running; only our incoming phone admissions are serialized.
    const previous = this.admissionTail || Promise.resolve();
    let nativeWork;
    const operation = previous
      .catch(() => {})
      .then(() =>
        this.withNative(
          (native) => {
            nativeWork = this.admitNative(native, request, readImages);
            return nativeWork;
          },
          { mutating: true }
        )
      );
    // A transport timeout does not cancel native work. Keep later admissions
    // behind the actual completion, rather than starting another image load.
    const tail = operation
      .catch(() => {})
      .then(() => nativeWork)
      .catch(() => {});
    this.admissionTail = tail;
    tail.then(() => {
      if (this.admissionTail === tail) this.admissionTail = null;
    });
    return operation;
  }
  async beforeNativeAdmission(promise) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                error(
                  'Native queue initialization is busy; no message was admitted.',
                  'native_queue_busy'
                )
              ),
            this.admissionReadyMs ?? 1000
          );
          timer.unref();
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async requireNativeInputHistory(native, threadId) {
    this.validate(native);
    this.inputHistoryUnsupported ??= new Set();
    if (this.inputHistoryUnsupported.has(threadId))
      throw error(
        'Native queue preparation is unavailable; use the existing server queue.',
        'native_queue_unsupported'
      );
    try {
      await this.beforeNativeAdmission(
        native.manager.sendRequest('thread/items/list', {
          threadId,
          limit: 1,
          sortDirection: 'desc'
        })
      );
    } catch (failure) {
      if (
        failure?.code === -32601 &&
        /thread\/items\/list.*(?:not supported|unknown method)/i.test(failure.message)
      ) {
        this.inputHistoryUnsupported.add(threadId);
        throw error(
          'Native queue preparation is unavailable; use the existing server queue.',
          'native_queue_unsupported'
        );
      }
      throw error(
        'Native queue preparation could not be verified before admission.',
        'native_queue_unavailable',
        503
      );
    }
    this.validate(native);
  }
  async admitNative(native, request, readImages) {
    const methods = this.admissionInterface(native);
    if (!methods) throw error('Native queue admission is unavailable.');
    const { manager, coordinator, locks } = native;
    const owner = () => {
      if (
        this.admissionInterface(native) !== methods ||
        !methods.dispatch.subscription.call(manager, request.threadId)
      )
        throw error(
          'Open this chat in its original VS Code window.',
          'native_queue_unavailable',
          503
        );
      try {
        methods.dispatch.attached.call(manager, request.threadId);
      } catch {
        throw error(
          'The original editor no longer owns this chat.',
          'native_queue_unavailable',
          503
        );
      }
      if (coordinator.serverQueue && coordinator.serverQueue !== this.serverAttachment?.adapter)
        throw error('The native queue has another admission adapter.');
      return nativeDefaults(
        methods.dispatch.conversation.call(manager, request.threadId),
        methods.cwd.call(manager, request.threadId),
        request.threadId
      );
    };
    owner();
    await this.requireNativeInputHistory(native, request.threadId);
    await this.beforeNativeAdmission(native.coordinator.executionReady);
    let rows = JSON.parse(
      await this.beforeNativeAdmission(this.readRows(native, request.threadId))
    );
    const existing = rows.find((row) => row?.id === request.id);
    if (existing) {
      if (
        existing.context?.prompt !== request.text ||
        JSON.stringify((existing.context.imageAttachments || []).map((image) => image.id)) !==
          JSON.stringify(request.attachments)
      )
        throw error('That message identity is already in use.', 'native_queue_conflict');
      return { status: 'queued', messageId: request.id, revision: revision(JSON.stringify(rows)) };
    }
    const loadImages = readImages || this.loadImages;
    if (request.attachments.length && typeof loadImages !== 'function')
      throw error('Native image admission is unavailable.');
    const images = request.attachments.length ? await loadImages(request.attachments) : [];
    let held = false,
      deferral,
      committing = false;
    const lock = {
      conversationId: request.threadId,
      messageId: request.id,
      lockId: crypto.randomUUID()
    };
    try {
      owner();
      held = (await native.methods.acquire.call(locks, lock))?.acquired === true;
      if (!held)
        throw error('A native message is being sent. Wait before queueing.', 'native_queue_busy');
      const defaults = owner();
      deferral = native.methods.defer.call(coordinator, request.threadId);
      if (typeof deferral?.[Symbol.dispose] !== 'function')
        throw error('Native queue admission deferral is unavailable.');
      rows = JSON.parse(await this.readRows(native, request.threadId));
      if (rows.some((row) => row?.id === request.id))
        throw error('The native queue changed. Refresh before queueing.', 'native_queue_conflict');
      const message = nativeMessage(request, { ...defaults, images });
      if (rows.length >= 1000 || JSON.stringify([...rows, message]).length > 64 * 1024 * 1024)
        throw error('The native queue is full.');
      // Ownership alone does not mean the editor can drain its queue (for
      // example while its client is not ready). Refuse before persistence so
      // the existing phone/server queue remains a valid delivery route.
      if (methods.clientReady.call(methods.dispatch.execution, request.threadId, message) !== true)
        throw error('The native queue client is not ready.', 'native_queue_busy');
      owner();
      committing = true;
      // Native restore uses its serialized updater, cache and notifications.
      // Append at execution time, after any concurrent native admissions.
      const restored = await methods.restore.call(coordinator, request.threadId, {
        index: Number.MAX_SAFE_INTEGER,
        message
      });
      this.validate(native);
      if (restored !== request.id)
        throw error('Native queue admission could not be confirmed.', 'delivery_unknown', 502);
      const json = await this.readRows(native, request.threadId);
      if (!JSON.parse(json).some((row) => row?.id === request.id))
        throw error('Native queue admission could not be confirmed.', 'delivery_unknown', 502);
      return { status: 'queued', messageId: request.id, revision: revision(json) };
    } catch (failure) {
      if (committing)
        throw error(
          'Native queue admission could not be confirmed. Refresh before retrying.',
          'delivery_unknown',
          502
        );
      throw failure;
    } finally {
      let failed = false;
      try {
        if (held) await native.methods.release.call(locks, { ...lock, sent: false });
      } catch {
        failed = true;
      }
      try {
        if (typeof deferral?.[Symbol.dispose] === 'function') deferral[Symbol.dispose]();
      } catch {
        failed = true;
      }
      if (failed)
        throw error(
          'Native queue admission could not be confirmed. Refresh before retrying.',
          'delivery_unknown',
          502
        );
    }
  }
  async dispatch(request) {
    validateDispatchRequest(request);
    return this.withNative(
      async (native) => {
        const methods = this.dispatchInterface(native);
        if (!methods) throw error('Native queued dispatch is unavailable.');
        const { manager, coordinator } = native,
          safeErrors = new WeakSet();
        const refuse = (message, code = 'native_queue_conflict') => {
          const failure = error(message, code);
          safeErrors.add(failure);
          throw failure;
        };
        const owner = () => {
          if (
            this.dispatchInterface(native) !== methods ||
            !methods.subscription.call(manager, request.threadId) ||
            !supportsQueueTarget(
              methods.conversation.call(manager, request.threadId),
              request.threadId
            )
          )
            refuse('Open this chat in its original VS Code window.', 'native_queue_unavailable');
          try {
            methods.attached.call(manager, request.threadId);
          } catch {
            refuse('The original editor no longer owns this chat.', 'native_queue_unavailable');
          }
        };
        const admit = async () => {
          owner();
          const { data } = await methods.request.call(manager, 'thread/turns/list', {
            threadId: request.threadId,
            limit: 1,
            sortDirection: 'desc',
            itemsView: 'notLoaded'
          });
          owner();
          if (
            !Array.isArray(data) ||
            data.length > 1 ||
            data.some(
              (turn) =>
                !validId(turn?.id) ||
                !['inProgress', 'completed', 'interrupted', 'failed'].includes(turn.status)
            )
          )
            refuse('The native turn state is unavailable.', 'native_queue_unsupported');
          const active = data[0]?.status === 'inProgress' ? data[0].id : null;
          if (request.action === 'steer' ? active !== request.expectedTurnId : active !== null)
            refuse('That response changed. Refresh before sending this message.');
        };
        await admit();
        const json = await this.readRows(native, request.threadId);
        if (revision(json) !== request.expectedRevision)
          refuse('The queue changed in VS Code. Refresh before sending.');
        const row = JSON.parse(json).find((row) => row?.id === request.id);
        if (
          !row ||
          row.preparation != null ||
          ['sending', 'outcome-unknown'].includes(row.submission?.status)
        )
          refuse('This native queued message is no longer ready.', 'native_queue_busy');
        let result;
        try {
          result = await methods.dispatch.call(
            coordinator,
            request.threadId,
            request.id,
            {},
            async (submission, kind) => {
              if (
                submission.conversationId !== request.threadId ||
                submission.message?.id !== request.id ||
                !['start', 'steer'].includes(kind)
              )
                refuse('The native preparation interface changed.', 'native_queue_unsupported');
              await admit();
              // Use native replay preparation: keep original context, images and
              // permission selections. Never synthesize a prepared turn request.
              const prepared = await methods.prepare.call(
                methods.execution,
                request.threadId,
                submission.message,
                kind
              );
              if (prepared?.status !== 'ready' || !prepared.submission)
                refuse('Native preparation is paused. Continue in VS Code.', 'native_queue_busy');
              await admit();
              return prepared.submission;
            },
            admit
          );
        } catch (failure) {
          if (safeErrors.has(failure)) throw failure;
          throw error(
            'Native delivery could not be confirmed. Refresh before retrying.',
            'delivery_unknown',
            502
          );
        }
        try {
          this.validate(native);
        } catch {
          throw error(
            'Native delivery could not be confirmed. Refresh before retrying.',
            'delivery_unknown',
            502
          );
        }
        if (result === null)
          refuse('The native message is busy. Wait before sending.', 'native_queue_busy');
        if (result?.status !== 'sent' || result.kind !== request.action || !validId(result.turnId))
          throw error(
            'Native delivery could not be confirmed. Refresh before retrying.',
            'delivery_unknown',
            502
          );
        return { status: 'sent', kind: result.kind, turnId: result.turnId, messageId: request.id };
      },
      { mutating: true }
    );
  }
  async mutate(request) {
    validateQueueRequest(request);
    return this.withNative(
      async (native) => {
        const json = await this.readRows(native, request.threadId);
        if (revision(json) !== request.expectedRevision)
          throw error(
            'The queue changed in VS Code. Refresh it before editing.',
            'native_queue_conflict'
          );
        const { expectedRevision, ...operation } = request;
        operation.expectedJson = json;
        const preview = applyQueueOperation({ [request.threadId]: JSON.parse(json) }, operation),
          nextJson = JSON.stringify(preview[request.threadId] ?? []);
        const { queueStore, coordinator, locks, methods } = native;
        try {
          const known = new Set([
            'invalid_native_queue_operation',
            'native_queue_unsupported',
            'native_queue_conflict',
            'native_queue_busy'
          ]);
          let held = false,
            deferral,
            updating = false,
            transformFailure;
          const messageId = operation.id ?? operation.order?.[0] ?? 'bridge_queue_empty';
          const lock = {
            conversationId: operation.threadId,
            messageId,
            lockId: crypto.randomUUID()
          };
          try {
            this.validate(native);
            held = (await methods.acquire.call(locks, lock))?.acquired === true;
            if (!held)
              throw Object.assign(Error('A native message is being sent. Wait before editing.'), {
                code: 'native_queue_busy',
                status: 409
              });
            this.validate(native);
            deferral = methods.defer.call(coordinator, operation.threadId);
            if (typeof deferral?.[Symbol.dispose] !== 'function')
              throw Object.assign(Error('The native queue interface changed.'), {
                code: 'native_queue_unsupported',
                status: 409
              });
            updating = true;
            await methods.update.call(queueStore, (state) => {
              try {
                this.validate(native);
                return applyQueueOperation(state, operation);
              } catch (failure) {
                transformFailure = failure;
                throw failure;
              }
            });
          } catch (failure) {
            throw (!updating || failure === transformFailure) && known.has(failure.code)
              ? failure
              : error(
                  'Queue change could not be confirmed. Refresh before retrying.',
                  'delivery_unknown',
                  502
                );
          } finally {
            let cleanupFailed = false;
            // Native RPC queue writes invalidate this webview query separately from
            // persistence. Publish through the same native message interface.
            try {
              if (updating && !transformFailure) {
                this.validate(native);
                methods.refresh.call(native.view, {
                  type: 'global-state-updated',
                  keys: ['queued-follow-ups']
                });
              }
            } catch {
              cleanupFailed = true;
            }
            try {
              if (held) await methods.release.call(locks, { ...lock, sent: false });
            } catch {
              cleanupFailed = true;
            }
            try {
              if (typeof deferral?.[Symbol.dispose] === 'function') deferral[Symbol.dispose]();
            } catch {
              cleanupFailed = true;
            }
            if (cleanupFailed)
              throw error(
                'Queue change could not be confirmed. Refresh before retrying.',
                'delivery_unknown',
                502
              );
          }
        } catch (failure) {
          if (
            [
              'invalid_native_queue_operation',
              'native_queue_unsupported',
              'native_queue_conflict',
              'native_queue_busy',
              'delivery_unknown'
            ].includes(failure.code)
          )
            throw failure;
          throw error(
            'Queue change could not be confirmed. Refresh before retrying.',
            'delivery_unknown',
            502
          );
        }
        return { status: 'updated', revision: revision(nextJson) };
      },
      { mutating: true }
    );
  }
}
module.exports = { NativeQueueHost };
