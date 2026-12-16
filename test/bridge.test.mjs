import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Journal } from '../src/journal.mjs';
import { BridgeService } from '../src/service.mjs';
import { EventEmitter } from 'node:events';

function removeTestDirectory(dir) {
  const resolved = fs.realpathSync(dir), temp = fs.realpathSync(os.tmpdir());
  if (path.dirname(resolved) !== temp || !path.basename(resolved).startsWith('codex-bridge-')) throw new Error('Refusing to delete an unexpected path');
  fs.rmSync(resolved, { recursive: true, force: true });
}

test('a repeated remote action executes once, including after a bridge restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-receipt-'));
  t.after(() => removeTestDirectory(dir));
  const file = path.join(dir, 'receipts.jsonl'); const j = new Journal(file); let calls = 0;
  const action = async () => { calls++; await new Promise(r => setTimeout(r, 10)); return { turnId: 'turn1' }; };
  const [a,b] = await Promise.all([j.run('request_1234567890', 'send:t1', { text: 'hello' }, action), j.run('request_1234567890', 'send:t1', { text: 'hello' }, action)]);
  assert.deepEqual(a,b); assert.equal(calls,1);
  assert.deepEqual(await new Journal(file).run('request_1234567890', 'send:t1', { text: 'hello' }, action), a);
  assert.equal(calls,1);
  await assert.rejects(j.run('request_1234567890', 'send:t1', { text: 'different' }, action), /different action/);
});

test('an uncertain action is never automatically repeated', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-uncertain-'));
  t.after(() => removeTestDirectory(dir));
  const file = path.join(dir, 'receipts.jsonl'); const j = new Journal(file); let calls = 0;
  const action = async () => { calls++; throw new Error('connection lost after send'); };
  await assert.rejects(j.run('uncertain_123456789', 'send:t1', {}, action));
  await assert.rejects(new Journal(file).run('uncertain_123456789', 'send:t1', {}, action), /may have been delivered/);
  assert.equal(calls,1);
});
test('legacy native preflight refusal is reconciled append-only under its original identity, never a transport uncertainty',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-bridge-reconcile-'));t.after(()=>removeTestDirectory(dir));
 const file=path.join(dir,'receipts.jsonl'),j=new Journal(file),id='native_recovery_12345',operation='native-fallback:thread',input={signature:'original'};
 await assert.rejects(j.run(id,operation,input,async()=>{throw Error('This failed message has unsupported or additional context. Retry it in VS Code to preserve that context.');}));
 assert.equal(await j.reconcileNativeValidationRejection(id,operation,{signature:'edited'}),false);
 assert.equal(await j.reconcileNativeValidationRejection(id,operation,input),true);
 const lines=fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
 assert.equal(lines.at(-2).state,'uncertain');assert.equal(lines.at(-1).state,'rejected');
 assert.equal(lines.at(-1).reconciliation.originalError,lines.at(-2).error);
 let sends=0;await j.run(id,operation,input,async()=>{sends++;return {status:'queued'};});
 await new Journal(file).run(id,operation,input,async()=>{sends++;});assert.equal(sends,1);
 await assert.rejects(j.run('native_transport_123',operation,input,async()=>{throw Error('Connection lost after send');}));
 assert.equal(await j.reconcileNativeValidationRejection('native_transport_123',operation,input),false);
});

class FakeRpc extends EventEmitter {
  constructor() { super(); this.epoch=1; this.calls=[]; }
  async request(method, params) {
    this.calls.push({method,params});
    if (method === 'thread/turns/list') return {data:[{id:'current',status:'inProgress'}]};
    return {};
  }
}

