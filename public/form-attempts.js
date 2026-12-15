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

  async submit(url, fields) {
    const body = JSON.parse(JSON.stringify(fields));
    delete body.requestId;
    // The disabled time picker changes on reopen. Its value has no bearing
    // on "Now", but the original value is still part of the journal hash.
    const intent = body.timing === 'now' ? { ...body, dueLocal: null } : body;
    const key = JSON.stringify([url, intent]);
    let attempt = this.#attempts.get(key);
    if (attempt?.pending) return attempt.pending;
    if (!attempt) {
      if (this.#attempts.size >= 64)
        throw Error('Too many unconfirmed actions. Check previous deliveries before submitting more.');
      attempt = { body: JSON.stringify({ ...body, requestId: this.requestId() }) };
      this.#attempts.set(key, attempt);
    }
    const verify = () => {
      if (this.#attempts.get(key) !== attempt) throw Error('Browser session changed.');
    };
    attempt.pending = Promise.resolve().then(async () => {
      verify();
      const result = await this.api(url, JSON.parse(attempt.body));
      verify();
      this.#attempts.delete(key);
      return result;
    }).finally(() => { attempt.pending = null; });
    return attempt.pending;
  }
}
