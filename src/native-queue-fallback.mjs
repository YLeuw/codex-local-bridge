import crypto from 'node:crypto';

// Failure notifications come from native storage changes, never an interval.
// Journal uncertainty is intentional: a lost acknowledgement must not resend.
export class NativeQueueFallback {
  constructor({editorQueue,journal,service,onError=()=>{}}){Object.assign(this,{editorQueue,journal,service,onError});this.pending=new Map();this.dirty=new Set();this.accepted=new Set();}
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
  async deliver(id){
    const service=this.service();if(!service||service.disposed||service.maintenance)return;await service.queueRecovery;if(service.disposed||service.maintenance||service!==this.service())return;
    for(const row of await this.editorQueue.failed(id)){
      if(service.disposed||service.maintenance||service!==this.service())return;
      const requestId='native_fallback_'+crypto.createHash('sha256').update(JSON.stringify([id,row.id])).digest('hex');
      const signature=crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex');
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
      const result=await this.journal.run(requestId,'native-fallback:'+id,{signature},()=>service.fallbackNative(id,row),{surface:'native_queue_failure'});
      await this.accept(id,row,result,service,this.journal.entries.get(requestId)?.ownerDigest);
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