test('Queue prefers native admission and only known pre-admission refusals can use the server fallback',async t=>{
 const rpc=new FakeRpc(),base=rpc.request.bind(rpc),calls=[];rpc.request=async(method,params)=>method==='thread/queue/add'?(rpc.calls.push({method,params}),{queuedSubmission:{id:'fallback'}}):base(method,params);
 let failure;
 const service=new BridgeService(rpc,{workspaces:[],nativeQueueAdmission:true},{editorHosts:{admitQueue:async request=>{calls.push(request);if(failure)throw Object.assign(Error('Fixture refusal'),{code:failure});return {status:'queued',messageId:request.id,revision:'a'.repeat(64)};}}});t.after(()=>service.dispose());
 const request={mode:'queue',text:'Native first',requestId:'original_request'};
 assert.deepEqual(await service.send('owned',request),{threadId:'owned',queuedId:request.requestId,status:'queued',source:'native'});assert.deepEqual(calls,[{threadId:'owned',id:request.requestId,text:request.text,attachments:[]}]);assert.equal(rpc.calls.length,0);
 for(const code of ['delivery_unknown','native_queue_conflict','invalid_native_queue_operation']){failure=code;await assert.rejects(service.send('owned',request),error=>error.code===code);assert.equal(rpc.calls.length,0,'No second delivery route after an unknown or conflicting native result');}
 for(const code of ['native_queue_unsupported','native_queue_busy']){failure=code;assert.equal((await service.send('owned',request)).queuedId,'fallback');}assert.equal(rpc.calls.filter(call=>call.method==='thread/queue/add').length,2);assert.ok(rpc.calls.filter(call=>call.method==='thread/queue/add').every(call=>call.params.clientUserMessageId===request.requestId));
});

test('Queue receipts do not wait for native view attachment and the disabled feature stays inactive',async t=>{
 const rpc=new FakeRpc(),base=rpc.request.bind(rpc),observed=[];rpc.request=async(method,params)=>method==='thread/queue/add'?(rpc.calls.push({method,params}),{queuedSubmission:{id:'pending'}}):base(method,params);
 const service=new BridgeService(rpc,{workspaces:[],nativeServerQueue:true},{editorHosts:{observeServerQueue(id){observed.push(id);return new Promise(()=>{});}}});t.after(()=>service.dispose());
 const receipt=await service.send('owned',{mode:'queue',text:'From the phone',requestId:'original_request'});assert.equal(receipt.queuedId,'pending');assert.deepEqual(observed,['owned']);assert.equal(rpc.calls.filter(call=>call.method==='thread/queue/add').length,1);
 const disabled=new BridgeService(rpc,{workspaces:[],nativeServerQueue:false},{editorHosts:{observeServerQueue(){throw Error('Disabled adapter must not be installed');}}});t.after(()=>disabled.dispose());await disabled.send('owned',{mode:'queue',text:'Still accepted',requestId:'another_request'});
});

test('an observed native server adapter gives both views the same source group order',async t=>{
 const rpc=new FakeRpc();rpc.request=async()=>({data:[{id:'server',clientUserMessageId:'server_client',input:[{type:'text',text:'Server'}]}]});let observed=true;
 const service=new BridgeService(rpc,{workspaces:[],nativeQueueControls:false,nativeServerQueue:true},{editorQueue:{read:async()=>[{id:'editor-local',clientUserMessageId:'local',source:'editor',input:[{type:'text',text:'Native'}]}],errors:new Map()},editorHosts:{serverQueueStatus:()=>({observed})}});t.after(()=>service.dispose());
 assert.deepEqual((await service.queue('thread')).data.map(row=>row.id),['server','editor-local']);observed=false;assert.deepEqual((await service.queue('thread')).data.map(row=>row.id),['editor-local','server']);
});

