import fs from 'node:fs/promises';
import {openRollout} from './rollout-file.mjs';
import { watch as watchFile } from 'node:fs';
import path from 'node:path';
import { checkId } from './validation.mjs';
import { LiveMetrics } from './live-metrics.mjs';

const MAX_TAIL = 512 * 1024;

// Only public activity markers are inspected. Reasoning, tool arguments and
// raw tool results never leave this reader. The normal history API supplies
// the visible conversation, including its paging and output limits.
export class RolloutActivity {
  constructor() { this.offset = 0; this.partial = Buffer.alloc(0); this.value = {}; }
  async read(file, stat) {
    if (!file?.endsWith('.jsonl') || !stat.isFile()) return this.value;
    const {handle,stat:current,reset,checkpoint} = await openRollout(file,this.checkpoint);
    stat = current;
    const offset = reset ? 0 : this.offset;
    const start = Math.max(offset, stat.size - MAX_TAIL);
    let buffer;
    try {
      if (!reset && stat.size === offset) return this.value;
      buffer = Buffer.alloc(stat.size - start);
      if (buffer.length && (await handle.read(buffer,0,buffer.length,start)).bytesRead !== buffer.length)
        throw Error('Saved transcript changed during read.');
    } finally { await handle.close(); }
    if (reset || start > offset) {
      this.value = {};
      this.partial = Buffer.alloc(0);
      this.skipping = start > offset;
    }
    if (this.skipping) {
      const newline = buffer.indexOf(10);
      this.skipping = newline < 0;
      buffer = this.skipping ? Buffer.alloc(0) : buffer.subarray(newline + 1);
    }
    // Decode complete lines only. A notification can split a UTF-8 code point.
    const bytes = Buffer.concat([this.partial,buffer]);
    const end = bytes.lastIndexOf(10) + 1;
    const lines = bytes.toString('utf8',0,end).split('\n');
    this.skipping ||= bytes.length - end > MAX_TAIL;
    this.partial = this.skipping ? Buffer.alloc(0) : Buffer.from(bytes.subarray(end));
    this.checkpoint = checkpoint;
    this.offset = stat.size;
    for (const line of lines) {
      let record; try { record = JSON.parse(line); } catch { continue; }
      const p = record.payload || {};
      if (record.type === 'event_msg') {
        if (p.type === 'task_started') this.value = { ...this.value, activeTurn: { id: p.turn_id, status: 'inProgress' }, activity: 'Working' };
        if (['task_complete', 'turn_aborted', 'task_interrupted'].includes(p.type)) this.value = { ...this.value, activeTurn: null, activity: 'Ready' };
        if (p.type === 'exec_command_begin') this.value.activity = 'Running a command';
        if (p.type === 'exec_command_end') this.value.activity = 'Working';
        if (p.type === 'agent_message' && p.phase !== 'analysis') this.value.activity = 'Responding';
      }
      if (record.type === 'response_item') {
        if (['function_call', 'custom_tool_call'].includes(p.type)) {
          this.value.activity = 'Using tools';
          this.value.activeTurn ||= { id: 'observed', status: 'inProgress' };
        }
        if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) this.value.activity = 'Working';
      }
    }
    this.value.updatedAt = new Date(stat.mtimeMs).toISOString();
    return this.value;
  }
}

