import test from 'node:test';import assert from 'node:assert/strict';import path from 'node:path';import os from 'node:os';import crypto from 'node:crypto';
import {NativeQueueHost} from '../editor-owner/native-queue-host.cjs';import {validateDispatchRequest} from '../editor-owner/queue-operations.cjs';

function fixture(t){
 const queuePath=path.join(os.tmpdir(),'bridge-dispatch-fixture','queued-follow-ups.json'),row={id:'native_one',text:'Original',context:{prompt:'Original',imageAttachments:[{src:'fixture-photo'}],fileAttachments:[{opaque:'native-context'}]},submissionOptions:{shouldSendPermissionOverrides:true,permissionSelection:{opaque:'native-permissions'}}};
 let state={thread:[row]},owned=true,status='interrupted',turnId='running_turn',requests=0,dispatches=0,commits=0,prepared,prepareResult,afterRead;
 const storage={queuedFollowUpsPath:queuePath,getStored:async()=>state},queueStore={loadQueuedFollowUps:async()=>state,updateQueuedFollowUps:async transform=>{state=transform(state);}},locks={acquire(){},release(){}},execution={prepare:async(id,message,kind)=>{prepared={id,message,kind};return prepareResult||{status:'ready',submission:{opaque:'original-native-prepared'}};}};
 const coordinator={execution,deferAutomaticTurns(){},async sendQueuedMessageNow(id,messageId,options,prepare,admit){dispatches++;const submission=await prepare({conversationId:id,message:row,options},status==='inProgress'?'steer':'start');assert.equal(submission.opaque,'original-native-prepared');await admit();commits++;state={};return {status:'sent',kind:status==='inProgress'?'steer':'start',turnId:'confirmed_turn'};}};
 const manager={hostId:'local',disposed:false,storage:queueStore,turnCoordinator:coordinator,hasLocalHistorySubscription:()=>owned,getConversation:()=>owned?{}:null,assertHistoryAttached(){if(!owned)throw Error('Detached');},async sendRequest(method){assert.equal(method,'thread/turns/list');requests++;await afterRead?.();return {data:[{id:turnId,status}]};}};
 const provider={globalState:storage,queuedSendLocksService:locks,codexMcpConnection:{}},view={globalState:storage,queuedSendLocks:locks,codexMcpConnection:provider.codexMcpConnection,broadcastToAllViews(){}};
 const native={storage,queueStore,locks,provider,view,manager,coordinator,methods:{getStored:storage.getStored,load:queueStore.loadQueuedFollowUps,update:queueStore.updateQueuedFollowUps,defer:coordinator.deferAutomaticTurns,acquire:locks.acquire,release:locks.release,refresh:view.broadcastToAllViews}};
 const host=new NativeQueueHost({queuePath});host.nativePromise=Promise.resolve(native);host.native=native;t.after(()=>host.close());
 const request=()=>({threadId:'thread',id:row.id,action:'start',expectedRevision:crypto.createHash('sha256').update(JSON.stringify(state.thread||[])).digest('hex')});
 return {host,native,row,request,get prepared(){return prepared;},get dispatches(){return dispatches;},get commits(){return commits;},get requests(){return requests;},set owned(value){owned=value;},set status(value){status=value;},set turnId(value){turnId=value;},set afterRead(value){afterRead=value;},set prepareResult(value){prepareResult=value;}};
}

test('unsupported editor targets never load history or start a queued message',async t=>{
 for(const metadata of [{archived:true},{ephemeral:true},{source:{subAgent:{thread_spawn:{}}}},{id:'different'},{resumeState:'unloaded'}]){
  const f=fixture(t);
  f.native.manager.getConversation=()=>metadata;
  await assert.rejects(f.host.dispatch(f.request()),error=>error.code==='native_queue_unavailable');
  assert.equal(f.requests,0);
  assert.equal(f.dispatches,0);
  assert.equal(f.commits,0);
 }
});