test('website native Send now uses the original editor preparation channel without requesting its writer',async t=>{
 const rpc=new FakeRpc();rpc.request=async(method,params)=>{rpc.calls.push({method,params});assert.equal(method,'thread/read');return {thread:{id:params.threadId}};};
 const revision='b'.repeat(64),scope={file:'fixture',revision,ids:['original']},calls=[],editorQueue={scope:async()=>scope,failed:async()=>[],load:async()=>{}};
 const editorHosts={status:()=>({writable:true,nativeDispatchVersion:1}),request:async(file,method,params)=>{calls.push({file,method,params});return {status:'sent',kind:params.action,turnId:'native_turn'};}};
 const service=new BridgeService(rpc,{workspaces:[],nativeQueuedDispatch:true},{editorQueue,editorHosts});t.after(()=>service.dispose());
 const result=await service.changeQueued('thread',{queuedId:'editor-original',nativeRevision:revision,action:'steer',expectedTurnId:'running'});
 assert.equal(result.turnId,'native_turn');assert.deepEqual(calls,[{file:'fixture',method:'dispatch',params:{threadId:'thread',id:'original',expectedRevision:revision,action:'steer',expectedTurnId:'running'}}]);assert.deepEqual(rpc.calls.map(call=>call.method),['thread/read']);
 const disabled=new BridgeService(rpc,{workspaces:[]},{editorQueue,editorHosts});t.after(()=>disabled.dispose());await assert.rejects(disabled.changeQueued('thread',{queuedId:'editor-original',nativeRevision:revision,action:'start'}),error=>error.code==='native_queue_unsupported');assert.equal(calls.length,1);
});

test('malformed creation fields are rejected before creating a native thread',async()=>{
  const rpc=new FakeRpc(),service=new BridgeService(rpc,{workspaces:[process.cwd()]});
  for(const body of [{workspace:{},text:'hello'},{workspace:process.cwd(),title:{},text:'hello'},{workspace:process.cwd(),model:[],text:'hello'}])await assert.rejects(service.create(body),/must be text/);
  assert.equal(rpc.calls.length,0);
});
test('Stop refuses a stale turn without interrupting the new one', async () => {
  const rpc = new FakeRpc(), s = new BridgeService(rpc,{workspaces:[process.cwd()]});
  await assert.rejects(s.stop('thread1','stale'), /no longer active/);
  assert.equal(rpc.calls.some(c=>c.method==='turn/interrupt'),false);
});
test('Stop pauses a running goal before interrupting its current response', async () => {
  const rpc = new FakeRpc(); const base = rpc.request.bind(rpc);
  rpc.request = async (m,p) => m==='thread/goal/get' ? (rpc.calls.push({method:m,params:p}),{goal:{status:'active'}}) : base(m,p);
  const s = new BridgeService(rpc,{workspaces:[process.cwd()]});
  const result = await s.stop('thread1','current');
  const pause = rpc.calls.findIndex(c=>c.method==='thread/goal/set');
  const stop = rpc.calls.findIndex(c=>c.method==='turn/interrupt');
  assert.ok(pause>=0&&stop>pause); assert.equal(result.goalPaused,true);
  assert.equal(rpc.calls[pause].params.origin,'user');
});
test('new chats cannot select an unconfigured folder', async () => {
  const rpc = new FakeRpc(), s = new BridgeService(rpc,{workspaces:[process.cwd()]});
  await assert.rejects(s.create({workspace:path.parse(process.cwd()).root,text:'hello'}),/configured workspace/);
  assert.equal(rpc.calls.length,0);
});
test('an active steer carries the exact turn precondition to Codex', async () => {
  const rpc = new FakeRpc();
  const base = rpc.request.bind(rpc);
  rpc.request = async (m,p) => m==='turn/steer' ? (rpc.calls.push({method:m,params:p}),{turnId:'current'}) : base(m,p);
  const s = new BridgeService(rpc,{workspaces:[process.cwd()]});
  const result = await s.send('thread1',{text:'do this next',mode:'steer',expectedTurnId:'current',requestId:'request_1234567890'});
  assert.equal(result.status,'steered');
  assert.equal(rpc.calls.find(c=>c.method==='turn/steer').params.expectedTurnId,'current');
});

test('opening a saved phone view never takes its writer from the primary editor', async () => {
  const rpc=new FakeRpc();let resumed=false;
  rpc.request=async(method,params)=>{
    rpc.calls.push({method,params});
    if(method==='thread/read')return {thread:{id:'thread1',status:{type:resumed?'idle':'notLoaded'}}};
    if(method==='thread/resume'){resumed=true;return {};}
    if(method==='thread/turns/list'||method==='thread/items/list')return {data:[]};
    return {};
  };
  const s=new BridgeService(rpc,{workspaces:[process.cwd()]});
  const detail=await s.read('thread1');assert.equal(detail.controlled,false);assert.equal(detail.thread.status.type,'notLoaded');
  assert.equal(rpc.calls.some(c=>c.method==='thread/resume'),false);
});

