import {nativeReview} from './native-review.js';

const visibleTypes = new Set(['userMessage','agentMessage','plan','commandExecution','mcpToolCall','fileChange','dynamicToolCall','imageView','savedToolCall','collabAgentToolCall']);
const nativeTools=new Set(['commandExecution','mcpToolCall','fileChange','dynamicToolCall','imageView']);
const bounded = text => text.length > 18000 ? text.slice(0,9000) + '\n[…display shortened…]\n' + text.slice(-9000) : text;

export function historyAddedVisibleItems(entries,before,rendered){
  return entries.some(entry=>{const id=(entry.item||entry).id;return !before.has(id)&&rendered.has(id);});
}

// Reconcile snapshots without overwriting newer streamed text. A server restart
// starts a new revision space; reconnecting then fills any missed events from
// current history instead of replaying actions.
export class LiveState {
  constructor(items = new Map()) { this.items = items; this.reset(); }
  reset() { this.revisions = new Map(); this.recoveredTurns=new Set(); this.aliases = new Map([...this.items.values()].filter(item=>item.bridgeLegacyId).map(item=>[item.bridgeLegacyId,item.id])); this.streamId = null; this.revision = 0; this.turnRevision = 0; }
  envelope(value) {
    if (value.streamId && value.streamId !== this.streamId) {
      this.reset(); this.streamId = value.streamId;
    }
    this.revision = Math.max(this.revision, value.revision || 0);
  }
  snapshot(entries, revision = 0) {
    const recovered=new Set(entries.map(entry=>(entry.item||entry).bridgeRecoveredTurn).filter(Boolean));
    const newer=new Set([...this.items].filter(([id,item])=>nativeTools.has(item.type)&&(this.revisions.get(id)||0)>revision).map(([,item])=>item.bridgeTurnId));
    const recoveredNewer=new Set([...this.items].filter(([id,item])=>item.bridgeRecoveredTurn&&(this.revisions.get(id)||0)>revision).map(([,item])=>item.bridgeRecoveredTurn));
    for(const turn of recovered)if(!newer.has(turn))this.recoveredTurns.add(turn);
    for(const [id,item]of this.items)if(nativeTools.has(item.type)&&recovered.has(item.bridgeTurnId)&&!newer.has(item.bridgeTurnId)){
      this.items.delete(id);this.revisions.delete(id);
    }
    // A newer backend may provide complete native tools itself. Prefer them to
    // recovered cards when they appear in an authoritative history snapshot.
    const nativeTurns=new Set(entries.map(entry=>entry.item||entry).filter(item=>nativeTools.has(item.type)&&!recovered.has(item.bridgeTurnId)).map(item=>item.bridgeTurnId).filter(Boolean));
    for(const turn of nativeTurns)if(!recoveredNewer.has(turn))this.recoveredTurns.delete(turn);
    for(const [id,item]of this.items)if(item.bridgeRecoveredTurn&&nativeTurns.has(item.bridgeRecoveredTurn)&&(this.revisions.get(id)||0)<=revision){this.items.delete(id);this.revisions.delete(id);}
    for (const entry of entries) {
      let item = entry.item || entry;
      if(entry.turnId&&!item.bridgeTurnId)item={...item,bridgeTurnId:entry.turnId};
      if(this.aliases.has(item.id))item={...item,id:this.aliases.get(item.id)};
      if(item.bridgeLegacyId&&(this.revisions.get(item.bridgeLegacyId)||0)<=revision)this.aliases.set(item.bridgeLegacyId,item.id);
      if(item.bridgeRecoveredTurn&&newer.has(item.bridgeRecoveredTurn))continue;
      if(nativeTools.has(item.type)&&recoveredNewer.has(item.bridgeTurnId))continue;
      if(item.bridgeLegacyId&&item.bridgeLegacyId!==item.id&&(this.revisions.get(item.bridgeLegacyId)||0)<=revision)this.items.delete(item.bridgeLegacyId);
      if(item.hidden){this.items.delete(item.id);continue;}
      if (!item.id || !visibleTypes.has(item.type) || (this.revisions.get(item.id) || 0) > revision) continue;
      this.items.set(item.id, item); this.revisions.set(item.id, revision);
    }
    // Insert restored cards between their existing message anchors. Appending
    // them at the end of an already-open conversation would scramble history.
    const ordered=entries.map(entry=>entry.item||entry);
    for(let n=0;n<ordered.length;n++){
      const item=ordered[n];if(!item.bridgeRecoveredTurn||newer.has(item.bridgeRecoveredTurn)||this.items.get(item.id)!==item)continue;
      const current=[...this.items];const index=current.findIndex(([id])=>id===item.id);current.splice(index,1);
      let before=-1,after=-1;
      for(let p=n-1;p>=0;p--){after=current.findIndex(([id])=>id===ordered[p].id);if(after>=0)break;}
      if(after<0)for(let p=n+1;p<ordered.length;p++){before=current.findIndex(([id])=>id===ordered[p].id);if(before>=0)break;}
      current.splice(after>=0?after+1:before>=0?before:current.length,0,[item.id,item]);
      this.items.clear();for(const [id,value]of current)this.items.set(id,value);
    }
  }
  prepend(entries,revision){
    const previous=[...this.items.keys()];this.snapshot(entries,revision);
    const keys=[...entries.map(entry=>(entry.item||entry).id),...previous,...this.items.keys()];
    const rows=new Map();for(let key of keys){key=this.aliases.get(key)||key;if(this.items.has(key))rows.set(key,this.items.get(key));}
    this.items.clear();for(const [key,item]of rows)this.items.set(key,item);
  }
  orderSaved(){
    const identities=new Map([...this.items.values()].filter(item=>item.type==='userMessage'&&item.clientId&&item.bridgeIdentity).map(item=>[item.clientId,item.id]));
    for(const item of this.items.values())if(item.type==='userMessage'&&item.clientId&&item.id.startsWith('saved-row-')&&identities.has(item.clientId))identities.set(item.clientId,item.id);
    for(const [id,item]of this.items)if(item.type==='userMessage'&&identities.has(item.clientId)&&identities.get(item.clientId)!==id)this.items.delete(id);
    const nativeUsers=new Set([...this.items.values()].filter(i=>i.type==='userMessage' && i.clientId && !i.id.startsWith('bridge-user-')).map(i=>i.clientId));
    for(const [id,item]of this.items)if(id.startsWith('bridge-user-') && nativeUsers.has(item.clientId))this.items.delete(id);
    if(!this.items.size || [...this.items.keys()].some(id=>!/^saved-row-\d+$/.test(id)))return;
    const entries=[...this.items.entries()].sort((a,b)=>Number(a[0].slice(10))-Number(b[0].slice(10)));
    this.items.clear();for(const [id,item] of entries)this.items.set(id,item);
  }
  event(message) {
    this.envelope(message);
    const p = {...message.params}, revision = message.revision || this.revision;
    if(p.itemId&&this.aliases.has(p.itemId))p.itemId=this.aliases.get(p.itemId);
    if(p.item&&this.aliases.has(p.item.id))p.item={...p.item,id:this.aliases.get(p.item.id)};
    if(this.recoveredTurns.has(p.turnId)&&(nativeTools.has(p.item?.type)||message.method==='item/commandExecution/outputDelta'))return false;
    if (this.revisions.has(p.itemId || p.item?.id) && this.revisions.get(p.itemId || p.item?.id) >= revision) return false;
    let item;
    if (['item/started','item/completed'].includes(message.method) && visibleTypes.has(p.item?.type)) item = p.item;
    if (message.method === 'item/agentMessage/delta' || message.method === 'item/plan/delta') {
      const type = message.method === 'item/plan/delta' ? 'plan' : 'agentMessage';
      const current = this.items.get(p.itemId) || { id:p.itemId, type, text:'' };
      item = { ...current, text:bounded((current.text || '') + (p.delta || '')) };
    }
    if (message.method === 'item/commandExecution/outputDelta') {
      const current = this.items.get(p.itemId) || { id:p.itemId, type:'commandExecution', status:'inProgress' };
      item = { ...current, aggregatedOutput:bounded((current.aggregatedOutput || '') + (p.delta || '')) };
    }
    if (!item?.id) return false;
    if(p.turnId&&(nativeTools.has(item.type)||['userMessage','agentMessage','plan'].includes(item.type)))item={...item,bridgeTurnId:p.turnId};
    this.items.set(item.id,item); this.revisions.set(item.id,revision); return true;
  }
}

