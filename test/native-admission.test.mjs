import test from 'node:test';import assert from 'node:assert/strict';import path from 'node:path';import os from 'node:os';
import {validateAdmission,nativeMessage,nativeDefaults} from '../editor-owner/native-admission.cjs';
import {NativeQueueHost} from '../editor-owner/native-queue-host.cjs';

const imageId='11111111-2222-4333-8444-555555555555',request={threadId:'native_thread',id:'original_phone_request',text:'Literal ${prompt} <tag>',attachments:[imageId]},images=[{id:imageId,src:'data:image/png;base64,AAAA'}],options={collaborationMode:{mode:'plan',settings:{model:'fixture',unknownFutureSetting:'preserved'}},permissionSelection:{kind:'server-default'},opaqueNativeChoice:{retained:true}};

test('new native input keeps the original phone identity, literal prompt, image order and native options',()=>{
 const row=nativeMessage(request,{cwd:os.tmpdir(),images,options,createdAt:123});assert.equal(row.id,request.id);assert.equal(row.submissionOptions.clientUserMessageId,request.id);assert.equal(row.context.prompt,request.text);assert.deepEqual(row.context.imageAttachments,images);assert.deepEqual(row.submissionOptions.collaborationMode,options.collaborationMode);assert.deepEqual(row.submissionOptions.opaqueNativeChoice,options.opaqueNativeChoice);assert.notEqual(row.submissionOptions.collaborationMode,options.collaborationMode);assert.notEqual(row.context.imageAttachments,images);assert.equal(row.createdAt,123);assert.deepEqual(row.context.addedFiles,[]);assert.deepEqual(row.context.fileAttachments,[]);
});

test('native admission rejects browser-selected paths, permission objects, prepared requests and malformed input',()=>{
 for(const value of [null,[],{...request,threadId:'__proto__'},{...request,id:'constructor'},{...request,cwd:path.join(os.tmpdir(),'chosen')},{...request,options},{...request,prepared:{}},{...request,attachments:[imageId,imageId]},{...request,attachments:['../photo']},{...request,text:'x'.repeat(50001)},{...request,text:' ',attachments:[]}])assert.throws(()=>validateAdmission(value),error=>error.code==='invalid_native_queue_operation');
 assert.deepEqual(validateAdmission({...request,text:'',attachments:[imageId]}).attachments,[imageId]);assert.deepEqual(validateAdmission({threadId:request.threadId,id:request.id,text:'Text only'}).attachments,[]);
});

test('a missing or reordered image cannot become a native queued message',()=>{
 for(const values of [[],[{id:'different',src:images[0].src}],[{id:imageId,src:'https://fixture.invalid/photo'}]])assert.throws(()=>nativeMessage(request,{cwd:os.tmpdir(),images:values,options}),error=>error.code==='invalid_native_queue_operation');
 assert.throws(()=>nativeMessage(request,{cwd:'relative',images,options}),error=>error.code==='native_queue_unsupported');
});

const conversation=()=>({resumeState:'resumed',latestThreadSettings:{serviceTier:null,approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'workspaceWrite'}},latestCollaborationMode:{mode:'plan',settings:{model:'fixture',reasoning_effort:'high',developer_instructions:null}}});

test('phone admission rejects archived conversations and native subagents before preparing input',()=>{
 for(const metadata of [{archived:true},{ephemeral:true},{source:{subAgent:{thread_spawn:{}}}}]){
  assert.throws(()=>nativeDefaults({...conversation(),...metadata},os.tmpdir()),error=>error.code==='native_queue_unsupported');
 }
});

test('new phone input uses native server permissions and captures the current native Plan choice',()=>{
 const state=conversation(),defaults=nativeDefaults(state,os.tmpdir());
 assert.deepEqual(defaults.options.permissionSelection,{kind:'server-default'});assert.equal(defaults.options.usePermissionSelection,true);assert.equal(defaults.options.shouldSendPermissionOverrides,undefined);assert.equal(defaults.options.agentMode,undefined);assert.deepEqual(defaults.options.collaborationMode,state.latestCollaborationMode);
 state.latestCollaborationMode.mode='default';assert.equal(defaults.options.collaborationMode.mode,'plan');
 for(const patch of [{resumeState:'resuming'},{mode:'durable'},{ephemeral:true},{latestThreadSettings:null},{latestCollaborationMode:{mode:'future-mode',settings:{model:'fixture'}}}])assert.throws(()=>nativeDefaults({...conversation(),...patch},os.tmpdir()),error=>error.code==='native_queue_unsupported');
});

