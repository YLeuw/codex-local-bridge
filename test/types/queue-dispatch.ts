import { withQueueDispatch } from '../../src/queue-dispatch.mjs';

// @ts-expect-error A dispatch boundary requires an operation callback, not browser data.
withQueueDispatch({ action: 'delete' });
// @ts-expect-error The boundary must preserve the operation result type instead of returning any.
const wrongResult: Promise<number> = withQueueDispatch(async () => 'synthetic-result');
const correctResult: Promise<string> = withQueueDispatch(async () => 'synthetic-result');
void wrongResult;
void correctResult;
