// @ts-check
import crypto from 'node:crypto';

/** @param {import('./lifecycle-contracts.js').QueuedInputPart[] | undefined} input */
export const inputRevision = (input) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(input ?? []))
    .digest('hex');

/** @param {import('./lifecycle-contracts.js').QueuedInputPart[]} input */
export function editableQueueText(input = []) {
  const texts = input.filter((part) => part.type === 'text');
  if (
    texts.length !== 1 ||
    texts[0].text_elements?.length ||
    input.some((part) => !['text', 'image', 'localImage'].includes(part.type))
  )
    return null;
  return typeof texts[0].text === 'string' ? texts[0].text : null;
}

// Transport details stay behind one public action contract. Ordering remains
// authoritative in Codex; never imply that moving a row copied its payload.
/**
 * @param {import('./lifecycle-contracts.js').QueuedMessage[]} rows
 * @param {import('./lifecycle-contracts.js').QueueControlCapabilities} capabilities
 */
export function queueControls(
  rows,
  { nativeControls, nativeDispatch, nativeRevision, nativeReorder }
) {
  return rows.map((row) => {
    const native = row.source === 'editor',
      writable = !native || Boolean(nativeControls && !row.nativeFailure);
    const text = editableQueueText(row.input);
    return {
      ...row,
      controls: {
        revision: native ? nativeRevision : inputRevision(row.input),
        editText: text,
        edit: writable && text !== null,
        delete: writable,
        dispatch: native ? Boolean(nativeDispatch && !row.nativeFailure) : true,
        ...(native && row.nativeFailure && nativeRevision ? { recover: true } : {}),
        requiresConnection: !native,
        orderKey: native ? 'composer' : 'submissions',
        reorder: writable && (!native || nativeReorder !== false),
        unavailable: !writable
          ? row.nativeFailure
            ? 'This message needs delivery recovery. Your message is kept.'
            : 'The editor connection is unavailable. Your message is kept.'
          : native && !nativeDispatch
            ? 'Send controls are reconnecting. You can still edit this message.'
            : null
      }
    };
  });
}
