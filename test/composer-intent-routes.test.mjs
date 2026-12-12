import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ComposerIntents } from '../src/composer-intents.mjs';
import { Journal } from '../src/journal.mjs';
import { StorageCipher } from '../src/protected-storage.mjs';
import { ComposerIntentRoutes } from '../src/composer-intent-routes.mjs';
const body = (overrides = {}) => ({
  requestId: 'synthetic_delivery_12345',
  text: 'Synthetic original',
  mode: 'queue',
  attachments: [],
  ...overrides
});
async function fixture(t, { validateAndPinMedia, retireDraft } = {}) {
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'composer-routes-review-'));
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(runtime)), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(runtime).startsWith('composer-routes-review-'));
    await fs.rm(runtime, { recursive: true, force: true });
  });
  const cipher = new StorageCipher(Buffer.alloc(32, 27)),
    store = new ComposerIntents({ runtime, cipher }),
    journal = new Journal(path.join(runtime, 'receipts.cbe'), { cipher, autoCompact: false }),
    routes = new ComposerIntentRoutes({ store, journal, validateAndPinMedia, retireDraft });
  return { runtime, cipher, store, journal, routes };
}
const prepare = (f, delivery = body(), requestId = 'synthetic_prepare_12345', thread = 'chat_A') =>
  f.routes.prepare(thread, { requestId, delivery }, { deviceId: 'synthetic_device' });

for (const boundary of ['pending-before-write', 'complete-before-write', 'complete-after-write']) {
  test(`ACK ${boundary} failure retains the original intent until durable completion can be recovered`, async (t) => {
    let retirements = 0,
      deliveries = 0;
    const newerDraft = {
      text: 'Synthetic newer preserved draft',
      attachments: [],
      revision: 'newer-revision'
    };
    const f = await fixture(t, {
      retireDraft: async () => {
        retirements++;
        return { retired: true, draft: newerDraft };
      }
    });
    await prepare(f);
    await dispatch(f, body(), 'chat_A', async () => {
      deliveries++;
      return { status: 'queued' };
    });
    const ack = {
      requestId: 'synthetic_durable_ack_12345',
      intentId: body().requestId,
      expectedDraftRevision: 'old-revision'
    };
    const append = fs.appendFile.bind(fs);
    let writes = 0;
    t.mock.method(fs, 'appendFile', async (file, bytes, options) => {
      if (file !== f.journal.file) return append(file, bytes, options);
      const ordinal = ++writes;
      if (ordinal === (boundary === 'pending-before-write' ? 1 : 2)) {
        if (boundary === 'complete-after-write') await append(file, bytes, options);
        throw Object.assign(Error('Synthetic ACK flush failure'), { code: 'ENOSPC' });
      }
      return append(file, bytes, options);
    });
    try {
      await assert.rejects(
        f.routes.acknowledge('chat_A', ack),
        (error) => error.code === 'delivery_unknown'
      );
      assert.deepEqual(
        f.store.get(body().requestId)?.delivery,
        body(),
        'An unsuccessful ACK must retain cleanup recovery'
      );
      assert.equal(retirements, boundary === 'pending-before-write' ? 0 : 1);
      assert.equal(newerDraft.text, 'Synthetic newer preserved draft');
    } finally {
      t.mock.restoreAll();
    }
    const journal = new Journal(f.journal.file, { cipher: f.cipher, autoCompact: false });
    const store = new ComposerIntents({ runtime: f.runtime, cipher: f.cipher });
    let recoveredRetirements = 0;
    const routes = new ComposerIntentRoutes({
      store,
      journal,
      retireDraft: async () => {
        recoveredRetirements++;
        throw Error('Must not repeat confirmed retirement');
      }
    });
    assert.deepEqual(
      await dispatch({ ...f, journal, routes }, body(), 'chat_A', async () => {
        deliveries++;
      }),
      { status: 'queued' }
    );
    assert.equal(deliveries, 1);
    if (boundary === 'complete-after-write') {
      const result = await routes.acknowledge('chat_A', ack);
      assert.deepEqual(result, { status: 'acknowledged', draft: newerDraft });
      assert.equal(store.get(body().requestId), undefined);
      assert.deepEqual(await routes.acknowledge('chat_A', ack), result);
      assert.equal(retirements, 1);
    } else {
      assert.deepEqual(store.get(body().requestId).delivery, body());
      if (boundary === 'complete-before-write')
        await assert.rejects(
          routes.acknowledge('chat_A', ack),
          (error) => error.code === 'delivery_unknown'
        );
    }
    assert.equal(recoveredRetirements, 0);
  });
}

