import { bounded, publicPhase, visibleChildItem } from './public-child-item.mjs';
export { visibleChildItem };

const publicItem = (item) => item && publicPhase(item.channel) && publicPhase(item.phase);
const deltaTypes = {
  'item/agentMessage/delta': 'agentMessage',
  'item/plan/delta': 'plan',
  'item/commandExecution/outputDelta': 'commandExecution'
};

// Keep rejected identities as tombstones. A phase-less delta is public only
// after this child accepted the typed item or a passive public history record.
export class ChildOutputVisibility {
  constructor({ maxChildren = 100, maxItems = 4096 } = {}) {
    this.children = new Map();
    this.events = new WeakMap();
    this.maxChildren = maxChildren;
    this.maxItems = maxItems;
  }
  forget(child) {
    this.children.delete(child);
    this.events = new WeakMap();
  }
  clear() {
    this.children.clear();
    this.events = new WeakMap();
  }
  state(child, create = false) {
    if (typeof child !== 'string' || !child) return null;
    let state = this.children.get(child);
    if (!state && create && this.children.size < this.maxChildren) {
      state = new Map();
      this.children.set(child, state);
    }
    return state;
  }
  reject(child, id) {
    if (typeof id !== 'string') return;
    const state = this.state(child, true);
    if (state?.has(id)) {
      const record = state.get(id);
      record.rejected = true;
      delete record.item;
    } else if (state && state.size < this.maxItems) state.set(id, { rejected: true });
  }
  record(child, id) {
    return this.state(child)?.get(id);
  }
  accepts(child, id, turnId, type) {
    const record = this.record(child, id);
    return Boolean(
      record &&
      !record.rejected &&
      (!type || record.type === type) &&
      (!turnId || !record.turnId || record.turnId === turnId)
    );
  }
  admit(child, item, turnId, project) {
    const rawId = item?.id;
    if (typeof rawId !== 'string') return null;
    if (!publicItem(item)) {
      this.reject(child, rawId);
      return null;
    }
    if (this.record(child, rawId)?.rejected) return null;
    const safe = visibleChildItem(item, project);
    if (!safe) {
      this.reject(child, rawId);
      return null;
    }
    const aliases = [
      ...new Set(
        [rawId, safe.id, item.bridgeLegacyId, safe.bridgeLegacyId].filter(
          (id) => typeof id === 'string'
        )
      )
    ];
    if (aliases.some((id) => this.record(child, id)?.rejected)) {
      for (const id of aliases) this.reject(child, id);
      return null;
    }
    const state = this.state(child, true),
      existing = aliases.map((id) => state?.get(id)).find(Boolean);
    if (
      existing &&
      (existing.type !== safe.type || (existing.turnId && turnId && existing.turnId !== turnId))
    ) {
      for (const id of aliases) this.reject(child, id);
      return null;
    }
    const record = existing || { completed: false, streamed: false };
    Object.assign(record, {
      type: safe.type,
      id: safe.id,
      turnId: turnId || record.turnId,
      item: record.streamed ? { ...record.item, id: safe.id } : safe
    });
    if (!state) return safe;
    for (const id of aliases) if (!state.has(id) && state.size >= this.maxItems) return safe;
    for (const id of aliases) state.set(id, record);
    return safe;
  }
  current(child) {
    return [...new Set(this.state(child)?.values() || [])]
      .filter((record) => !record.rejected && record.item && record.streamed)
      .map((record) => ({ turnId: record.turnId, item: record.item }));
  }
  snapshot(child, entries, project) {
    const result = [];
    for (const entry of entries.slice().reverse()) {
      const item = entry.item || entry,
        turnId = entry.turnId || item.bridgeTurnId;
      if (item.type === 'userMessage') {
        result.push({
          turnId,
          promptBoundary: true,
          item: { id: item.id, type: 'userMessage', content: [] }
        });
        continue;
      }
      const safe = this.admit(child, item, turnId, (value) =>
        project ? project(value, turnId) : value
      );
      if (safe) result.push({ turnId, item: safe });
    }
    return result.reverse();
  }
  event(event, project) {
    if (!event || typeof event !== 'object') return null;
    if (this.events.has(event)) return this.events.get(event);
    const output = this.projectEvent(event, project);
    this.events.set(event, output);
    return output;
  }
  projectEvent(event, project) {
    const p = event.params || {},
      child = p.threadId || p.thread?.id,
      id = p.itemId || p.item?.id;
    let params;
    if (!publicPhase(p.channel) || !publicPhase(p.phase)) {
      this.reject(child, id);
      return null;
    }
    if (['item/started', 'item/completed'].includes(event.method)) {
      if (!publicItem(p.item)) {
        this.reject(child, id);
        return null;
      }
      if (event.method === 'item/completed' && !this.accepts(child, id, p.turnId, p.item?.type))
        return null;
      const item = this.admit(child, p.item, p.turnId, project);
      if (!item) return null;
      const record = this.record(child, id);
      if (record) {
        record.item = item;
        record.streamed = true;
        if (event.method === 'item/completed') record.completed = true;
      }
      params = { item, turnId: p.turnId };
    } else if (Object.hasOwn(deltaTypes, event.method)) {
      if (
        !this.accepts(child, id, p.turnId, deltaTypes[event.method]) ||
        typeof p.delta !== 'string' ||
        this.record(child, id).completed
      )
        return null;
      const record = this.record(child, id),
        field = record.type === 'commandExecution' ? 'aggregatedOutput' : 'text';
      record.item = { ...record.item, [field]: bounded((record.item?.[field] || '') + p.delta) };
      record.streamed = true;
      params = { itemId: record.id, turnId: p.turnId, delta: bounded(p.delta) };
    } else if (['turn/started', 'turn/completed'].includes(event.method))
      params = { turn: { id: p.turn?.id || p.turnId, status: p.turn?.status } };
    else return null;
    return { method: event.method, params };
  }
}

// Unknown delta identities fail closed even when the caller has no registry.
export function visibleChildEvent(event, project, visibility = new ChildOutputVisibility()) {
  return visibility.event(event, project);
}
export function nativeAgentLinks(item) {
  if (
    item?.type !== 'collabAgentToolCall' ||
    typeof item.id !== 'string' ||
    !Array.isArray(item.receiverThreadIds)
  )
    return [];
  return [...new Set(item.receiverThreadIds)]
    .filter((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(id))
    .slice(0, 12);
}
