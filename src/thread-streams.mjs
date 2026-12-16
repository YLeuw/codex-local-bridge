import fs from 'node:fs/promises';
import { watch as watchFile } from 'node:fs';
import path from 'node:path';
import { checkId } from './validation.mjs';

const MAX_TAIL = 512 * 1024;

// Only public activity markers are inspected. Reasoning, tool arguments and
// raw tool results never leave this reader. The normal history API supplies
// the visible conversation, including its paging and output limits.
export class RolloutActivity {
  constructor() { this.offset = 0; this.partial = ''; this.initialized = false; this.value = {}; }
  async read(file, stat) {
    if (!file?.endsWith('.jsonl') || !stat.isFile()) return this.value;
    const identity=[file,stat.dev,stat.ino,stat.birthtimeMs].join(':');
    const replaced=this.identity!==identity||(stat.size===this.offset&&(this.mtimeMs!==stat.mtimeMs||this.ctimeMs!==stat.ctimeMs));
    this.identity=identity;this.mtimeMs=stat.mtimeMs;this.ctimeMs=stat.ctimeMs;
    if (replaced || stat.size < this.offset) { this.offset = 0; this.partial = ''; this.initialized = false; this.value = {}; }
    if (stat.size === this.offset && this.initialized) return this.value;
    const start = Math.max(this.offset, stat.size - MAX_TAIL), skipped = start > this.offset;
    const handle = await fs.open(file, 'r');
    let buffer;
    try { buffer = Buffer.alloc(stat.size - start); await handle.read(buffer, 0, buffer.length, start); }
    finally { await handle.close(); }
    let text = (skipped ? '' : this.partial) + buffer.toString('utf8');
    if (skipped) text = text.slice(text.indexOf('\n') + 1);
    const lines = text.split('\n'); this.partial = lines.pop().slice(-MAX_TAIL);
    this.offset = stat.size; this.initialized = true;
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
  constructor({read, readSaved, readQueue, revision, interval = 35, reconcileMs = 12000, retryOnError=true, watchDirectory=false, includeActivity=true}) {
    this.read = read; this.readSaved = readSaved; this.readQueue = readQueue;
    this.revision = revision;
    this.debounceMs = interval;
    this.retryMs = reconcileMs;
    Object.assign(this,{retryOnError,watchDirectory,includeActivity});
    this.watches = new Map();
  }
  subscribe(id, send) {
    checkId(id);
    let watch = this.watches.get(id);
    if (!watch) {
      if (this.watches.size >= 50) throw new Error('Too many open chat streams.');
      watch = {id, listeners:new Set(), initial:true, activity:new RolloutActivity()};
      this.watches.set(id, watch);
    }
    watch.listeners.add(send);
    if (watch.latest) {
      const {latest}=watch;
      if(this.readQueue){
        // A shared transcript can paint immediately. Queue controls belong
        // to the current owner and need a new read on reconnect.
        const queue={data:[],nextCursor:null,error:'Refreshing queued messages…'};
        send({...latest,params:{...latest.params,detail:{...latest.params.detail,queue}}});
        this.queueChanged(id);
      }else send(latest);
      this.invalidate(id,0);
    }
    else if (!watch.busy) this.tick(watch);
    return () => {
      watch.listeners.delete(send);
      if (!watch.listeners.size) this.dispose(watch);
    };
  }
  invalidate(id, delay = this.debounceMs) {
    const watch = this.watches.get(id);
    if (!watch) return;
    if (watch.busy) { watch.dirty = true; return; }
    if (watch.timer && watch.delay <= delay) return;
    clearTimeout(watch.timer);
    watch.delay = delay;
    watch.timer = setTimeout(() => { watch.timer = null; this.tick(watch); },delay);
    watch.timer.unref();
  }
  queueChanged(id) {
    const w = this.watches.get(id);
    if (!w) return;
    if (!this.readQueue) { this.invalidate(id,0); return; }
    w.queueDirty = true;
    if (w.queueReading) return;
    w.queueReading = true;
    this.pushQueue(w).catch(() => { if (w.listeners.size) this.invalidate(id,0); });
  }
  async pushQueue(w) {
    try {
      while (w.queueDirty && w.listeners.size) {
        w.queueDirty = false;
        const owner=w.owner;
        const queue = await this.readQueue(w.id);
        if (owner!==w.owner || w.queueDirty || !w.listeners.size) continue;
        const revision = this.revision();
        w.queueUpdate = {queue,revision};
        if (w.latest) Object.assign(w.latest.params.detail,{queue,queueRevision:revision});
        for (const send of w.listeners) send({method:'bridge/queueSnapshot',revision,params:{threadId:w.id,queue}});
      }
    } finally { w.queueReading = false; }
  }
  reset(id) {
    for (const w of this.watches.values()) {
      if(id!==undefined && w.id!==id)continue;
      w.owner=Symbol();
      w.latest=null;
      w.queueUpdate=null;
      w.queueDirty=false;
      w.initial = true;
      this.invalidate(w.id,0);
    }
  }
  observe(w, file) {
    if (file === w.file && w.watcher) return;
    w.watcher?.close(); w.watcher = null; w.file = file;
    if (!file) return;
    const lost = () => {
      w.watcher?.close(); w.watcher = null;
      if(this.retryOnError)this.invalidate(w.id,this.retryMs);
      else for(const send of w.listeners)send({method:'bridge/streamError',params:{threadId:w.id}});
    };
    w.watcher = watchFile(this.watchDirectory?path.dirname(file):file, {persistent:false}, (event,name) => {
      if(this.watchDirectory){if(name==null||String(name)===path.basename(file))this.invalidate(w.id);return;}
      if (event === 'rename') lost();
      else this.invalidate(w.id);
    });
    w.watcher.on('error',lost);
    // Catch writes between the first history read and watcher registration.
    w.dirty = true;
  }
  async tick(w) {
    if (!w.listeners.size || w.busy) return;
    w.busy = true;
    const owner=w.owner;
    let retry = false;
    try {
      const revision = this.revision();
      const connect = w.initial;
      w.initial = false;
      const previous = w.latest?.params.detail;
      const detail = !connect && this.readSaved && !previous?.controlled && previous?.historyView === 'saved'
        ? await this.readSaved(previous) : await this.read(w.id,{connect});
      if (!w.listeners.size || owner!==w.owner) return;
      const file = detail.controlled&&!detail.nativeIdentityRefresh ? null : detail.thread?.path;
      try {
        this.observe(w,file);
        if (this.includeActivity&&file&&!detail.controlled) detail.observed = {...await w.activity.read(file, await fs.stat(file))};
        if (!detail.controlled && !w.watcher) retry = true;
      } catch { retry = true; }
      if(owner!==w.owner || !w.listeners.size)return;
      if(retry&&!this.retryOnError)detail.childState='stale';
      if (w.queueUpdate?.revision > revision) {
        detail.queue = w.queueUpdate.queue;
        detail.queueRevision = w.queueUpdate.revision;
      } else detail.queueRevision = revision;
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
    } catch {
      if(owner!==w.owner)return;
      w.initial = true; retry = true;
      for (const send of w.listeners) send({method:'bridge/streamError',params:{threadId:w.id,error:'Chat updates are reconnecting.'}});
    } finally {
      w.busy = false;
      if (w.listeners.size && (w.dirty || (retry&&this.retryOnError))) this.invalidate(w.id,w.dirty ? this.debounceMs : this.retryMs);
      w.dirty = false;
    }
  }
  dispose(w) {
    clearTimeout(w.timer); w.timer=null; w.watcher?.close(); w.watcher=null; w.listeners.clear(); this.watches.delete(w.id);
  }
  stop() { for (const w of this.watches.values()) this.dispose(w); }
}
