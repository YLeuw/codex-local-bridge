import fs from 'node:fs';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
  journalMagic,
  isProtectedJournal,
  isProtected,
  protectedPurpose
} from './protected-storage.mjs';

export const receiptPurpose = (index, previous) =>
  'receipts:' + index + ':' + (previous || '0'.repeat(64));
export const receiptHash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const damaged = (line) =>
  Error(
    `Receipt storage is damaged at line ${line}. Reconcile delivery history before restoring a consistent backup; do not delete receipts to retry.`
  );
export function readReceiptFile(file, { cipher, plaintext, withPrevious = false } = {}) {
  const entries = new Map();
  let records = 0,
    bytes = 0,
    line = 0,
    partial = '',
    trailingNewline = true;
  if (!plaintext && !fs.existsSync(file)) return { entries, records, bytes, trailingNewline };
  const consume = (text) => {
    line++;
    if (!text.trim()) return;
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      throw damaged(line);
    }
    if (
      !record ||
      Array.isArray(record) ||
      typeof record !== 'object' ||
      typeof record.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{16,100}$/.test(record.id) ||
      typeof record.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(record.fingerprint) ||
      typeof record.operation !== 'string' ||
      !record.operation ||
      !['pending', 'complete', 'uncertain', 'rejected'].includes(record.state)
    )
      throw damaged(line);
    if (
      record.state === 'rejected' &&
      !(
        /^queue:[a-zA-Z0-9_-]{1,120}$/.test(record.operation) &&
        record.reconciliation?.kind === 'queue-validation-before-dispatch' &&
        typeof record.error === 'string'
      ) &&
      (!record.operation.startsWith('native-fallback:') ||
        record.reconciliation?.kind !== 'local-validation-before-backend' ||
        record.reconciliation.previousState !== 'uncertain' ||
        typeof record.reconciliation.originalError !== 'string')
    )
      throw damaged(line);
    const previous = entries.get(record.id);
    if (previous && previous.fingerprint !== record.fingerprint) throw damaged(line);
    entries.set(record.id, record);
    records++;
  };
  if (plaintext) {
    const text = plaintext.toString('utf8');
    for (const line of text.split('\n')) {
      if (line.length > 8 * 1024 * 1024) throw damaged(records + 1);
      consume(line);
    }
    return {
      entries,
      records,
      bytes: plaintext.length,
      trailingNewline: text.endsWith('\n'),
      needsRewrite: true
    };
  }
  const probe = fs.openSync(file, 'r'),
    header = Buffer.alloc(8);
  let headerBytes;
  try {
    headerBytes = fs.readSync(probe, header, 0, 8, 0);
  } finally {
    fs.closeSync(probe);
  }
  if (isProtected(header)) {
    if (!cipher) throw Error('Protected receipts require server-side storage access.');
    return readReceiptFile(file, {
      plaintext: cipher.open(fs.readFileSync(file), protectedPurpose(file))
    });
  }
  if (isProtectedJournal(header)) {
    if (!cipher) throw Error('Protected receipts require server-side storage access.');
    const fd = fs.openSync(file, 'r');
    let previousHead,
      position = 8,
      cryptoTail = null;
    const exact = (size) => {
      const value = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const got = fs.readSync(fd, value, read, size - read, position + read);
        if (!got) throw damaged(records + 1);
        read += got;
      }
      position += size;
      return value;
    };
    try {
      const size = fs.fstatSync(fd).size;
      while (position < size) {
        if (withPrevious) previousHead = [records, records ? position : 0, cryptoTail];
        const length = exact(4).readUInt32BE();
        if (length < 8 || length > 8 * 1024 * 1024 + 1024 || position + length > size)
          throw damaged(records + 1);
        const record = exact(length),
          plain = cipher.open(record, receiptPurpose(records, cryptoTail));
        if (!plain.length || plain.length > 8 * 1024 * 1024 || !plain.toString('utf8').trim())
          throw damaged(records + 1);
        consume(plain.toString('utf8'));
        cryptoTail = receiptHash(record);
      }
      return {
        entries,
        records,
        bytes: position,
        trailingNewline: true,
        cryptoTail,
        ...(withPrevious ? { previousHead } : {})
      };
    } finally {
      fs.closeSync(fd);
    }
  }
  if (cipher && headerBytes) throw Error('Plaintext receipt downgrade refused.');
  const fd = fs.openSync(file, 'r'),
    buffer = Buffer.alloc(64 * 1024),
    decoder = new StringDecoder('utf8');
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) {
      bytes += count;
      const parts = (partial + decoder.write(buffer.subarray(0, count))).split('\n');
      partial = parts.pop();
      for (const text of parts) {
        if (text.length > 8 * 1024 * 1024) throw damaged(line + 1);
        consume(text);
      }
      if (partial.length > 8 * 1024 * 1024) throw damaged(line + 1);
    }
    partial += decoder.end();
    trailingNewline = !partial.length;
    if (partial.trim()) consume(partial);
  } finally {
    fs.closeSync(fd);
  }
  return { entries, records, bytes, trailingNewline };
}

export async function writeReceiptSnapshot(file, entries, { cipher, beforeSwap } = {}) {
  const temporary = file + '.' + crypto.randomUUID() + '.compact',
    handle = await fs.promises.open(temporary, 'wx', 0o600);
  let bytes = 0;
  try {
    let index = 0,
      previous = null;
    if (cipher) {
      await handle.writeFile(journalMagic);
      bytes = journalMagic.length;
    }
    for (const entry of entries) {
      let line = JSON.stringify(entry) + '\n';
      if (cipher) {
        const record = cipher.seal(Buffer.from(line), receiptPurpose(index++, previous)),
          length = Buffer.alloc(4);
        length.writeUInt32BE(record.length);
        line = Buffer.concat([length, record]);
        previous = receiptHash(record);
      }
      await handle.writeFile(line);
      bytes += Buffer.byteLength(line);
    }
    await handle.sync();
    await handle.close();
    if (beforeSwap) await beforeSwap({ records: index, bytes, cryptoTail: previous });
    await fs.promises.rename(temporary, file);
    return bytes;
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.promises.unlink(temporary).catch(() => {});
    throw error;
  }
}
