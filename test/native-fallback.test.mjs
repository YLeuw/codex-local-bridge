import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {BridgeService} from '../src/service.mjs';
import {NativeQueueFallback} from '../src/native-queue-fallback.mjs';
import crypto from 'node:crypto';

function fixture(){
  const row={id:'native-message',text:'Keep both pictures',pausedReason:'Native queue failed',context:{imageAttachments:[{src:'data:image/png;base64,aGVsbG8='},{src:'data:image/jpeg;base64,d29ybGQ='}]},responsesapiClientMetadata:{source:'test'}};
  const rpc=new EventEmitter();rpc.epoch=1;rpc.calls=[];
  rpc.request=async(method,params)=>{rpc.calls.push({method,params});if(method==='thread/queue/list')return {data:[]};if(method==='thread/turns/list')return {data:[],nextCursor:null};if(method==='thread/queue/add')return {queuedSubmission:{id:'external-message'}};return {};};
  const service=new BridgeService(rpc,{},{editorQueue:{failed:async()=>[row]}});
  return {row,rpc,service};
}
test('native failed submission falls back with the original identity, exact text, photos and metadata',async()=>{
  const {row,rpc,service}=fixture();const result=await service.fallbackNative('thread',row);
  assert.equal(result.queuedId,'external-message');
  const add=rpc.calls.find(c=>c.method==='thread/queue/add');
  assert.equal(add.params.clientUserMessageId,row.id);assert.equal(add.params.input[0].text,row.text);
  assert.deepEqual(add.params.input.slice(1).map(i=>i.url),row.context.imageAttachments.map(i=>i.src));
  assert.deepEqual(add.params.responsesapiClientMetadata,row.responsesapiClientMetadata);
});

test('unknown native context, image, option and row fields never produce a fallback submission',async t=>{
  const {row,rpc,service}=fixture();t.after(()=>service.dispose());
  const variants=[
    {...row,context:{...row.context,futureAttachment:{id:'context'}}},
    {...row,context:{...row.context,futureAttachment:null}},
    {...row,context:{...row.context,ideContext:{selection:'important'}}},
    {...row,context:{...row.context,prompt:'Different native input'}},
    {...row,context:{...row.context,imageAttachments:[{src:row.context.imageAttachments[0].src,futureCrop:{x:1}}]}},
    {...row,context:{...row.context,imageAttachments:{src:'invalid'}}},
    {...row,submissionOptions:{futureContext:{preserve:true}}},
    {...row,submissionOptions:{serviceTier:'captured-priority'}},
    {...row,submissionOptions:{executionHostId:'remote'}},
    {...row,futureInput:{preserve:true}}
  ];
  for(const changed of variants)await assert.rejects(service.fallbackNative('thread',changed),/preserve that context/);
  assert.deepEqual(rpc.calls,[],'Unknown semantic fields must refuse before any backend interaction');
});

test('known empty native context and original photo IDs retain exact text and image payloads',async t=>{
  const {row,rpc,service}=fixture();t.after(()=>service.dispose());
  row.context={...row.context,prompt:row.text,addedFiles:[],fileAttachments:[],ideContext:null,imageAttachments:row.context.imageAttachments.map((image,index)=>({...image,id:'photo-'+index}))};
  assert.equal((await service.fallbackNative('thread',row)).status,'queued');
  const add=rpc.calls.find(call=>call.method==='thread/queue/add');
  assert.equal(add.params.clientUserMessageId,row.id);assert.equal(add.params.input[0].text,row.text);
  assert.deepEqual(add.params.input.slice(1).map(image=>image.url),row.context.imageAttachments.map(image=>image.src));
});