test('ACK with an ambiguous matching draft retains the intent rather than forgetting delivered draft content', async (t) => {
  let observed;
  const draft = {
    text: 'Synthetic original',
    attachments: [],
    revision: 'newer-synthetic-revision'
  };
  const f = await fixture(t, {
    retireDraft: async (record, revision) => {
      observed = { record, revision };
      return { retired: false, draft };
    }
  });
  await prepare(f);
  await dispatch(f);
  const result = await f.routes.acknowledge('chat_A', {
    requestId: 'synthetic_retire_ack_1234',
    intentId: body().requestId
  });
  assert.equal(result.status, 'draft_changed');
  assert.deepEqual(result.draft, draft);
  assert.ok(f.store.get(body().requestId));
  assert.equal(observed.record.delivery.text, body().text);
  assert.equal(observed.revision, null);
});

test('retirement failure keeps the original intent and cannot turn an ACK retry into another native action', async (t) => {
  let retirements = 0;
  const f = await fixture(t, {
    retireDraft: async () => {
      retirements++;
      throw Error('Synthetic retirement persistence failure');
    }
  });
  await prepare(f);
  await dispatch(f);
  const ack = { requestId: 'synthetic_retire_fail_1234', intentId: body().requestId };
  await assert.rejects(f.routes.acknowledge('chat_A', ack));
  assert.ok(f.store.get(body().requestId));
  await assert.rejects(f.routes.acknowledge('chat_A', ack));
  assert.equal(retirements, 1);
});

test('ACK retires only the stored original at its captured revision and deduplicates retirement', async (t) => {
  const seen = [],
    empty = { text: '', attachments: [], revision: 'retired-synthetic' };
  const f = await fixture(t, {
    retireDraft: async (record, revision) => {
      seen.push({ record, revision });
      return { retired: true, draft: empty };
    }
  });
  await prepare(f);
  await dispatch(f);
  const ack = {
    requestId: 'synthetic_retire_good_1234',
    intentId: body().requestId,
    expectedDraftRevision: 'original-synthetic-revision'
  };
  const original = structuredClone(ack),
    pending = f.routes.acknowledge('chat_A', ack);
  ack.expectedDraftRevision = 'forged-later-revision';
  const result = await pending;
  assert.deepEqual(result, { status: 'acknowledged', draft: empty });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].revision, original.expectedDraftRevision);
  assert.deepEqual(seen[0].record.delivery, body());
  assert.equal(f.store.get(body().requestId), undefined);
  assert.deepEqual(await f.routes.acknowledge('chat_A', original), result);
  assert.equal(seen.length, 1);
});