function hostFixture(t){
 const queuePath=path.join(os.tmpdir(),'native-admission-fixture','queued-follow-ups.json'),state={thread:[],other:[{id:'other',text:'Unrelated'}]},events=[],control={owned:true,held:false,restores:0,deferrals:0};
 const storage={queuedFollowUpsPath:queuePath,getStored:async()=>state},queueStore={loadQueuedFollowUps:async()=>state,updateQueuedFollowUps:async()=>{throw Error('Use the native coordinator, never a separate storage mutation');}},locks={acquire:async()=>{if(control.held)return {acquired:false};control.held=true;return {acquired:true};},release:async()=>{control.held=false;}};
 const coordinator={executionReady:Promise.resolve(),execution:{prepare(){},isClientReady:()=>control.ready!==false},deferAutomaticTurns(){control.deferrals++;return {[Symbol.dispose](){assert.equal(control.held,false);control.deferrals--;}};},sendQueuedMessageNow(){},async restoreQueuedMessage(id,{message,index}){assert.equal(control.held,true);assert.equal(control.deferrals,1);control.restores++;if(control.beforeRestore)await control.beforeRestore();state[id].splice(Math.min(index,state[id].length),0,message);events.push(id);if(control.afterRestore)await control.afterRestore();return message.id;}};
 const thread=conversation(),manager={hostId:'local',disposed:false,storage:queueStore,turnCoordinator:coordinator,hasLocalHistorySubscription:id=>control.owned&&id==='thread',getConversation:id=>id==='thread'?thread:null,getConversationCwd:()=>os.tmpdir(),assertHistoryAttached(){if(!control.owned)throw Error('Detached');},sendRequest(method){if(method==='thread/items/list'){if(control.historyError)throw control.historyError;return Promise.resolve({data:[],nextCursor:null});}throw Error('Admission must not dispatch a backend turn');}},provider={globalState:storage,queuedSendLocksService:locks,codexMcpConnection:{}},view={globalState:storage,queuedSendLocks:locks,codexMcpConnection:provider.codexMcpConnection,broadcastToAllViews(){throw Error('Native coordinator publishes its own change');}};
 const native={storage,queueStore,locks,provider,view,manager,coordinator,methods:{getStored:storage.getStored,load:queueStore.loadQueuedFollowUps,update:queueStore.updateQueuedFollowUps,defer:coordinator.deferAutomaticTurns,acquire:locks.acquire,release:locks.release,refresh:view.broadcastToAllViews}};
 const host=new NativeQueueHost({queuePath,loadImages:async ids=>ids.map(id=>({id,src:'data:image/png;base64,AAAA'}))});host.native=native;host.nativePromise=Promise.resolve(native);t.after(()=>host.close());
 return {host,state,events,control,coordinator,thread,request:{threadId:'thread',id:'phone_one',text:'First phone input',attachments:[imageId]}};
}
test('unsupported native history refuses before initialization, images, locks or native queue persistence',async t=>{
 const f=hostFixture(t);
 f.coordinator.executionReady=new Promise(()=>{});
 f.control.historyError=Object.assign(Error('thread/items/list is not supported yet'),{code:-32601});
 let images=0;f.host.loadImages=async()=>{images++;throw Error('Must not load images');};
 await assert.rejects(f.host.admit(f.request),error=>error.code==='native_queue_unsupported');
 assert.equal(f.control.restores,0);assert.equal(f.control.held,false);assert.equal(images,0);assert.deepEqual(f.state.thread,[]);
});
test('slow initialization is a bounded refusal before admission, never an uncertain late write',async t=>{
 const f=hostFixture(t);f.coordinator.executionReady=new Promise(()=>{});f.host.admissionReadyMs=25;
 t.mock.timers.enable({apis:['setTimeout']});
 const refused=assert.rejects(f.host.admit(f.request),error=>error.code==='native_queue_busy');
 await new Promise(resolve=>setImmediate(resolve));t.mock.timers.tick(25);await refused;t.mock.timers.reset();
 assert.equal(f.control.restores,0);assert.equal(f.control.held,false);assert.deepEqual(f.state.thread,[]);
});