test('captured native mode must match known thread settings and unsupported permission selection never falls through',async t=>{
  const {row,rpc,service}=fixture();t.after(()=>service.dispose());
  const mode={mode:'plan',settings:{model:'fixture-model',reasoning_effort:'medium'}};
  const captured={...row,submissionOptions:{executionHostId:'local',collaborationMode:mode}};
  await assert.rejects(service.fallbackNative('thread',captured),/preserve that context/);
  await assert.rejects(service.fallbackNative('thread',{...row,submissionOptions:{permissionSelection:{kind:'custom'},usePermissionSelection:false}}),/preserve its permission selection/);
  assert.deepEqual(rpc.calls,[]);
  service.settings.set('thread',{collaborationMode:structuredClone(mode)});
  service.editorQueue.failed=async()=>[captured];
  assert.equal((await service.fallbackNative('thread',captured)).status,'queued');
  assert.equal(rpc.calls.filter(call=>call.method==='thread/queue/add').length,1);
});
test('a captured standard service tier falls back only while it matches authoritative thread settings',async t=>{
 const {row,rpc,service}=fixture();t.after(()=>service.dispose());
 row.submissionOptions={serviceTier:'default'};
 await assert.rejects(service.fallbackNative('thread',row),/preserve that context/);
 assert.equal(rpc.calls.length,0);
 service.settings.set('thread',{serviceTier:'default'});
 assert.equal((await service.fallbackNative('thread',row)).status,'queued');
 assert.equal(rpc.calls.filter(c=>c.method==='thread/queue/add').length,1);
 service.settings.set('thread',{serviceTier:'priority'});
 await assert.rejects(service.fallbackNative('thread',row),/preserve that context/);
 assert.equal(rpc.calls.filter(c=>c.method==='thread/queue/add').length,1);
});

test('a captured mode change during fallback history reads is refused before adding the input',async t=>{
  const {row,rpc,service}=fixture();t.after(()=>service.dispose());
  const mode={mode:'plan',settings:{model:'original-model'}};
  row.submissionOptions={collaborationMode:mode};service.settings.set('thread',{collaborationMode:structuredClone(mode)});
  const request=rpc.request;
  rpc.request=async(method,params)=>{
    if(method==='thread/turns/list')service.settings.set('thread',{collaborationMode:{mode:'plan',settings:{model:'different-model'}}});
    return request(method,params);
  };
  await assert.rejects(service.fallbackNative('thread',row),/preserve that context/);
  assert.equal(rpc.calls.some(call=>call.method==='thread/queue/add'),false);
});

test('native admission using server permission defaults can fall back but captured custom selections cannot',async t=>{
 const {row,rpc,service}=fixture();t.after(()=>service.dispose());row.submissionOptions={executionHostId:'local',usePermissionSelection:true,permissionSelection:{kind:'server-default'}};
 assert.equal((await service.fallbackNative('thread',row)).status,'queued');assert.equal(rpc.calls.filter(call=>call.method==='thread/queue/add').length,1);
 for(const selection of [{usePermissionSelection:true},{usePermissionSelection:true,permissionSelection:{kind:'custom'}},{usePermissionSelection:true,permissionSelection:{kind:'server-default'},permissionProfileId:'captured-profile'},{shouldSendPermissionOverrides:true,permissionSelection:{kind:'server-default'}}])await assert.rejects(service.fallbackNative('thread',{...row,submissionOptions:selection}),/preserve its permission selection/);
 assert.equal(rpc.calls.filter(call=>call.method==='thread/queue/add').length,1);
});
test('a later queue page prevents duplicate native recovery and a cursor loop leaves the row alone',async t=>{
  for(const loop of [false,true]){
    const {row,rpc,service}=fixture(),base=rpc.request;
    t.after(()=>service.dispose());
    let pages=0;
    rpc.request=async(method,params)=>{
      if(method!=='thread/queue/list')return base(method,params);
      pages++;
      return !params.cursor||loop?{data:[],nextCursor:'later'}:
        {data:[{id:'existing',clientUserMessageId:row.id}]};
    };
    if(loop)await assert.rejects(service.fallbackNative('thread',row),/queue/i);
    else assert.equal((await service.fallbackNative('thread',row)).queuedId,'existing');
    assert.equal(pages,2);
    assert.equal(rpc.calls.some(call=>call.method==='thread/queue/add'),false);
  }
});
test('already delivered identities are not enqueued again',async()=>{
  const {row,rpc,service}=fixture(),base=rpc.request;
  rpc.request=async(m,p)=>m==='thread/turns/list'?{data:[{items:[{type:'userMessage',clientId:row.id}]}]}:base(m,p);
  assert.equal((await service.fallbackNative('thread',row)).status,'already_delivered');
  assert.equal(rpc.calls.some(c=>c.method==='thread/queue/add'),false);
});
test('a concurrent native edit and unsupported rich context leave the native message intact',async()=>{
  const {row,rpc,service}=fixture();service.editorQueue.failed=async()=>[{...row,text:'Edited'}];
  await assert.rejects(service.fallbackNative('thread',row),/queue changed/);
  await assert.rejects(service.fallbackNative('thread',{...row,context:{addedFiles:['important-context']}}),/preserve that context/);
  assert.equal(rpc.calls.some(c=>c.method==='thread/queue/add'),false);
});
test('failure events coalesce and uncertain delivery never retries after recovery',async()=>{
  const entries=new Map();let calls=0;
  const service={nativeFallbackIds:new Set(),fallbackNative:async()=>{calls++;throw Error('Connection lost after delivery');}};
  const journal={entries,async run(id,_operation,_input,action){entries.set(id,{state:'pending'});return action();}};
  const queue={failed:async()=>[{id:'native',text:'test',pausedReason:'failed'}],failedThreads:async()=>['thread']};
  const fallback=new NativeQueueFallback({editorQueue:queue,journal,service:()=>service});
  await Promise.all([fallback.changed('thread'),fallback.changed('thread')]);await fallback.recover();
  assert.equal(calls,1);
});
test('confirmed native failures bypass the idle minute but never start during an active turn',async()=>{
  const {service,rpc}=fixture();service.nativeFallbackIds.add('native-message');service.waitingQueues.add('thread');
  let active=true;service.activeTurn=async()=>active?{id:'running'}:null;
  const base=rpc.request;rpc.request=async(m,p)=>m==='thread/queue/list'?{data:[{id:'external-message',clientUserMessageId:'native-message'}]}:base(m,p);
  service.advanceQueue('thread');await service.queueOperations.get('thread');
  assert.equal(rpc.calls.some(c=>c.method==='thread/queue/start'),false);
  active=false;service.advanceQueue('thread');await service.queueOperations.get('thread');
  assert.equal(rpc.calls.filter(c=>c.method==='thread/queue/start').length,1);assert.equal(service.queueTimers.size,0);
});

