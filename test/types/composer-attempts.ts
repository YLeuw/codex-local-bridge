import { ComposerAttempts } from '../../public/composer-attempts.js';

const attempts = new ComposerAttempts(() => 'synthetic-request');
const capture = () => ({ text: 'Synthetic draft', attachments: ['synthetic-image'], version: 1 });
const queue = attempts.begin({ threadId: 'synthetic-thread', text: 'Synthetic draft', attachments: ['synthetic-image'], mode: 'queue', expectedTurnId: undefined, capture });
attempts.begin({ threadId: 'synthetic-thread', text: 'Synthetic steer', attachments: [], mode: 'steer', expectedTurnId: 'synthetic-turn', capture });
// @ts-expect-error Unsupported delivery modes must not create retained attempts.
attempts.begin({ threadId: 'synthetic-thread', text: 'Synthetic draft', attachments: [], mode: 'automatic', expectedTurnId: undefined, capture });
// @ts-expect-error Steer must capture the intended turn before its first submission.
attempts.begin({ threadId: 'synthetic-thread', text: 'Synthetic steer', attachments: [], mode: 'steer', expectedTurnId: undefined, capture });
if (queue) {
  // @ts-expect-error Retrying an attempt must not rewrite its original prompt.
  queue.body.text = 'Different synthetic draft';
  // @ts-expect-error Original attachment identity order must remain immutable.
  queue.body.attachments.push('replacement-image');
  const text: string = queue.body.text;
  const images: readonly string[] = queue.body.attachments;
  void text; void images;
}
