import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';

const fingerprint = (thread, body) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(['stop:' + thread, body]))
    .digest('hex');
const body = (id = 'synthetic_stop_12345') => ({ turnId: 'original_turn', requestId: id });
async function fixture(t) {
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-requests-'));
  t.after(async () => {
    const actual = await fs.realpath(runtime);
    assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('stop-requests-'));
    await fs.rm(actual, { recursive: true, force: true });
  });
  const cipher = new StorageCipher(Buffer.alloc(32, 38)),
    file = path.join(runtime, 'receipts.jsonl');
  const { StopRequests } = await import('../src/stop-requests.mjs');
  const open = () => new Journal(file, { cipher, autoCompact: false });
  const journal = open();
  return {
    runtime,
    cipher,
    file,
    journal,
    StopRequests,
    open,
    stops: new StopRequests({ journal })
  };
}

test('Stop captures exact original body and trusted actor in protected receipt; frozen reader and restart recover it', async (t) => {
  const f = await fixture(t),
    original = body(),
    actor = {
      surface: 'synthetic',
      attribution: { deviceId: 'device_A' },
      control: { kind: 'forged' }
    };
  let release,
    entered,
    calls = 0;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const executing = f.stops.execute(
    'chat_A',
    original,
    async () => {
      calls++;
      entered();
      await waiting;
      return { status: 'interrupted', turnId: 'original_turn' };
    },
    actor
  );
  original.turnId = 'changed_turn';
  actor.attribution.deviceId = 'changed_device';
  await started;
  const pending = new f.StopRequests({ journal: f.open() }).list('chat_A');
  assert.equal(pending.data[0].receipt.state, 'pending');
  assert.deepEqual(pending.data[0].body, body());
  release();
  await executing;
  const entry = f.journal.entries.get(original.requestId);
  assert.equal(entry.fingerprint, fingerprint('chat_A', body()));
  assert.deepEqual(entry.client.control, { kind: 'stop-v1', threadId: 'chat_A', body: body() });
  assert.equal(entry.client.attribution.deviceId, 'device_A');
  const bytes = await fs.readFile(f.file);
  assert.equal(bytes.includes(Buffer.from('original_turn')), false);
  const provenance = JSON.parse(
    await fs.readFile(new URL('./fixtures/released-reader-v1.0.2/provenance.json', import.meta.url))
  );
  for (const name of ['receipt-store.mjs', 'protected-storage.mjs']) {
    const frozen = await fs.readFile(
      new URL('./fixtures/released-reader-v1.0.2/' + name, import.meta.url)
    );
    assert.equal(
      crypto.createHash('sha256').update(frozen).digest('hex'),
      provenance.files[name].sha256
    );
  }
  const { readReceiptFile } = await import('./fixtures/released-reader-v1.0.2/receipt-store.mjs');
  assert.deepEqual(
    readReceiptFile(f.file, { cipher: f.cipher }).entries.get(original.requestId).client,
    entry.client
  );
  const reopened = new f.StopRequests({ journal: f.open() });
  assert.deepEqual(reopened.list('chat_A').data[0], {
    threadId: 'chat_A',
    body: body(),
    receipt: { state: 'complete', result: { status: 'interrupted', turnId: 'original_turn' } }
  });
  assert.deepEqual(reopened.list('chat_B').data, []);
  assert.equal(calls, 1);
  assert.deepEqual(await fs.readFile(f.file), bytes);
});

test('duplicate completed Stop reconciles offline without action; uncertain Stop never replays automatically', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  await f.stops.execute('chat_A', body(), async () => {
    calls++;
    return { status: 'interrupted' };
  });
  assert.deepEqual(
    await f.stops.execute('chat_A', body(), () => {
      throw Error('Backend is offline');
    }),
    { status: 'interrupted' }
  );
  const uncertain = body('synthetic_unknown_12345');
  await assert.rejects(
    f.stops.execute('chat_A', uncertain, async () => {
      calls++;
      throw Error('Synthetic transport disconnected');
    })
  );
  const reopened = new f.StopRequests({ journal: f.open() });
  assert.equal(
    reopened.list('chat_A').data.find((row) => row.body.requestId === uncertain.requestId).receipt
      .state,
    'uncertain'
  );
  await assert.rejects(
    reopened.execute('chat_A', uncertain, () => {
      calls++;
    }),
    (error) => error.code === 'delivery_unknown'
  );
  await assert.rejects(
    reopened.execute('chat_A', { ...body(), turnId: 'different_turn' }, () => {
      calls++;
    }),
    (error) => error.status === 409
  );
  assert.equal(calls, 2);
});

