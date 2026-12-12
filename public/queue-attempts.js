function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Request bodies are JSON values. Object key order is not part of user intent;
// array order (including the expected queue order) is significant.
function identity(value) {
  if (Array.isArray(value)) return '[' + value.map(identity).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + identity(value[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

export class QueueActionAttempts {
  #attempts = new Map();
  #identities = new WeakMap();
  #metadata = new WeakMap();
  constructor(requestId) {
    this.requestId = requestId;
  }
  get size() {
    return this.#attempts.size;
  }
  view(threadId, queuedId) {
    return this.#attempts.get(JSON.stringify([threadId, queuedId]));
  }
  retry(threadId, queuedId) {
    const previous = this.view(threadId, queuedId);
    return previous ? this.begin(threadId, queuedId, previous.body) : null;
  }
  forThread(threadId) {
    const rows = [];
    for (const attempt of this.#attempts.values()) {
      const metadata = this.#metadata.get(attempt);
      if (metadata.threadId === threadId)
        rows.push(Object.freeze({ queuedId: metadata.queuedId, attempt }));
    }
    return Object.freeze(rows);
  }
  begin(threadId, queuedId, bodyWithoutRequestId) {
    const key = JSON.stringify([threadId, queuedId]);
    const previous = this.#attempts.get(key);
    if (previous?.status === 'pending') return null;
    const input = structuredClone(bodyWithoutRequestId);
    delete input.requestId;
    const intent = identity(input);
    if (previous) {
      if (this.#identities.get(previous) !== intent)
        throw Object.assign(
          new Error(
            'The previous queue action may have been delivered. Retry its original action to reconcile it before changing this message.'
          ),
          { code: 'delivery_unknown' }
        );
      previous.status = 'pending';
      return previous;
    }
    const attempt = {
      path: '/api/threads/' + encodeURIComponent(threadId) + '/queue',
      body: freeze({ ...input, requestId: this.requestId() }),
      status: 'pending'
    };
    Object.defineProperty(attempt, 'path', { writable: false, configurable: false });
    Object.defineProperty(attempt, 'body', { writable: false, configurable: false });
    Object.seal(attempt);
    this.#identities.set(attempt, intent);
    this.#metadata.set(attempt, Object.freeze({ key, threadId, queuedId }));
    this.#attempts.set(key, attempt);
    return attempt;
  }
  success(attempt) {
    const metadata = this.#metadata.get(attempt);
    if (metadata && this.#attempts.get(metadata.key) === attempt)
      this.#attempts.delete(metadata.key);
  }
  failure(attempt, error) {
    if (error?.code === 'queue_action_rejected') {
      this.success(attempt);
      return;
    }
    const metadata = this.#metadata.get(attempt);
    if (metadata && this.#attempts.get(metadata.key) === attempt) attempt.status = 'unknown';
  }
}
