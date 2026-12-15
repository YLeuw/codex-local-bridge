import crypto from 'node:crypto';
import { ItemHistory } from './item-history.mjs';
import { HttpError } from './journal.mjs';
import { checkId } from './validation.mjs';

const publicPhase = (value) =>
  value == null || ['commentary', 'final', 'final_answer'].includes(value);
function visible(item) {
  return (
    item &&
    !item.hidden &&
    !item.internal &&
    !item.isInternal &&
    !['internal', 'private', 'hidden'].includes(item.visibility) &&
    !['harness', 'system', 'developer'].includes(item.source) &&
    publicPhase(item.channel) &&
    publicPhase(item.phase)
  );
}
function publicText(item) {
  if (!visible(item)) throw new HttpError(404, 'Public message not found.');
  if (item.type === 'agentMessage' && typeof item.text === 'string')
    return { role: 'assistant', text: item.text };
  if (item.type !== 'userMessage' || !Array.isArray(item.content))
    throw new HttpError(404, 'Public message not found.');
  const metadata = item.internal_chat_message_metadata_passthrough;
  if (
    metadata?.content_item_metadata?.some((row) => row?.provenance?.type !== 'user') ||
    metadata?.content_item_kinds?.some((kind) => !String(kind).startsWith('user.'))
  )
    throw new HttpError(404, 'Public message not found.');
  const parts = item.content.filter((row) => row?.type === 'text');
  if (!parts.length || parts.some((row) => typeof row.text !== 'string'))
    throw new HttpError(404, 'Public message not found.');
  const text = parts.map((row) => row.text).join('\n');
  if (
    /^\s*<(?:environment_context|permissions instructions|developer_instructions|system_instructions)(?:\s|>)/i.test(
      text
    )
  )
    throw new HttpError(404, 'Public message not found.');
  return { role: 'user', text };
}

// resolveItem is a trusted server projection (for example service.publicItem),
// never a browser-provided item. Read text from the native item, not its clipped
// UI representation. No writer attachment, filesystem path or mutation occurs.
export async function readMessageText({ rpc, threadId, turnId, itemId, resolveItem }) {
  checkId(threadId);
  checkId(turnId);
  checkId(itemId);
  if (
    !rpc ||
    typeof rpc.request !== 'function' ||
    (resolveItem != null && typeof resolveItem !== 'function')
  )
    throw new HttpError(400, 'Message reader is unavailable.');
  const epoch = () => rpc.epochFor?.(threadId) ?? rpc.epoch;
  const originalEpoch = epoch();
  let requests = 0;
  const history = new ItemHistory({
    get epoch() {
      return rpc.epoch;
    },
    epochFor: (id) => rpc.epochFor?.(id) ?? rpc.epoch,
    request(method, params) {
      if (++requests > 64)
        throw new HttpError(413, 'Requested message exceeds the history inspection limit.');
      return rpc.request(method, params);
    }
  });
  let cursor,
    found = null;
  const seen = new Set();
  for (let page = 0; page < 64; page++) {
    const result = await history.list({
      threadId,
      turnId,
      sortDirection: 'asc',
      limit: 100,
      ...(cursor ? { cursor } : {})
    });
    if (!Array.isArray(result?.data) || result.data.length > 100)
      throw new HttpError(409, 'Message history could not be verified.');
    for (const row of result.data) {
      if (row?.turnId !== turnId || !row.item || typeof row.item.id !== 'string')
        throw new HttpError(409, 'Message history does not match the requested turn.');
      const item = row.item;
      if (!visible(item) || !['userMessage', 'agentMessage'].includes(item.type)) {
        if (item.id === itemId) throw new HttpError(404, 'Public message not found.');
        continue;
      }
      const projected = resolveItem ? await resolveItem(item, turnId) : item;
      if (item.id !== itemId && projected?.id !== itemId) continue;
      if (found) throw new HttpError(409, 'Message identity is ambiguous.');
      if (!visible(projected)) throw new HttpError(404, 'Public message not found.');
      const value = publicText(item);
      if (Buffer.byteLength(value.text, 'utf8') > 1024 * 1024)
        throw new HttpError(413, 'This message exceeds the full-text limit.');
      found = {
        threadId,
        turnId,
        itemId,
        nativeId: item.id,
        ...value,
        revision: crypto.createHash('sha256').update(value.text).digest('hex')
      };
    }
    if (epoch() !== originalEpoch)
      throw new HttpError(409, 'The native message owner changed. Refresh the chat.');
    if (!result.nextCursor) {
      if (!found) throw new HttpError(404, 'Public message not found.');
      return found;
    }
    if (
      typeof result.nextCursor !== 'string' ||
      result.nextCursor.length > 65536 ||
      seen.has(result.nextCursor)
    )
      throw new HttpError(409, 'Message history cursor did not advance.');
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new HttpError(413, 'Requested message exceeds the history inspection limit.');
}
