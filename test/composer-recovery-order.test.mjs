import test from 'node:test';
import assert from 'node:assert/strict';
import { ComposerAttempts } from '../public/composer-attempts.js';
const capture = () => ({ text: 'Synthetic original', attachments: [] });
test('older completed recovery cannot resurrect a locally confirmed delivery', () => {
  let next = 0;
  const attempts = new ComposerAttempts(() => 'synthetic_request_' + ++next);
  const first = attempts.begin({
    threadId: 'chat_A',
    text: 'Synthetic original',
    attachments: [],
    mode: 'queue',
    capture
  });
  const stale = structuredClone({
    threadId: first.threadId,
    body: first.body,
    receipt: { state: 'complete' }
  });
  attempts.success(first);
  assert.equal(attempts.size, 0);
  attempts.recover(stale, capture);
  assert.deepEqual(
    attempts.forThread('chat_A'),
    [],
    'A stale recovery response must not recreate a completed/acknowledged card'
  );
  const genuinelyNew = attempts.begin({
    threadId: 'chat_A',
    text: 'Synthetic original',
    attachments: [],
    mode: 'queue',
    capture
  });
  assert.ok(genuinelyNew);
  assert.notEqual(genuinelyNew.body.requestId, first.body.requestId);
});
