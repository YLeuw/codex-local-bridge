// Match the server's media-route fragments without coercing untrusted values.
export const validMediaId = value =>
  typeof value === 'string' && value.length > 0 && !/[^A-Za-z0-9_-]/.test(value);

export function threadMediaUrl(threadId, itemId, imageIndex) {
  if (!validMediaId(threadId) || !validMediaId(itemId) ||
      !Number.isSafeInteger(imageIndex) || imageIndex < 0) return null;
  return '/api/threads/' + encodeURIComponent(threadId) + '/media/' +
    encodeURIComponent(itemId) + '/' + imageIndex;
}
