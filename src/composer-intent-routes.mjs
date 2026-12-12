import crypto from 'node:crypto';
import { HttpError } from './journal.mjs';
import { checkId } from './validation.mjs';
import { canonical } from './schedule-integrity.mjs';
import { normalizeComposerDelivery } from './composer-intents.mjs';

const conflict = () =>
  new HttpError(409, 'The original message identity does not match. Its saved delivery was kept.');
function fields(body, allowed) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => !allowed.includes(key))
  )
    throw new HttpError(400, 'Unexpected saved message input.');
}
function requestId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(id))
    throw new HttpError(400, 'A unique request ID is required.');
}
function fingerprint(threadId, delivery) {
  // Match Journal's existing format; historical receipts must not be rehashed.
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(['send:' + threadId, delivery]))
    .digest('hex');
}

// Storage and receipt reads do not depend on, resume, or attach a native owner.
export class ComposerIntentRoutes {
  #preparing = new Map();
  constructor({
    store,
    journal,
    validateAndPinMedia,
    retireDraft = async () => ({ retired: true, draft: null })
  }) {
    Object.assign(this, { store, journal, validateAndPinMedia, retireDraft });
  }
  reserves(id) {
    return this.store.get(id) !== undefined || this.#preparing.has(id);
  }
  receipt(record) {
    const entry = this.journal.entries.get(record.intentId);
    if (!entry) {
      const inflight = this.journal.inflight.get(record.intentId);
      if (inflight && inflight.fingerprint !== fingerprint(record.threadId, record.delivery))
        throw conflict();
      return { state: inflight ? 'pending' : 'prepared' };
    }
    if (
      entry.id !== record.intentId ||
      entry.operation !== 'send:' + record.threadId ||
      entry.fingerprint !== fingerprint(record.threadId, record.delivery) ||
      !['pending', 'uncertain', 'complete'].includes(entry.state)
    )
      throw conflict();
    return { state: entry.state, ...(entry.state === 'complete' ? { result: entry.result } : {}) };
  }
  project(record) {
    return {
      intentId: record.intentId,
      threadId: record.threadId,
      body: record.delivery,
      receipt: this.receipt(record)
    };
  }
  list(threadId) {
    checkId(threadId);
    return { intents: this.store.list(threadId).map((record) => this.project(record)) };
  }
  async prepare(threadId, body, actor) {
    body = structuredClone(body);
    checkId(threadId);
    fields(body, ['requestId', 'delivery']);
    requestId(body.requestId);
    const delivery = normalizeComposerDelivery(body.delivery);
    if (
      body.requestId === delivery.requestId ||
      this.store.get(body.requestId) ||
      this.#preparing.has(body.requestId)
    )
      throw conflict();
    const previous = this.store.get(delivery.requestId);
    if (
      previous &&
      (previous.threadId !== threadId || canonical(previous.delivery) !== canonical(delivery))
    )
      throw conflict();
    const candidate = previous || { intentId: delivery.requestId, threadId, delivery };
    // An ID previously used by a legacy caller cannot silently acquire a new hash.
    this.receipt(candidate);
    this.#preparing.set(delivery.requestId, (this.#preparing.get(delivery.requestId) || 0) + 1);
    try {
      await this.journal.run(
        body.requestId,
        'composer-prepare:' + threadId,
        body,
        async () => {
          this.receipt(candidate);
          await this.store.prepare(threadId, delivery, {
            actor,
            validateAndPinMedia: this.validateAndPinMedia
          });
          // Receipts retain only references, never a second permanent copy of the prompt.
          return { intentId: delivery.requestId, threadId, status: 'prepared' };
        },
        actor
      );
    } finally {
      const pending = this.#preparing.get(delivery.requestId) - 1;
      if (pending) this.#preparing.set(delivery.requestId, pending);
      else this.#preparing.delete(delivery.requestId);
    }
    const record = this.store.get(delivery.requestId);
    if (!record && this.receipt(candidate).state !== 'complete') throw conflict();
    return this.project(record || candidate);
  }
  delivery(threadId, body) {
    const record = this.store.get(body?.requestId);
    if (!record && this.#preparing.has(body?.requestId))
      throw new HttpError(
        409,
        'The original message is still being saved. Wait for its preparation to finish.'
      );
    if (!record) return body; // Preserve legacy byte-shape/fingerprint behavior.
    const normalized = normalizeComposerDelivery(body);
    if (record.threadId !== threadId || canonical(record.delivery) !== canonical(normalized))
      throw conflict();
    this.receipt(record);
    return record.delivery;
  }
  async acknowledge(threadId, body, actor) {
    body = structuredClone(body);
    checkId(threadId);
    fields(body, ['requestId', 'intentId', 'expectedDraftRevision']);
    requestId(body.requestId);
    requestId(body.intentId);
    const revision = body.expectedDraftRevision ?? null;
    if (revision !== null) checkId(revision);
    if (
      body.requestId === body.intentId ||
      this.store.get(body.requestId) ||
      this.#preparing.has(body.requestId)
    )
      throw conflict();
    const record = this.store.get(body.intentId);
    const receipt = this.journal.entries.get(body.intentId);
    if (
      (record && record.threadId !== threadId) ||
      !receipt ||
      receipt.id !== body.intentId ||
      receipt.operation !== 'send:' + threadId ||
      receipt.state !== 'complete'
    )
      throw conflict();
    if (record) this.receipt(record);
    const result = await this.journal.run(
      body.requestId,
      'composer-ack:' + threadId,
      body,
      async () => {
        let draft = null;
        let draftRetirement;
        if (record) {
          // Only the stored delivery and its confirmed receipt authorize
          // retirement. The browser revision is merely a concurrency token.
          this.receipt(record);
          const result = await this.retireDraft(record, revision);
          if (!result || typeof result.retired !== 'boolean')
            throw new HttpError(503, 'The delivered draft could not be reconciled.');
          draft = result.draft ?? null;
          if (!result.retired) return { status: 'draft_changed', draft };
          if (Object.hasOwn(result, 'clearedFrom'))
            draftRetirement = { baseRevision: result.clearedFrom };
        }
        return { status: 'acknowledged', draft, ...(draftRetirement ? { draftRetirement } : {}) };
      },
      actor
    );
    if (result.status === 'acknowledged') {
      // Retain the recovery record until the ACK completion is durable. A
      // cached completion can finish this idempotent removal after restart,
      // without repeating draft retirement or the original send.
      const current = this.store.get(body.intentId);
      if (current) this.receipt(current);
      await this.store.acknowledge(body.intentId, {
        receipt: this.journal.entries.get(body.intentId)
      });
    }
    return result;
  }
}