test('invalid input and forged or mismatched stored provenance grant no recovery authority', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  for (const invalid of [
    { ...body(), control: true },
    { ...body(), turnId: {} },
    { requestId: '../invalid' }
  ])
    await assert.rejects(async () =>
      f.stops.execute('chat_A', invalid, () => {
        calls++;
      })
    );
  assert.equal(calls, 0);
  assert.equal(f.journal.entries.size, 0);
  await f.stops.execute('chat_A', body(), async () => ({ status: 'interrupted' }));
  const entry = f.journal.entries.get(body().requestId);
  for (const changed of [
    { fingerprint: '0'.repeat(64) },
    { state: 'rejected' },
    { client: { control: { ...entry.client.control, threadId: 'chat_B' } } }
  ]) {
    f.journal.entries.set(entry.id, { ...entry, ...changed });
    assert.throws(
      () => f.stops.list('chat_A'),
      (error) => error.status === 503 && error.code === 'stop_recovery_unavailable'
    );
  }
  f.journal.entries.set(entry.id, { ...entry, operation: 'stop:chat_B' });
  assert.deepEqual(f.stops.list('chat_A').data, []);
  f.journal.entries.set(entry.id, { ...entry, client: {} });
  assert.deepEqual(f.stops.list('chat_A').data, []);
});

test('legacy nullable or omitted turn target remains exact and bounded list reports truncation', async (t) => {
  const f = await fixture(t);
  for (const legacy of [
    { requestId: 'synthetic_legacy_12345' },
    { requestId: 'synthetic_nullable_12345', turnId: null }
  ])
    await f.stops.execute('chat_A', legacy, async () => ({ status: 'stopped' }));
  assert.equal(
    Object.hasOwn(
      f.stops.list('chat_A').data.find((row) => row.body.requestId === 'synthetic_legacy_12345')
        .body,
      'turnId'
    ),
    false
  );
  for (let index = 0; index < 260; index++) {
    const input = body('synthetic_bounded_' + String(index).padStart(6, '0'));
    f.journal.entries.set(input.requestId, {
      id: input.requestId,
      operation: 'stop:chat_A',
      fingerprint: fingerprint('chat_A', input),
      state: 'pending',
      requestedAt: new Date(index * 1000).toISOString(),
      client: { control: { kind: 'stop-v1', threadId: 'chat_A', body: input } }
    });
  }
  const result = f.stops.list('chat_A');
  assert.equal(result.data.length, 256);
  assert.equal(result.total, 262);
  assert.equal(result.truncated, true);
});

test('older uncertain Stop stays visible ahead of completed history and unsupported unknown legacy is explicit', async (t) => {
  const f = await fixture(t);
  const original = body('synthetic_unknown_12345');
  await assert.rejects(
    f.stops.execute('chat_A', original, async () => {
      throw Error('Synthetic disconnect');
    })
  );
  for (let index = 0; index < 260; index++) {
    const input = body('synthetic_complete_' + String(index).padStart(6, '0'));
    f.journal.entries.set(input.requestId, {
      id: input.requestId,
      operation: 'stop:chat_A',
      fingerprint: fingerprint('chat_A', input),
      state: 'complete',
      requestedAt: '2099-01-01T00:00:00.000Z',
      result: { status: 'interrupted' },
      client: { control: { kind: 'stop-v1', threadId: 'chat_A', body: input } }
    });
  }
  f.journal.entries.set('synthetic_legacy_unknown', {
    id: 'synthetic_legacy_unknown',
    operation: 'stop:chat_A',
    state: 'uncertain'
  });
  const result = f.stops.list('chat_A');
  assert.equal(result.data[0].body.requestId, original.requestId);
  assert.equal(result.data[0].receipt.state, 'uncertain');
  assert.equal(result.truncated, true);
  assert.equal(result.legacyUnknown, 1);
});