test('malformed retirement revisions or client text cannot reach retirement or remove an intent', async (t) => {
  let calls = 0;
  const f = await fixture(t, {
    retireDraft: async () => {
      calls++;
      return { retired: true, draft: null };
    }
  });
  await prepare(f);
  await dispatch(f);
  for (const [index, extra] of [
    { expectedDraftRevision: 17 },
    { expectedDraftRevision: {} },
    { expectedDraftRevision: '' },
    { text: 'client-provided-original' }
  ].entries())
    await assert.rejects(
      f.routes.acknowledge('chat_A', {
        requestId: 'synthetic_bad_ack_' + index,
        intentId: body().requestId,
        ...extra
      }),
      (error) => error.status === 400
    );
  assert.equal(calls, 0);
  assert.ok(f.store.get(body().requestId));
});
test('ACK exposes a retirement base only when the server callback proves an actual clear', async (t) => {
  for (const clears of [false, true]) {
    const revision = 'synthetic-original-revision';
    const f = await fixture(t, {
      retireDraft: async () => ({
        retired: true,
        draft: { text: '', attachments: [], revision: 'synthetic-result-revision' },
        ...(clears ? { clearedFrom: revision } : {})
      })
    });
    await prepare(f);
    await dispatch(f);
    const ack = {
      requestId: 'synthetic_clear_proof_ack',
      intentId: body().requestId,
      expectedDraftRevision: revision
    };
    const result = await f.routes.acknowledge('chat_A', ack);
    if (clears) assert.deepEqual(result.draftRetirement, { baseRevision: revision });
    else assert.equal(Object.hasOwn(result, 'draftRetirement'), false);
    assert.deepEqual(await f.routes.acknowledge('chat_A', ack), result);
  }
});
async function dispatch(
  f,
  delivery = body(),
  thread = 'chat_A',
  action = async () => ({ status: 'queued', queuedId: 'synthetic_queue' })
) {
  const selected = await f.routes.delivery(thread, delivery);
  return f.journal.run(selected.requestId, 'send:' + thread, selected, action);
}

test('prepared reordered or omitted-default bodies dispatch stored original and acknowledge real receipt', async (t) => {
  for (const delivery of [
    {
      attachments: [],
      mode: 'steer',
      expectedTurnId: 'original_turn',
      text: 'Synthetic original',
      requestId: 'synthetic_delivery_12345'
    },
    { requestId: 'synthetic_delivery_12345', text: 'Synthetic original' }
  ]) {
    const f = await fixture(t);
    await prepare(f, delivery);
    const stored = f.store.get(delivery.requestId);
    assert.ok(stored);
    assert.strictEqual(await f.routes.delivery('chat_A', delivery), stored.delivery);
    let calls = 0;
    await dispatch(f, delivery, 'chat_A', async () => {
      calls++;
      return { status: 'queued', queuedId: 'synthetic_queue' };
    });
    const bytes = await fs.readFile(f.journal.file);
    const listed = await f.routes.list('chat_A');
    assert.equal(listed.intents.length, 1);
    assert.deepEqual(listed.intents[0].body, stored.delivery);
    assert.equal(listed.intents[0].receipt.state, 'complete');
    assert.deepEqual(listed.intents[0].receipt.result, {
      status: 'queued',
      queuedId: 'synthetic_queue'
    });
    assert.deepEqual(await fs.readFile(f.journal.file), bytes);
    await f.routes.acknowledge('chat_A', {
      requestId: 'synthetic_acknowledge_12345',
      intentId: delivery.requestId
    });
    assert.deepEqual(f.store.list(), []);
    assert.equal(calls, 1);
  }
});

test('legacy occupied request ID rejects mismatched tuple or raw hash before publishing intent', async (t) => {
  for (const [operation, legacy] of [
    ['send:chat_B', body()],
    ['send:chat_A', body({ text: 'different' })],
    [
      'send:chat_A',
      {
        attachments: [],
        mode: 'queue',
        text: 'Synthetic original',
        requestId: 'synthetic_delivery_12345'
      }
    ]
  ]) {
    const f = await fixture(t);
    await f.journal.run(legacy.requestId, operation, legacy, async () => ({ status: 'queued' }));
    await assert.rejects(prepare(f));
    assert.deepEqual(f.store.list(), []);
    await assert.rejects(fs.stat(f.store.file), { code: 'ENOENT' });
  }
});

test('matching legacy complete receipt can be read without any repeated backend effect', async (t) => {
  const f = await fixture(t),
    delivery = body();
  let calls = 0;
  await f.journal.run(delivery.requestId, 'send:chat_A', delivery, async () => {
    calls++;
    return { status: 'queued', queuedId: 'legacy' };
  });
  await prepare(f, delivery);
  await dispatch(f, delivery, 'chat_A', async () => {
    calls++;
    throw Error('must not dispatch');
  });
  assert.equal(calls, 1);
  assert.equal((await f.routes.list('chat_A')).intents[0].receipt.state, 'complete');
});