test('native admission appends through the original coordinator and preserves concurrent native rows and other chats',async t=>{
 const f=hostFixture(t);f.state.thread.push({id:'native_first',text:'Native first'});
 f.control.beforeRestore=async()=>{f.state.thread.push({id:'native_concurrent',text:'Concurrent native'});f.control.beforeRestore=null;};
 const result=await f.host.admit(f.request);assert.equal(result.status,'queued');assert.equal(result.messageId,f.request.id);assert.match(result.revision,/^[a-f0-9]{64}$/);assert.deepEqual(f.state.thread.map(row=>row.id),['native_first','native_concurrent',f.request.id]);assert.equal(f.state.thread.at(-1).submissionOptions.collaborationMode.mode,'plan');assert.equal(f.state.thread.at(-1).context.imageAttachments[0].id,imageId);assert.deepEqual(f.state.other,[{id:'other',text:'Unrelated'}]);assert.deepEqual(f.events,['thread']);assert.equal(f.control.held,false);assert.equal(f.control.deferrals,0);
 await f.host.admit(f.request);assert.equal(f.control.restores,1,'Duplicate pending input must not be re-admitted');
 await assert.rejects(f.host.admit({...f.request,text:'Changed duplicate'}),error=>error.code==='native_queue_conflict');assert.equal(f.control.restores,1);
});

test('native admission refuses changed owners, unknown native adapters and busy native send locks before mutation',async t=>{
 const f=hostFixture(t);f.control.owned=false;await assert.rejects(f.host.admit(f.request),error=>error.code==='native_queue_unavailable');f.control.owned=true;
 f.coordinator.serverQueue={};await assert.rejects(f.host.admit(f.request),error=>error.code==='native_queue_unsupported');f.coordinator.serverQueue=undefined;
 f.control.held=true;await assert.rejects(f.host.admit(f.request),error=>error.code==='native_queue_busy');f.control.held=false;
 f.host.loadImages=async()=>{f.control.owned=false;return images;};await assert.rejects(f.host.admit(f.request),error=>error.code==='native_queue_unavailable');assert.equal(f.control.restores,0);assert.deepEqual(f.state.thread,[]);assert.equal(f.control.deferrals,0);
});

test('a lost native admission acknowledgement keeps one pending identity and returns unknown instead of retrying',async t=>{
 const f=hostFixture(t);f.control.afterRestore=()=>{throw Error('Fixture acknowledgement lost');};await assert.rejects(f.host.admit(f.request),error=>error.code==='delivery_unknown');assert.equal(f.control.restores,1);assert.equal(f.state.thread.length,1);assert.equal(f.state.thread[0].id,f.request.id);assert.equal(f.control.held,false);assert.equal(f.control.deferrals,0);
});

test('a timed-out native write settles before another phone admission begins',async t=>{
 const f=hostFixture(t);let began,release;const started=new Promise(resolve=>began=resolve),blocked=new Promise(resolve=>release=resolve);
 f.host.timeoutMs=20;f.control.afterRestore=async()=>{f.control.afterRestore=null;began();await blocked;};
 const first=f.host.admit(f.request),unknown=assert.rejects(first,error=>error.code==='delivery_unknown');await started;
 const keepAlive=setTimeout(()=>release(),2000);try{
  await unknown;assert.equal(f.control.held,true);const second=f.host.admit({...f.request,id:'phone_two',text:'Second phone input'});await new Promise(setImmediate);assert.equal(f.control.restores,1,'Timeout does not cancel the underlying native admission');release();await second;assert.deepEqual(f.state.thread.map(row=>row.id),['phone_one','phone_two']);assert.equal(f.control.restores,2);assert.equal(f.control.held,false);assert.equal(f.control.deferrals,0);
 }finally{release();clearTimeout(keepAlive);}
});


test('an attached but unready native client refuses admission before persistence and can later recover',async t=>{
 const f=hostFixture(t);f.control.ready=false;await assert.rejects(f.host.admit(f.request),error=>error.code==='native_queue_busy');assert.equal(f.control.restores,0);assert.deepEqual(f.state.thread,[]);assert.equal(f.control.held,false);assert.equal(f.control.deferrals,0);
 f.control.ready=true;assert.equal((await f.host.admit(f.request)).status,'queued');assert.equal(f.control.restores,1);assert.equal(f.state.thread[0].id,f.request.id);
});
