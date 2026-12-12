// @ts-check
/** @typedef {{message?:unknown,status?:unknown,code?:unknown,threadId?:unknown}} QueueFailure */
const refusals = new WeakSet();

// Only this server-side boundary can attest that a queue mutation was never
// invoked. A status/code returned after invocation cannot supply that proof.
/**
 * @template T
 * @param {(dispatch: <R>(operation:()=>R)=>R)=>T|Promise<T>} action
 * @returns {Promise<T>}
 */
export async function withQueueDispatch(action) {
  let dispatched = false;
  try {
    return await action((operation) => {
      dispatched = true;
      return operation();
    });
  } catch (cause) {
    // A fresh error keeps a previously rejected Error reused by an adapter from
    // carrying its old pre-dispatch proof into another, dispatched operation.
    const source = /** @type {QueueFailure|null} */ (
      cause && typeof cause === 'object' ? cause : null
    );
    const error = Object.assign(
      new Error(
        typeof source?.message === 'string'
          ? source.message
          : 'The queue action could not be confirmed.',
        { cause }
      ),
      {
        status:
          typeof source?.status === 'number' && source.status >= 400 && source.status <= 599
            ? source.status
            : 503,
        code: typeof source?.code === 'string' ? source.code : undefined,
        threadId: typeof source?.threadId === 'string' ? source.threadId : undefined
      }
    );
    if (!dispatched) refusals.add(error);
    throw error;
  }
}

/** @param {unknown} error */
export const queueWasNotDispatched = (error) => error instanceof Error && refusals.has(error);
