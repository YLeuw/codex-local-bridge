import test from 'node:test';import assert from 'node:assert/strict';import {EventEmitter} from 'node:events';
import {NativeServerQueue} from '../editor-owner/native-server-queue.cjs';

function fixture(t){
 const events=new EventEmitter(),calls=[],admissions=[];let rows=[{id:'server_one',clientUserMessageId:'original_client_one',input:[{type:'text',text:'First',text_elements:[]},{type:'localImage',path:'/private/upload/one'}],responsesapiClientMetadata:{retained:'opaque'}},{id:'server_two',clientUserMessageId:'original_client_two',input:[{type:'text',text:'Second',text_elements:[]}]}],owned=true,streaming=false,status='completed',beforeReply;
 const manager={hasLocalHistorySubscription:()=>owned,getConversationCwd:()=>'/workspace',isConversationStreaming:()=>streaming,addNotificationCallback(method,listener){events.on(method,listener);return()=>events.off(method,listener);},async sendRequest(method,params){
  calls.push({method,params:structuredClone(params)});await beforeReply?.(method,params);
  if(method==='thread/queue/list')return {data:structuredClone(rows),nextCursor:null};
  if(method==='thread/turns/list')return {data:[{id:'previous_turn',status}]};
  if(method==='thread/queue/delete'){const found=rows.some(row=>row.id===params.queuedSubmissionId);rows=rows.filter(row=>row.id!==params.queuedSubmissionId);return {deleted:found};}
  if(method==='thread/queue/reorder'){rows=params.queuedSubmissionIds.map(id=>rows.find(row=>row.id===id));return {};}
  if(method==='thread/queue/start'){rows=rows.filter(row=>row.id!==params.queuedSubmissionId);return {turn:{id:'started_turn'}};}
  throw Error('Unexpected request '+method);
 }};
 manager.getConversation=id=>({id,resumeState:'resumed'});
 const queue=new NativeServerQueue({manager,assertAdmission:async id=>admissions.push(id)});t.after(()=>queue.dispose());
 return {queue,manager,calls,admissions,events,get rows(){return rows;},set rows(value){rows=value;},set owned(value){owned=value;},set streaming(value){streaming=value;},set status(value){status=value;},set beforeReply(value){beforeReply=value;}};
}

test('a chat archived during observation cannot expose or dispatch the old native queue',async t=>{
 const f=fixture(t);
 f.beforeReply=async()=>{f.manager.getConversation=id=>({id,archived:true});};
 await assert.rejects(f.queue.observe('thread'),error=>error.code==='native_queue_unavailable');
 assert.equal(f.queue.read('thread'),undefined);
 await assert.rejects(f.queue.remove('thread','server_one'),error=>error.code==='native_queue_unavailable');
 assert.deepEqual(f.calls.map(call=>call.method),['thread/queue/list']);
 assert.deepEqual(f.admissions,[]);
});

test('native adapter reads original server identities and image paths without local writes or writer acquisition',async t=>{
 const f=fixture(t);assert.equal(await f.queue.observe('thread'),true);const view=f.queue.read('thread');assert.deepEqual(view.map(row=>row.id),['server_one','server_two']);
 assert.equal(view[0].clientUserMessageId,'original_client_one');assert.deepEqual(view[0].context.imageAttachments,[{id:'server_one:1',src:'/private/upload/one',localPath:'/private/upload/one'}]);assert.deepEqual(view[0].responsesapiClientMetadata,{retained:'opaque'});
 assert.deepEqual(f.calls.map(call=>call.method),['thread/queue/list','thread/turns/list']);assert.equal(f.queue.canEnqueue(),false);assert.equal(f.queue.isEnabled('unobserved'),false);assert.deepEqual(f.admissions,[]);
 f.owned=false;assert.equal(f.queue.isEnabled('thread'),false);await assert.rejects(f.queue.observe('thread'),error=>error.code==='native_queue_unavailable');
});

test('ordinary image detail null from the actual backend does not hide a mixed photo queue',async t=>{
 const f=fixture(t),url='data:image/png;base64,fixture';f.rows=[{id:'photo',clientUserMessageId:'original_photo',input:[{type:'text',text:'Photo',text_elements:[]},{type:'image',url,detail:null},{type:'localImage',path:'/private/upload/one',detail:null}],responsesapiClientMetadata:null},f.rows[1]];
 assert.equal(await f.queue.observe('thread'),true);assert.deepEqual(f.queue.read('thread').map(row=>row.id),['photo','server_two']);assert.equal(f.queue.read('thread')[0].context.imageAttachments[0].src,url);assert.equal(f.queue.read('thread')[0].context.imageAttachments[1].localPath,'/private/upload/one');
 f.rows=[{...f.rows[0],input:[{type:'image',url,detail:'high'}]}];await f.queue.load('thread');assert.equal(f.queue.isEnabled('thread'),false,'Never discard a non-default image detail setting');
});

