import { ReceiptHead } from './receipt-head.mjs';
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
  constructor(
    file,
    { compactAfterBytes = 4 * 1024 * 1024, autoCompact = true, cipher, checkpoint = false } = {}
  ) {
    super();
    this.file = file;
    this.cipher = cipher;
    this.inflight = new Map();
    this.writing = Promise.resolve();
    this.writeFailure = null;
    this.compactAfterBytes = compactAfterBytes;
    this.autoCompact = autoCompact;
    const state = readReceiptFile(file, { cipher, withPrevious: checkpoint });
    Object.assign(this, state);
    if (this.needsRewrite)
      throw Error('Protected legacy receipts require migration before delivery.');
    if (checkpoint) {
      this.head = new ReceiptHead(file, cipher);
      this.head.verify(state, { enroll: true });
    }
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
  verifySnapshot({ records, bytes, original }) {
    try {
      const current = readReceiptFile(this.file, { cipher: this.cipher });
      if (
        current.records !== records ||
        current.bytes !== bytes ||
        current.entries.size !== this.entries.size ||
        (original && current.cryptoTail !== this.cryptoTail)
      )
        throw Error('Receipt file identity changed.');
      // Check one record at a time instead of building two full serialized
      // copies of the journal. Iteration order also determines recovery order.
      const expected = this.entries.values();
      for (const entry of current.entries.values()) {
        if (JSON.stringify(entry) !== JSON.stringify(expected.next().value))
          throw Error('Receipt storage changed outside its writer; compaction refused.');
      }
      return current.cryptoTail;
    } catch (cause) {
      throw this.failWrite(cause);
    }
  }
  compact() {
    if (this.compacting) return this.compacting;
    const task = this.writing.then(async () => {
      this.assertWritable();
      const original = { records: this.records, bytes: this.bytes, original: true };
      this.verifySnapshot(original);
      let bytes;
      try {
        bytes = await writeReceiptSnapshot(this.file, this.entries.values(), {
          cipher: this.cipher,
          beforeSwap: this.head && ((replacement) => this.head.commit(this, replacement))
        });
      } catch (cause) {
        // A failed rename may still have installed a new encrypted chain.
        // Only a verified unchanged original permits the next queued write.
        this.verifySnapshot(original);
        if (this.head)
          await this.head.commit(this).catch((cause) => {
            throw this.failWrite(cause);
          });
        throw cause;
      }
      this.cryptoTail = this.verifySnapshot({ records: this.entries.size, bytes, original: false });
      const before = this.records;
      this.records = this.entries.size;
      this.bytes = bytes;
      if (this.head)
        await this.head.commit(this).catch((cause) => {
          throw this.failWrite(cause);
        });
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
      let line, tail, snapshot;
      try {
        const encoded = JSON.stringify(e);
        // Index the same JSON value a restart would read. A producer can
        // retain and mutate its original object while the append is pending.
        snapshot = JSON.parse(encoded);
        if (this.cipher) {
          const record = this.cipher.seal(
              Buffer.from(encoded),
              receiptPurpose(this.records, this.cryptoTail)
            ),
            length = Buffer.alloc(4);
          length.writeUInt32BE(record.length);
          line = Buffer.concat([...(this.bytes === 0 ? [journalMagic] : []), length, record]);
          tail = receiptHash(record);
        } else line = (this.trailingNewline ? '' : '\n') + encoded + '\n';
      } catch {
        // No append has started, so the chain is still authoritative. Only the
        // pending record precedes dispatch. Later failures cannot imply refusal.
        if (e.state === 'pending')
          throw new HttpError(
            503,
            'Could not prepare the receipt. No action was sent.',
            'receipt_unavailable'
          );
        throw new HttpError(
          503,
          'Could not record delivery. Check the original chat before retrying.',
          'delivery_unknown'
        );
      }
      try {
        await fs.promises.appendFile(this.file, line, { mode: 0o600, flush: true });
        if (this.head)
          await this.head.commit({
            records: this.records + 1,
            bytes: this.bytes + line.length,
            cryptoTail: tail
          });
      } catch (cause) {
        // A rejected append may have written some or all bytes before its flush
        // failed. Our index/hash tail is no longer authoritative. Keep the
        // original bytes and stop this writer, including already queued writes.
        throw this.failWrite(cause);
      }
      this.entries.set(snapshot.id, snapshot);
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
      return structuredClone(await pending.promise);
    }
    const previous = this.entries.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new HttpError(409, 'This request ID was already used for a different action.');
      if (previous.state === 'complete') return structuredClone(previous.result);
      if (previous.state !== 'rejected')
        throw new HttpError(
          409,
          'This action may have been delivered before a disconnect. Refresh the chat before sending a new action.',
          'delivery_unknown'
        );
    }
    const requestedAt = new Date().toISOString();
    const promise = (async () => {
      await this.append({
        id,
        fingerprint,
        operation,
        state: 'pending',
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
          ...(previous?.reconciliation ? { reconciliation: previous.reconciliation } : {}),
          ...(client ? { client } : {})
        });
        return this.entries.get(id).result;
      } catch (e) {
        const queueAction = /^queue:[a-zA-Z0-9_-]{1,120}$/.test(operation);
        const rejected = queueAction && queueWasNotDispatched(e);
        await this.append({
          id,
          fingerprint,
          operation,
          state: rejected ? 'rejected' : 'uncertain',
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
      return structuredClone(await promise);
    } finally {
      this.inflight.delete(id);
      this.emit('settled', { operation });
    }
  }
}
