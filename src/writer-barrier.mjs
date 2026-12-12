const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const refusal = (code, message, cause) =>
  Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    code,
    status: 409
  });

// Local lifecycle admission only. Authentication, process identity and deliberate
// Stop precedence belong to the adapter; this object never stops native work.
export class WriterBarrier {
  #active = null;
  #retired = new Set();
  constructor({ suspend, drain, resume, timeoutMs = 25000 }) {
    if (
      ![suspend, drain, resume].every((value) => typeof value === 'function') ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1
    )
      throw Error('A writer barrier requires lifecycle ports and a bounded positive deadline.');
    Object.assign(this, { suspend, drain, resume, timeoutMs });
  }
  status() {
    return this.#active ? { id: this.#active.id, state: this.#active.state } : { state: 'idle' };
  }
  acquire(id) {
    if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id))
      return Promise.reject(
        refusal('writer_barrier_invalid', 'An opaque barrier identity is required.')
      );
    if (this.#active) {
      if (this.#active.id === id && this.#active.releaseStarted)
        return Promise.reject(
          refusal(
            'writer_barrier_releasing',
            'This barrier is being released; its old drain result cannot authorize new work.'
          )
        );
      if (this.#active.id === id) return this.#active.promise;
      return Promise.reject(refusal('writer_barrier_busy', 'Another writer barrier is active.'));
    }
    if (this.#retired.has(id))
      return Promise.reject(
        refusal('writer_barrier_released', 'This writer barrier was already released.')
      );
    let resolve, reject;
    const record = {
      id,
      state: 'acquiring',
      controller: new AbortController(),
      done: false,
      snapshot: undefined,
      promise: new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      }),
      releasePromise: null,
      timer: null
    };
    this.#active = record;
    // Install the identity and waiter before the synchronous suspension hook.
    record.promise.catch(() => {});
    const finish = (error) => {
      if (this.#active !== record || record.done) return;
      record.done = true;
      clearTimeout(record.timer);
      record.state = error ? 'failed' : 'held';
      if (error) {
        record.controller.abort(error);
        reject(error);
      } else resolve(Object.freeze({ id, state: 'held' }));
    };
    record.cancel = () =>
      finish(
        refusal('writer_barrier_cancelled', 'Writer barrier acquisition was explicitly released.')
      );
    try {
      record.snapshot = this.suspend();
    } catch (cause) {
      finish(refusal('writer_barrier_failed', 'Writer suspension could not be confirmed.', cause));
      return record.promise;
    }
    record.timer = setTimeout(
      () =>
        finish(
          refusal(
            'writer_barrier_timeout',
            'Writers did not settle. The barrier remains held until explicitly released.'
          )
        ),
      this.timeoutMs
    );
    Promise.resolve()
      .then(() => {
        if (this.#active !== record || record.done) return;
        return this.drain({ signal: record.controller.signal });
      })
      .then(
        () => finish(),
        (cause) =>
          finish(
            refusal(
              'writer_barrier_failed',
              'Writer drain could not be confirmed. The barrier remains held.',
              cause
            )
          )
      );
    return record.promise;
  }
  release(id) {
    const record = this.#active;
    if (!record || record.id !== id)
      return Promise.reject(
        refusal('writer_barrier_mismatch', 'The active writer barrier identity is required.')
      );
    if (record.releasePromise) return record.releasePromise;
    record.releaseStarted = true;
    record.cancel();
    // Never advertise a valid held drain while the adapter restores writers.
    record.state = 'failed';
    record.controller.abort();
    record.releasePromise = Promise.resolve()
      .then(() => this.resume(record.snapshot))
      .then(
        () => {
          if (this.#active === record) {
            this.#retired.add(id);
            this.#active = null;
          }
          return { id, state: 'idle' };
        },
        (cause) => {
          if (this.#active === record) record.state = 'failed';
          throw refusal(
            'writer_barrier_release_failed',
            'Writer restoration could not be confirmed. The barrier remains held.',
            cause
          );
        }
      )
      .finally(() => {
        record.releasePromise = null;
      });
    return record.releasePromise;
  }
}