test('a change between native pages restarts at the head without publishing a mixed queue',async t=>{
  const f=fixture(t),published=[],cursors=[];
  const [first,second]=f.rows;
  const original=f.manager.sendRequest.bind(f.manager);
  f.queue.subscribe(id=>published.push(f.queue.read(id)?.map(row=>row.id)));
  f.manager.sendRequest=async(method,params)=>{
    if(method!=='thread/queue/list')return original(method,params);
    cursors.push(params.cursor);
    if(cursors.length===1)return {data:[first],nextCursor:'tail'};
    if(cursors.length===2){
      f.events.emit('thread/queue/changed',{params:{threadId:'thread'}});
      return {data:[first],nextCursor:'obsolete'};
    }
    return {data:[second],nextCursor:null};
  };
  assert.equal(await f.queue.observe('thread'),true);
  assert.deepEqual(cursors,[undefined,'tail',undefined]);
  assert.deepEqual(published,[[second.id]]);
  assert.deepEqual(f.admissions,[]);
});

test('native queues refuse malformed or looping cursors before exposing partial controls',async t=>{
  for(const cursor of ['cycle',{},false,'']){
    const f=fixture(t);
    let reads=0;
    f.manager.sendRequest=async(method)=>{
      assert.equal(method,'thread/queue/list');
      reads++;
      return {data:[],nextCursor:cursor};
    };
    await assert.rejects(f.queue.observe('thread'),error=>error.code==='native_queue_unsupported');
    assert.equal(reads,cursor==='cycle'?2:1);
    assert.equal(f.queue.read('thread'),undefined);
    assert.deepEqual(f.admissions,[]);
  }
});

test('a change during the initial turn read cannot briefly publish the removed head',async t=>{
  const f=fixture(t),published=[];
  f.queue.subscribe(id=>published.push(f.queue.read(id)?.map(row=>row.id)));
  f.beforeReply=async method=>{
    if(method==='thread/turns/list'){
      f.rows=f.rows.slice(1);
      f.events.emit('thread/queue/changed',{params:{threadId:'thread'}});
    }
  };
  await f.queue.observe('thread');
  assert.deepEqual(published,[['server_two']]);
  assert.deepEqual(f.calls.map(call=>call.method),['thread/queue/list','thread/turns/list','thread/queue/list']);
});

test('server notifications arriving during a load are drained without intervals; disposal rejects late results',async t=>{
 const f=fixture(t);await f.queue.observe('thread');let release,started;const began=new Promise(resolve=>started=resolve);let once=true;
 f.beforeReply=async method=>{if(method==='thread/queue/list'&&once){once=false;started();await new Promise(resolve=>release=resolve);}};
 const loading=f.queue.load('thread');await began;f.rows=[f.rows[1]];f.events.emit('thread/queue/changed',{params:{threadId:'thread'}});release();await loading;
 assert.deepEqual(f.queue.read('thread').map(row=>row.id),['server_two']);assert.equal(f.calls.filter(call=>call.method==='thread/queue/list').length,3);
 let secondRelease,secondStart;const secondBegan=new Promise(resolve=>secondStart=resolve);f.beforeReply=async method=>{if(method==='thread/queue/list'){secondStart();await new Promise(resolve=>secondRelease=resolve);}};
 const retired=f.queue.load('thread');await secondBegan;f.queue.dispose();secondRelease();await assert.rejects(retired,error=>error.code==='native_queue_unavailable');assert.equal(f.events.eventNames().length,0);assert.equal(f.queue.read('thread'),undefined);
});

test('native removal and priority operate on the original server queue and preserve the undo payload',async t=>{
 const f=fixture(t);await f.queue.observe('thread');await f.queue.reorder('thread',['server_two','server_one']);assert.deepEqual(f.rows.map(row=>row.id),['server_two','server_one']);
 await assert.rejects(f.queue.reorder('thread',['server_one']),error=>error.code==='native_queue_conflict');const original=structuredClone(f.rows[1]);const removed=await f.queue.remove('thread','server_one');
 assert.deepEqual(removed.serverSubmission,original);assert.equal(removed.preserveSerializedContext,true);assert.equal(removed.previousMessageId,'server_two');assert.deepEqual(f.rows.map(row=>row.id),['server_two']);assert.deepEqual(f.queue.read('thread').map(row=>row.id),['server_two']);
 assert.ok(f.calls.every(call=>!['thread/queue/add','turn/start','turn/steer','thread/resume'].includes(call.method)));
});

test('native Send now starts the original submission or steers with its original client identity',async t=>{
 const f=fixture(t);await f.queue.observe('thread');const result=await f.queue.sendNow('thread','server_one',{},()=>{throw Error('Idle Send now must use atomic queue start');},()=>true);
 assert.equal(result.turnId,'started_turn');assert.deepEqual(f.rows.map(row=>row.id),['server_two']);f.streaming=true;f.status='inProgress';let receipt;
 const steered=await f.queue.sendNow('thread','server_two',{},async(message,clientId,admit)=>{await admit();receipt={message,clientId};return {status:'sent',kind:'steer',turnId:'running_turn'};},()=>true);
 assert.equal(steered.kind,'steer');assert.equal(receipt.clientId,'original_client_two');assert.equal(receipt.message.serverQueuedMessageId,'server_two');assert.deepEqual(f.rows,[]);assert.ok(f.calls.every(call=>call.method!=='thread/queue/add'));
});

