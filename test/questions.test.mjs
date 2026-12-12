import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BridgeService } from '../src/service.mjs';

const questions = [
  {id:'choice',header:'Color',question:'Which color?',isOther:true,options:[{label:'Red',description:'Warm'},{label:'Blue',description:'Cool'}]},
  {id:'details',header:'Details',question:'Any details?',isSecret:true}
];
function fixture() {
  const rpc=new EventEmitter();rpc.epoch=1;rpc.sent=[];
  rpc.respond=async(id,result)=>rpc.sent.push({id,result});
  const service=new BridgeService(rpc,{workspaces:[]});
  const ask=(id=0,qs=questions)=>{
    rpc.emit('request',{id,method:'item/tool/requestUserInput',params:{threadId:'thread1',turnId:'turn1',itemId:'item'+id,questions:qs,isBlocking:true}});
    return [...service.approvals.values()].find(a=>a.rpcId===id);
  };
  return {rpc,service,ask};
}
test('phone answers resolve the exact backend request only after confirmation',async()=>{
  const {rpc,service,ask}=fixture(), question=ask('server/request:0');
  let confirmed=false;
  const answer=service.answer(question.id,{answers:{choice:'Green',details:'private'}}).then(v=>{confirmed=true;return v;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(confirmed,false);assert.equal(service.approvals.get(question.id).status,'sending');
  assert.equal(rpc.sent[0].id,'server/request:0');
  assert.equal(rpc.sent[0].result.answers.choice.answers[0],'Green');
  assert.equal(rpc.sent[0].result.answers.details.answers[0],'private');
  await assert.rejects(service.answer(question.id,{answers:{choice:'Blue',details:'other'}}),/already sent/);
  rpc.emit('notification',{method:'serverRequest/resolved',params:{threadId:'thread1',requestId:'server/request:0'}});
  assert.deepEqual(await answer,{status:'answered'});assert.equal(service.approvals.size,0);assert.equal(rpc.sent.length,1);
});
test('empty or invalid answers send nothing and leave all questions pending',async()=>{
  const {rpc,service,ask}=fixture(), question=ask();
  for(const answers of [{choice:'Red'},{choice:' ',details:'ok'},{choice:'Blue',details:'x'.repeat(5001)}]) {
    await assert.rejects(service.answer(question.id,{answers}),/Answer each question/);
  }
  const choiceOnly=ask(2,[{...questions[0],isOther:false}]);
  await assert.rejects(service.answer(choiceOnly.id,{answers:{choice:'Green'}}),/listed options/);
  assert.equal(rpc.sent.length,0);assert.equal(question.status,'pending');
});
test('answering in VS Code removes the phone question and rejects a stale phone submit',async()=>{
  const {rpc,service,ask}=fixture(), question=ask();const events=[];service.on('event',e=>events.push(e));
  rpc.emit('notification',{method:'serverRequest/resolved',params:{threadId:'thread1',requestId:0}});
  assert.equal(service.approvals.size,0);
  assert.ok(events.some(e=>e.method==='bridge/requestResolved'&&e.params.id===question.id));
  await assert.rejects(service.answer(question.id,{answers:{choice:'Red',details:'ok'}}),e=>e.code==='request_resolved');
  assert.equal(rpc.sent.length,0);
});
test('replays keep a question identity; reused backend IDs cannot be answered by an old tab',async()=>{
  const {rpc,service,ask}=fixture(), question=ask();
  assert.equal(ask().id,question.id);
  rpc.emit('disconnected');const replacement=ask();
  assert.notEqual(question.id,replacement.id);
  await assert.rejects(service.answer(question.id,{answers:{choice:'Red',details:'ok'}}),e=>e.code==='request_resolved');
  assert.equal(rpc.sent.length,0);
});
test('disconnect during an answer reports uncertainty instead of success',async()=>{
  const {rpc,service,ask}=fixture(), question=ask();
  const answer=service.answer(question.id,{answers:{choice:'Red',details:'ok'}});
  const rejected=assert.rejects(answer,e=>e.code==='delivery_unknown');
  rpc.emit('disconnected');await rejected;
  assert.equal(service.approvals.size,0);assert.equal(service.answering.size,0);assert.equal(rpc.sent.length,0);
});
test('numeric and string server request IDs remain distinct',async()=>{
  const {rpc,service,ask}=fixture(), numeric=ask(0), string=ask('0');
  assert.notEqual(numeric.id,string.id);assert.equal(service.approvals.size,2);
  rpc.emit('notification',{method:'serverRequest/resolved',params:{threadId:'thread1',requestId:0}});
  assert.equal(service.approvals.has(string.id),true);assert.equal(service.approvals.has(numeric.id),false);
});
test('a web restart keeps question IDs stable only for the same live engine and request',()=>{
  const message={id:0,method:'item/tool/requestUserInput',params:{threadId:'thread1',turnId:'turn1',itemId:'question1',questions,isBlocking:true}};
  const first=new FakeQuestionRpc(),second=new FakeQuestionRpc(),replacement=new FakeQuestionRpc();
  const a=new BridgeService(first,{workspaces:[]},{requestScope:'engine_1_started_at_1'});
  const b=new BridgeService(second,{workspaces:[]},{requestScope:'engine_1_started_at_1'});
  const c=new BridgeService(replacement,{workspaces:[]},{requestScope:'engine_2_started_at_2'});
  first.emit('request',message);second.emit('request',message);replacement.emit('request',message);
  assert.equal([...a.approvals.keys()][0],[...b.approvals.keys()][0]);assert.notEqual([...a.approvals.keys()][0],[...c.approvals.keys()][0]);
});
class FakeQuestionRpc extends EventEmitter {constructor(){super();this.epoch=1;}}

test('phone permission approval grants only the exact requested access for the current turn',async()=>{
  const {rpc,service}=fixture();
  const permissions={network:{enabled:true},fileSystem:{read:null,write:['/fixture'],entries:[{path:{type:'glob_pattern',pattern:'/fixture/**/*.txt'},access:'write'}],globScanMaxDepth:3}};
  rpc.emit('request',{id:'permission-request',method:'item/permissions/requestApproval',params:{threadId:'thread1',turnId:'turn1',permissions}});
  const request=[...service.approvals.values()][0];
  for(const body of [{decision:'accept',scope:'session'},{decision:'accept',permissions:{network:{enabled:true}}},{decision:'acceptForSession'}])await assert.rejects(service.answer(request.id,body),/Allow for this turn/);
  assert.equal(rpc.sent.length,0);
  const result=service.answer(request.id,{decision:'accept'});await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(rpc.sent[0],{id:'permission-request',result:{permissions,scope:'turn'}});
  assert.notStrictEqual(rpc.sent[0].result.permissions.fileSystem,permissions.fileSystem);
  rpc.emit('notification',{method:'serverRequest/resolved',params:{threadId:'thread1',requestId:'permission-request'}});
  assert.deepEqual(await result,{status:'answered'});
});

test('unknown permission formats cannot be granted but can always be declined',async()=>{
  const {rpc,service}=fixture();
  rpc.emit('request',{id:'new-permission',method:'item/permissions/requestApproval',params:{threadId:'thread1',permissions:{futureAccess:{all:true}}}});
  const request=[...service.approvals.values()][0];
  await assert.rejects(service.answer(request.id,{decision:'accept'}),/originating Codex app/);assert.equal(rpc.sent.length,0);
  const answer=service.answer(request.id,{decision:'decline'});await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(rpc.sent[0].result,{permissions:{},scope:'turn'});
  rpc.emit('notification',{method:'serverRequest/resolved',params:{threadId:'thread1',requestId:'new-permission'}});
  await answer;
});

test('command approval choices follow native available decisions instead of inventing a wider grant',async()=>{
  const {rpc,service}=fixture();
  rpc.emit('request',{id:'command-approval',method:'item/commandExecution/requestApproval',params:{threadId:'thread1',command:'echo fixture',availableDecisions:['acceptForSession','cancel']}});
  const request=[...service.approvals.values()][0];
  await assert.rejects(service.answer(request.id,{decision:'accept'}),/available approval/);assert.equal(rpc.sent.length,0);
  const answer=service.answer(request.id,{decision:'acceptForSession'});await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(rpc.sent[0].result,{decision:'acceptForSession'});
  rpc.emit('notification',{method:'serverRequest/resolved',params:{threadId:'thread1',requestId:'command-approval'}});await answer;
});

test('an incomplete owner snapshot cannot turn a missing callback into a fresh actionable approval',async()=>{
  const {rpc,service}=fixture();
  rpc.emit('request',{id:JSON.stringify(['owner','native',0]),method:'item/permissions/requestApproval',params:{threadId:'thread1',permissions:{network:{enabled:true}}}});
  const request=[...service.approvals.values()][0];
  rpc.emit('requestsSnapshot',{ownerId:'native',threadIds:['thread1'],requestIds:[],complete:false});
  assert.equal(service.approvals.get(request.id).status,'unverified');
  await assert.rejects(service.answer(request.id,{decision:'accept'}));assert.equal(rpc.sent.length,0);
  rpc.emit('requestsSnapshot',{ownerId:'native',threadIds:['thread1'],requestIds:[],complete:true});assert.equal(service.approvals.size,0);
});
