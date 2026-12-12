import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkId, checkText } from './validation.mjs';
import { canonical } from './schedule-integrity.mjs';
import { readProtectedFile, writeProtectedFile } from './protected-storage.mjs';

const DEFAULT_BYTES = 8 * 1024 * 1024;
const fail = () => {
  throw Error(
    'Protected composer intents could not be verified. Existing delivery identities were retained.'
  );
};
const plain = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
function fields(value, allowed) {
  if (!plain(value) || Object.keys(value).some((key) => !allowed.includes(key))) fail();
}
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function limits(maxRecords, maxBytes) {
  if (
    !Number.isSafeInteger(maxRecords) ||
    maxRecords < 1 ||
    maxRecords > 256 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > DEFAULT_BYTES
  )
    fail();
}
function requireCipher(cipher) {
  if (!cipher || typeof cipher.open !== 'function' || typeof cipher.seal !== 'function') fail();
}
export function normalizeComposerDelivery(value) {
  fields(value, ['requestId', 'text', 'mode', 'attachments', 'expectedTurnId']);
  const { requestId, text = '', mode = 'auto', attachments = [], expectedTurnId } = value;
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)) fail();
  if (!['auto', 'start', 'queue', 'steer'].includes(mode)) fail();
  if (
    !Array.isArray(attachments) ||
    attachments.length > 4 ||
    new Set(attachments).size !== attachments.length ||
    attachments.some(
      (id) => typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
    )
  )
    fail();
  if (typeof text !== 'string' || text.length > 50000) fail();
  if (text.trim() || !attachments.length) checkText(text);
  if (mode === 'steer' || expectedTurnId !== undefined) checkId(expectedTurnId);
  return {
    requestId,
    text,
    mode,
    attachments: [...attachments],
    ...(expectedTurnId !== undefined ? { expectedTurnId } : {})
  };
}
function actorCopy(actor) {
  if (actor === undefined) return undefined;
  if (!plain(actor)) fail();
  // Attribution arrives from the authenticated server boundary, never authorizes delivery.
  const encoded = JSON.stringify(actor);
  if (!encoded || Buffer.byteLength(encoded) > 16384) fail();
  const result = JSON.parse(encoded);
  if (canonical(result) !== canonical(actor)) fail();
  return result;
}
function validateRecord(value) {
  fields(value, ['intentId', 'threadId', 'delivery', 'actor', 'preparedAt']);
  checkId(value.threadId);
  const delivery = normalizeComposerDelivery(value.delivery);
  if (
    value.intentId !== delivery.requestId ||
    typeof value.preparedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.preparedAt))
  )
    fail();
  const actor = actorCopy(value.actor);
  return freeze({
    intentId: value.intentId,
    threadId: value.threadId,
    delivery,
    ...(actor !== undefined ? { actor } : {}),
    preparedAt: value.preparedAt
  });
}
function ordinary(file, absent = false) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) fail();
    return stat;
  } catch (error) {
    if (absent && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function readComposerIntents(
  file,
  { cipher, maxRecords = 256, maxBytes = DEFAULT_BYTES } = {}
) {
  requireCipher(cipher);
  limits(maxRecords, maxBytes);
  if (!path.isAbsolute(file)) fail();
  const stat = ordinary(file, true);
  if (!stat) return [];
  if (stat.size > maxBytes + 65536) fail();
  const bytes = readProtectedFile(file, cipher);
  if (bytes.length > maxBytes) fail();
  let envelope;
  try {
    envelope = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail();
  }
  fields(envelope, ['format', 'records']);
  if (
    envelope.format !== 1 ||
    !Array.isArray(envelope.records) ||
    envelope.records.length > maxRecords
  )
    fail();
  const records = envelope.records.map(validateRecord);
  if (new Set(records.map((record) => record.intentId)).size !== records.length) fail();
  return records;
}

// One server owns this store. Passive reads never dispatch or acknowledge work.
export class ComposerIntents {
  #records;
  #writing = Promise.resolve();
  #failed = false;
  constructor({ runtime, cipher, maxRecords = 256, maxBytes = DEFAULT_BYTES }) {
    requireCipher(cipher);
    limits(maxRecords, maxBytes);
    if (!path.isAbsolute(runtime)) fail();
    const stat = fs.lstatSync(runtime);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail();
    this.file = path.join(runtime, 'composer-intents.cbe');
    this.cipher = cipher;
    this.maxRecords = maxRecords;
    this.maxBytes = maxBytes;
    this.#records = new Map(
      readComposerIntents(this.file, { cipher, maxRecords, maxBytes }).map((record) => [
        record.intentId,
        record
      ])
    );
  }
  get(id) {
    return this.#records.get(id);
  }
  list(threadId) {
    return [...this.#records.values()].filter(
      (record) => threadId === undefined || record.threadId === threadId
    );
  }
  #serialize(action) {
    const pending = this.#writing.then(() => {
      if (this.#failed) fail();
      return action();
    });
    this.#writing = pending.catch(() => {});
    return pending;
  }
  #publish(records) {
    if (records.size > this.maxRecords) fail();
    const bytes = Buffer.from(JSON.stringify({ format: 1, records: [...records.values()] }));
    if (bytes.length > this.maxBytes) fail();
    const directory = fs.lstatSync(path.dirname(this.file));
    if (!directory.isDirectory() || directory.isSymbolicLink()) fail();
    ordinary(this.file, true);
    try {
      writeProtectedFile(this.file, bytes, this.cipher);
    } catch {
      this.#failed = true;
      fail();
    }
    this.#records = records;
  }
  prepare(threadId, delivery, { actor, validateAndPinMedia } = {}) {
    // Capture caller-owned input before the first asynchronous boundary.
    let record;
    try {
      record = validateRecord({
        intentId: delivery?.requestId,
        threadId,
        delivery,
        ...(actor !== undefined ? { actor } : {}),
        preparedAt: new Date().toISOString()
      });
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#serialize(async () => {
      const previous = this.#records.get(record.intentId);
      if (previous) {
        if (
          previous.threadId !== threadId ||
          canonical(previous.delivery) !== canonical(record.delivery)
        )
          fail();
        return previous;
      }
      if (this.#records.size >= this.maxRecords) fail();
      if (record.delivery.attachments.length) {
        if (typeof validateAndPinMedia !== 'function') fail();
        await validateAndPinMedia(record.delivery.attachments, {
          intentId: record.intentId,
          threadId
        });
      }
      const next = new Map(this.#records);
      next.set(record.intentId, record);
      this.#publish(next);
      return record;
    });
  }
  acknowledge(intentId, { receipt } = {}) {
    // Capture only the trusted tuple before waiting behind another mutation.
    receipt = plain(receipt)
      ? {
          id: receipt.id,
          state: receipt.state,
          operation: receipt.operation,
          fingerprint: receipt.fingerprint
        }
      : null;
    return this.#serialize(() => {
      // The router supplies its authoritative Journal entry, never browser data.
      if (
        !plain(receipt) ||
        receipt.id !== intentId ||
        receipt.state !== 'complete' ||
        typeof receipt.operation !== 'string' ||
        !receipt.operation.startsWith('send:') ||
        typeof receipt.fingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(receipt.fingerprint)
      )
        fail();
      const previous = this.#records.get(intentId);
      if (!previous) return false;
      const operation = 'send:' + previous.threadId;
      const fingerprint = crypto
        .createHash('sha256')
        .update(JSON.stringify([operation, previous.delivery]))
        .digest('hex');
      if (receipt.operation !== operation || receipt.fingerprint !== fingerprint) fail();
      const next = new Map(this.#records);
      next.delete(intentId);
      this.#publish(next);
      return true;
    });
  }
}
