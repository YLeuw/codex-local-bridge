// Only an explicit submit can contact the server. A lost acknowledgement
// keeps the exact JSON body so the journal can recognize the original intent.
export class FormAttempts {
  #attempts = new Map();
  constructor(api, requestId) {
    this.api = api;
    this.requestId = requestId;
  }

  clear() {
    this.#attempts.clear();
  }

  get size() {
    return this.#attempts.size;
  }

  async submit(url, fields, { current = () => true, entity } = {}) {
    const body = JSON.parse(JSON.stringify(fields));
    delete body.requestId;
    // The disabled time picker changes on reopen. Its value has no bearing
    // on "Now", but the original value is still part of the journal hash.
    const intent = body.timing === 'now' ? { ...body, dueLocal: null } : body;
    const key = JSON.stringify([url, intent, entity]);
    let attempt = this.#attempts.get(key);
    if (!attempt) {
      if (this.#attempts.size >= 64)
        throw Error(
          'Too many unconfirmed actions. Check previous deliveries before submitting more.'
        );
      attempt = { body: JSON.stringify({ ...body, requestId: this.requestId() }), entity };
      this.#attempts.set(key, attempt);
    }
    const verify = () => {
      if (this.#attempts.get(key) !== attempt) throw Error('Browser session changed.');
    };
    attempt.pending ??= Promise.resolve()
      .then(async () => {
        verify();
        const result = await this.api(url, JSON.parse(attempt.body));
        verify();
        // A confirmed change to the same entity supersedes older unresolved
        // actions. A subsequent deliberate A after A -> B is a new intent.
        if (entity) {
          for (const [otherKey, other] of this.#attempts) {
            if (other === attempt) break;
            if (other.entity === entity && !other.pending) this.#attempts.delete(otherKey);
          }
        }
        return result;
      })
      .catch((error) => {
        // A revision conflict is a definitive refusal before the change.
        // An unknown delivery can also be a 409 and must keep its identity.
        if (
          error?.status === 409 &&
          ['schedule_revision_conflict', 'goal_revision_conflict'].includes(error.code) &&
          this.#attempts.get(key) === attempt
        )
          this.#attempts.delete(key);
        throw error;
      })
      .finally(() => {
        attempt.pending = null;
      });
    const result = await attempt.pending;
    // Keep a dismissed form's identity for reconciliation on explicit retry.
    // Each waiting view independently determines whether it can consume it.
    if (current() && this.#attempts.get(key) === attempt) this.#attempts.delete(key);
    return result;
  }
}
