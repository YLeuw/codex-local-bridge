const {supportsQueueTarget}=require('./native-admission.cjs');
const pausedReason='Interrupted before the steer was accepted.';
const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,120}$/.test(value)&&!['__proto__','constructor','prototype'].includes(value);
const failure=(message,code='native_queue_unsupported')=>Object.assign(new Error(message),{code});

// Connect an existing native coordinator to its own app-server queue. Never
// copy a server submission into local storage or acquire another app's writer.
// Admission and attachment are supplied by the validated native host binding.
class NativeServerQueue {
  constructor({manager,assertAdmission,changed=()=>{}}){
    if(typeof assertAdmission!=='function'||!['sendRequest','addNotificationCallback','hasLocalHistorySubscription','getConversation','getConversationCwd','isConversationStreaming'].every(name=>typeof manager?.[name]==='function'))throw failure('The native server queue interface is unavailable.');
    Object.assign(this,{manager,assertAdmission,changed});this.threads=new Set();this.states=new Map();this.pending=new Map();this.dirty=new Set();this.listeners=new Set();this.paused=new Set();this.closed=false;
    this.disposers=[];this.turnVersions=new Map();this.turnStateRead=new Set();
    try{
      for(const method of ['thread/queue/changed','turn/started','turn/completed']){
        const dispose=manager.addNotificationCallback(method,({params:p})=>{
          if(!this.enabled(p.threadId))return;
          if(method==='thread/queue/changed'){this.load(p.threadId).catch(()=>{});return;}
          this.turnVersions.set(p.threadId,(this.turnVersions.get(p.threadId)||0)+1);
          if(method==='turn/started'||p.turn?.status==='completed')this.paused.delete(p.threadId);else this.paused.add(p.threadId);
          this.publish(p.threadId);
        });
        if(typeof dispose!=='function')throw failure('Native queue notification disposal is unavailable.');
        this.disposers.push(dispose);
      }
    }catch(error){this.dispose();throw error;}
  }
  eligible(id){
    return !this.closed && this.manager.hasLocalHistorySubscription(id) &&
      supportsQueueTarget(this.manager.getConversation(id),id);
  }
  enabled(id){return this.threads.has(id)&&this.eligible(id);}
  isEnabled(id){return this.enabled(id)&&this.states.get(id)?.unsupported!==true;}
  check(id){if(!validId(id)||!this.enabled(id))throw failure('The original native editor no longer owns this chat.','native_queue_unavailable');}
  async observe(id){
    if(!validId(id)||!this.eligible(id))throw failure('The original native editor must own this chat.','native_queue_unavailable');
    if(this.threads.size>=1000&&!this.threads.has(id))throw failure('Too many observed native queues.');
    this.threads.add(id);await this.load(id);return this.isEnabled(id);
  }
  publish(id){if(!this.closed){for(const listener of this.listeners)listener(id);this.changed(id);}}
  subscribe(listener){this.listeners.add(listener);return()=>this.listeners.delete(listener);}
  retain(){return {[Symbol.dispose](){}};}
  canEnqueue(){return false;} // The native composer keeps its existing local admission path.
  enqueue(){throw failure('Use the native composer to prepare this submission.');}
  decode(id,row){
    if(!row||Object.keys(row).some(key=>!['id','clientUserMessageId','input','responsesapiClientMetadata'].includes(key))||!validId(row.id)||!validId(row.clientUserMessageId)||!Array.isArray(row.input)||row.input.length>100)return null;
    let text='';const images=[];
    for(let i=0;i<row.input.length;i++){
      const input=row.input[i];
      if(input?.type==='text'&&typeof input.text==='string'&&(!input.text_elements||Array.isArray(input.text_elements)&&input.text_elements.length===0)&&Object.keys(input).every(key=>['type','text','text_elements'].includes(key)))text+=input.text;
      else if(input?.type==='image'&&typeof input.url==='string'&&input.detail==null&&Object.keys(input).every(key=>['type','url','detail'].includes(key)))images.push({id:row.id+':'+i,src:input.url});
      else if(input?.type==='localImage'&&typeof input.path==='string'&&input.detail==null&&Object.keys(input).every(key=>['type','path','detail'].includes(key)))images.push({id:row.id+':'+i,src:input.path,localPath:input.path});
      else return null;
    }
    if(!text.trim()&&!images.length)return null;
    return {id:row.id,clientUserMessageId:row.clientUserMessageId,text,responsesapiClientMetadata:row.responsesapiClientMetadata,context:{prompt:text,addedFiles:[],fileAttachments:[],ideContext:null,imageAttachments:images},cwd:this.manager.getConversationCwd(id),createdAt:0,canSendNow:true};
  }
  read(id){
    const state=this.states.get(id);if(!this.isEnabled(id)||!state||state.unsupported)return;
    return state.messages.map(message=>this.paused.has(id)?{...message,pausedReason}:message);
  }
  findByClientMessageId(id,clientId){return this.isEnabled(id)?this.states.get(id)?.items.find(item=>item.clientUserMessageId===clientId)?.id:undefined;}
  async load(id){
    this.check(id);this.dirty.add(id);if(this.pending.has(id))return this.pending.get(id);
    const task=Promise.resolve().then(async()=>{
      try{
        refresh: while(this.dirty.delete(id)){
          this.check(id);let cursor,items=[],pages=0;const turnVersion=this.turnVersions.get(id)||0;
          const cursors=new Set();
          do{
            const page=await this.manager.sendRequest('thread/queue/list',{threadId:id,cursor});this.check(id);
            // A change can move the same submission across a page boundary.
            // Discard the whole traversal before validating or publishing it.
            if(this.dirty.has(id))continue refresh;
            if(!Array.isArray(page?.data)||items.length+page.data.length>2000)throw failure('The native server queue format changed.');
            items.push(...page.data);cursor=page.nextCursor;
            pages++;
            if(cursor!=null){
              if(typeof cursor!=='string'||!cursor||cursors.has(cursor)||pages>=40)throw failure('The native server queue cursor is invalid.');
              cursors.add(cursor);
            }
          }while(cursor);
          if(new Set(items.map(item=>item?.id)).size!==items.length)throw failure('The native server queue has ambiguous identities.');
          const messages=items.map(item=>this.decode(id,item));
          if(!this.turnStateRead.has(id)){
            const {data}=await this.manager.sendRequest('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'notLoaded'});this.check(id);
            if(!Array.isArray(data))throw failure('The native turn state is unavailable.');
            // A live start/completion arriving during this read wins over it.
            if((this.turnVersions.get(id)||0)===turnVersion&&data[0]&&!['completed','inProgress'].includes(data[0].status))this.paused.add(id);
            this.turnStateRead.add(id);
          }
          if(this.dirty.has(id))continue;
          this.states.set(id,{items,messages,unsupported:messages.some(message=>message===null)});this.publish(id);
        }
      }catch(error){if(!this.closed){this.states.set(id,{unsupported:true,items:[],messages:[]});this.publish(id);}throw error;}
    }).finally(()=>{this.pending.delete(id);});
    this.pending.set(id,task);return task;
  }
  async current(id,rowId){
    this.check(id);await this.load(id);this.check(id);
    if(!this.isEnabled(id))throw failure('This native queued message needs a newer input adapter.');
    const state=this.states.get(id),index=state.items.findIndex(item=>item.id===rowId);
    return index<0?null:{state,index,item:state.items[index],message:state.messages[index]};
  }
  async admit(id){this.check(id);await this.assertAdmission(id);this.check(id);}
  async unchanged(id,item){
    await this.pending.get(id);this.check(id);
    const current=this.states.get(id)?.items.find(row=>row.id===item.id);
    if(!current||JSON.stringify(current)!==JSON.stringify(item))throw failure('The native queued message changed.','native_queue_conflict');
  }
  async hasActiveTurn(id){
    this.check(id);
    // Native "streaming" describes the history subscription, not generation.
    // Read authoritative turn state only for an explicit dispatch action.
    const {data}=await this.manager.sendRequest('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'notLoaded'});this.check(id);
    if(!Array.isArray(data)||data.length>1||data.some(turn=>!validId(turn?.id)||!['completed','interrupted','failed','inProgress'].includes(turn.status)))throw failure('The native turn state is unavailable.');
    return data[0]?.status==='inProgress';
  }
  forget(id,item){
    const state=this.states.get(id);if(!state)return;
    const index=state.items.findIndex(row=>row===item);
    if(index>=0){state.items.splice(index,1);state.messages.splice(index,1);this.publish(id);}
  }
  async remove(id,rowId){
    const found=await this.current(id,rowId);if(!found)return null;await this.admit(id);await this.unchanged(id,found.item);
    const {item,message}=found,state=this.states.get(id),index=state.items.findIndex(row=>row.id===rowId),previousMessageId=state.items[index-1]?.id??null,nextMessageId=state.items[index+1]?.id??null;
    const result=await this.manager.sendRequest('thread/queue/delete',{threadId:id,queuedSubmissionId:rowId});this.check(id);
    if(result?.deleted!==true)return null;this.forget(id,item);
    return {index,message,previousMessageId,nextMessageId,serverSubmission:structuredClone(item),preserveSerializedContext:true};
  }
  async reorder(id,order){
    if(!Array.isArray(order)||order.some(value=>!validId(value))||new Set(order).size!==order.length)throw failure('Invalid native queue order.');
    await this.load(id);this.check(id);const state=this.states.get(id);
    if(state.unsupported||order.length!==state.items.length||order.some(value=>!state.items.some(item=>item.id===value)))throw failure('The native queue changed.','native_queue_conflict');
    const expected=JSON.stringify(state.items);await this.admit(id);await this.pending.get(id);this.check(id);
    if(JSON.stringify(this.states.get(id)?.items)!==expected)throw failure('The native queue changed.','native_queue_conflict');
    await this.manager.sendRequest('thread/queue/reorder',{threadId:id,queuedSubmissionIds:order});this.check(id);
    await this.load(id);
  }
  async clear(id,onRemoved){
    await this.load(id);const messages=this.read(id);if(!messages)throw failure('The native queue is unavailable.');const removed=[];
    for(const message of messages){const result=await this.remove(id,message.id);if(!result)throw failure('The native queue changed.','native_queue_conflict');removed.push(result);await onRemoved(result);}
    return removed;
  }
  async resume(id,stillAdmitted){
    const head=(await this.load(id),this.states.get(id)?.items[0]);if(!head||await this.hasActiveTurn(id))return;
    if(!stillAdmitted())throw failure('The native editor admission changed.','native_queue_conflict');await this.admit(id);await this.unchanged(id,head);
    if(this.states.get(id)?.items[0]?.id!==head.id)throw failure('The queue head changed.','native_queue_conflict');
    if(!stillAdmitted())throw failure('The native editor admission changed.','native_queue_conflict');
    const result=await this.manager.sendRequest('thread/queue/start',{threadId:id,queuedSubmissionId:head.id});this.check(id);
    if(!validId(result?.turn?.id))throw failure('The queued resume could not be confirmed.','delivery_unknown');this.forget(id,head);
  }
  async sendNow(id,rowId,_options,send,stillAdmitted,assertExplicitAdmission){
    const found=await this.current(id,rowId);if(!found)return null;const {item,message}=found;
    const admit=async()=>{if(!stillAdmitted())throw failure('The native editor admission changed.','native_queue_conflict');await this.admit(id);await assertExplicitAdmission?.();await this.unchanged(id,item);if(!stillAdmitted())throw failure('The native editor admission changed.','native_queue_conflict');};
    await admit();const active=await this.hasActiveTurn(id);await admit();let result;
    if(active){
      result=await send({...message,serverQueuedMessageId:item.id},item.clientUserMessageId,admit);
      if(result?.status!=='sent')throw failure('The queued steer was not confirmed.','delivery_unknown');
      this.check(id);const deleted=await this.manager.sendRequest('thread/queue/delete',{threadId:id,queuedSubmissionId:rowId});
      if(deleted?.deleted!==true)throw failure('The steer was accepted but queue removal could not be confirmed.','delivery_unknown');
    }else{
      const started=await this.manager.sendRequest('thread/queue/start',{threadId:id,queuedSubmissionId:rowId});
      if(!validId(started?.turn?.id))throw failure('The queued start could not be confirmed.','delivery_unknown');
      result={status:'sent',kind:'start',messageId:rowId,turnId:started.turn.id};
    }
    this.check(id);this.forget(id,item);return result;
  }
  dispose(){if(this.closed)return;this.closed=true;for(const dispose of this.disposers||[])try{dispose();}catch{}this.disposers=[];this.threads.clear();this.states.clear();this.listeners.clear();this.dirty.clear();this.turnVersions.clear();this.turnStateRead.clear();}
}
module.exports={NativeServerQueue};
