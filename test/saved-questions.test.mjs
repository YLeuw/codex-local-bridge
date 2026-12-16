import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SavedQuestions, parseQuestionReply } from '../src/saved-questions.mjs';
import { BridgeService } from '../src/service.mjs';
import { EventEmitter } from 'node:events';

const call=(id='call1',questions=[{title:'Which option?',options:['A','B']}])=>({type:'response_item',timestamp:'2026-12-03T13:00:00Z',payload:{type:'function_call',name:'request_user_input_async',call_id:id,arguments:JSON.stringify({questions})}});
const reply=(id,index=0)=>({type:'event_msg',payload:{type:'user_message',message:'<send_user_message_question_reply>\n'+JSON.stringify([{questionItemId:JSON.stringify(['request_user_input_async',id,index]),question:'Which option?',answer:'B'}])+'\n</send_user_message_question_reply>'}});

test('a saved flush larger than a page cannot swallow its incoming user message',async t=>{
  const {thread,append}=await fixture(t,[{type:'event_msg',payload:{type:'user_message',message:'Before'}}]);
  const reader=new SavedQuestions();await reader.read(thread,{timeline:true});
  const timeline=reader.files.get(thread.id).timeline,version=timeline.version;
  const user={type:'event_msg',payload:{type:'user_message',client_id:'new-instruction',message:'Do this next'}};
  const tools=Array.from({length:75},(_,n)=>({type:'response_item',payload:{type:'function_call',name:'public_tool',call_id:'tool_'+n,arguments:'{}'}}));
  await append([user,...tools]);await reader.read(thread,{timeline:true});
  assert.equal(timeline.page().items.some(r=>r.item.clientId==='new-instruction'),true);
  assert.equal(timeline.updates(version).items.some(r=>r.item.clientId==='new-instruction'),true);
  assert.equal(timeline.updates(version).items.length,76);
});
async function fixture(t,records=[]) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'codex-bridge-questions-'));
  t.after(async()=>{
    const resolved=await fs.realpath(dir),temp=await fs.realpath(os.tmpdir());
    if(path.dirname(resolved)!==temp||!path.basename(resolved).startsWith('codex-bridge-questions-'))throw new Error('Unexpected cleanup path');
    await fs.rm(resolved,{recursive:true,force:true});
  });
  const file=path.join(dir,'rollout.jsonl'),thread={id:'legacy',path:file};
  const append=async records=>fs.appendFile(file,records.map(r=>JSON.stringify(r)+'\n').join(''));
  await append(records);return {file,thread,append};
}
test('saved async questions are public, incremental and restored beyond a small tail',async t=>{
  const {thread,append}=await fixture(t,[call('call1',[{title:'Één vraag?',options:['Ja','Nee']},{title:'Second question'}])]);
  const reader=new SavedQuestions();let [question]=await reader.read(thread);
  assert.equal(question.params.questions.length,2);assert.equal(question.delivery,'queue');
  assert.equal(question.params.questions[0].question,'Één vraag?');
  assert.equal(question.params.questions[0].id,'["request_user_input_async","call1",0]');
  await append([{type:'response_item',payload:{type:'function_call',name:'private_tool',call_id:'private',arguments:'PRIVATE_ARGUMENTS'}},{type:'response_item',payload:{type:'function_call_output',call_id:'private',output:'PRIVATE_RESULT'}},{type:'response_item',payload:{type:'reasoning',text:'PRIVATE_REASONING'}}]);
  const next=await reader.read(thread);assert.equal(next[0].id,question.id);assert.equal(JSON.stringify(next).includes('PRIVATE_'),false);
  await append([reply('call1')]);question=(await reader.read(thread))[0];assert.equal(question.params.questions.length,1);
  await append([reply('call1',1)]);assert.deepEqual(await reader.read(thread),[]);
});
test('new user instructions supersede stale advisory questions; goal bookkeeping does not',async t=>{
  const {thread,append}=await fixture(t,[call(),{type:'event_msg',payload:{type:'user_message',message:'<codex_internal_context source="goal">Continue</codex_internal_context>'}}]);
  const reader=new SavedQuestions();assert.equal((await reader.read(thread)).length,1);
  await append([{type:'event_msg',payload:{type:'user_message',message:'Please work on this instead'}}]);
  assert.deepEqual(await reader.read(thread),[]);
});
test('saved answers queue the exact native reply once and remain visible until consumed',async t=>{
  const {thread,append}=await fixture(t,[call()]);const receipts={entries:new Map()},reader=new SavedQuestions({receipts});
  const [question]=await reader.read(thread);let deliveries=0,delivered;
  const result=await reader.answer(question.id,{requestId:'receipt_1234567890',answers:{[question.params.questions[0].id]:'B'}},async(threadId,text)=>{deliveries++;delivered=text;return {status:'queued',threadId,queuedId:'queued1'};});
  assert.equal(result.status,'queued');assert.equal(parseQuestionReply(delivered)[0].questionItemId,question.params.questions[0].id);
  assert.equal((await reader.read(thread))[0].status,'queued');
  await assert.rejects(reader.answer(question.id,{answers:{[question.params.questions[0].id]:'A'}},async()=>{deliveries++;}),/already queued/);
  receipts.entries.set('receipt_1234567890',{id:'receipt_1234567890',state:'complete',operation:'approval:'+question.id,result});
  const restarted=new SavedQuestions({receipts});assert.equal((await restarted.read(thread))[0].status,'queued');
  await append([reply('call1')]);assert.deepEqual(await restarted.read(thread),[]);assert.equal(deliveries,1);
});
test('a stale saved answer is rejected after the PC answers first',async t=>{
  const {thread,append}=await fixture(t,[call()]),reader=new SavedQuestions();const [question]=await reader.read(thread);
  await append([reply('call1')]);let delivered=false;
  await assert.rejects(reader.answer(question.id,{answers:{[question.params.questions[0].id]:'B'}},async()=>{delivered=true;}),e=>e.code==='request_resolved');
  assert.equal(delivered,false);
});
test('partial UTF-8 records and oversized private output do not break question recovery',async t=>{
  const {file,thread}=await fixture(t);const reader=new SavedQuestions();
  const raw=Buffer.from(JSON.stringify(call('accent',[{title:'Hé, welke?'}]))+'\n');
  const index=raw.indexOf(Buffer.from('é'))+1;
  await fs.appendFile(file,raw.subarray(0,index));assert.deepEqual(await reader.read(thread),[]);
  await fs.appendFile(file,raw.subarray(index));assert.equal((await reader.read(thread))[0].params.questions[0].question,'Hé, welke?');
  await fs.appendFile(file,JSON.stringify({type:'response_item',payload:{type:'function_call_output',output:'PRIVATE'.repeat(100000)}})+'\n'+JSON.stringify(call('after-large'))+'\n');
  const recovered=await reader.read(thread);assert.equal(recovered.length,2);assert.equal(JSON.stringify(recovered).includes('PRIVATE'),false);
});
test('saved question answers stay usable through an unrelated IDE writer lock',async t=>{
  const {thread}=await fixture(t,[call()]);const rpc=new EventEmitter();rpc.epoch=1;rpc.calls=[];
  rpc.request=async(method,params)=>{
    rpc.calls.push({method,params});
    if(method==='thread/read')return {thread:{...thread,status:{type:'notLoaded'}}};
    if(method==='thread/resume')throw new Error('another active writer');
    if(method==='thread/turns/list'||method==='thread/items/list')return {data:[]};
    if(method==='thread/queue/add')return {queuedSubmission:{id:'queued1'}};
    return {};
  };
  const service=new BridgeService(rpc,{workspaces:[]});const detail=await service.read('legacy');assert.equal(detail.controlled,false);
  const question=detail.approvals[0];assert.ok(question);
  await assert.rejects(service.answer(question.id, {
    requestId: 'revoked_1234567890',
    answers: { [question.params.questions[0].id]: 'A' }
  }, () => { throw Object.assign(Error('revoked'), { code: 'device_not_approved' }); }),
  { code: 'device_not_approved' });
  assert.equal(rpc.calls.some(c => c.method === 'thread/queue/add'), false);
  const result=await service.answer(question.id,{requestId:'receipt_1234567890',answers:{[question.params.questions[0].id]:'B'}});
  assert.equal(result.status,'queued');
  const queued=rpc.calls.find(c=>c.method==='thread/queue/add');assert.equal(parseQuestionReply(queued.params.input[0].text)[0].answer,'B');
  assert.equal(rpc.calls.some(c=>c.method==='turn/steer'),false);
});

