import test from 'node:test';
import assert from 'node:assert/strict';
import { ComposerDrafts } from '../public/composer-drafts.js';
function fixture() {
  let field = { text: '', attachments: [] },
    revision = 0;
  const stored = new Map(),
    restores = [],
    pending = new Map(),
    pendingReads = new Map();
  const drafts = new ComposerDrafts({
    capture: () => structuredClone(field),
    restore: (value) => {
      field = { text: value.text || '', attachments: [...(value.attachments || [])] };
      restores.push(structuredClone(field));
    },
    notice: () => {},
    api: async (path, body) => {
      const thread = path.split('/')[3];
      if (!body) {
        const draft = structuredClone(stored.get(thread) || null);
        if (pendingReads.has(thread)) await pendingReads.get(thread);
        return { draft };
      }
      if (pending.has(thread)) await pending.get(thread);
      const draft = {
        text: body.text,
        attachments: [...body.attachments],
        revision: 'r' + ++revision
      };
      stored.set(thread, draft);
      return { draft };
    }
  });
  return {
    drafts,
    stored,
    restores,
    get field() {
      return field;
    },
    edit(text, attachments = []) {
      field = { text, attachments: [...attachments] };
      drafts.touch();
    },
    capture() {
      return {
        session: drafts.current,
        version: drafts.current.changeVersion,
        ...structuredClone(field)
      };
    },
    holdRead(thread) {
      let release;
      pendingReads.set(thread, new Promise((resolve) => (release = resolve)));
      return () => {
        pendingReads.delete(thread);
        release();
      };
    },
    hold(thread) {
      let release;
      pending.set(thread, new Promise((r) => (release = r)));
      return () => {
        pending.delete(thread);
        release();
      };
    }
  };
}
const retired = {
  status: 'acknowledged',
  draftRetirement: { baseRevision: 'r1' },
  draft: { text: '', attachments: [], revision: 'retired_revision' }
};

test('captured departure save supplies its revision and retires only its original kept draft', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original', ['image-A']);
  const capture = f.capture();
  await f.drafts.leave('save-A');
  await f.drafts.open('B');
  f.edit('Independent B');
  const proof = await f.drafts.deliveryRevision(capture);
  assert.equal(proof.expectedRevision, 'r1');
  f.drafts.retiredDelivery(capture, proof, retired);
  assert.equal(f.field.text, 'Independent B');
  f.stored.set('A', retired.draft);
  await f.drafts.open('A');
  assert.deepEqual(f.field, { text: '', attachments: [] });
});

test('new text photos or same-text version cannot authorize retirement of an older capture', async () => {
  for (const changed of [
    { text: 'New', attachments: ['new-image'] },
    { text: 'Original', attachments: [] }
  ]) {
    const f = fixture();
    await f.drafts.open('A');
    f.edit('Original');
    const capture = f.capture();
    await f.drafts.leave('saved');
    f.edit(changed.text, changed.attachments);
    assert.equal(await f.drafts.deliveryRevision(capture), null);
    assert.deepEqual(f.field, changed);
  }
});

test('late retirement result cannot erase newer kept input or current edits', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save');
  const proof = await f.drafts.deliveryRevision(capture);
  f.edit('New version', ['photo-new']);
  await f.drafts.leave('new-save');
  f.drafts.retiredDelivery(capture, proof, retired);
  assert.deepEqual(f.field, { text: 'New version', attachments: ['photo-new'] });
  await f.drafts.open('B');
  await f.drafts.open('A');
  assert.deepEqual(f.field, { text: 'New version', attachments: ['photo-new'] });
});