// Retain the numeric slots of running rows while refreshing their contents.
export function stableThreadOrder(previous,incoming){
  const rows=new Map(incoming.map(row=>[row.id,row])),result=new Array(rows.size),fixed=new Set();
  previous.forEach((old,index)=>{const row=rows.get(old.id);if(row&&old.status?.type==='active'&&row.status?.type==='active'&&index<result.length){result[index]=row;fixed.add(row.id);}});
  const rest=[...rows.values()].filter(row=>!fixed.has(row.id));let n=0;
  for(let i=0;i<result.length;i++)if(!result[i])result[i]=rest[n++];
  return result;
}

// Pages are newest first. Retain the unused portion for the next click. User
// items include native steer/queued instructions at their actual history slot.
export function promptSegment(entries){
  let end=entries.length;
  for(let n=0;n<entries.length;n++){const item=entries[n].item||entries[n];if(item.type==='userMessage'){end=n+1;break;}}
  return {items:entries.slice(0,end),remaining:entries.slice(end),boundary:end>0&&(entries[end-1].item||entries[end-1]).type==='userMessage'};
}

// Activity and transport freshness are separate. A disconnected view retains
// its last observed activity; it must not invent a completion or an extra state.
export function threadStatusLabel(thread){
  const status=thread.thread?.status||thread.status, flags=status?.activeFlags||[];
  const latest=thread.turns?.[0];
  if(latest ? nativeReview([latest], thread.reviewRequired) : thread.reviewRequired === true)return 'Review';
  const pending=(thread.approvals||[]).filter(request=>!['queued','sending','resolved'].includes(request.status));
  if(thread.questionPending||flags.includes('waitingOnUserInput')||pending.some(request=>request.method==='item/tool/requestUserInput'))return 'Question';
  if(thread.approvalPending||flags.includes('waitingOnApproval')||pending.length)return 'Review';
  if((thread.goal?.status||thread.goalStatus)==='active')return 'Goal running';
  if(thread.activeTurn||thread.observed?.activeTurn||status?.type==='active')return 'Running';
  return 'Stopped';
}