test('a failure arriving during an outstanding receipt is drained without another storage event',async()=>{
  const entries=new Map(),rows=[{id:'first'}],delivered=[];
  let release,started;
  const waiting=new Promise(resolve=>{release=resolve;}),firstStarted=new Promise(resolve=>{started=resolve;});
  const service={nativeFallbackIds:new Set(),nativeFallbackThreads:new Set(),advanceQueue(){},async fallbackNative(_id,row){
    delivered.push(row.id);if(row.id==='first'){started();await waiting;}return {status:'queued'};
  }};
  const journal={entries,async run(id,_operation,_input,action){entries.set(id,{state:'pending'});const result=await action();entries.set(id,{state:'complete',result});return result;}};
  const fallback=new NativeQueueFallback({editorQueue:{failed:async()=>rows.slice()},journal,service:()=>service});
  const first=fallback.changed('thread');await firstStarted;
  rows.push({id:'second'});const second=fallback.changed('thread');release();
  await Promise.all([first,second]);
  assert.deepEqual(delivered,['first','second']);assert.equal(fallback.pending.size,0);
});

test('fallback preserves FIFO when an earlier external message is ahead of the failed native message',async()=>{
  const {service,rpc}=fixture();service.waitingQueues.add('thread');service.nativeFallbackThreads.add('thread');service.activeTurn=async()=>null;
  const base=rpc.request;rpc.request=async(m,p)=>m==='thread/queue/list'?{data:[{id:'earlier-message',clientUserMessageId:'earlier-client'}]}:base(m,p);
  service.advanceQueue('thread');await service.queueOperations.get('thread');
  assert.equal(rpc.calls.find(c=>c.method==='thread/queue/start').params.queuedSubmissionId,'earlier-message');
});