test('a real ownership conflict remains readable and still accepts Queue', async () => {
  const rpc=new FakeRpc();
  rpc.request=async(method,params)=>{
    rpc.calls.push({method,params});
    if(method==='thread/read')return {thread:{id:'thread1',status:{type:'notLoaded'}}};
    if(method==='thread/resume')throw new Error('thread already has an active writer');
    if(method==='thread/turns/list'||method==='thread/items/list')return {data:[]};
    if(method==='thread/queue/add')return {queuedSubmission:{id:'queued1'}};
    if(method==='thread/queue/list')return {data:[{id:'queued1'}]};
    return {};
  };
  const s=new BridgeService(rpc,{workspaces:[process.cwd()]});
  assert.equal((await s.read('thread1')).controlled,false);
  const queued=await s.send('thread1',{mode:'queue',text:'Next step',requestId:'request_1234567890'});
  await new Promise(setImmediate);
  assert.equal(queued.status,'queued');assert.equal(rpc.calls.some(c=>c.method==='turn/steer'),false);
});

test('Queue fallback waits an idle minute before starting its existing native submission', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const rpc=new FakeRpc();
  rpc.request=async(method,params)=>{
    rpc.calls.push({method,params});
    if(method==='thread/read')return {thread:{id:params.threadId,status:{type:'idle'}}};
    if(method==='thread/queue/add')return {queuedSubmission:{id:'queued1'}};
    if(method==='thread/queue/list')return {data:[{id:'queued1'}]};
    if(method==='thread/turns/list')return {data:[]};
    return {};
  };
  const s=new BridgeService(rpc,{workspaces:[process.cwd()]});
  await s.send('thread1',{mode:'queue',text:'Next step',requestId:'request_1234567890'});
  await new Promise(setImmediate);
  assert.equal(rpc.calls.some(c=>c.method==='thread/queue/start'),false);
  t.mock.timers.tick(60000);await new Promise(setImmediate);
  assert.equal(rpc.calls.find(c=>c.method==='thread/queue/start').params.queuedSubmissionId,'queued1');
});

test('live running commands are visible before saved history catches up', async () => {
  const rpc=new FakeRpc();
  rpc.request=async(method,params)=>{
    rpc.calls.push({method,params});
    if(method==='thread/read')return {thread:{id:'thread1',status:{type:'active'}}};
    if(method==='thread/turns/list'||method==='thread/items/list')return {data:[]};
    return {};
  };
  const s=new BridgeService(rpc,{workspaces:[process.cwd()]});
  rpc.emit('notification',{method:'turn/started',params:{threadId:'thread1',turn:{id:'live-turn',status:'inProgress'}}});
  rpc.emit('notification',{method:'item/started',params:{threadId:'thread1',turnId:'live-turn',item:{id:'cmd1',type:'commandExecution',command:'Start-Sleep -Seconds 25',status:'inProgress'}}});
  const detail=await s.read('thread1');assert.equal(detail.activeTurn.id,'live-turn');assert.equal(detail.items[0].item.status,'inProgress');
  rpc.emit('notification',{method:'item/completed',params:{threadId:'thread1',turnId:'live-turn',item:{id:'cmd1',type:'commandExecution',status:'completed'}}});
  rpc.emit('notification',{method:'turn/completed',params:{threadId:'thread1',turn:{id:'live-turn',status:'completed'}}});
  assert.equal((await s.read('thread1')).activeTurn,null);
  assert.equal((await s.read('thread1')).items[0].item.status,'completed','Completed events remain visible while saved history catches up');
});