// A shared backend already pushes deltas. A separately owned chat needs
// filesystem notifications to learn when its saved transcript changes.
export class ThreadStreams {
  constructor({read, readSaved, readQueue, revision, interval = 35, reconcileMs = 12000, retryOnError=true, includeActivity=true, clock, watch=watchFile}) {
    this.watch = watch;
    this.read = read; this.readSaved = readSaved; this.readQueue = readQueue;
    this.revision = revision;
    this.debounceMs = interval;
    this.retryMs = reconcileMs;
    Object.assign(this,{retryOnError,includeActivity});
    this.watches = new Map();
    this.metrics = new LiveMetrics(this.watches,clock);
  }
  subscribe(id, send) {
    checkId(id);
    let watch = this.watches.get(id);
    if (!watch) {
      if (this.watches.size >= 50) throw new Error('Too many open chat streams.');
      watch = {id, listeners:new Set(), initial:true, activity:new RolloutActivity()};
      this.watches.set(id, watch);
      this.metrics.start(watch);
    }
    watch.listeners.add(send);
    if (watch.latest) { send(watch.latest); this.invalidate(id,0); }
    else if (!watch.busy) this.tick(watch);
    return () => {
      watch.listeners.delete(send);
      if (!watch.listeners.size) this.dispose(watch);
    };
  }
  invalidate(id, delay = this.debounceMs) {
    const watch = this.watches.get(id);
    if (!watch) return;
    if (watch.busy) { if(watch.dirty)this.metrics.coalesced++; watch.dirty = true; return; }
    if (watch.timer && watch.delay <= delay) { this.metrics.coalesced++; return; }
    clearTimeout(watch.timer);
    watch.delay = delay;
    watch.timer = setTimeout(() => { watch.timer = null; this.tick(watch); },delay);
    watch.timer.unref();
  }
  queueChanged(id) {
    const w = this.watches.get(id);
    if (!w) return;
    if (!this.readQueue) { this.invalidate(id,0); return; }
    if(w.queueDirty)this.metrics.coalesced++;
    w.queueDirty = true;
    if (w.queueReading) return;
    w.queueReading = true;
    this.pushQueue(w).catch(() => { if (w.listeners.size) this.invalidate(id,0); });
  }
  async pushQueue(w) {
    try {
      while (w.queueDirty && w.listeners.size) {
        w.queueDirty = false;
        const queue = await this.readQueue(w.id);
        if (w.queueDirty || !w.listeners.size) continue;
        const revision = this.revision();
        w.queueUpdate = {queue,revision};
        this.metrics.queue(w,queue);
        if (w.latest) Object.assign(w.latest.params.detail,{queue,queueRevision:revision});
        for (const send of w.listeners) send({method:'bridge/queueSnapshot',revision,params:{threadId:w.id,queue}});
      }
    } finally { w.queueReading = false; }
  }
  reset() {
    for (const w of this.watches.values()) {
      w.initial = true;
      this.metrics.start(w);
      this.invalidate(w.id,0);
    }
  }
  releaseWatch(w, key) {
    const handle = w[key];
    w[key] = null;
    handle?.close();
  }
  stale(w) {
    for (const send of w.listeners) send({method:'bridge/streamError',params:{
      threadId:w.id,error:'Chat updates are reconnecting.'
    }});
  }
  retryBinding(w) {
    if (!this.retryOnError || w.bindRetry || !w.listeners.size || !w.file) return;
    // Permission loss should retry the handle, not poll the transcript.
    w.bindRetry = setTimeout(() => {
      w.bindRetry = null;
      if (!w.listeners.size || !w.file) return;
      try {
        this.observe(w,w.file);
        this.invalidate(w.id,0);
      } catch {
        this.retryBinding(w);
      }
    },this.retryMs);
    w.bindRetry.unref();
  }
  observe(w, file) {
    if (file !== w.file) {
      clearTimeout(w.bindRetry);
      w.bindRetry = null;
      this.releaseWatch(w,'watcher');
      this.releaseWatch(w,'parentWatcher');
      w.file = file;
    }
    if (!file) return;
    const directory = path.dirname(file);
    const bind = (key,target,changed) => {
      if (w[key]) return;
      const handle = this.watch(target,{persistent:false},(event,name) => {
        if (w[key] === handle) changed(event,name);
      });
      w[key] = handle;
      const lost = () => {
        if (w[key] !== handle) return;
        this.releaseWatch(w,key);
        this.stale(w);
        this.retryBinding(w);
      };
      handle.on('error',lost);
      handle.on('close',lost);
      // Reconcile the gap between the first snapshot and watch registration.
      if (w.busy) w.dirty = true;
    };
    // Keep this binding while the inner directory is missing. A notification
    // from a retired handle must never close its replacement.
    bind('parentWatcher',path.dirname(directory),(event,name) => {
      if (event !== 'rename' || (name != null && String(name) !== path.basename(directory))) return;
      this.releaseWatch(w,'watcher');
      this.invalidate(w.id);
    });
    bind('watcher',directory,(_event,name) => {
      if (name == null || String(name) === path.basename(file)) this.invalidate(w.id);
    });
    clearTimeout(w.bindRetry);
    w.bindRetry = null;
  }
  async tick(w) {
    if (!w.listeners.size || w.busy) return;
    w.busy = true;
    let retry = false;
    try {
      const revision = this.revision();
      const connect = w.initial;
      w.initial = false;
      const previous = w.latest?.params.detail;
      const detail = !connect && this.readSaved && !previous?.controlled && previous?.historyView === 'saved'
        ? await this.readSaved(previous) : await this.read(w.id,{connect});
      if (!w.listeners.size) return;
      const file = detail.controlled&&!detail.nativeIdentityRefresh ? null : detail.thread?.path;
      try {
        this.observe(w,file);
        if (this.includeActivity&&file&&!detail.controlled) detail.observed = {...await w.activity.read(file, await fs.stat(file))};
        if (!detail.controlled && !w.watcher) retry = true;
      } catch {
        retry = true;
        if (file && (!w.watcher || !w.parentWatcher)) this.retryBinding(w);
      }
      if(retry&&!this.retryOnError)detail.childState='stale';
      if (w.queueUpdate?.revision > revision) {
        detail.queue = w.queueUpdate.queue;
        detail.queueRevision = w.queueUpdate.revision;
      } else detail.queueRevision = revision;
      this.metrics.queue(w,detail.queue);
      this.metrics.ready(w);
      const event = {method:'bridge/threadSnapshot', revision:detail.revision ?? revision, params:{threadId:w.id,detail}};
      // Retain a complete current head for new subscribers. Existing viewers
      // receive all changes since their last read, even across a large flush.
      if(detail.partialItems && previous){
        const rows=new Map(previous.items.map(r=>[(r.item||r).id,r]));
        for(const row of detail.items)rows.set((row.item||row).id,row);
        const ordered=[...rows.values()].sort((a,b)=>Number((b.item||b).id.replace('saved-row-',''))-Number((a.item||a).id.replace('saved-row-','')));
        const head=ordered.slice(0,50),latestUser=ordered.find(r=>(r.item||r).type==='userMessage');
        if(latestUser && !head.includes(latestUser))head.push(latestUser);
        w.latest={...event,params:{...event.params,detail:{...detail,items:head,partialItems:false}}};
      }else w.latest = event;
      for (const send of w.listeners) send(event);
      if (retry && file && this.retryOnError) this.stale(w);
    } catch {
      // A failed passive read does not grant permission to reconnect a writer.
      w.initial = !w.latest; retry = true;
      this.metrics.start(w);
      this.metrics.queue(w,null);
      this.stale(w);
    } finally {
      w.busy = false;
      if (w.listeners.size && (w.dirty || (retry && this.retryOnError && !w.bindRetry))) this.invalidate(w.id,w.dirty ? this.debounceMs : this.retryMs);
      w.dirty = false;
    }
  }
  dispose(w) {
    clearTimeout(w.timer); w.timer=null;
    clearTimeout(w.bindRetry); w.bindRetry=null;
    this.releaseWatch(w,'watcher');
    this.releaseWatch(w,'parentWatcher');
    w.listeners.clear(); this.watches.delete(w.id);
  }
  stop() { for (const w of this.watches.values()) this.dispose(w); }
}