test('saved tool details read only the matched public input and output by byte offset',async t=>{
  const record=payload=>({type:'response_item',timestamp:'2026-12-03T13:00:00Z',payload});
  const {thread,append}=await fixture(t,[
    record({type:'reasoning',text:'PRIVATE'}),
    {type:'event_msg',payload:{type:'user_message',message:'Eén vraag'}},
    record({type:'custom_tool_call',call_id:'abc',name:'exec',input:'text("Café")'})
  ]);
  const reader=new SavedQuestions();
  await reader.read(thread,{timeline:true});
  const timeline=reader.files.get(thread.id).timeline;
  const row=timeline.page().items[0].item;
  assert.equal(row.status,'Running');
  assert.deepEqual(await timeline.details(thread.path,row.id),{input:'text("Café")',output:null});
  const large='x'.repeat(300000)+' actual last line';
  await append([record({type:'custom_tool_call_output',call_id:'abc',output:[{type:'text',text:large}]}),
    record({type:'function_call',name:'exec_command',call_id:'def',arguments:'{"cmd":"Get-Date"}'}),
    record({type:'function_call_output',call_id:'def',output:'next result'})]);
  await reader.read(thread,{timeline:true});
  assert.equal(row.status,'Finished');assert.ok(row.hasOutput);
  assert.match((await timeline.details(thread.path,row.id)).output,/actual last line$/);
  const latest=timeline.page().items[0].item;
  assert.equal((await timeline.details(thread.path,latest.id)).output,'next result');
  assert.doesNotMatch(JSON.stringify(timeline.page()),/PRIVATE|actual last line/);
});
test('saved conversation cursors stay stable when a live tool is appended',async t=>{
  const {thread,append}=await fixture(t,Array.from({length:53},(_,i)=>({type:'event_msg',payload:{type:'agent_message',message:'Message '+i,phase:'commentary'}})));
  const reader=new SavedQuestions();await reader.read(thread,{timeline:true});
  const timeline=reader.files.get(thread.id).timeline,first=timeline.page();
  assert.equal(first.items.length,50);
  await append([call()]);await reader.read(thread,{timeline:true});
  const previous=timeline.page(first.nextCursor);
  assert.equal(previous.items.length,3);assert.equal(previous.nextCursor,null);
  assert.equal(previous.items.at(-1).item.text,'Message 0');
});