test('native explicit dispatch retains the original context and permission selection through native preparation',async t=>{
 const f=fixture(t),result=await f.host.dispatch(f.request());assert.equal(result.kind,'start');assert.equal(result.turnId,'confirmed_turn');assert.equal(f.dispatches,1);assert.equal(f.commits,1);assert.equal(f.prepared.message,f.row);assert.equal(f.prepared.message.submissionOptions.permissionSelection.opaque,'native-permissions');assert.equal(f.prepared.message.context.fileAttachments[0].opaque,'native-context');assert.equal(f.prepared.message.context.imageAttachments[0].src,'fixture-photo');assert.equal(f.prepared.kind,'start');
});

test('startup capability observation waits for native execution readiness',async t=>{
 const f=fixture(t),coordinator=f.native.coordinator,execution=coordinator.execution;let ready;coordinator.execution=undefined;coordinator.executionReady=new Promise(resolve=>ready=resolve);
 const snapshot=f.host.snapshot('thread');await new Promise(setImmediate);coordinator.execution=execution;ready();assert.equal((await snapshot).nativeDispatchVersion,1);
});

test('native queued Steer requires the exact still-active turn before preparation and commit',async t=>{
 const f=fixture(t);f.status='inProgress';const request={...f.request(),action:'steer',expectedTurnId:'running_turn'};const result=await f.host.dispatch(request);assert.equal(result.kind,'steer');assert.equal(f.prepared.kind,'steer');
 const g=fixture(t);g.status='inProgress';g.turnId='new_turn';await assert.rejects(g.host.dispatch({...g.request(),action:'steer',expectedTurnId:'old_turn'}),error=>error.code==='native_queue_conflict');assert.equal(g.dispatches,0);
 const h=fixture(t);await assert.rejects(h.host.dispatch({...h.request(),action:'steer',expectedTurnId:'running_turn'}),error=>error.code==='native_queue_conflict');assert.equal(h.dispatches,0);
});

test('a stale revision, foreign owner or unknown turn status cannot begin native dispatch',async t=>{
 for(const change of [f=>({...f.request(),expectedRevision:'0'.repeat(64)}),f=>{f.owned=false;return f.request();},f=>{f.status='future-status';return f.request();}]){const f=fixture(t);await assert.rejects(f.host.dispatch(change(f)));assert.equal(f.dispatches,0);assert.equal(f.commits,0);}
 const f=fixture(t);f.afterRead=()=>{f.owned=false;};await assert.rejects(f.host.dispatch(f.request()),error=>error.code==='native_queue_unavailable');assert.equal(f.dispatches,0);
});

test('native preparation refusal and a turn change during preparation leave the pending message unsent',async t=>{
 const f=fixture(t);f.prepareResult={status:'paused',reason:'Native permissions are not ready'};await assert.rejects(f.host.dispatch(f.request()),error=>error.code==='native_queue_busy');assert.equal(f.commits,0);
 const g=fixture(t);g.native.coordinator.execution.prepare=async()=>{g.status='inProgress';return {status:'ready',submission:{opaque:'original-native-prepared'}};};await assert.rejects(g.host.dispatch(g.request()),error=>error.code==='native_queue_conflict');assert.equal(g.commits,0);
});

test('an uncertain native dispatch is not retried and arbitrary request fields are rejected',async t=>{
 const f=fixture(t);f.native.coordinator.sendQueuedMessageNow=async()=>{throw Error('Acknowledgement lost');};await assert.rejects(f.host.dispatch(f.request()),error=>error.code==='delivery_unknown');assert.equal(f.requests,1);
 for(const request of [{...f.request(),code:'never execute'},{...f.request(),action:'start',expectedTurnId:'active'},{...f.request(),action:'steer'},{...f.request(),id:'__proto__'}])assert.throws(()=>validateDispatchRequest(request),error=>error.code==='invalid_native_queue_operation');
});
