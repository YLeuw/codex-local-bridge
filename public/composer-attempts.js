// @ts-check
/** @typedef {'auto'|'start'|'queue'|'steer'} ComposerMode */
/** @typedef {'pending'|'unknown'|'complete'} ComposerPhase */
/**
 * @typedef {Readonly<{
 *   session?: object|null,
 *   version?: number,
 *   text: string,
 *   attachments: readonly string[]
 * }>} ComposerCapture
 */
/**
 * @typedef {Readonly<{
 *   requestId: string,
 *   text: string,
 *   mode: ComposerMode,
 *   attachments: readonly string[],
 *   expectedTurnId?: string
 * }>} ComposerBody
 */
/**
 * @typedef {{
 *   readonly threadId: string,
 *   readonly path: string,
 *   readonly body: ComposerBody,
 *   readonly capture: ComposerCapture,
 *   status: ComposerPhase
 * }} ComposerAttempt
 */
/**
 * @typedef {{threadId:string,text:string,attachments:readonly string[],capture:()=>ComposerCapture} &
 *   ({mode:'start'|'queue',expectedTurnId?:undefined}|{mode:'steer',expectedTurnId:string})} ComposerInput
 */

/** @template T @param {T} value @returns {T} */
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** @param {string|null} threadId @param {string} text @param {readonly string[]} attachments @param {ComposerMode} mode */
const intentKey = (threadId, text, attachments, mode) =>
  JSON.stringify([threadId, mode === 'steer' ? 'steer' : 'send', text, attachments]);

// RAM owns the view; authenticated server intents recover it after a reload.
// The captured owner can contain a live draft session: do not freeze that graph.
export class ComposerAttempts {
  /** @type {Map<string,ComposerAttempt>} */
  #intents = new Map();
  /** @type {Map<string,ComposerAttempt>} */
  #requests = new Map();
  /** @type {Map<string,ComposerAttempt>} */
  #pending = new Map();
  /** @type {WeakMap<ComposerAttempt,string>} */
  #keys = new WeakMap();
  /** @type {WeakSet<ComposerAttempt>} */
  #retried = new WeakSet();
  // IDs only: a late snapshot must not recreate a locally confirmed message.
  /** @type {Set<string>} */
  #settled = new Set();
  /** @param {()=>string} requestId */
  constructor(requestId) {
    this.requestId = requestId;
  }
  get size() {
    return this.#requests.size;
  }
  /** @param {string|null} threadId */
  pendingFor(threadId) {
    if (threadId === null) return undefined;
    return this.#pending.get(threadId);
  }
  /** @param {string|null} threadId @param {string} text @param {readonly string[]} attachments @param {ComposerMode} mode */
  find(threadId, text, attachments, mode) {
    return this.#intents.get(intentKey(threadId, text, attachments, mode));
  }
  /** @param {ComposerInput} input @returns {ComposerAttempt|null} */
  begin({ threadId, text, attachments, mode, expectedTurnId, capture }) {
    if (this.#pending.has(threadId)) return null;
    const images = structuredClone(attachments);
    const key = intentKey(threadId, text, images, mode);
    const previous = this.#intents.get(key);
    if (previous) return this.retry(previous.body.requestId);
    const requestId = this.requestId();
    /** @type {ComposerAttempt} */
    const attempt = {
      threadId,
      path: '/api/threads/' + encodeURIComponent(threadId) + '/send',
      body: freeze({
        requestId,
        text,
        mode,
        attachments: images,
        ...(mode === 'steer' ? { expectedTurnId } : {})
      }),
      capture: capture(),
      status: 'pending'
    };
    for (const field of ['threadId', 'path', 'body', 'capture'])
      Object.defineProperty(attempt, field, { writable: false, configurable: false });
    Object.seal(attempt);
    this.#keys.set(attempt, key);
    this.#intents.set(key, attempt);
    this.#requests.set(requestId, attempt);
    this.#pending.set(threadId, attempt);
    return attempt;
  }
  /**
   * @param {{threadId:string,body:ComposerBody,receipt:{state:string}}} saved
   * @param {()=>ComposerCapture} capture
   * @returns {ComposerAttempt|null}
   */
  recover({ threadId, body, receipt }, capture) {
    if (this.#settled.has(body.requestId)) return null;
    const previous = this.#requests.get(body.requestId);
    if (previous) return previous;
    const attempt = {
      threadId,
      path: '/api/threads/' + encodeURIComponent(threadId) + '/send',
      body: freeze(structuredClone(body)),
      capture: capture(),
      /** @type {ComposerPhase} */
      status: receipt.state === 'complete' ? 'complete' : 'unknown'
    };
    for (const field of ['threadId', 'path', 'body', 'capture'])
      Object.defineProperty(attempt, field, { writable: false, configurable: false });
    Object.seal(attempt);
    const key = intentKey(threadId, body.text, body.attachments, body.mode);
    this.#keys.set(attempt, key);
    this.#intents.set(key, attempt);
    this.#requests.set(body.requestId, attempt);
    this.#retried.add(attempt);
    return attempt;
  }
  /** @param {string} requestId @returns {ComposerAttempt|null} */
  retry(requestId) {
    const attempt = this.#requests.get(requestId);
    if (!attempt || attempt.status === 'complete' || this.#pending.has(attempt.threadId))
      return null;
    this.#retried.add(attempt);
    attempt.status = 'pending';
    this.#pending.set(attempt.threadId, attempt);
    return attempt;
  }
  /** @param {ComposerAttempt} attempt */
  wasRetried(attempt) {
    return this.#retried.has(attempt);
  }
  /** @param {string|null} threadId @returns {readonly ComposerAttempt[]} */
  forThread(threadId) {
    return Object.freeze(
      [...this.#requests.values()].filter((attempt) => attempt.threadId === threadId)
    );
  }
  /** @param {string} imageId */
  references(imageId) {
    for (const attempt of this.#requests.values())
      if (attempt.body.attachments.includes(imageId)) return true;
    return false;
  }
  /** @param {ComposerAttempt} attempt @returns {ComposerAttempt|null} */
  requireConfirmation(attempt) {
    const key = this.#keys.get(attempt);
    if (key === undefined) return null;
    const current = this.#requests.get(attempt.body.requestId);
    if (current && current !== attempt) return null;
    if (!this.#settled.has(attempt.body.requestId))
      return current === attempt && attempt.status === 'complete' ? attempt : null;
    // Delivery already succeeded. Restore a confirmation card, never a resend.
    this.#settled.delete(attempt.body.requestId);
    attempt.status = 'complete';
    this.#requests.set(attempt.body.requestId, attempt);
    if (!this.#intents.has(key)) this.#intents.set(key, attempt);
    return attempt;
  }
  /** @param {ComposerAttempt} attempt */
  success(attempt) {
    if (this.#requests.get(attempt.body.requestId) !== attempt) return;
    this.#settled.add(attempt.body.requestId);
    this.#requests.delete(attempt.body.requestId);
    const key = this.#keys.get(attempt);
    if (key !== undefined && this.#intents.get(key) === attempt) this.#intents.delete(key);
    if (this.#pending.get(attempt.threadId) === attempt) this.#pending.delete(attempt.threadId);
  }
  /** @param {ComposerAttempt} attempt */
  failure(attempt) {
    if (this.#requests.get(attempt.body.requestId) !== attempt) return;
    attempt.status = 'unknown';
    if (this.#pending.get(attempt.threadId) === attempt) this.#pending.delete(attempt.threadId);
  }
}
