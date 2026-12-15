import { createHash } from 'node:crypto';
import { HttpError } from './journal.mjs';

// Account details never enter a browser event, receipt, or file. Display names,
// email, subscription plan and authentication mode cannot prove continuity.
function identity(value) {
  const account = value?.account;
  if (
    typeof value?.requiresOpenaiAuth !== 'boolean' ||
    (account != null && (typeof account.type !== 'string' || !account.type.trim()))
  )
    throw new HttpError(
      503,
      'Codex returned an incomplete account response. Check the connection before trying again.',
      'account_unavailable'
    );
  if (value?.requiresOpenaiAuth === true && !account)
    throw new HttpError(409, 'Sign in to Codex before sending.', 'account_signed_out');
  const workspace = value?.workspaceRouting?.chatgptAccountId;
  if (
    account?.type !== 'chatgpt' ||
    typeof value.userId !== 'string' ||
    !value.userId.trim() ||
    typeof workspace !== 'string' ||
    !workspace.trim()
  )
    return null;
  return createHash('sha256')
    .update(JSON.stringify([account.type, value.userId, workspace]))
    .digest('hex');
}

function changed() {
  return new HttpError(
    409,
    'Codex could not confirm the same account and workspace. Check the original chat before sending again.',
    'account_changed'
  );
}

export class DeliveryOwners {
  #observations = new WeakMap();
  #pending = new WeakSet();

  invalidate(source) {
    this.#observations.delete(source);
  }

  #observe(source, read) {
    let observation = this.#observations.get(source);
    if (!observation) {
      observation = Promise.resolve()
        .then(read)
        .then(identity, () => {
          throw new HttpError(
            503,
            'Codex could not confirm the current account. Check the connection before trying again.',
            'account_unavailable'
          );
        });
      this.#observations.set(source, observation);
      this.#pending.add(observation);
      observation.then(
        () => this.#pending.delete(observation),
        () => {
          this.#pending.delete(observation);
          if (this.#observations.get(source) === observation) this.invalidate(source);
        }
      );
    }
    return observation;
  }

  async begin(source, read, current, { durable = false, expectedOwner } = {}) {
    // A due job can be much older than the last observed account notification.
    if (
      (durable || expectedOwner !== undefined) &&
      !this.#pending.has(this.#observations.get(source))
    )
      this.invalidate(source);
    const initial = this.#observe(source, read);
    const original = await initial;
    const check = () => {
      if (!current())
        throw new HttpError(
          409,
          'The chat connection changed. Refresh before sending again.',
          'owner_changed'
        );
    };
    check();
    if (this.#observations.get(source) !== initial) throw changed();
    if (expectedOwner !== undefined && (!original || original !== expectedOwner)) throw changed();
    if (durable && !original)
      throw new HttpError(
        409,
        'Codex cannot confirm a stable account and workspace for scheduling. Send directly or try again after sign-in.',
        'schedule_owner_unavailable'
      );
    return async (dispatch) => {
      check();
      if (this.#observations.get(source) !== initial) {
        const refresh = this.#observe(source, read);
        const now = await refresh;
        check();
        if (!original || original !== now || this.#observations.get(source) !== refresh)
          throw changed();
      }
      // No yield between the final check and calling the transport.
      return dispatch(original);
    };
  }
}
