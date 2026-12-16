import fs from 'node:fs/promises';
import {watch,readdirSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {isDeepStrictEqual} from 'node:util';

// Codex marks queued work as interrupted when Stop pauses a response. That is
// paused work, not permission to retry it through another sending path.
const nativeSendFailure=row=>typeof row?.pausedReason==='string'&&!!row.pausedReason.trim()&&!/\binterrupted\b/i.test(row.pausedReason);

// Codex's composer queue is distinct from app-server's external input queue.
// Mirror public submissions without writing native storage. Confirmed failures
// can be handed to the app-server queue by NativeQueueFallback.
export class EditorQueue extends EventEmitter {
  #origins = new WeakMap();
  // The initial file contents predate our account observation. Only a new
  // waiting row in a known profile can establish an automatic recovery owner.
  rememberInsertions(file, data) {
    const previous = this.raw.get(file);
    if (!previous || this.errors.has(file) || !this.captureOwner) return;
    for (const [id, rows] of Object.entries(data)) {
      if (!Array.isArray(rows) || !/^[\w-]{1,120}$/.test(id)) continue;
      const before = Array.isArray(previous[id]) ? previous[id] : [];
      const known = new Map(before.map(row => [row.id, row]));
      if (known.size !== before.length || new Set(rows.map(row=>row.id)).size !== rows.length) continue;
      for (const row of rows) {
        const old = known.get(row.id);
        if (!old) {
          if (!row.pausedReason) this.#origins.set(row, this.captureOwner(id));
          continue;
        }
        const proof = this.#origins.get(old);
        if (!proof || (row.pausedReason && !nativeSendFailure(row))) continue;
        const {pausedReason:priorReason,...prior}=old;
        const {pausedReason:nextReason,...next}=row;
        if (isDeepStrictEqual(prior,next)) this.#origins.set(row,proof);
      }
    }
  }
  async failedOwner(id,row) {
    const scope = await this.scope(id);
    if (!scope || !this.raw.get(scope.file)?.[id]?.includes(row)) return null;
    return this.#origins.get(row) ?? null;
  }
  stillFailed(id,row,reviewedRevision) {
    if(this.closed || this.errors.size) return false;
    const profiles=[...this.raw].filter(([,data])=>Array.isArray(data[id])&&data[id].length);
    if(profiles.length!==1)return false;
    const [file,data]=profiles[0];
    const current=data[id].filter(item=>item.id===row.id);
    if(current.length!==1 || !nativeSendFailure(current[0]) || !isDeepStrictEqual(row,current[0]))return false;
    if(reviewedRevision)return this.revisions.get(file)?.get(id)===reviewedRevision;
    return this.#origins.has(row) && this.#origins.get(current[0])===this.#origins.get(row);
  }
  constructor(files=[]){
    super();this.files=new Map();this.raw=new Map();this.watchers=new Map();this.revisions=new Map();this.pending=new Map();this.errors=new Map();this.closed=false;
    this.ready=Promise.allSettled(files.map(file=>this.add(file)));
  }
  async add(file){
    file=path.resolve(file);if(this.closed)return;
    this.watchFile(file);await this.load(file);
  }
  watchFile(file){
    if(this.closed)return;
    let directory=path.dirname(file);
    while(!existsSync(directory)&&path.dirname(directory)!==directory)directory=path.dirname(directory);
    if(this.watchers.get(file)?.directory===directory)return;
    this.watchers.get(file)?.watcher.close();this.watchers.delete(file);
    try{
      const segment=path.relative(directory,file).split(path.sep)[0];
      const watcher=watch(directory,{persistent:false},(_event,name)=>{
        if(name!==null&&String(name)!==segment&&String(name)!==path.basename(directory))return;
        // Follow newly created profile directories without periodic checks.
        this.watchFile(file);this.load(file).catch(()=>{});
      });
      watcher.on('error',()=>{watcher.close();if(this.watchers.get(file)?.watcher===watcher)this.watchers.delete(file);});
      this.watchers.set(file,{directory,watcher});
      // Creation can advance between existsSync and watch(). Recheck after
      // subscribing so the next segment is either already visible or watched.
      this.watchFile(file);
    }catch{}
  }
  async load(file){
    const previous=this.pending.get(file) || Promise.resolve();
    const task=previous.catch(()=>{}).then(async()=>{
      let data;
      try{data=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;data={};}
      if(!data || typeof data!=='object' || Array.isArray(data))throw Error('Unsupported native composer queue format');
      const before=this.revisions.get(file) || new Map(),next=new Map(),revisions=new Map();
      for(const [threadId,rows]of Object.entries(data)){
        if(!/^[\w-]{1,120}$/.test(threadId) || !Array.isArray(rows))continue;
        if(rows.some(q=>!q || typeof q.id!=='string' || typeof q.text!=='string'))throw Error('Unsupported native composer queue item format');
        if(rows.length)revisions.set(threadId,createHash('sha256').update(JSON.stringify(rows)).digest('hex'));
        const items=rows.filter(q=>typeof q.id==='string' && typeof q.text==='string').map(q=>({
          id:'editor-'+q.id,clientUserMessageId:q.id,source:'editor',createdAt:q.createdAt,
          input:[...(q.text?[{type:'text',text:q.text}]:[]),...(q.context?.imageAttachments || []).filter(i=>typeof i.src==='string' && /^data:image\//.test(i.src)).map(i=>({type:'image',url:i.src}))]
        }));
        if(items.length)next.set(threadId,items);
      }
      this.rememberInsertions(file,data);
      this.files.set(file,next);
      this.raw.set(file,data);
      this.revisions.set(file,revisions);
      this.errors.delete(file);
      if(!this.closed)for(const id of new Set([...before.keys(),...revisions.keys()]))if(before.get(id)!==revisions.get(id))this.emit('changed',id);
    });this.pending.set(file,task);
    try{await task;}catch(error){this.errors.set(file,error.message);throw error;}finally{if(this.pending.get(file)===task)this.pending.delete(file);}
  }
  async read(id){await this.ready;return [...this.files.values()].flatMap(f=>f.get(id) || []);}
  async scope(id){
    await this.ready;
    const matches=[...this.raw].filter(([,data])=>Array.isArray(data[id])&&data[id].length);
    // An unreadable profile could hold another copy of this chat. Keep writes
    // disabled until all watched native stores can be disambiguated again.
    if(matches.length!==1||this.errors.size)return null;
    const [file,data]=matches[0];
    return {file,revision:this.revisions.get(file)?.get(id),ids:data[id].map(row=>row.id)};
  }
  async failed(id){await this.ready;return [...this.raw.values()].flatMap(data=>data[id] || []).filter(nativeSendFailure);}
  async failedThreads(){await this.ready;return [...new Set([...this.raw.values()].flatMap(data=>Object.entries(data).filter(([,rows])=>Array.isArray(rows)&&rows.some(nativeSendFailure)).map(([id])=>id)))];}
  close(){this.closed=true;for(const {watcher} of this.watchers.values())watcher.close();this.watchers.clear();}
}

export function defaultEditorQueues(userRoot=process.env.APPDATA?path.join(process.env.APPDATA,'Code/User'):null){
  if(!userRoot)return [];
  const roots=[userRoot],profiles=path.join(userRoot,'profiles');
  try{for(const entry of readdirSync(profiles,{withFileTypes:true}))if(entry.isDirectory())roots.push(path.join(profiles,entry.name));}catch{}
  return roots.map(root=>path.join(root,'globalStorage/openai.chatgpt/queued-follow-ups.json'));
}
