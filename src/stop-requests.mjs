// @ts-check
import crypto from 'node:crypto';
import { HttpError } from './journal.mjs';
import { checkId } from './validation.mjs';

/** @typedef {Readonly<{requestId:string,turnId?:string|null}>} StopRequestBody */
/** @typedef {'pending'|'uncertain'|'complete'} StopReceiptState */
/** @typedef {{id:string,operation:string,fingerprint:string,state:string,requestedAt?:string,at?:string,client?:{control?:{kind?:unknown,threadId?:unknown,body?:unknown}},result?:unknown}} StopStoredReceipt */
/** @typedef {{readonly entries:ReadonlyMap<string,StopStoredReceipt>,run:<T>(id:string,operation:string,input:StopRequestBody,action:()=>T|Promise<T>,actor?:Record<string,unknown>)=>Promise<T>}} StopJournalPort */
/** @typedef {{threadId:string,body:StopRequestBody,receipt:{state:StopReceiptState,result?:unknown}}} StopRecoveryRow */
/** @param {unknown} value @returns {value is Record<string,unknown>} */
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const unavailable = () =>
  new HttpError(
    503,
    'Saved Stop delivery could not be verified. Keep its original request and reconcile before retrying.',
    'stop_recovery_unavailable'
  );
/** @param {unknown} value @returns {StopRequestBody} */
function stopBody(value) {
  if (
    !plain(value) ||
    Object.keys(value).some((key) => !['requestId', 'turnId'].includes(key)) ||
    typeof value.requestId !== 'string' ||
    !/^[a-zA-Z0-9_-]{16,100}$/.test(value.requestId)
  )
    throw new HttpError(400, 'Invalid Stop request.');
  if (Object.hasOwn(value, 'turnId') && value.turnId !== null) checkId(value.turnId);
  // JSON preserves the historical Journal key order, including omitted targets.
  return Object.freeze(JSON.parse(JSON.stringify(value)));
}
/** @param {string} threadId @param {StopRequestBody} body */
const fingerprint = (threadId, body) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(['stop:' + threadId, body]))
    .digest('hex');

// Reuse existing encrypted receipts: no new store and no passive native calls.
export class StopRequests {
  /** @param {{journal:StopJournalPort}} ports */
  constructor({ journal }) {
    this.journal = journal;
  }
  /** @template T
   * @param {string} threadId
   * @param {StopRequestBody} body
   * @param {(original:StopRequestBody)=>T|Promise<T>} action
   * @param {Record<string,unknown>} [actor]
   * @returns {Promise<T>}
   */
  async execute(threadId, body, action, actor) {
    checkId(threadId);
    const original = stopBody(body);
    const client = actor === undefined ? {} : structuredClone(actor);
    if (!plain(client)) throw new HttpError(400, 'Invalid Stop attribution.');
    client.control = { kind: 'stop-v1', threadId, body: original };
    return this.journal.run(
      original.requestId,
      'stop:' + threadId,
      original,
      () => action(original),
      client
    );
  }
  /** @param {string} threadId @returns {{data:StopRecoveryRow[],total:number,truncated:boolean,legacyUnknown:number}} */
  list(threadId) {
    checkId(threadId);
    /** @type {{at:string,row:StopRecoveryRow}[]} */
    const candidates = [];
    let legacyUnknown = 0;
    for (const [id, entry] of this.journal.entries) {
      if (entry.operation !== 'stop:' + threadId) continue;
      const control = entry.client?.control;
      if (!control || control.kind !== 'stop-v1') {
        if (['pending', 'uncertain'].includes(entry.state)) legacyUnknown++;
        continue;
      }
      try {
        const body = stopBody(control.body);
        if (
          entry.id !== id ||
          entry.id !== body.requestId ||
          control.threadId !== threadId ||
          entry.fingerprint !== fingerprint(threadId, body) ||
          !['pending', 'uncertain', 'complete'].includes(entry.state)
        )
          throw unavailable();
        candidates.push({
          at: entry.requestedAt || entry.at || '',
          row: {
            threadId,
            body,
            receipt: {
              state: /** @type {StopReceiptState} */ (entry.state),
              ...(entry.state === 'complete' ? { result: structuredClone(entry.result) } : {})
            }
          }
        });
      } catch {
        throw unavailable();
      }
    }
    candidates.sort(
      (left, right) =>
        Number(left.row.receipt.state === 'complete') -
          Number(right.row.receipt.state === 'complete') || right.at.localeCompare(left.at)
    );
    const data = [];
    let bytes = 0;
    for (const candidate of candidates) {
      const size = Buffer.byteLength(JSON.stringify(candidate.row));
      if (data.length >= 256 || bytes + size > 256 * 1024) break;
      data.push(candidate.row);
      bytes += size;
    }
    return {
      data,
      total: candidates.length,
      truncated: data.length !== candidates.length,
      legacyUnknown
    };
  }
}