test('paused native failures create no delivery attempt and can be reconsidered after an explicit resume',async()=>{
 const entries=new Map();let sends=0;const service={queueRecovery:null,pausedQueues:new Set(['thread']),nativeFallbackIds:new Set(),nativeFallbackThreads:new Set(),advanceQueue(){},async fallbackNative(){sends++;return{threadId:'thread',queuedId:'queued',status:'queued'};}},journal={entries,async run(id,_operation,_input,action){const result=await action();entries.set(id,{state:'complete',result});return result;}},fallback=new NativeQueueFallback({editorQueue:{failed:async()=>[{id:'native',text:'Keep me',pausedReason:'failed'}]},journal,service:()=>service});await fallback.changed('thread');assert.equal(sends,0);assert.equal(entries.size,0);service.pausedQueues.delete('thread');await fallback.changed('thread');assert.equal(sends,1);assert.equal(entries.size,1);
});

test('native failure recovery waits for the restored pause state before adding any message',async()=>{
 let release;const recovering=new Promise(resolve=>release=resolve),entries=new Map();let sends=0;const service={queueRecovery:recovering,pausedQueues:new Set(),nativeFallbackIds:new Set(),nativeFallbackThreads:new Set(),advanceQueue(){},async fallbackNative(){sends++;return{status:'queued'};}},fallback=new NativeQueueFallback({editorQueue:{failed:async()=>[{id:'native',text:'Keep me',pausedReason:'failed'}]},journal:{entries,async run(){throw Error('Must not create a receipt');}},service:()=>service});const work=fallback.changed('thread');await new Promise(setImmediate);assert.equal(sends,0);service.pausedQueues.add('thread');release();await work;assert.equal(sends,0);assert.equal(entries.size,0);
});

test('maintenance leaves failed native work untouched until the maintenance barrier is released',async()=>{
  let sends=0;const entries=new Map(),service={maintenance:true,nativeFallbackIds:new Set(),nativeFallbackThreads:new Set(),advanceQueue(){},async fallbackNative(){sends++;return{status:'queued'};}},journal={entries,async run(_id,_operation,_input,action){return action();}},fallback=new NativeQueueFallback({editorQueue:{failed:async()=>[{id:'native',text:'Keep me',pausedReason:'failed'}]},journal,service:()=>service});
  await fallback.changed('thread');assert.equal(sends,0);assert.equal(entries.size,0);service.maintenance=false;await fallback.changed('thread');assert.equal(sends,1);
});

test('an unverifiable cleanup does not strand a later independent handoff', async()=>{
  const rows=[{id:'one',text:'First'},{id:'two',text:'Second'}];
  const errors=[],cleaned=[];
  const service={
    nativeFallbackIds:new Set(),
    async fallbackNative(){return {status:'already_delivered'};},
    async reconcileNativeFallback(id,row){
      if(row.id==='one')throw Error('Cannot verify original account');
      cleaned.push(row.id);
    }
  };
  const fallback=new NativeQueueFallback({
    editorQueue:{failed:async()=>rows},service:()=>service,onError:(_,error)=>errors.push(error),
    journal:{entries:new Map(),run:async(_id,_operation,_body,action)=>action()}
  });
  await fallback.changed('thread');
  assert.equal(errors.length,1);
  assert.deepEqual(cleaned,['two']);
});

test('a completed fallback receipt re-arms the existing queue after restart without re-adding input',async()=>{
  const row={id:'native',text:'Original',pausedReason:'failed'},signature=crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex');
  const requestId='native_fallback_'+crypto.createHash('sha256').update(JSON.stringify(['thread',row.id])).digest('hex');
  const fingerprint=crypto.createHash('sha256').update(JSON.stringify(['native-fallback:thread',{signature}])).digest('hex');
  const entries=new Map([[requestId,{state:'complete',fingerprint,result:{status:'queued',queuedId:'existing'}}]]);let starts=0,cleanup=0;
  const service={nativeFallbackIds:new Set(),nativeFallbackThreads:new Set(),waitingQueues:new Set(),acceptedQueueThreads:new Set(),advanceQueue(){starts++;},async reconcileNativeFallback(){cleanup++;},async fallbackNative(){throw Error('Must not add again');}};
  const fallback=new NativeQueueFallback({editorQueue:{failed:async()=>[row]},journal:{entries},service:()=>service});
  await fallback.changed('thread');assert.equal(starts,1);assert.equal(cleanup,1);assert.ok(service.waitingQueues.has('thread'));
  row.text='Edited after handoff';await fallback.changed('thread');assert.equal(starts,1);assert.equal(cleanup,1);
});
