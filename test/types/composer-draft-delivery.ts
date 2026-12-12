import { ComposerDrafts } from '../../public/composer-drafts.js';

const drafts = new ComposerDrafts({
  api: async () => ({}),
  capture: () => ({ text: '', attachments: [] }),
  restore: () => {},
  notice: () => {}
});
const capture = {
  session: {},
  version: 1,
  text: 'Synthetic draft',
  attachments: ['synthetic-photo']
};
const proof = await drafts.deliveryRevision(capture, { confirmationRevision: null });
await drafts.deliveryRevision(capture, {
  clearedVersion: 2,
  confirmationRevision: 'synthetic-revision'
});
// @ts-expect-error Capture version is an ownership counter, never a string.
await drafts.deliveryRevision({ ...capture, version: '1' });
// @ts-expect-error Photo identity must remain a string.
await drafts.deliveryRevision({ ...capture, attachments: [42] });
// @ts-expect-error Confirmation revision must be an explicit string or null.
await drafts.deliveryRevision(capture, { confirmationRevision: 42 });
// @ts-expect-error A collection cannot stand in for one revision.
await drafts.deliveryRevision(capture, { confirmationRevision: [] });
if (proof) {
  const revision: string | null = proof.expectedRevision;
  // @ts-expect-error Returned ownership proof must be immutable.
  proof.expectedRevision = 'forged-revision';
  drafts.retiredDelivery(capture, proof, {
    status: 'acknowledged',
    draftRetirement: { baseRevision: revision },
    draft: { text: '', attachments: [], revision: 'new-revision' }
  });
  drafts.retiredDelivery(capture, proof, {
    status: 'draft_changed',
    draft: { text: 'Newer draft', attachments: [], revision: 'newer-revision' }
  });
  // @ts-expect-error Unknown completion statuses cannot enter retirement bookkeeping.
  drafts.retiredDelivery(capture, proof, { status: 'complete' });
  drafts.retiredDelivery(capture, proof, {
    status: 'acknowledged',
    // @ts-expect-error Base revision cannot be numeric.
    draftRetirement: { baseRevision: 42 }
  });
  drafts.retiredDelivery(capture, proof, {
    status: 'acknowledged',
    // @ts-expect-error A malformed replacement draft cannot enter client revision bookkeeping.
    draft: { text: '', attachments: [42], revision: 'new-revision' }
  });
  void revision;
}