test('prepare, delivery and acknowledge identities cannot alias', async (t) => {
  const f = await fixture(t);
  await assert.rejects(prepare(f, body(), body().requestId));
  assert.deepEqual(f.store.list(), []);
  await prepare(f);
  for (const requestId of ['synthetic_delivery_12345', 'synthetic_prepare_12345'])
    await assert.rejects(f.routes.acknowledge('chat_A', { requestId, intentId: body().requestId }));
  assert.equal(f.store.list().length, 1);
});

test('pending and uncertain delivery never acknowledge or execute during passive recovery', async (t) => {
  const f = await fixture(t);
  await prepare(f);
  let started, release;
  const entered = new Promise((r) => (started = r)),
    held = new Promise((r) => (release = r));
  const running = dispatch(f, body(), 'chat_A', async () => {
    started();
    await held;
    throw Error('synthetic unknown');
  });
  await entered;
  try {
    assert.equal((await f.routes.list('chat_A')).intents[0].receipt.state, 'pending');
    await assert.rejects(
      f.routes.acknowledge('chat_A', {
        requestId: 'synthetic_ack_pending_12345',
        intentId: body().requestId
      })
    );
  } finally {
    release();
    await assert.rejects(running);
  }
  assert.equal((await f.routes.list('chat_A')).intents[0].receipt.state, 'uncertain');
  await assert.rejects(
    f.routes.acknowledge('chat_A', {
      requestId: 'synthetic_ack_unknown_12345',
      intentId: body().requestId
    })
  );
  assert.equal(f.store.list().length, 1);
});

test('prepared original rejects changed thread text mode target images and unknown fields', async (t) => {
  const f = await fixture(t);
  const original = body({ mode: 'steer', expectedTurnId: 'old_turn' });
  await prepare(f, original);
  for (const [thread, changed] of [
    ['chat_B', original],
    ['chat_A', { ...original, text: 'different' }],
    ['chat_A', { ...original, mode: 'queue' }],
    ['chat_A', { ...original, expectedTurnId: 'new_turn' }],
    ['chat_A', { ...original, attachments: ['11111111-1111-4111-8111-111111111111'] }],
    ['chat_A', { ...original, extra: true }]
  ])
    await assert.rejects(async () => f.routes.delivery(thread, changed));
  assert.deepEqual(f.store.get(original.requestId).delivery, original);
  await assert.rejects(
    f.routes.acknowledge('chat_B', {
      requestId: 'synthetic_wrong_ack_12345',
      intentId: original.requestId
    })
  );
  assert.equal(f.store.list().length, 1);
});

test('media preparation failure publishes no intent and dispatches no delivery', async (t) => {
  let pins = 0;
  const f = await fixture(t, {
    validateAndPinMedia: async () => {
      pins++;
      throw Error('synthetic missing image');
    }
  });
  await assert.rejects(prepare(f, body({ attachments: ['11111111-1111-4111-8111-111111111111'] })));
  assert.equal(pins, 1);
  assert.deepEqual(f.store.list(), []);
  assert.equal(f.journal.entries.has(body().requestId), false);
  await assert.rejects(
    prepare(f, { ...body(), unexpected: 'field' }, 'synthetic_bad_prepare_12345')
  );
  assert.deepEqual(f.store.list(), []);
});

test('legacy delivery without protected intent preserves exact original object and raw hash behavior', async (t) => {
  const f = await fixture(t),
    legacy = {
      attachments: [],
      text: 'Legacy synthetic',
      requestId: 'synthetic_legacy_12345',
      mode: 'queue'
    };
  assert.strictEqual(await f.routes.delivery('chat_A', legacy), legacy);
  let calls = 0;
  await dispatch(f, legacy, 'chat_A', async () => {
    calls++;
    return { status: 'queued' };
  });
  await dispatch(f, legacy, 'chat_A', async () => {
    calls++;
  });
  assert.equal(calls, 1);
  assert.deepEqual(f.store.list(), []);
});

