// @ts-check
/** @typedef {'pending'|'unknown'} StopPhase */
/** @typedef {Readonly<{requestId:string,turnId?:string|null}>} StopBody */
/** @typedef {{readonly threadId:string,readonly path:string,readonly body:StopBody,status:StopPhase}} StopAttempt */
/** @typedef {{threadId:string,body:StopBody,receipt:{state:'pending'|'uncertain'|'complete',result?:unknown}}} SavedStop */
const targetKey = (/** @type {string} */ threadId, /** @type {string|null|undefined} */ turnId) =>
  JSON.stringify([threadId, turnId ?? null]);
function validThread(/** @type {unknown} */ value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value);
}
function validTurn(/** @type {unknown} */ value) {
  return value === null || validThread(value);
}
function validRequest(/** @type {unknown} */ value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(value);
}

// A Stop retry owns its original target. Recovery is passive receipt projection,
// never permission to execute a Stop or replace a locally pending response.
export class StopAttempts {
  /** @type {Map<string,StopAttempt>} */ #requests = new Map();
  /** @type {Map<string,StopAttempt>} */ #targets = new Map();
  /** @type {Map<string,StopAttempt>} */ #pending = new Map();
  /** @type {Set<string>} */ #settled = new Set();
  /** @param {()=>string} requestId */
  constructor(requestId) {
    this.requestId = requestId;
  }
  /** @param {string} threadId @param {StopBody} original @param {StopPhase} status @returns {StopAttempt} */
  #create(threadId, original, status) {
    // Outbound JSON must retain the original Journal fingerprint, including
    // property order and legacy omitted target fields. Normalize indexes only.
    const body = Object.freeze(structuredClone(original));
    const { requestId, turnId } = body;
    /** @type {StopAttempt} */ const attempt = {
      threadId,
      path: '/api/threads/' + encodeURIComponent(threadId) + '/stop',
      body,
      status
    };
    for (const name of ['threadId', 'path', 'body'])
      Object.defineProperty(attempt, name, { writable: false, configurable: false });
    Object.seal(attempt);
    this.#requests.set(requestId, attempt);
    const key = targetKey(threadId, turnId);
    if (!this.#targets.has(key)) this.#targets.set(key, attempt);
    if (status === 'pending') this.#pending.set(key, attempt);
    return attempt;
  }
  /** @param {string} threadId @param {string|null} turnId @returns {StopAttempt|null} */
  begin(threadId, turnId) {
    if (!validThread(threadId) || !validTurn(turnId)) throw TypeError('Invalid Stop target.');
    if (this.pendingFor(threadId, turnId)) return null;
    const existing = this.find(threadId, turnId);
    if (existing) return this.retry(existing.body.requestId);
    return this.beginNew(threadId, turnId);
  }
  /** Explicit manual intent; never replace or settle an older unknown Stop.
   * @param {string} threadId @param {string|null} turnId @returns {StopAttempt|null}
   */
  beginNew(threadId, turnId) {
    if (!validThread(threadId) || !validTurn(turnId)) throw TypeError('Invalid Stop target.');
    if (this.pendingFor(threadId, turnId)) return null;
    const requestId = this.requestId();
    if (!validRequest(requestId) || this.#requests.has(requestId) || this.#settled.has(requestId))
      throw TypeError('A unique Stop request ID is required.');
    return this.#create(threadId, { requestId, turnId }, 'pending');
  }
  /** @param {string} requestId @returns {StopAttempt|null} */
  retry(requestId) {
    const attempt = this.#requests.get(requestId);
    if (!attempt || !this.canRetry(requestId)) return null;
    attempt.status = 'pending';
    this.#pending.set(targetKey(attempt.threadId, attempt.body.turnId), attempt);
    return attempt;
  }
  /** @param {string} requestId @returns {boolean} */
  canRetry(requestId) {
    const attempt = this.#requests.get(requestId);
    return Boolean(
      attempt?.status === 'unknown' && !this.pendingFor(attempt.threadId, attempt.body.turnId)
    );
  }
  /** @param {string} threadId @param {string|null|undefined} turnId */
  find(threadId, turnId) {
    return this.#targets.get(targetKey(threadId, turnId));
  }
  /** @param {string} threadId @param {string|null|undefined} turnId */
  pendingFor(threadId, turnId) {
    return this.#pending.get(targetKey(threadId, turnId));
  }
  /** @param {string|null} threadId @returns {readonly StopAttempt[]} */
  forThread(threadId) {
    return Object.freeze(
      [...this.#requests.values()].filter((attempt) => attempt.threadId === threadId)
    );
  }
  /** @param {StopAttempt} attempt */
  success(attempt) {
    if (this.#requests.get(attempt.body.requestId) !== attempt) return;
    this.#settled.add(attempt.body.requestId);
    this.#requests.delete(attempt.body.requestId);
    const key = targetKey(attempt.threadId, attempt.body.turnId);
    if (this.#pending.get(key) === attempt) this.#pending.delete(key);
    if (this.#targets.get(key) === attempt) {
      this.#targets.delete(key);
      const remaining = [...this.#requests.values()].find(
        (other) => targetKey(other.threadId, other.body.turnId) === key
      );
      if (remaining) this.#targets.set(key, remaining);
    }
  }
  /** @param {StopAttempt} attempt */
  failure(attempt) {
    if (this.#requests.get(attempt.body.requestId) !== attempt) return;
    attempt.status = 'unknown';
    const key = targetKey(attempt.threadId, attempt.body.turnId);
    if (this.#pending.get(key) === attempt) this.#pending.delete(key);
  }
  /** @param {string} threadId @param {SavedStop[]} entries */
  recover(threadId, entries) {
    if (!validThread(threadId) || !Array.isArray(entries))
      throw TypeError('Invalid saved Stop inventory.');
    const ids = new Set();
    // Validate the entire inventory before changing any existing receipt identity.
    for (const entry of entries) {
      if (
        !entry ||
        entry.threadId !== threadId ||
        !entry.body ||
        !validRequest(entry.body.requestId) ||
        (Object.hasOwn(entry.body, 'turnId') && !validTurn(entry.body.turnId)) ||
        Object.keys(entry.body).some((key) => !['requestId', 'turnId'].includes(key)) ||
        !['pending', 'uncertain', 'complete'].includes(entry.receipt?.state) ||
        ids.has(entry.body.requestId)
      )
        throw TypeError('Invalid saved Stop identity.');
      ids.add(entry.body.requestId);
      const current = this.#requests.get(entry.body.requestId);
      if (
        current &&
        (current.threadId !== threadId ||
          JSON.stringify(current.body) !== JSON.stringify(entry.body))
      )
        throw TypeError('Saved Stop identity changed.');
    }
    for (const { body, receipt } of entries) {
      if (this.#settled.has(body.requestId)) continue;
      const current = this.#requests.get(body.requestId);
      if (current) {
        if (current.status === 'unknown' && receipt.state === 'complete') this.success(current);
        continue;
      }
      if (receipt.state === 'complete') {
        this.#settled.add(body.requestId);
        continue;
      }
      this.#create(threadId, body, 'unknown');
    }
  }
}
