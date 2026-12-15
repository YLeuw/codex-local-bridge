import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { ROOT, RUNTIME, loadConfig, secrets, webUrl, delay, safeEnv } from '../src/config.mjs';

const config = loadConfig(), { accessToken } = secrets(), url = webUrl(config);
const evidence = { startedAt: new Date().toISOString(), hostname: os.hostname(), scope: 'Short live local verification through the compiled VS Code adapter and independent web controller', physical_phone_verified: false, native_chatgpt_remote_verified: false, twenty_hour_soak_verified: false, tests: [] };
const test = (name, data={}) => { evidence.tests.push({name,passed:true,...data}); console.log('PASS '+name); };
const proofDir = path.join(RUNTIME, 'smoke-workspace'); fs.mkdirSync(proofDir,{recursive:true});
const proof = crypto.randomBytes(20).toString('hex'); fs.writeFileSync(path.join(proofDir,'proof.txt'),proof);
const requestId=()=>crypto.randomUUID();
async function api(endpoint,body,{auth=true,origin}={}) {
  const res = await fetch(url+endpoint,{headers:{...(auth?{Authorization:`Bearer ${accessToken}`}:{ }),...(body?{'Content-Type':'application/json'}:{}),...(origin?{Origin:origin}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  const data=await res.json(); if(!res.ok){const e=new Error(data.error);e.status=res.status;throw e;} return data;
}

// This is the exact executable configured as VS Code's cliExecutable, not a
// second app-server. It exercises Windows inherited stdio and WS forwarding.
const child=spawn(path.join(ROOT,'bin/codex-bridge.exe'),['-c','features.code_mode_host=true','app-server','--analytics-default-enabled'],{cwd:proofDir,windowsHide:true,env:safeEnv(),stdio:['pipe','pipe','pipe']});
const pending=new Map(), seen=[], waiting=[];let seq=0,errors='';
child.stderr.on('data',d=>errors+=d.toString().slice(-2000));
const lines=readline.createInterface({input:child.stdout});
lines.on('line',line=>{
  let m;try{m=JSON.parse(line);}catch{return;}
  if(m.id!==undefined&&!m.method){const p=pending.get(String(m.id));if(p){clearTimeout(p.timer);pending.delete(String(m.id));m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}}
  else {seen.push(m);for(const w of [...waiting])if(w.predicate(m)){clearTimeout(w.timer);waiting.splice(waiting.indexOf(w),1);w.resolve(m);}}
});
child.on('exit',code=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error(`Proxy exited ${code}: ${errors}`));}pending.clear();});
function rpc(method,params={}){const id=++seq;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(String(id));reject(new Error(`${method} timed out: ${errors}`));},60000);pending.set(String(id),{resolve,reject,timer});child.stdin.write(JSON.stringify({id,method,params})+'\n');});}
function event(predicate,ms=90000){const prior=seen.find(predicate);if(prior)return Promise.resolve(prior);return new Promise((resolve,reject)=>{const w={predicate,resolve,timer:setTimeout(()=>{waiting.splice(waiting.indexOf(w),1);reject(new Error('Expected event was not observed.'));},ms)};waiting.push(w);});}
const input=text=>[{type:'text',text}];
let threadId,activeTurn;
try {
  await assert.rejects(api('/api/status',null,{auth:false}),e=>e.status===401);test('Unauthenticated API access denied');
  await assert.rejects(api('/api/status',null,{origin:'https://example.invalid'}),e=>e.status===403);test('Cross-origin access denied');
  const initialized=await rpc('initialize',{clientInfo:{name:'bridge_vscode_transport_test',title:'Bridge transport verification',version:'0.1.0'},capabilities:{experimentalApi:true}});
  child.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');
  assert.ok(initialized.userAgent);test('Compiled VS Code adapter initializes against shared backend');
  const start=await rpc('thread/start',{cwd:proofDir,historyMode:'paginated',sandbox:'read-only',approvalPolicy:'never',model:'gpt-6.2-sol'});threadId=start.thread.id;
  await rpc('thread/name/set',{threadId,name:'BRIDGE-END-TO-END-TEST'});
  const a=await rpc('turn/start',{threadId,input:input('Read proof.txt in your current directory and report its exact contents and the execution hostname. Use a local shell tool. Do not modify files. Keep the answer short.'),effort:'low'});activeTurn=a.turn.id;
  const done=await event(m=>m.method==='turn/completed'&&m.params.threadId===threadId&&m.params.turn.id===activeTurn);
  assert.equal(done.params.turn.status,'completed');
  let detail=await api('/api/threads/'+threadId);
  let text=JSON.stringify(detail.items);
  assert.ok(text.includes(proof),'Local-only random proof was not read');assert.ok(text.includes(os.hostname()),'Execution hostname did not match');
  assert.equal(detail.controlled,true);test('Independent web controller reads the same IDE-side chat and local-only proof',{threadId,turnId:activeTurn});
  const started=await rpc('turn/start',{threadId,input:input('Run a local PowerShell command that prints BRIDGE_WAIT_STARTED, sleeps for 35 seconds using Start-Sleep, then prints BRIDGE_WAIT_FINISHED. Wait for it to finish. Then reply exactly ORIGINAL_WAIT_DONE. Do not modify any files.'),effort:'low'});activeTurn=started.turn.id;
  await event(m=>m.method==='item/started'&&m.params.threadId===threadId&&m.params.turnId===activeTurn&&m.params.item?.type==='commandExecution');
  detail=await api('/api/threads/'+threadId);assert.equal(detail.activeTurn?.id,activeTurn);
  test('Web controller monitors an actively running IDE-side turn without writer conflict',{threadId,turnId:activeTurn});
  const steered=await api(`/api/threads/${threadId}/send`,{requestId:requestId(),mode:'steer',expectedTurnId:activeTurn,text:'Change the final reply for THIS running response: after the command completes reply exactly BRIDGE_LIVE_STEER_OK. Do not start a second wait.'});
  assert.equal(steered.turnId,activeTurn);assert.equal(steered.status,'steered');
  const completed=await event(m=>m.method==='turn/completed'&&m.params.threadId===threadId&&m.params.turn.id===activeTurn,120000);
  assert.equal(completed.params.turn.status,'completed');
  detail=await api('/api/threads/'+threadId);assert.ok(JSON.stringify(detail.items).includes('BRIDGE_LIVE_STEER_OK'));
  test('Web follow-up steers the existing active turn and changes its observed answer',{threadId,turnId:activeTurn});
  const stopStart=await rpc('turn/start',{threadId,input:input('Use your local shell to run PowerShell Start-Sleep -Seconds 90. Wait for it to finish, then reply STOP_TEST_FINISHED_NORMALLY. Do not modify files.'),effort:'low'});activeTurn=stopStart.turn.id;
  await event(m=>m.method==='item/started'&&m.params.threadId===threadId&&m.params.turnId===activeTurn&&m.params.item?.type==='commandExecution');
  await rpc('thread/goal/set',{threadId,objective:'Disposable bridge verification: wait for the user to press Stop. Do not edit files.',status:'active',origin:'user'});
  const stopped=await api(`/api/threads/${threadId}/stop`,{requestId:requestId(),turnId:activeTurn});assert.equal(stopped.status,'stop_requested');
  assert.equal(stopped.goalPaused,true);
  const aborted=await event(m=>m.method==='turn/completed'&&m.params.threadId===threadId&&m.params.turn.id===activeTurn,30000);
  assert.equal(aborted.params.turn.status,'interrupted');
  const goalStopped=await rpc('thread/goal/get',{threadId});assert.equal(goalStopped.goal.status,'paused');
  test('Web Stop interrupts the real running IDE-side turn',{threadId,turnId:activeTurn,status:aborted.params.turn.status});
  test('Web Stop pauses an active goal before interrupting, preventing automatic restart',{threadId,goalStatus:goalStopped.goal.status});
  const {goalRevision}=await api(`/api/threads/${threadId}`);
  const resumed=await api(`/api/threads/${threadId}/resume-goal`,{requestId:requestId(),expectedRevision:goalRevision});
  assert.equal(resumed.status,'goal_resumed');activeTurn=resumed.turnId;
  const resumedGoal=await rpc('thread/goal/get',{threadId});assert.equal(resumedGoal.goal.status,'active');
  assert.equal(resumedGoal.goal.objective,goalStopped.goal.objective);
  assert.equal(resumedGoal.goal.tokenBudget,goalStopped.goal.tokenBudget);
  await api(`/api/threads/${threadId}/stop`,{requestId:requestId(),turnId:activeTurn});
  const rePaused=await rpc('thread/goal/get',{threadId});assert.equal(rePaused.goal.status,'paused');
  test('Web controller resumes the same goal without replacing its objective or budget',{threadId,turnId:activeTurn,goalStatus:rePaused.goal.status});
  const phone=await api('/api/threads',{requestId:requestId(),workspace:config.workspaces[0],title:'BRIDGE-PHONE-START-TEST',text:'Reply exactly BRIDGE_PHONE_START_OK. Do not use tools or modify files.',model:'gpt-6.2-sol'});
  const until=Date.now()+60000;let phoneDetail;
  while(Date.now()<until){phoneDetail=await api('/api/threads/'+phone.threadId);if(phoneDetail.turns.some(t=>t.id===phone.turnId&&t.status==='completed'))break;await delay(1000);}
  assert.ok(JSON.stringify(phoneDetail.items).includes('BRIDGE_PHONE_START_OK'));
  test('Web controller starts a new local chat and reads its completed answer',{threadId:phone.threadId,turnId:phone.turnId});
  evidence.success=true;
} catch(e) {
  evidence.success=false;evidence.error=e.message;console.error('FAIL '+e.message);process.exitCode=1;
  if(threadId&&activeTurn){try{await rpc('turn/interrupt',{threadId,turnId:activeTurn});}catch{}}
} finally {
  evidence.finishedAt=new Date().toISOString();
  fs.writeFileSync(path.join(RUNTIME,'verification.json'),JSON.stringify(evidence,null,2));
  for(const w of waiting)clearTimeout(w.timer);
  child.stdin.end();
  const safety=setTimeout(()=>child.kill(),5000);safety.unref();
}