test('photo preparation reserves delivery identity before asynchronous validation', async (t) => {
  let entered, release;
  const started = new Promise((r) => (entered = r)),
    held = new Promise((r) => (release = r));
  const f = await fixture(t, {
    validateAndPinMedia: async () => {
      entered();
      await held;
    }
  });
  const original = body({ attachments: ['11111111-1111-4111-8111-111111111111'] });
  const preparing = prepare(f, original);
  await started;
  let rejected = false;
  try {
    await assert.rejects(async () => f.routes.delivery('chat_A', original));
    rejected = true;
  } finally {
    release();
    await preparing;
  }
  assert.equal(rejected, true);
  assert.equal(f.journal.entries.has(original.requestId), false);
  assert.equal(f.store.list().length, 1);
});

test('caller mutation cannot redirect a pending acknowledgment to another completed intent', async (t) => {
  const f = await fixture(t),
    first = body(),
    second = body({ requestId: 'synthetic_delivery_B12345', text: 'Second synthetic' });
  await prepare(f, first);
  await dispatch(f, first);
  await prepare(f, second, 'synthetic_prepare_B12345');
  await dispatch(f, second);
  const ack = { requestId: 'synthetic_ack_mutation_12345', intentId: first.requestId };
  const pending = f.routes.acknowledge('chat_A', ack);
  ack.intentId = second.requestId;
  await pending;
  assert.equal(
    f.store.get(first.requestId),
    undefined,
    'Requested original acknowledgment must complete'
  );
  assert.ok(f.store.get(second.requestId), 'Unrelated intent must remain protected');
});

test('caller mutation during media validation cannot alter prepared dispatch target or text', async (t) => {
  let entered, release;
  const started = new Promise((r) => (entered = r)),
    held = new Promise((r) => (release = r));
  const f = await fixture(t, {
      validateAndPinMedia: async () => {
        entered();
        await held;
      }
    }),
    delivery = body({
      mode: 'steer',
      expectedTurnId: 'original_turn',
      attachments: ['11111111-1111-4111-8111-111111111111']
    }),
    request = { requestId: 'synthetic_prepare_mutation', delivery };
  const original = structuredClone(delivery),
    pending = f.routes.prepare('chat_A', request);
  await started;
  delivery.text = 'Changed';
  delivery.expectedTurnId = 'replacement_turn';
  delivery.attachments.length = 0;
  request.delivery = body({ text: 'Replacement' });
  release();
  await pending;
  assert.deepEqual((await f.routes.list('chat_A')).intents[0].body, original);
});

test('another protected delivery ID cannot be consumed as a prepare or acknowledgment request ID', async (t) => {
  for (const action of ['prepare', 'ack']) {
    const f = await fixture(t),
      reserved = body(),
      other = body({ requestId: 'synthetic_other_reserved', text: 'Other synthetic' });
    await prepare(f, reserved);
    if (action === 'prepare') await assert.rejects(prepare(f, other, reserved.requestId));
    else {
      await prepare(f, other, 'synthetic_other_prepare');
      await dispatch(f, other);
      await assert.rejects(
        f.routes.acknowledge('chat_A', { requestId: reserved.requestId, intentId: other.requestId })
      );
    }
    assert.equal(
      f.journal.entries.has(reserved.requestId),
      false,
      'A saved original delivery identity must remain available only to its send'
    );
    assert.ok(f.store.get(reserved.requestId));
  }
});

test('acknowledgment cannot occupy another unsent protected delivery ID', async (t) => {
  const f = await fixture(t),
    reserved = body(),
    completed = body({ requestId: 'synthetic_completed_other', text: 'Other synthetic' });
  await prepare(f, reserved);
  await prepare(f, completed, 'synthetic_completed_prepare');
  await dispatch(f, completed);
  await assert.rejects(
    f.routes.acknowledge('chat_A', { requestId: reserved.requestId, intentId: completed.requestId })
  );
  assert.equal(f.journal.entries.has(reserved.requestId), false);
  assert.ok(f.store.get(reserved.requestId));
  assert.ok(f.store.get(completed.requestId));
});
