import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  journalMagic,
  readProtectedFile,
  writeProtectedFile,
  protectedPurpose
} from './protected-storage.mjs';

const refusal = () =>
  Error(
    'Receipt checkpoint does not match the delivery history. Preserve the files and reconcile with a trusted backup.'
  );
const position = ({ records, bytes, cryptoTail }) => [records, bytes, cryptoTail ?? null];
const matches = (a, b) =>
  Array.isArray(a) && a.length === 3 && a.every((value, i) => value === b[i]);

// The marker distinguishes an existing installation upgrading for the first time
// from an established one whose separate checkpoint was lost.
export class ReceiptHead {
  constructor(file, cipher) {
    this.file = path.join(path.dirname(file), 'receipt-head.cbe');
    this.policy = path.join(path.dirname(file), 'storage-policy.json');
    this.cipher = cipher;
  }

  verify(state, { enroll = false } = {}) {
    try {
      const policy = JSON.parse(fs.readFileSync(this.policy, 'utf8'));
      if (!this.cipher || policy.keyId !== this.cipher.keyId.toString('hex')) throw refusal();
      const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
      const current = position(state);
      if (state.bytes && state.cryptoTail === undefined) throw refusal();
      if (policy.receiptHead !== undefined && policy.receiptHead !== 1) throw refusal();
      if (stat) {
        if (!stat.isFile() || stat.size > 2048) throw refusal();
        const heads = JSON.parse(readProtectedFile(this.file, this.cipher).toString());
        if (!Array.isArray(heads) || ![1, 2].includes(heads.length)) throw refusal();
        // One fully authenticated append can reach disk before its checkpoint.
        // During compaction only the exact old and new chains are candidates.
        // The first frame can follow an absent file or an empty compacted header.
        const oneAhead =
          heads.length === 1 &&
          state.previousHead &&
          (matches(heads[0], state.previousHead) ||
            (state.records === 1 && matches(heads[0], [0, journalMagic.length, null])));
        if (!heads.some((head) => matches(head, current)) && !oneAhead) throw refusal();
        if (heads.length === 1 && matches(heads[0], current) && policy.receiptHead === 1) return;
      } else if (policy.receiptHead === 1) throw refusal();
      if (!enroll) return;
      writeProtectedFile(this.file, JSON.stringify([current]), this.cipher);
      if (policy.receiptHead !== 1)
        writeProtectedFile(this.policy, JSON.stringify({ ...policy, receiptHead: 1 }));
    } catch {
      throw refusal();
    }
  }

  async commit(...states) {
    const data = this.cipher.seal(
      Buffer.from(JSON.stringify(states.map(position))),
      protectedPurpose(this.file)
    );
    const temp = this.file + '.' + crypto.randomUUID() + '.tmp';
    const handle = await fs.promises.open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.rename(temp, this.file);
    } catch (error) {
      await fs.promises.unlink(temp).catch(() => {});
      throw error;
    }
  }
}
