import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { writeReceiptSnapshot } from '../src/receipt-store.mjs';

const count = 16384;
const operation = 'send:capacity';
const id = (n) => 'capacity_request_' + String(n).padStart(6, '0');
const limits = { readMs: 10000, peakMiB: 192 };
const file = 'synthetic-receipts.cbe';

function* records() {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([operation, {}]))
    .digest('hex');
  for (let n = 0; n < count; n++) {
    const record = { id: id(n), operation, fingerprint, at: '2025-01-01T00:00:00.000Z' };
    yield n % 3 === 0
      ? { ...record, state: 'complete', result: { status: 'queued', ordinal: n } }
      : { ...record, state: n % 3 === 1 ? 'uncertain' : 'pending' };
  }
}

if (process.argv[2] === '--sample') {
  const cipher = new StorageCipher(fs.readFileSync(0));
  const started = performance.now();
  const journal = new Journal(file, { cipher, autoCompact: false, checkpoint: true });
  const readMs = performance.now() - started;
  const peakMiB = process.resourceUsage().maxRSS / 1024;
  assert.equal(journal.entries.size, count);
  let dispatched = 0;
  const action = async () => dispatched++;
  for (const n of [0, 8190, 16380]) {
    assert.deepEqual(await journal.run(id(n), operation, {}, action), {
      status: 'queued',
      ordinal: n
    });
    for (const offset of [1, 2])
      await assert.rejects(journal.run(id(n + offset), operation, {}, action), {
        code: 'delivery_unknown'
      });
  }
  assert.equal(dispatched, 0);
  process.stdout.write(JSON.stringify({ readMs, peakMiB }));
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-capacity-'));
  try {
    const key = randomBytes(32);
    fs.writeFileSync(
      path.join(root, 'storage-policy.json'),
      JSON.stringify({ keyId: new StorageCipher(key).keyId.toString('hex') })
    );
    const bytes = await writeReceiptSnapshot(path.join(root, file), records(), {
      cipher: new StorageCipher(key)
    });
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--sample'], {
        cwd: root,
        windowsHide: true,
        input: key,
        encoding: 'utf8'
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, child.stderr);
      samples.push(JSON.parse(child.stdout));
    }
    console.log(
      JSON.stringify({
        node: process.version,
        platform: process.platform,
        count,
        bytes,
        limits,
        samples
      })
    );
    for (const sample of samples) {
      assert.ok(sample.readMs <= limits.readMs, 'Receipt reader time budget exceeded');
      assert.ok(
        sample.peakMiB > 0 && sample.peakMiB <= limits.peakMiB,
        'Reader peak RSS budget exceeded'
      );
    }
  } finally {
    const checked = fs.realpathSync(root);
    assert.equal(path.dirname(checked), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(checked).startsWith('receipt-capacity-'));
    fs.rmSync(checked, { recursive: true, force: true });
  }
}
