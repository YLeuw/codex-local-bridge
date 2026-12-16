import crypto from 'node:crypto';
import {HttpError} from './journal.mjs';
import {withQueueDispatch} from './queue-dispatch.mjs';
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fallbackId=(id,row)=>'native_fallback_'+hash([id,row.id]);

// Failure notifications come from native storage changes, never an interval.
// Journal uncertainty is intentional: a lost acknowledgement must not resend.
export class NativeQueueFallback {
  constructor({editorQueue,journal,service,onError=()=>{}}){
    Object.assign(this,{editorQueue,journal,service,onError});
    this.pending=new Map();this.dirty=new Set();this.accepted=new Set();
    if(editorQueue.failedOwner) editorQueue.captureOwner=async id=>{
      const current=this.service();
      if(!current?.rpc?.beginDelivery || current.disposed || current.maintenance) return null;
      if(current.rpc.hub && !current.rpc.hub.routes.has(id)) return null;
      try {
        const guard=await current.rpc.beginDelivery(id,{durable:true});
        return await guard(owner=>current===this.service() && !current.disposed ? owner : null);
      } catch { return null; }
    };
  }
  async recover(){for(const id of await this.editorQueue.failedThreads())await this.changed(id);}
  changed(id){
    this.dirty.add(id);
    if(this.pending.has(id))return this.pending.get(id);
    // A second storage event can arrive while a delivery awaits its receipt.
    // Drain that event too, without polling or retrying uncertain submissions.
    const task=Promise.resolve().then(async()=>{
      try{
        while(this.dirty.delete(id)){
          try{await this.deliver(id);}catch(error){this.onError(id,error);}
        }
      }finally{this.pending.delete(id);}
    });
    this.pending.set(id,task);return task;
  }
  review(id,body){
    return withQueueDispatch(async dispatch=>{
      const service=this.service();
      if(!service?.rpc?.beginDelivery || service.config.nativeQueueControls===false)
        throw new HttpError(409,'Queue recovery is unavailable.');
      await service.queueRecovery;
      if(service.pausedQueues.has(id))throw new HttpError(409,'The queue is paused.');
      const scope=await this.editorQueue.scope(id);
      const rows=(await this.editorQueue.failed(id)).filter(row=>'editor-'+row.id===body.queuedId);
      if(!scope || !/^[a-f0-9]{64}$/.test(body.queueRevision) || body.queueRevision!==scope.revision || rows.length!==1 ||
          !this.editorQueue.stillFailed(id,rows[0],scope.revision))
        throw new HttpError(409,'The native queue changed. Check the message again.');
      const row=rows[0];
      service.preflightNativeFallback(id,row);
      const guard=await service.nativeRecoveryGuard(id,row,scope.revision);
      if(service!==this.service()||service.disposed||service.maintenance)throw new HttpError(409,'The connection changed.');
      return dispatch(()=>this.submit(id,row,service,guard));
    });
  }
  async submit(id,row,service,guard){
    const requestId=fallbackId(id,row);
    const result=await this.journal.run(requestId,'native-fallback:'+id,{signature:hash(row)},()=>service.fallbackNative(id,row,guard),{surface:'native_queue_failure'});
    await this.accept(id,row,result,service,this.journal.entries.get(requestId)?.ownerDigest);
    return result;
  }
  async deliver(id){
    const service=this.service();if(!service||service.disposed||service.maintenance)return;await service.queueRecovery;if(service.disposed||service.maintenance||service!==this.service())return;
    for(const row of await this.editorQueue.failed(id)){
      if(service.disposed||service.maintenance||service!==this.service())return;
      const requestId=fallbackId(id,row);
      const signature=hash(row);
      const previous=this.journal.entries.get(requestId);
      if(previous?.state==='complete'){
        const fingerprint=crypto.createHash('sha256').update(JSON.stringify(['native-fallback:'+id,{signature}])).digest('hex');
        if(previous.fingerprint!==fingerprint){this.onError(id,Error('A previously recovered native message changed. Its edited copy was not resent or removed.'));continue;}
        await this.accept(id,row,previous.result,service,previous.ownerDigest);continue;
      }
      if(service.pausedQueues?.has(id))continue;
      if(previous){
        if(previous.state!=='rejected'){
          if(typeof service.preflightNativeFallback!=='function'||typeof this.journal.reconcileNativeValidationRejection!=='function')continue;
          service.preflightNativeFallback(id,row);
          if(!await this.journal.reconcileNativeValidationRejection(requestId,'native-fallback:'+id,{signature}))continue;
        }
      }
      // Local context validation cannot submit anything. Keep it outside the
      // delivery journal so a known refusal does not become an uncertain send.
      service.preflightNativeFallback?.(id,row);
      let guard;
      try { guard=await service.nativeRecoveryGuard?.(id,row); }
      catch(error){this.onError(id,error);continue;}
      await this.submit(id,row,service,guard);
    }
  }
  async accept(id,row,result,service,ownerDigest){
    this.accepted.add(row.id);service.nativeFallbackIds.add(row.id);
    if(result?.status==='queued'){
      service.nativeFallbackThreads.add(id);service.waitingQueues?.add(id);service.acceptedQueueThreads?.add(id);service.advanceQueue(id);
    }
    // A confirmed handoff must also retire the stale failed native copy through
    // its coordinator. Cleanup is separate from delivery and never resends it.
    try {
      await service.reconcileNativeFallback?.(id,row,result,ownerDigest);
    } catch (error) {
      // This delivery is already settled. One failed cleanup must not strand later rows.
      this.onError(id,error);
    }
  }
}
