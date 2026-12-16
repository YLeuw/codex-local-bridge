const bounds = [25, 100, 250, 1000, 5000];

// This object lives only as long as the stream manager. No event log,
// dynamic label names, payloads or client identifiers are exported.
export class LiveMetrics {
  #queues = new WeakMap();
  #starts = new WeakMap();
  #counts = Array(bounds.length + 1).fill(0);
  #closed = { pressure: 0, heartbeat: 0, transport: 0, policy: 0, normal: 0, other: 0 };
  #receipts;
  coalesced = 0;

  constructor(watches, clock = () => performance.now(), wallClock = Date.now) {
    this.watches = watches;
    this.clock = clock;
    this.wallClock = wallClock;
  }

  closed(reason) {
    this.#closed[
      typeof reason === 'string' && Object.hasOwn(this.#closed, reason) ? reason : 'other'
    ]++;
  }

  start(watch) {
    if (!this.#starts.has(watch)) this.#starts.set(watch, this.clock());
  }

  ready(watch) {
    if (!this.#starts.has(watch)) return;
    const elapsed = this.clock() - this.#starts.get(watch);
    this.#starts.delete(watch);
    const bucket = bounds.findIndex((limit) => elapsed <= limit);
    this.#counts[bucket < 0 ? bounds.length : bucket]++;
  }

  queue(watch, queue) {
    if (!Array.isArray(queue?.data)) {
      this.#queues.delete(watch);
      return;
    }
    const now = this.clock(),
      previous = this.#queues.get(watch);
    const times = new Map();
    for (const row of queue.data.slice(0, 256)) {
      const id = row?.clientUserMessageId || row?.id;
      if (typeof id === 'string' && id.length <= 256) times.set(id, previous?.times.get(id) ?? now);
    }
    this.#queues.set(watch, {
      times,
      depth: queue.data.length,
      unavailable: Boolean(queue.error),
      partial: Boolean(queue.nextCursor || queue.error || times.size !== queue.data.length)
    });
  }

  snapshot(entries) {
    const now = this.clock();
    const queue = { observed: 0, unavailable: 0, partial: 0, depth: 0, oldestObservedMs: null };
    for (const watch of this.watches.values()) {
      const current = this.#queues.get(watch);
      if (!current || current.unavailable) queue.unavailable++;
      if (!current) continue;
      queue.observed++;
      queue.depth += current.depth;
      if (current.partial) queue.partial++;
      for (const since of current.times.values())
        queue.oldestObservedMs = Math.max(queue.oldestObservedMs ?? 0, Math.floor(now - since));
    }
    // Scan existing receipt identities only on demand. A burst of diagnostic
    // requests must not walk the entire retained history for every caller.
    if (entries && (!this.#receipts || now - this.#receipts.at >= 5000)) {
      // Receipt timestamps survive process restarts. Only the cache uses monotonic time.
      const sampledAt = this.wallClock();
      const counts = { pending: 0, uncertain: 0, oldestPendingMs: null, unknownAge: 0 };
      for (const entry of entries.values()) {
        if (entry.state === 'uncertain') counts.uncertain++;
        if (entry.state !== 'pending') continue;
        counts.pending++;
        const stamp = entry.requestedAt ?? entry.at;
        const started = typeof stamp === 'string' && stamp.length === 24 ? Date.parse(stamp) : NaN;
        if (
          !Number.isFinite(started) ||
          started > sampledAt ||
          new Date(started).toISOString() !== stamp
        ) {
          counts.unknownAge++;
          continue;
        }
        counts.oldestPendingMs = Math.max(counts.oldestPendingMs ?? 0, sampledAt - started);
      }
      this.#receipts = { at: now, counts };
    }
    return {
      queue,
      coalesced: this.coalesced,
      disconnects: { ...this.#closed },
      catchUpMs: { upperBounds: [...bounds], counts: [...this.#counts] },
      receipts: entries ? { ...this.#receipts.counts } : null
    };
  }
}