test('proof waits for captured A save without waiting for unrelated held B save', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture(),
    releaseA = f.hold('A');
  const saveA = f.drafts.leave('save-A');
  const proving = f.drafts.deliveryRevision(capture);
  let resolved = false;
  proving.then(() => (resolved = true));
  await Promise.resolve();
  assert.equal(resolved, false);
  f.drafts.prepare('B');
  await f.drafts.open('B');
  f.edit('B text');
  const releaseB = f.hold('B'),
    saveB = f.drafts.leave('save-B');
  releaseA();
  await saveA;
  let timer;
  try {
    const proof = await Promise.race([
      proving,
      new Promise(
        (_, reject) =>
          (timer = setTimeout(() => reject(Error('A proof incorrectly waits on B')), 1000))
      )
    ]);
    assert.equal(proof.expectedRevision, 'r1');
  } finally {
    clearTimeout(timer);
    releaseB();
    await saveB;
  }
  assert.equal(f.field.text, 'B text');
});

test('own synchronous clear may use its captured revision but another user edit invalidates it', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save');
  f.edit('');
  const clearedVersion = f.drafts.current.changeVersion;
  const proof = await f.drafts.deliveryRevision(capture, { clearedVersion });
  assert.equal(proof.expectedRevision, 'r1');
  f.edit('Typed after clear', ['new-photo']);
  assert.equal(await f.drafts.deliveryRevision(capture, { clearedVersion }), null);
  f.drafts.retiredDelivery(capture, proof, retired);
  assert.deepEqual(f.field, { text: 'Typed after clear', attachments: ['new-photo'] });
});

test('manual confirmation uses the captured original owner and draft_changed never clears it', async () => {
  const f = fixture();
  f.stored.set('A', { text: 'Original', attachments: [], revision: 'server-original' });
  await f.drafts.open('A');
  const capture = f.capture(),
    proof = await f.drafts.deliveryRevision(capture);
  assert.equal(proof.expectedRevision, 'server-original');
  f.drafts.retiredDelivery(capture, proof, {
    status: 'draft_changed',
    draft: { text: 'Other server version', attachments: [], revision: 'server-newer' }
  });
  assert.equal(f.field.text, 'Original');
});

test('observed protected draft absence can be proved without saving or copying a native draft', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original unsaved');
  const capture = f.capture(),
    proof = await f.drafts.deliveryRevision(capture);
  assert.equal(proof.expectedRevision, null);
  assert.deepEqual(f.stored.size, 0);
});
test('retirement rebases only the exact persisted revision while newer unsaved text stays intact', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-original');
  const proof = await f.drafts.deliveryRevision(capture);
  f.edit('New unsaved', ['new-photo']);
  f.drafts.retiredDelivery(capture, proof, retired);
  assert.deepEqual(f.field, { text: 'New unsaved', attachments: ['new-photo'] });
  assert.equal(f.drafts.current.expectedRevision, 'retired_revision');
  await f.drafts.leave('save-new');
  assert.deepEqual(f.stored.get('A').text, 'New unsaved');
});

test('reopened unedited session holding exact original revision cannot keep a fresh-send copy after retirement', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-A');
  await f.drafts.open('B');
  await f.drafts.open('A');
  const proof = await f.drafts.deliveryRevision(capture);
  assert.ok(proof);
  f.drafts.retiredDelivery(capture, proof, retired);
  assert.deepEqual(f.field, { text: '', attachments: [] });
  assert.equal(f.drafts.current.expectedRevision, 'retired_revision');
});

test('reopened session newer text photo or same-text edit is preserved while exact revision is rebased', async () => {
  for (const changed of [
    { text: 'New reopened', attachments: ['photo'] },
    { text: 'Original', attachments: [] }
  ]) {
    const f = fixture();
    await f.drafts.open('A');
    f.edit('Original');
    const capture = f.capture();
    await f.drafts.leave('save-A');
    await f.drafts.open('B');
    await f.drafts.open('A');
    const proof = await f.drafts.deliveryRevision(capture);
    f.edit(changed.text, changed.attachments);
    f.drafts.retiredDelivery(capture, proof, retired);
    assert.deepEqual(f.field, changed);
    assert.equal(f.drafts.current.expectedRevision, 'retired_revision');
    assert.equal(f.drafts.current.edits, 1);
  }
});

