import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LiveState,historyAddedVisibleItems } from '../public/live-state.js';
import { RolloutActivity, ThreadStreams } from '../src/thread-streams.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));

test('a concurrent live item is not evidence that an invisible older history page added content',()=>{
  const before=new Set(['known']),after=new Set(['known','live']);
  assert.equal(historyAddedVisibleItems([{item:{id:'hidden'}}],before,after),false);
  assert.equal(historyAddedVisibleItems([{item:{id:'known'}}],before,after),false);
  after.add('earlier');assert.equal(historyAddedVisibleItems([{item:{id:'earlier'}}],before,after),true);
});
async function until(predicate, timeout = 3000) {
  const end=Date.now()+timeout;
  while(!predicate()) { if(Date.now()>end)throw new Error('Expected stream update did not arrive');await sleep(10); }
}
function fixture(t) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codex-bridge-stream-'));
  t.after(()=>{
    const resolved=fs.realpathSync(directory),temp=fs.realpathSync(os.tmpdir());
    if(path.dirname(resolved)!==temp||!path.basename(resolved).startsWith('codex-bridge-stream-'))throw new Error('Unexpected cleanup target');
    fs.rmSync(resolved,{recursive:true,force:true});
  });
  return path.join(directory,'rollout.jsonl');
}
const line=(type,payload)=>JSON.stringify({type,payload})+'\n';

test('streamed messages and command output survive an older in-flight snapshot',()=>{
  const live=new LiveState();
  live.event({streamId:'server1',revision:4,method:'item/agentMessage/delta',params:{itemId:'message1',delta:'Hello'}});
  live.snapshot([{id:'message1',type:'agentMessage',text:'Hel'}],3);
  assert.equal(live.items.get('message1').text,'Hello');
  live.event({streamId:'server1',revision:5,method:'item/commandExecution/outputDelta',params:{itemId:'command1',delta:'first\n'}});
  live.event({streamId:'server1',revision:6,method:'item/commandExecution/outputDelta',params:{itemId:'command1',delta:'second\n'}});
  assert.equal(live.items.get('command1').aggregatedOutput,'first\nsecond\n');
  live.snapshot([{id:'command1',type:'commandExecution',aggregatedOutput:'first\n'}],5);
  assert.equal(live.items.get('command1').aggregatedOutput,'first\nsecond\n');
  live.event({streamId:'server1',revision:7,method:'item/completed',params:{item:{id:'message1',type:'agentMessage',text:'Hello world'}}});
  assert.equal(live.items.get('message1').text,'Hello world');assert.equal(live.items.size,2);
});

test('a reconnect to a restarted server can reconcile missed text without repeating it',()=>{
  const live=new LiveState();
  live.event({streamId:'old',revision:100,method:'item/agentMessage/delta',params:{itemId:'m1',delta:'First'}});
  live.envelope({streamId:'new',revision:1});
  live.snapshot([{id:'m1',type:'agentMessage',text:'First and missed text'}],2);
  live.event({streamId:'new',revision:3,method:'item/agentMessage/delta',params:{itemId:'m1',delta:'.'}});
  assert.equal(live.items.get('m1').text,'First and missed text.');
  assert.equal(live.event({streamId:'new',revision:4,method:'item/started',params:{item:{id:'hidden',type:'reasoning',text:'private'}}}),false);
});

test('a current snapshot restores the prefix when joining a response after it started',()=>{
  const live=new LiveState();
  live.event({streamId:'server1',revision:4,method:'item/agentMessage/delta',params:{itemId:'m1',delta:'world'}});
  live.snapshot([{id:'m1',type:'agentMessage',text:'Hello world'}],5);
  live.event({streamId:'server1',revision:6,method:'item/agentMessage/delta',params:{itemId:'m1',delta:'!'}});
  assert.equal(live.items.get('m1').text,'Hello world!');
});

test('a latest-user anchor stays in chronological order when earlier tool pages are loaded',()=>{
  const live=new LiveState();
  live.snapshot([{id:'saved-row-1',type:'userMessage'},{id:'saved-row-101',type:'savedToolCall'}],1);
  live.snapshot([{id:'saved-row-60',type:'savedToolCall'}],2);live.orderSaved();
  assert.deepEqual([...live.items.keys()],['saved-row-1','saved-row-60','saved-row-101']);
});

