// @ts-check
/** @typedef {import('./lifecycle-contracts.js').RpcId} RpcId */
/** @param {import('./lifecycle-contracts.js').RpcId} id
 * @returns {['owner',string,import('./lifecycle-contracts.js').RpcId]|null} */
export function nativeScope(id) {
  if (typeof id !== 'string') return null;
  try {
    const value = JSON.parse(id);
    if (
      Array.isArray(value) &&
      value.length === 3 &&
      value[0] === 'owner' &&
      typeof value[1] === 'string' &&
      (typeof value[2] === 'string' || (typeof value[2] === 'number' && Number.isFinite(value[2])))
    )
      return ['owner', value[1], value[2]];
  } catch {}
  return null;
}

// Escape only the reserved values so ordinary in-flight cards keep their IDs.
// Escaping the prefix itself makes this reversible for arbitrary string IDs.
const prefix = 'fallback:';
/** @param {RpcId} id */
export function scopeFallback(id) {
  return typeof id === 'string' && (id.startsWith(prefix) || nativeScope(id)) ? prefix + id : id;
}

/** @param {RpcId} id */
export function originalFallback(id) {
  return typeof id === 'string' && id.startsWith(prefix) ? id.slice(prefix.length) : id;
}
