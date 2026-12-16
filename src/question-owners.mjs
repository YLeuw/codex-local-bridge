import crypto from 'node:crypto';
import fs from 'node:fs';
import { HttpError } from './journal.mjs';
import { readProtectedFile, writeProtectedFile } from './protected-storage.mjs';

const limit = 1024;
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function unavailable() {
  return new HttpError(
    409,
    'Cannot verify the original question. Answer it in VS Code.',
    'question_owner_unavailable'
  );
}

// One web writer per installation. Eviction removes phone authority to replay,
// never the original question in the editor. No raw callback data is persisted.
export class QuestionOwners {
  constructor(file, cipher) {
    this.file = file;
    this.cipher = cipher;
  }

  read() {
    if (!this.cipher) throw unavailable();
    const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
    if (!stat) return new Map();
    if (!stat.isFile() || stat.size > 256 * 1024) throw unavailable();
    const rows = JSON.parse(readProtectedFile(this.file, this.cipher).toString());
    if (!Array.isArray(rows) || rows.length > limit) throw unavailable();
    const records = new Map();
    for (const row of rows) {
      if (
        !Array.isArray(row) ||
        row.length !== 3 ||
        !digest(row[0]) ||
        !digest(row[1]) ||
        typeof row[2] !== 'boolean' ||
        records.has(row[0])
      )
        throw unavailable();
      records.set(row[0], row);
    }
    return records;
  }

  capture(message, replay, account) {
    const key = crypto
      .createHash('sha256')
      .update(JSON.stringify([message.id, message.method, message.params]))
      .digest('hex');
    const check = (expected, first) => {
      try {
        const records = this.read();
        const previous = records.get(key);
        if (!previous && (!first || replay || !digest(expected))) throw unavailable();
        if (previous?.[2])
          throw new HttpError(
            409,
            'An answer may already have reached VS Code. Check the original question.',
            'delivery_unknown'
          );
        if (first && previous) return previous[1];
        if (!first && previous[1] !== expected) throw unavailable();
        records.set(key, [key, expected, !first]);
        if (records.size > limit) records.delete(records.keys().next().value);
        writeProtectedFile(this.file, JSON.stringify([...records.values()]), this.cipher);
        return expected;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw unavailable();
      }
    };
    const original = check(account, true);
    return { original, beforeWrite: () => check(original, false) };
  }
}