test('native history replaces a latest-user anchor without displaying the instruction twice',()=>{
  const live=new LiveState();live.snapshot([{id:'bridge-user-client',type:'userMessage',clientId:'client'}],1);
  live.snapshot([{id:'native-id',type:'userMessage',clientId:'client'}],2);live.orderSaved();
  assert.deepEqual([...live.items.keys()],['native-id']);
});

test('confirmed native identities replace projected duplicates in an already-open view',()=>{
  const live=new LiveState();live.snapshot([{id:'item-2',type:'agentMessage',text:'Reply'},{id:'raw-live-user',type:'userMessage',clientId:'client'}],1);
  live.snapshot([{id:'native-message',bridgeLegacyId:'item-2',type:'agentMessage',text:'Reply'},{id:'bridge-user-stable',bridgeIdentity:true,type:'userMessage',clientId:'client'}],2);live.orderSaved();
  assert.deepEqual([...live.items.keys()],['native-message','bridge-user-stable']);
});

test('a late identity alias cannot remove a newer projected record',()=>{
  const live=new LiveState();live.snapshot([{id:'item-2',type:'agentMessage',text:'Newer projected reply'}],5);
  live.snapshot([{id:'old-native',bridgeLegacyId:'item-2',type:'agentMessage',text:'Older reply'}],2);
  assert.equal(live.items.get('item-2').text,'Newer projected reply');
});

test('controlled legacy history refreshes identities on file commits without observing a foreign writer',async t=>{
  const file=fixture(t);fs.writeFileSync(file,'{}\n');let revision=0,text='Before';
  const streams=new ThreadStreams({interval:10,revision:()=>++revision,read:async()=>({thread:{id:'thread',path:file},controlled:true,nativeIdentityRefresh:true,items:[{id:'m',type:'agentMessage',text}]})});
  t.after(()=>streams.stop());const events=[];streams.subscribe('thread',event=>events.push(event));await until(()=>events.length>0);
  text='Committed';fs.appendFileSync(file,'{}\n');await until(()=>events.at(-1)?.params.detail.items[0].text==='Committed');
  assert.equal(events.at(-1).params.detail.observed,undefined);
});

test('rollout activity handles partial writes and never exposes reasoning or tool arguments',async t=>{
  const file=fixture(t),activity=new RolloutActivity();
  fs.writeFileSync(file,line('event_msg',{type:'task_started',turn_id:'t1'})+line('response_item',{type:'reasoning',text:'SECRET_REASONING'})+line('response_item',{type:'custom_tool_call',name:'tool',input:'SECRET_ARGUMENT'}));
  let observed=await activity.read(file,fs.statSync(file));
  assert.equal(observed.activeTurn.id,'t1');assert.equal(observed.activity,'Using tools');
  assert.doesNotMatch(JSON.stringify(observed),/SECRET/);
  const completion=line('event_msg',{type:'task_complete',turn_id:'t1'});
  fs.appendFileSync(file,completion.slice(0,20));await activity.read(file,fs.statSync(file));
  assert.equal(activity.value.activeTurn.id,'t1');
  fs.appendFileSync(file,completion.slice(20));observed=await activity.read(file,fs.statSync(file));
  assert.equal(observed.activeTurn,null);assert.equal(observed.activity,'Ready');
});

test('both viewers receive a saved-progress update without reopening or taking its writer',async t=>{
  const file=fixture(t);fs.writeFileSync(file,line('event_msg',{type:'task_started',turn_id:'t1'}));
  let revision=0,text='Before';const reads=[];
  const streams=new ThreadStreams({interval:15,reconcileMs:10000,revision:()=>++revision,read:async(id,options)=>{
    reads.push(options);return {thread:{id,path:file},controlled:false,items:[{id:'m1',type:'agentMessage',text}]};
  }});t.after(()=>streams.stop());
  const a=[],b=[],offA=streams.subscribe('thread1',event=>a.push(event)),offB=streams.subscribe('thread1',event=>b.push(event));
  await until(()=>a.length&&b.length);
  text='After';fs.appendFileSync(file,line('event_msg',{type:'agent_message',phase:'commentary',message:text}));
  await until(()=>a.at(-1)?.params.detail.items[0].text==='After'&&b.at(-1)?.params.detail.items[0].text==='After');
  assert.equal(reads.filter(r=>r.connect).length,1);assert.equal(streams.watches.size,1);
  offA();assert.equal(streams.watches.size,1);offB();assert.equal(streams.watches.size,0);
});

