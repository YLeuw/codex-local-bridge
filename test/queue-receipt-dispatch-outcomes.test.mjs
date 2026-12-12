import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Journal, HttpError } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { BridgeService } from '../src/service.mjs';

const thread = 'synthetic-thread',
  revision = 'a'.repeat(64);
const requestId = 'synthetic_queue_action_123';
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-queue-receipt-'));
  const file = path.join(directory, 'receipts.cbe'),
    cipher = new StorageCipher(crypto.randomBytes(32));
  let writable = true,
    nativeRevision = revision,
    mutateError,
    loadError,
    deleteError,
    hold;
  const effects = [],
    rpc = new EventEmitter();
  rpc.epoch = 1;
  rpc.request = async (method, params) => {
    if (method === 'thread/read') return { thread: { id: thread } };
    if (method === 'thread/resume') return {};
    if (method === 'thread/queue/list')
      return {
        data: [
          {
            id: 'queued',
            input: [{ type: 'text', text: 'Synthetic original' }],
            clientUserMessageId: 'original-client'
          }
        ]
      };
    if (
      [
        'thread/queue/delete',
        'turn/steer',
        'thread/queue/start',
        'thread/queue/update',
        'thread/queue/reorder'
      ].includes(method)
    ) {
      effects.push({ method, params });
      if (hold) await hold;
      if (mutateError) throw mutateError;
      if (method === 'thread/queue/delete' && deleteError) throw deleteError;
      return { deleted: true };
    }
    throw Error(`Unexpected request ${method}`);
  };
  const editorQueue = {
    scope: async () => ({ file: 'synthetic-owner', revision: nativeRevision, ids: ['queued'] }),
    failed: async () => [],
    load: async () => {
      if (loadError) throw loadError;
    }
  };
  const editorHosts = {
    status: () => ({ writable }),
    request: async (_file, method, params) => {
      effects.push({ method, params });
      if (hold) await hold;
      if (mutateError) throw mutateError;
      return { revision, turnId: 'synthetic-started' };
    }
  };
  const service = new BridgeService(
    rpc,
    { nativeQueueControls: true, nativeQueuedDispatch: true },
    { editorQueue, editorHosts }
  );
  const reopen = () => new Journal(file, { cipher, autoCompact: false });
  t.after(() => {
    service.dispose();
    const actual = fs.realpathSync(directory);
    assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('bridge-queue-receipt-'));
    fs.rmSync(actual, { recursive: true });
  });
  return {
    effects,
    service,
    reopen,
    journal: reopen(),
    run(body, journal = this.journal) {
      return journal.run(body.requestId, `queue:${thread}`, body, () =>
        service.changeQueued(thread, body)
      );
    },
    set writable(value) {
      writable = value;
    },
    set revision(value) {
      nativeRevision = value;
    },
    set mutateError(value) {
      mutateError = value;
    },
    set loadError(value) {
      loadError = value;
    },
    set deleteError(value) {
      deleteError = value;
    },
    set hold(value) {
      hold = value;
    }
  };
}
const body = (extra) => ({ requestId, queuedId: 'queued', action: 'delete', ...extra });
const rejected = (error) => error.code === 'queue_action_rejected';
const unknown = (error) => error.code === 'delivery_unknown';

test('malformed native Steer target is rejected before any mutating owner request', async (t) => {
  const f = fixture(t),
    input = body({
      queuedId: 'editor-queued',
      nativeRevision: revision,
      action: 'steer',
      expectedTurnId: { invalid: true }
    });
  const outcome = await f.run(input).then(
    () => null,
    (error) => error
  );
  assert.deepEqual(f.effects, [], 'invalid target must never reach an editor-host or RPC mutation');
  assert.ok(outcome instanceof Error);
  assert.equal(outcome.code, 'queue_action_rejected');
  const receipt = f.reopen().entries.get(requestId);
  assert.equal(receipt.state, 'rejected');
  assert.equal(receipt.reconciliation.kind, 'queue-validation-before-dispatch');
});

for (const reason of ['local validation', 'native readiness', 'native revision']) {
  test(`pre-dispatch ${reason} refusal is a durable rejection, allowing a corrected intent`, async (t) => {
    const f = fixture(t);
    let input = body({ action: 'not-an-action' });
    if (reason !== 'local validation')
      input = body({ queuedId: 'editor-queued', nativeRevision: revision });
    if (reason === 'native readiness') f.writable = false;
    if (reason === 'native revision') f.revision = 'b'.repeat(64);
    await assert.rejects(f.run(input), rejected);
    assert.deepEqual(f.effects, []);
    const receipt = f.reopen().entries.get(requestId);
    assert.equal(receipt.state, 'rejected');
    assert.equal(receipt.reconciliation.kind, 'queue-validation-before-dispatch');
    f.writable = true;
    f.revision = revision;
    await f.run(body({ requestId: 'synthetic_corrected_intent_123' }));
    assert.equal(f.effects.length, 1);
  });
}

for (const status of [400, 409]) {
  test(`a queue mutation returning generic ${status} is still delivery-unknown after dispatch`, async (t) => {
    const f = fixture(t);
    f.mutateError = new HttpError(status, 'Synthetic remote refusal');
    const input = body();
    await assert.rejects(f.run(input), unknown);
    assert.equal(f.effects.length, 1);
    assert.ok(['pending', 'uncertain'].includes(f.reopen().entries.get(requestId).state));
    f.mutateError = undefined;
    await assert.rejects(f.run(input, f.reopen()), unknown);
    assert.equal(f.effects.length, 1);
  });
}

for (const native of [false, true]) {
  test(`accepted ${native ? 'native mutation followed by load' : 'Steer followed by delete'} failure cannot replay`, async (t) => {
    const f = fixture(t);
    const input = native
      ? body({ queuedId: 'editor-queued', nativeRevision: revision })
      : body({ action: 'steer', expectedTurnId: 'original-turn' });
    if (native) f.loadError = new HttpError(409, 'Synthetic refresh failure');
    else f.deleteError = new HttpError(400, 'Synthetic delete failure');
    await assert.rejects(f.run(input), unknown);
    const count = f.effects.length;
    assert.equal(f.effects[0].method, native ? 'mutate' : 'turn/steer');
    await assert.rejects(f.run(input, f.reopen()), unknown);
    assert.equal(f.effects.length, count);
  });
}

test('concurrent exact receipt reuse and completed restart return one original mutation', async (t) => {
  const f = fixture(t);
  let release;
  f.hold = new Promise((resolve) => {
    release = resolve;
  });
  const input = body(),
    first = f.run(input),
    second = f.run(structuredClone(input));
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(f.effects.length, 1);
  assert.deepEqual(await f.run(structuredClone(input), f.reopen()), results[0]);
  assert.equal(f.effects.length, 1);
  for (const change of [
    { queueRevision: 'b'.repeat(64) },
    { expectedTurnId: 'replacement-turn' }
  ]) {
    await assert.rejects(
      f.run({ ...input, ...change }, f.reopen()),
      (error) => error.status === 409
    );
  }
  assert.equal(f.effects.length, 1);
});