test('expanded saved shell output formats each polling receipt before joining and preserves printed JSON',async t=>{
  const record=payload=>({type:'response_item',payload});
  for(const [suffix,first,last,expected]of [
    ['empty','Script running with cell ID cell:1\nWall time 1 seconds\nOutput:\n','Script completed\nWall time 2 seconds\nOutput:\n',''],
    ['json',JSON.stringify({chunk_id:'first',session_id:1,output:'{}\n',exit_code:null}),JSON.stringify({chunk_id:'last',exit_code:0,output:'{}'}),'{}\n\n{}']
  ]){
    const {thread}=await fixture(t,[
      record({type:'custom_tool_call',call_id:'exec_'+suffix,name:'exec',input:'text(await tools.exec_command({cmd:"echo json"}))'}),
      record({type:'custom_tool_call_output',call_id:'exec_'+suffix,output:[{type:'text',text:first}]}),
      record({type:'function_call',call_id:'wait_'+suffix,name:'wait',arguments:JSON.stringify(suffix==='empty'?{cell_id:'cell:1'}:{session_id:1})}),
      record({type:'function_call_output',call_id:'wait_'+suffix,output:[{type:'text',text:last}]})
    ]);
    const reader=new SavedQuestions();await reader.read(thread,{timeline:true});
    const timeline=reader.files.get(thread.id).timeline,row=timeline.rows.find(entry=>entry.item.toolTitle==='Shell');
    const details=await timeline.details(thread.path,row.item.id);
    assert.equal(details.display.output,expected);assert.ok(details.output.length>0,'Raw receipts remain available');
  }
});
