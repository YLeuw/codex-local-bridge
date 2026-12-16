import fs from 'node:fs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  readReceiptFile,
  writeReceiptSnapshot,
  receiptPurpose,
  receiptHash
} from './receipt-store.mjs';
import { journalMagic } from './protected-storage.mjs';
import { queueWasNotDispatched } from './queue-dispatch.mjs';

export const queueRowHash = (thread, row) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify([thread, row]))
    .digest('hex');

// Receipt metadata must never become part of a client-visible result or
// originate in the request body. Only a verified server dispatch sets it.
const queueOwners = new WeakMap();
export function recordQueueOwner(result, digest) {
  if (digest) queueOwners.set(result, digest);
  return result;
}

export class HttpError extends Error {
  constructor(status, message, code = 'request_failed') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Persist receipts, never prompt text or credentials. An interrupted delivery is
// deliberately NOT retried after restart: it may already have reached Codex.
export class Journal extends EventEmitter {
  async reconcileNativeValidationRejection(id, operation, input) {
    const previous = this.entries.get(id);
    const fingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify([operation, input]))
      .digest('hex');
    // Historical versions marked this local input-validation exception as an
    // uncertain send even though it ran before their first backend request.
    // Correct only that exact rejection, preserving an append-only explanation.
    // Transport failures, changed inputs and every other uncertainty stay blocked.
    if (
      this.inflight.has(id) ||
      !operation.startsWith('native-fallback:') ||
      previous?.operation !== operation ||
      previous.fingerprint !== fingerprint ||
      previous.state !== 'uncertain' ||
      previous.error !==
        'This failed message has unsupported or additional context. Retry it in VS Code to preserve that context.'
    )
      return false;
    await this.append({
      ...previous,
      state: 'rejected',
      at: new Date().toISOString(),
      reconciliation: {
        kind: 'local-validation-before-backend',
        previousState: 'uncertain',
        previousAt: previous.at,
        originalError: previous.error
      }
    });
    return true;
  }
  constructor(file, { compactAfterBytes = 4 * 1024 * 1024, autoCompact = true, cipher } = {}) {
    super();
    this.file = file;
    this.cipher = cipher;
    this.inflight = new Map();
    this.writing = Promise.resolve();
    this.writeFailure = null;
    this.compactAfterBytes = compactAfterBytes;
    this.autoCompact = autoCompact;
    Object.assign(this, readReceiptFile(file, { cipher }));
    if (this.needsRewrite)
      throw Error('Protected legacy receipts require migration before delivery.');
    queueMicrotask(() => this.maybeCompact());
  }
  maybeCompact() {
    if (
      this.autoCompact &&
      !this.writeFailure &&
      this.bytes >= this.compactAfterBytes &&
      this.records > this.entries.size * 1.5 + 100
    ) {
      this.compact().catch(() => {
        if (!this.writeFailure)
          this.maintenanceError =
            'Receipt compaction failed; delivery identities remain retained. Check storage access and disk space.';
      });
    }
  }
  compact() {
    if (this.compacting) return this.compacting;
    const task = this.writing.then(async () => {
      this.assertWritable();
      const current = readReceiptFile(this.file, { cipher: this.cipher });
      if (JSON.stringify([...current.entries]) !== JSON.stringify([...this.entries]))
        throw Error('Receipt storage changed outside its writer; compaction refused.');
      const bytes = await writeReceiptSnapshot(this.file, this.entries.values(), {
        cipher: this.cipher
      });
      if (this.cipher)
        this.cryptoTail = readReceiptFile(this.file, { cipher: this.cipher }).cryptoTail;
      const before = this.records;
      this.records = this.entries.size;
      this.bytes = bytes;
      this.trailingNewline = true;
      this.maintenanceError = null;
      return { before, after: this.records, bytes };
    });
    this.compacting = task.finally(() => {
      this.compacting = null;
    });
    this.writing = this.compacting.catch(() => {});
    return this.compacting;
  }
  assertWritable() {
    if (this.writeFailure) throw this.writeFailure;
  }
  failWrite(cause) {
    if (!this.writeFailure) {
      this.writeFailure = new HttpError(
        503,
        'Receipt storage could not be saved. Delivery may be incomplete. Further actions are blocked; check the original chat and reconcile receipt storage before retrying.',
        'delivery_unknown'
      );
      this.writeFailure.cause = cause;
      this.maintenanceError = this.writeFailure.message;
    }
    return this.writeFailure;
  }
  append(e) {
    // Keep on-disk ordering and crash durability without blocking WebSocket I/O.
    const write = this.writing.then(async () => {
      this.assertWritable();
      let line = (this.trailingNewline ? '' : '\n') + JSON.stringify(e) + '\n',
        tail;
      if (this.cipher) {
        const record = this.cipher.seal(
            Buffer.from(JSON.stringify(e)),
            receiptPurpose(this.records, this.cryptoTail)
          ),
          length = Buffer.alloc(4);
        length.writeUInt32BE(record.length);
        line = Buffer.concat([...(this.bytes === 0 ? [journalMagic] : []), length, record]);
        tail = receiptHash(record);
      }
      try {
        await fs.promises.appendFile(this.file, line, { mode: 0o600, flush: true });
      } catch (cause) {
        // A rejected append may have written some or all bytes before its flush
        // failed. Our index/hash tail is no longer authoritative. Keep the
        // original bytes and stop this writer, including already queued writes.
        throw this.failWrite(cause);
      }
      this.entries.set(e.id, e);
      this.trailingNewline = true;
      this.records++;
      this.bytes += Buffer.byteLength(line);
      if (this.cipher) this.cryptoTail = tail;
      this.maybeCompact();
    });
    this.writing = write.catch(() => {});
    return write;
  }
  async run(id, operation, input, action, client = undefined) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(id))
      throw new HttpError(400, 'A unique request ID is required.');
    const fingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify([operation, input]))
      .digest('hex');
    const pending = this.inflight.get(id);
    if (pending) {
      if (pending.fingerprint !== fingerprint)
        throw new HttpError(409, 'This request ID was already used for a different action.');
      return pending.promise;
    }
    const previous = this.entries.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new HttpError(409, 'This request ID was already used for a different action.');
      if (previous.state === 'complete') return previous.result;
      if (previous.state !== 'rejected')
        throw new HttpError(
          409,
          'This action may have been delivered before a disconnect. Refresh the chat before sending a new action.',
          'delivery_unknown'
        );
    }
    // Keep an opaque identity across a crash between Steer and queue cleanup.
    const target = /^queue:([a-zA-Z0-9_-]{1,120})$/.exec(operation);
    const hold =
      target &&
      ['start', 'steer'].includes(input?.action) &&
      typeof input.queuedId === 'string' &&
      /^[a-zA-Z0-9_-]{1,120}$/.test(input.queuedId)
        ? { queueRowHash: queueRowHash(target[1], input.queuedId) }
        : {};
    const requestedAt = new Date().toISOString();
    const promise = (async () => {
      await this.append({
        id,
        fingerprint,
        operation,
        state: 'pending',
        ...hold,
        at: requestedAt,
        requestedAt,
        ...(previous?.reconciliation ? { reconciliation: previous.reconciliation } : {}),
        ...(client ? { client } : {})
      });
      try {
        this.assertWritable();
        const result = await action();
        await this.append({
          id,
          fingerprint,
          operation,
          state: 'complete',
          at: new Date().toISOString(),
          requestedAt,
          result,
          ...(queueOwners.has(result) ? { ownerDigest: queueOwners.get(result) } : {}),
          ...(previous?.reconciliation ? { reconciliation: previous.reconciliation } : {}),
          ...(client ? { client } : {})
        });
        return result;
      } catch (e) {
        // Keep the journal loadable beside a released reader during compatibility probes.
        const queueAction = /^(?:queue|native-cleanup|native-fallback):[a-zA-Z0-9_-]{1,120}$/.test(
          operation
        );
        const rejected = queueAction && queueWasNotDispatched(e);
        await this.append({
          id,
          fingerprint,
          operation,
          state: rejected ? 'rejected' : 'uncertain',
          ...(!rejected ? hold : {}),
          at: new Date().toISOString(),
          requestedAt,
          error: String(e.message).slice(0, 2000),
          ...(e.threadId ? { threadId: e.threadId } : {}),
          ...(rejected
            ? { reconciliation: { kind: 'queue-validation-before-dispatch' } }
            : previous?.reconciliation
              ? { reconciliation: previous.reconciliation }
              : {}),
          ...(client ? { client } : {})
        });
        if (queueAction) {
          const error = new HttpError(
            rejected ? e.status || 503 : 503,
            rejected
              ? e.message
              : 'The queue change may have completed. Check the original chat before retrying.',
            rejected ? 'queue_action_rejected' : 'delivery_unknown'
          );
          error.cause = e;
          if (e.threadId) error.threadId = e.threadId;
          throw error;
        }
        throw e;
      }
    })();
    this.inflight.set(id, { fingerprint, promise });
    try {
      return await promise;
    } finally {
      this.inflight.delete(id);
      this.emit('settled', { operation });
    }
  }
}