test('a refused or uncertain native steer keeps the pending row and is never retried',async t=>{
 const f=fixture(t);await f.queue.observe('thread');f.streaming=true;f.status='inProgress';let attempts=0;
 await assert.rejects(f.queue.sendNow('thread','server_one',{},async()=>{attempts++;throw Error('Lost acknowledgement');},()=>true),/Lost acknowledgement/);
 assert.equal(attempts,1);assert.equal(f.rows.length,2);assert.equal(f.calls.filter(call=>call.method==='thread/queue/delete').length,0);
 await assert.rejects(f.queue.sendNow('thread','server_one',{},async()=>{throw Error('Must not send');},()=>false),error=>error.code==='native_queue_conflict');assert.equal(f.rows.length,2);
});

test('interruption survives initial observation and a live native start wins over a stale turn read',async t=>{
 const f=fixture(t);f.status='interrupted';await f.queue.observe('thread');assert.match(f.queue.read('thread')[0].pausedReason,/Interrupted/);
 f.events.emit('turn/started',{params:{threadId:'thread',turn:{id:'new_turn'}}});assert.equal(f.queue.read('thread')[0].pausedReason,undefined);
 const g=fixture(t);g.status='interrupted';g.beforeReply=async method=>{if(method==='thread/turns/list')g.events.emit('turn/started',{params:{threadId:'thread',turn:{id:'new_turn'}}});};await g.queue.observe('thread');assert.equal(g.queue.read('thread')[0].pausedReason,undefined);
});

test('unknown rich input cannot be silently edited or sent through a lossy native representation',async t=>{
 const f=fixture(t);f.rows=[{id:'future',clientUserMessageId:'original',input:[{type:'text',text:'Known label',text_elements:[{future:'context'}]}]}];assert.equal(await f.queue.observe('thread'),false);
 assert.equal(f.queue.read('thread'),undefined);await assert.rejects(f.queue.remove('thread','future'),error=>error.code==='native_queue_unsupported');assert.equal(f.rows.length,1);
});

test('a queue edit during native admission refuses the stale remove or send before committing',async t=>{
 for(const action of ['remove','sendNow']){
  const f=fixture(t);await f.queue.observe('thread');f.queue.assertAdmission=async()=>{f.rows=[{...f.rows[0],input:[{type:'text',text:'Edited in another view'}]},f.rows[1]];f.events.emit('thread/queue/changed',{params:{threadId:'thread'}});await f.queue.pending.get('thread');};
  const pending=action==='remove'?f.queue.remove('thread','server_one'):f.queue.sendNow('thread','server_one',{},async()=>{throw Error('Stale input must not reach preparation');},()=>true);
  await assert.rejects(pending,error=>error.code==='native_queue_conflict');assert.equal(f.calls.filter(call=>['thread/queue/delete','thread/queue/start'].includes(call.method)).length,0);assert.equal(f.rows.length,2);
 }
});

test('a native priority change during admission cannot be overwritten by an older order',async t=>{
 const f=fixture(t);await f.queue.observe('thread');f.queue.assertAdmission=async()=>{f.rows=[f.rows[1],f.rows[0]];await f.queue.load('thread');};
 await assert.rejects(f.queue.reorder('thread',['server_two','server_one']),error=>error.code==='native_queue_conflict');assert.equal(f.calls.filter(call=>call.method==='thread/queue/reorder').length,0);
});

test('an idle history subscription resumes the original server head instead of skipping it',async t=>{
 const f=fixture(t);f.streaming=true;f.status='interrupted';await f.queue.observe('thread');await f.queue.resume('thread',()=>true);
 assert.deepEqual(f.calls.filter(call=>call.method==='thread/queue/start').map(call=>call.params.queuedSubmissionId),['server_one']);assert.deepEqual(f.rows.map(row=>row.id),['server_two']);
});

test('idle Send now uses atomic start even while native history is streaming',async t=>{
 const f=fixture(t);f.streaming=true;await f.queue.observe('thread');const result=await f.queue.sendNow('thread','server_two',{},()=>{throw Error('An idle subscription must not steer');},()=>true);
 assert.equal(result.kind,'start');assert.equal(result.turnId,'started_turn');assert.deepEqual(f.rows.map(row=>row.id),['server_one']);
});

test('active or unknown authoritative turn state cannot resume a paused server head',async t=>{
 const f=fixture(t);await f.queue.observe('thread');f.status='inProgress';await f.queue.resume('thread',()=>true);assert.equal(f.rows.length,2);
 f.status='future-status';await assert.rejects(f.queue.resume('thread',()=>true),/turn state/);await assert.rejects(f.queue.sendNow('thread','server_one',{},()=>{throw Error('Must not dispatch');},()=>true),/turn state/);assert.equal(f.calls.filter(call=>['thread/queue/start','thread/queue/delete'].includes(call.method)).length,0);
});