test('native user identity remains stable across projected IDs and retains the original image bytes',async()=>{
  const service=new BridgeService(new FakeRpc(),{workspaces:[]}),content=[{type:'text',text:'Picture'},{type:'image',url:'data:image/png;base64,aGVsbG8='}];
  const live=service.publicItem('thread1',{id:'native-user',type:'userMessage',clientId:'same-submission',content});
  const saved=service.publicItem('thread1',{id:'item-1',type:'userMessage',clientId:'same-submission',content});
  assert.equal(live.id,saved.id);assert.equal(live.clientId,'same-submission');assert.equal(live.content[1].url,saved.content[1].url);
  assert.equal((await service.image('thread1',live.id,0)).bytes.toString(),'hello');
  const other=service.publicItem('thread1',{id:'second-user',type:'userMessage',clientId:'different-submission',content});assert.notEqual(other.id,live.id);
});

test('background saved-progress snapshots never request the other app writer', async () => {
  const rpc=new FakeRpc();
  rpc.request=async(method,params)=>{
    rpc.calls.push({method,params});
    if(method==='thread/read')return {thread:{id:'thread1',status:{type:'notLoaded'}}};
    if(method==='thread/turns/list'||method==='thread/items/list')return {data:[]};
    return {};
  };
  const s=new BridgeService(rpc,{workspaces:[process.cwd()]});
  assert.equal((await s.read('thread1',undefined,{connect:false})).controlled,false);
  assert.equal(rpc.calls.some(c=>c.method==='thread/resume'),false);
});

test('Stop uses an exact live turn without reading historical turns',async()=>{
  const rpc=new FakeRpc(),s=new BridgeService(rpc,{workspaces:[]});
  rpc.emit('notification',{method:'turn/started',params:{threadId:'t',turn:{id:'one',status:'inProgress'}}});
  await s.stop('t','one');
  assert.deepEqual(rpc.calls.map(c=>c.method),['thread/resume','thread/goal/get','turn/interrupt']);
});
test('a conflicting request ID is refused while the first receipt is being flushed',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-bridge-journal-'));
  t.after(()=>removeTestDirectory(dir));
  const journal=new Journal(path.join(dir,'receipts')),id='collision_123456789';
  let release;journal.writing=new Promise(r=>{release=r;});
  let invoked=0;const action=()=>++invoked;
  const first=journal.run(id,'test',{text:'one'},action);
  await assert.rejects(journal.run(id,'test',{text:'two'},action),/different action/);
  const retry=journal.run(id,'test',{text:'one'},action);
  assert.equal(invoked,0);release();
  assert.deepEqual(await Promise.all([first,retry]),[1,1]);
});

test('goal mutations respect native ownership before changing stored goal state',async()=>{
  const rpc=new FakeRpc();
  rpc.request=async(method,params)=>{rpc.calls.push({method,params});throw Error('thread already has an active writer');};
  const service=new BridgeService(rpc,{workspaces:[]});
  await assert.rejects(service.goal('thread1',{action:'edit',objective:'A new objective'}),error=>error.code==='other_owner');
  assert.deepEqual(rpc.calls.map(call=>call.method),['thread/resume']);
});

test('receipt recovery retains request order when a slow Queue completes after a later Stop',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-bridge-receipt-order-'));t.after(()=>removeTestDirectory(dir));const file=path.join(dir,'receipts.jsonl'),journal=new Journal(file);let release,began;const waiting=new Promise(resolve=>began=resolve),queue=journal.run('queue_request_123456','send:thread',{mode:'queue'},async()=>{began();await new Promise(resolve=>release=resolve);return{threadId:'thread',queuedId:'queued',status:'queued'};});await waiting;await new Promise(resolve=>setTimeout(resolve,2));await journal.run('stop_request_1234567','stop:thread',{},async()=>({threadId:'thread',turnId:'last',status:'stop_requested'}));release();await queue;const rows=new Journal(file).entries,queued=rows.get('queue_request_123456'),stopped=rows.get('stop_request_1234567');assert.ok(queued.requestedAt<stopped.requestedAt);assert.ok(queued.at>=stopped.at);assert.equal(fs.readFileSync(file,'utf8').includes('mode'),false);
});
