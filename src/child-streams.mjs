import crypto from 'node:crypto';
import { ThreadStreams } from './thread-streams.mjs';
import { ChildTranscripts } from './child-transcripts.mjs';
import { ChildOutputVisibility } from './child-output.mjs';
import { mergeHistory } from './merge-history.mjs';

// Decorates the injected ThreadStreams port. Child snapshots/paths stay private;
// only allowlisted public changes are delivered to subscribers of their parent.
export class ChildStreams {
  constructor({
    parents,
    service,
    related,
    revision,
    maxPerParent = 12,
    maxChildren = 50,
    interval = 35
  }) {
    Object.assign(this, { parents, service, related, revision, maxPerParent, maxChildren });
    this.bindings = new Map();
    this.visibility = new ChildOutputVisibility({ maxChildren });
    const reader = new ChildTranscripts({ service });
    this.children = new ThreadStreams({
      revision,
      interval,
      retryOnError: false,
      watchDirectory: true,
      includeActivity: false,
      read: (id) => reader.read(id, this.children.watches.get(id)?.latest?.params.detail),
      readSaved: (previous) => reader.saved(previous)
    });
  }
  get watches() {
    return this.parents.watches;
  }
  get metrics() {
    return this.parents.metrics;
  }
  subscribe(id, send) {
    let parent = this.bindings.get(id);
    if (!parent) {
      parent = { id, listeners: new Set(), children: new Map() };
      this.bindings.set(id, parent);
    }
    parent.listeners.add(send);
    let off;
    try {
      off = this.parents.subscribe(id, (event) => {
        send(event);
        if (event.method === 'bridge/threadSnapshot') this.reconcile(parent);
      });
    } catch (error) {
      parent.listeners.delete(send);
      if (!parent.listeners.size) this.bindings.delete(id);
      throw error;
    }
    this.reconcile(parent);
    for (const binding of parent.children.values()) {
      const latest = this.children.watches.get(binding.link.threadId)?.latest;
      if (binding.records.size)
        this.forward(
          parent,
          binding,
          {
            revision: this.revision(),
            params: {
              detail: {
                items: [...binding.records.values()].slice(-50).reverse(),
                childState: binding.state
              }
            }
          },
          send
        );
      else if (latest) this.forward(parent, binding, latest, send);
      if (latest || !this.children.watches.get(binding.link.threadId)?.busy) {
        const watch = this.children.watches.get(binding.link.threadId);
        watch.initial = true;
        this.children.invalidate(binding.link.threadId, 0);
      }
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      off();
      parent.listeners.delete(send);
      if (!parent.listeners.size) {
        for (const binding of parent.children.values()) binding.off();
        parent.children.clear();
        this.bindings.delete(id);
      }
    };
  }
  reconcile(parent) {
    if (!parent.listeners.size) return;
    const links = this.related(parent.id) || [],
      wanted = new Map();
    let limited = false;
    for (const link of links) {
      if (
        !['native', 'bridge'].includes(link.kind) ||
        !/^[a-zA-Z0-9_-]{1,120}$/.test(link.threadId) ||
        link.threadId === parent.id
      )
        continue;
      const key = link.kind + '/' + link.threadId;
      if (wanted.has(key)) continue;
      if (wanted.size >= this.maxPerParent) {
        limited = true;
        break;
      }
      wanted.set(key, link);
    }
    for (const [key, binding] of parent.children)
      if (!wanted.has(key)) {
        binding.off();
        parent.children.delete(key);
      }
    for (const [key, link] of wanted) {
      if (parent.children.has(key)) {
        parent.children.get(key).link = link;
        continue;
      }
      if (
        !this.children.watches.has(link.threadId) &&
        this.children.watches.size >= this.maxChildren
      ) {
        limited = true;
        continue;
      }
      const binding = { link, signatures: new Map(), records: new Map() };
      parent.children.set(key, binding);
      binding.off = this.children.subscribe(link.threadId, (event) =>
        this.forward(parent, binding, event)
      );
    }
    if (limited && !parent.limited) {
      parent.limited = true;
      for (const send of parent.listeners)
        send({
          method: 'bridge/childStreamLimit',
          revision: this.revision(),
          params: { threadId: parent.id }
        });
    }
    if (!limited) parent.limited = false;
  }
  forward(parent, binding, event, recipient) {
    if (!parent.listeners.size) return;
    const detail = event.params?.detail,
      child = binding.link.threadId,
      service = this.service(),
      visibility = service?.childVisibility || this.visibility;
    let state = detail?.childState || 'stale',
      items = [];
    if (detail) {
      const safe = visibility.snapshot(
        child,
        detail.items || [],
        (item, turnId) => service?.publicItem(child, item, turnId) || item
      );
      items = mergeHistory(safe, visibility.current(child).reverse()).filter(
        (row) => (row.item || row).type !== 'userMessage'
      );
      items = items
        .slice()
        .reverse()
        .filter((row) => {
          const item = row.item || row,
            signature = crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex'),
            changed = recipient || binding.signatures.get(item.id) !== signature;
          if (!recipient) {
            binding.signatures.delete(item.id);
            binding.signatures.set(item.id, signature);
            binding.records.delete(item.id);
            binding.records.set(item.id, row);
            while (binding.records.size > 50)
              binding.records.delete(binding.records.keys().next().value);
          }
          return changed;
        })
        .reverse();
      while (binding.signatures.size > 1000) {
        const id = binding.signatures.keys().next().value;
        binding.signatures.delete(id);
        binding.records.delete(id);
      }
    }
    if (!recipient && !items.length && binding.state === state) return;
    if (!recipient) binding.state = state;
    const senders = recipient ? [recipient] : parent.listeners;
    do {
      const chunk = items.splice(0, 25),
        frame = {
          method: 'bridge/childTranscript',
          revision: event.revision ?? this.revision(),
          params: {
            threadId: parent.id,
            childThreadId: child,
            kind: binding.link.kind,
            state,
            items: chunk
          }
        };
      for (const send of senders) send(frame);
    } while (items.length);
  }
  event(event) {
    const id = event.params?.threadId;
    if (event.method === 'bridge/disconnected') {
      this.children.reset();
      return;
    }
    if (event.method === 'bridge/ownerChanged' && id) {
      const child = this.children.watches.get(id);
      if (child) {
        child.initial = true;
        this.children.invalidate(id, 0);
      }
    }
    if (id && this.bindings.has(id)) this.reconcile(this.bindings.get(id));
  }
  invalidate(id, delay) {
    this.parents.invalidate(id, delay);
    this.children.invalidate(id, delay);
  }
  queueChanged(id) {
    this.parents.queueChanged(id);
  }
  reset() {
    this.parents.reset();
    this.children.reset();
  }
  stop() {
    for (const parent of this.bindings.values()) {
      parent.listeners.clear();
      for (const binding of parent.children.values()) binding.off();
    }
    this.bindings.clear();
    this.children.stop();
    this.parents.stop();
  }
}