test('ACK returning an unchanged other-browser draft cannot rebase or overwrite local input', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-A');
  const proof = await f.drafts.deliveryRevision(capture);
  f.drafts.retiredDelivery(capture, proof, {
    status: 'acknowledged',
    retired: false,
    draft: { text: 'Other browser edit', attachments: ['other-photo'], revision: 'other-revision' }
  });
  assert.equal(f.drafts.current.expectedRevision, 'r1');
  assert.deepEqual(f.field, { text: 'Original', attachments: [] });
});

test('explicit observed confirmation revision is metadata-only and never clears edited or kept text', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-A');
  f.edit('New user draft', ['new-photo']);
  const proof = await f.drafts.deliveryRevision(capture, { confirmationRevision: 'r1' });
  assert.equal(proof.expectedRevision, 'r1');
  f.drafts.retiredDelivery(capture, proof, retired);
  assert.deepEqual(f.field, { text: 'New user draft', attachments: ['new-photo'] });
  assert.equal(f.drafts.current.expectedRevision, 'retired_revision');
  assert.equal(f.drafts.kept.get('A').text, 'Original');
});
test('retirement proof cannot rebase from a different server CAS base revision', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-A');
  const proof = await f.drafts.deliveryRevision(capture);
  f.drafts.retiredDelivery(capture, proof, {
    ...retired,
    draftRetirement: { baseRevision: 'other-revision' }
  });
  assert.equal(f.drafts.current.expectedRevision, 'r1');
  assert.equal(f.field.text, 'Original');
});

test('held old draft response cannot resurrect an exact revision retired during reopening', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-A');
  await f.drafts.open('B');
  const proof = await f.drafts.deliveryRevision(capture),
    release = f.holdRead('A'),
    opening = f.drafts.open('A');
  f.drafts.retiredDelivery(capture, proof, retired);
  release();
  await opening;
  assert.deepEqual(f.field, { text: '', attachments: [] });
  assert.equal(f.drafts.current.expectedRevision, 'retired_revision');
});
test('retirement during held old read keeps new text and photos while rebasing only superseded response', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-A');
  await f.drafts.open('B');
  const proof = await f.drafts.deliveryRevision(capture),
    release = f.holdRead('A'),
    opening = f.drafts.open('A');
  f.edit('Typed during old read', ['new-photo']);
  f.drafts.retiredDelivery(capture, proof, retired);
  release();
  await opening;
  assert.deepEqual(f.field, { text: 'Typed during old read', attachments: ['new-photo'] });
  assert.equal(f.drafts.current.expectedRevision, 'retired_revision');
});

test('retirement token does not replace a held read of another newer revision', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  const capture = f.capture();
  await f.drafts.leave('save-A');
  await f.drafts.open('B');
  const proof = await f.drafts.deliveryRevision(capture);
  f.stored.set('A', {
    text: 'Other browser after retirement',
    attachments: ['other-photo'],
    revision: 'r3'
  });
  const release = f.holdRead('A'),
    opening = f.drafts.open('A');
  f.drafts.retiredDelivery(capture, proof, retired);
  release();
  await opening;
  assert.deepEqual(f.field, {
    text: 'Other browser after retirement',
    attachments: ['other-photo']
  });
  assert.equal(f.drafts.current.expectedRevision, 'r3');
});

test('new capture after reopening uses its own exact persisted revision despite prior kept owner', async () => {
  const f = fixture();
  await f.drafts.open('A');
  f.edit('Original');
  await f.drafts.leave('save-A');
  await f.drafts.open('B');
  await f.drafts.open('A');
  const capture = f.capture(),
    proof = await f.drafts.deliveryRevision(capture);
  assert.ok(proof);
  assert.equal(proof.expectedRevision, 'r1');
});
