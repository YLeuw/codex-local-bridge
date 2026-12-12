import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { StopRequests } from '../src/stop-requests.mjs';

for (const currentTarget of ['original_turn', 'replacement_turn']) {
  test(`deliberate new Stop of ${currentTarget} retains old uncertain receipt across protected reopen`, async (t) => {
    const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-new-intent-'));
    t.after(async () => {
      const actual = await fs.realpath(runtime);
      assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(actual).startsWith('stop-new-intent-'));
      await fs.rm(actual, { recursive: true, force: true });
    });
    const file = path.join(runtime, 'receipts.jsonl');
    const cipher = new StorageCipher(Buffer.alloc(32, 39));
    const open = () => new Journal(file, { cipher, autoCompact: false });
    const journal = open(),
      stops = new StopRequests({ journal });
    const original = { requestId: 'original_unknown_stop_12345', turnId: 'original_turn' };
    let originalCalls = 0,
      newCalls = 0;
    await assert.rejects(
      stops.execute(
        'chat_A',
        original,
        async () => {
          originalCalls++;
          throw Error('Synthetic loss after original Stop may have been admitted');
        },
        { attribution: { deviceId: 'synthetic_approved_browser' } }
      )
    );
    const oldReceipt = structuredClone(journal.entries.get(original.requestId));
    const oldBytes = await fs.readFile(file);
    assert.equal(oldReceipt.state, 'uncertain');
    const fresh = { requestId: 'deliberate_new_stop_12345', turnId: currentTarget };
    const result = await stops.execute(
      'chat_A',
      fresh,
      async (captured) => {
        newCalls++;
        assert.deepEqual(captured, fresh);
        return { threadId: 'chat_A', turnId: currentTarget, status: 'stop_requested' };
      },
      { attribution: { deviceId: 'synthetic_approved_browser' } }
    );
    assert.equal(result.turnId, currentTarget);
    assert.deepEqual(journal.entries.get(original.requestId), oldReceipt);
    const currentBytes = await fs.readFile(file);
    assert.deepEqual(
      currentBytes.subarray(0, oldBytes.length),
      oldBytes,
      'new intent appends evidence without rewriting original uncertainty'
    );
    const reopened = open(),
      recovered = new StopRequests({ journal: reopened });
    assert.deepEqual(reopened.entries.get(original.requestId), oldReceipt);
    const rows = recovered.list('chat_A').data;
    assert.equal(
      rows.find((row) => row.body.requestId === original.requestId).receipt.state,
      'uncertain'
    );
    assert.equal(
      rows.find((row) => row.body.requestId === fresh.requestId).receipt.state,
      'complete'
    );
    await assert.rejects(
      recovered.execute('chat_A', original, () => {
        originalCalls++;
      }),
      (error) => error.code === 'delivery_unknown'
    );
    assert.deepEqual(
      await recovered.execute('chat_A', fresh, () => {
        newCalls++;
        throw Error('No backend is available');
      }),
      result
    );
    assert.equal(originalCalls, 1);
    assert.equal(newCalls, 1);
    assert.deepEqual(await fs.readFile(file), currentBytes);
    assert.deepEqual(recovered.list('chat_B').data, []);
  });
}