test('file growth during a snapshot read is reconciled on the next tick',async t=>{
  const file=fixture(t);fs.writeFileSync(file,'{}\n');let revision=0,reads=0,release;
  const streams=new ThreadStreams({interval:15,reconcileMs:10000,revision:()=>++revision,read:async(id)=>{
    reads++;const count=reads;if(count===2)await new Promise(r=>release=r);
    return {thread:{id,path:file},controlled:false,items:[{id:'m1',type:'agentMessage',text:String(count)}]};
  }});t.after(()=>streams.stop());const events=[];streams.subscribe('thread1',e=>events.push(e));
  await until(()=>release);fs.appendFileSync(file,'{}\n');release();
  await until(()=>reads>=3);assert.ok(events.some(e=>e.params.detail?.items[0].text==='3')||reads>=3);
});

test('a queue push overtakes an in-flight history read and survives its older snapshot',async t=>{
  let revision=0, reads=0, release;
  const queue={data:[{id:'fresh'}]}, events=[];
  const streams=new ThreadStreams({revision:()=>++revision,readQueue:async()=>queue,read:async()=>{
    reads++;await new Promise(r=>{release=r;});
    return {thread:{id:'t'},controlled:true,items:[],queue:{data:[]}};
  }});
  t.after(()=>streams.stop());streams.subscribe('t',e=>events.push(e));
  streams.queueChanged('t');
  await until(()=>events.some(e=>e.method==='bridge/queueSnapshot'));
  release();
  await until(()=>events.some(e=>e.method==='bridge/threadSnapshot'));
  assert.equal(reads,1);
  assert.deepEqual(events.at(-1).params.detail.queue,queue);
});

test('changing owners discards pending queue and history reads for that chat',async t=>{
  let revision=0,releaseHistory,releaseQueue;
  const events=[];
  const streams=new ThreadStreams({interval:1,revision:()=>++revision,
    readQueue:()=>new Promise(resolve=>{releaseQueue=()=>resolve({data:[{id:'former'}]});}),
    read:async id=>{
      const owner=releaseHistory?'current':'former';
      if(!releaseHistory)await new Promise(resolve=>{releaseHistory=resolve;});
      return {thread:{id},controlled:true,items:[],queue:{data:[{id:owner}]}};
    }});
  t.after(()=>streams.stop());
  streams.subscribe('t',event=>events.push(event));
  streams.queueChanged('t');
  streams.reset('t');
  releaseQueue();
  releaseHistory();
  await until(()=>events.some(e=>e.params.detail?.queue.data[0].id==='current'));
  assert.deepEqual(events.map(e=>(e.params.detail||e.params).queue.data[0].id),['current']);
});

test('a returning viewer cannot act on a cached queue before reconciliation',async t=>{
  let revision=0;
  const first=[],second=[];
  const streams=new ThreadStreams({revision:()=>++revision,
    readQueue:async()=>({data:[{id:'fresh'}]}),
    read:async id=>({thread:{id},controlled:true,items:[],queue:{data:[{id:'cached'}]}})});
  t.after(()=>streams.stop());
  streams.subscribe('t',event=>first.push(event));
  await until(()=>first.length);
  streams.subscribe('t',event=>second.push(event));
  assert.deepEqual(second[0].params.detail.queue.data,[]);
  assert.ok(second[0].params.detail.queue.error);
  assert.equal(first[0].params.detail.queue.data[0].id,'cached');
  await until(()=>second.some(e=>e.params.queue?.data[0]?.id==='fresh'));
});
