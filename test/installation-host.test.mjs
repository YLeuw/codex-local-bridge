import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {EventEmitter} from 'node:events';
import net from 'node:net';
import {createInstallation,stagePayload,activatePayload,readInstallation} from '../src/installation-payload.mjs';
import {atomicJson,setLifecycle,lifecycleState,reclaimAbandonedMaintenance} from '../src/install-files.mjs';
import {hostPipe,controlHost,InstallationHost} from '../src/installation-control.mjs';
import {OwnedGuardian} from '../src/installation-guardian.mjs';
import {quiesceWriters} from '../src/lifecycle-quiescence.mjs';
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
async function fixture(t){const base=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-owned-host-'));t.after(async()=>{const real=await fs.realpath(base),parent=await fs.realpath(os.tmpdir());if(path.dirname(real)!==parent||!path.basename(real).startsWith('bridge-owned-host-'))throw Error('Unexpected fixture');await fs.rm(real,{recursive:true,force:true});});const root=path.join(base,'installation é');await createInstallation(root);return {base,root};}
async function bundle(base,version){const directory=path.join(base,'bundle-'+version);await fs.mkdir(directory);const data=Buffer.from('synthetic '+version);await fs.writeFile(path.join(directory,'app.mjs'),data);const manifest={format:1,version,sourceCommit:'a'.repeat(40),distribution:'source-only',dataSchema:1,files:[{name:'app.mjs',bytes:data.length,sha256:hash(data)}]},raw=JSON.stringify(manifest);await fs.writeFile(path.join(directory,'payload-manifest.json'),raw);return {directory,sha:hash(raw)};}
async function freePort(){const server=net.createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;}

test('guardian persists Stop before retiring owned web and never restarts it from recovery ticks',async t=>{
 const {root,base}=await fixture(t),b=await bundle(base,'1.0.0'),record=await stagePayload(root,b.directory,b.sha),state=await readInstallation(root);await atomicJson(path.join(root,'installation.json'),{...state,active:record});await atomicJson(path.join(root,'data/config.json'),{webPort:await freePort(),keepAwake:'never'});let started=0,alive=false;
 const port={start(){started++;alive=true;const child=new EventEmitter();child.pid=12345;queueMicrotask(()=>child.emit('spawn'));return child;},async creation(){return 'synthetic-creation';},async inspect(){return {alive,owned:alive};},power(){throw Error('No power hold requested');}};
 const guardian=new OwnedGuardian({root,port,fetchImpl:async(_url,options)=>{if(_url.endsWith('quiesce')){assert.equal((await lifecycleState(root)).desired,'stopped');alive=false;return Response.json({installationId:state.id,pid:12345,role:'web',payloadId:record.id});}throw Error('Synthetic offline web');}});await guardian.readState();guardian.token='a'.repeat(43);
 await setLifecycle(root,'stopped');await guardian.tick();assert.equal(started,0);
 await setLifecycle(root,'running');await guardian.tick();assert.equal(started,1);
 await guardian.command({installationId:state.id,token:guardian.token,command:'stop'});assert.equal(alive,false);assert.equal((await lifecycleState(root)).desired,'stopped');await guardian.tick();assert.equal(started,1);
 await assert.rejects(guardian.command({installationId:state.id,token:'wrong',command:'launch',payloadId:record.id}),/Invalid host request/);assert.equal(started,1);
});

test('uncertain process identity is retained without sending quiesce or killing a process',async t=>{
 const {root}=await fixture(t),state=await readInstallation(root);await atomicJson(path.join(root,'data/config.json'),{webPort:49999});await atomicJson(path.join(root,'data/web-owner.json'),{pid:12345,node:'synthetic-node',script:'synthetic-script',creation:'original'});let requests=0;
 const guardian=new OwnedGuardian({root,port:{async inspect(){return {alive:true,owned:false};}},fetchImpl:async()=>{requests++;throw Error('Must not contact an unverified process');}});await guardian.readState();guardian.token='a'.repeat(43);await assert.rejects(guardian.command({installationId:state.id,token:guardian.token,command:'stop'}),/ownership is uncertain/);assert.equal(requests,0);assert.equal((await lifecycleState(root)).desired,'stopped');
});

test('abandoned maintenance recovery removes only an unchanged lock whose original owner is absent',async t=>{
 const {root}=await fixture(t),file=path.join(root,'maintenance.lock'),lock={format:1,pid:12345,nonce:crypto.randomUUID()};await fs.writeFile(file,JSON.stringify(lock));
 await assert.rejects(reclaimAbandonedMaintenance(root,{async processState(){return {alive:true};}}),/still present or uncertain/);assert.ok(await fs.stat(file));
 await assert.rejects(reclaimAbandonedMaintenance(root,{async processState(){await fs.writeFile(file,JSON.stringify({...lock,nonce:crypto.randomUUID()}));return {alive:false};}}),/changed during recovery/);assert.ok(await fs.stat(file));
 assert.equal(await reclaimAbandonedMaintenance(root,{async processState(){return {alive:false};}}),true);assert.equal(await reclaimAbandonedMaintenance(root,{async processState(){throw Error('Must not inspect absent lock');}}),false);
});

test('a Stop during candidate readiness restores code selection without starting the previous web process',async t=>{
 const {root,base}=await fixture(t),one=await bundle(base,'1.0.0'),two=await bundle(base,'1.0.1'),first=await stagePayload(root,one.directory,one.sha),second=await stagePayload(root,two.directory,two.sha),starts=[];
 let stopped=false;
 const host={async verifyStoredState(){},async withWriterDrain(callback){return callback();},async enterMaintenance(){},async start(c){starts.push(c.record.id);},async ready(){return true;},async stop(){},async leaveMaintenance(){},async shouldRemainStopped(){return stopped;}};await activatePayload(root,first,host);host.ready=async()=>{stopped=true;return false;};
 await assert.rejects(activatePayload(root,second,host),/readiness was not confirmed/);assert.deepEqual(starts,[first.id,second.id]);assert.deepEqual((await readInstallation(root)).active,first);assert.equal((await readInstallation(root)).transaction,null);
});

test('writer quiescence waits for whole requests and leaves existing queue intent intact',async()=>{
 let release;const writing=new Promise(resolve=>release=resolve),intent=new Set(['synthetic-stopped-thread']),service={maintenance:false,queues:{suspended:false},queueOperations:new Map(),pausedQueues:intent};let current=[writing];writing.then(()=>current=[]);
 const work=quiesceWriters({service:()=>service,scheduler:{stop(){},whenIdle:async()=>{}},automaticMaintenance:{stop(){}},journal:{inflight:new Map(),writing:Promise.resolve()},background:()=>current,timeout:1000});await new Promise(resolve=>setImmediate(resolve));assert.equal(service.maintenance,true);assert.equal(service.queues.suspended,true);release();await work;assert.equal(service.pausedQueues,intent);assert.equal(service.queues.suspended,true);
});


test('the actual host pipe authenticates control and stops its recovery loop',async t=>{
 const {root}=await fixture(t);await atomicJson(path.join(root,'data/config.json'),{webPort:49999,keepAwake:'never'});const token=crypto.randomBytes(32).toString('base64url');await fs.writeFile(path.join(root,'data/host-token'),token);
 const guardian=new OwnedGuardian({root,port:{},fetchImpl:async()=>{throw Error('Synthetic web is stopped');}});await guardian.listen();t.after(()=>guardian.close());
 const state=await controlHost(root,'status');assert.equal(state.web.ready,false);assert.equal(state.intent,'stopped');
 if(process.platform==='win32')assert.deepEqual(hostPipe('synthetic').split(String.fromCharCode(92)),['','','.','pipe','CodexBridge.Host.synthetic']);
 await fs.writeFile(path.join(root,'data/host-token'),crypto.randomBytes(32).toString('base64url'));await assert.rejects(controlHost(root,'resume'),/refused/);await fs.writeFile(path.join(root,'data/host-token'),token);
 const stopped=await controlHost(root,'stop');assert.equal(stopped.stopped,true);await guardian.close();assert.equal(guardian.closed,true);assert.equal((await lifecycleState(root)).desired,'stopped');
});

test('concurrent lifecycle writers serialize and automatic resume cannot override Stop',async t=>{
 const {root}=await fixture(t);await setLifecycle(root,'running');await Promise.all(Array.from({length:8},()=>setLifecycle(root,'running')));await setLifecycle(root,'stopped');let starts=0;
 const host=new InstallationHost(root,{start(){starts++;throw Error('Must not start');}});assert.deepEqual(await host.resumeIfDesired(),{started:false});assert.equal(starts,0);assert.equal((await lifecycleState(root)).desired,'stopped');await assert.rejects(fs.access(path.join(root,'data/lifecycle.lock')),{code:'ENOENT'});
});

test('explicit recovery never removes a live or uncertain lifecycle writer lock',async t=>{
 const {root}=await fixture(t),file=path.join(root,'data/lifecycle.lock');await fs.writeFile(file,JSON.stringify({format:1,pid:12345,nonce:'synthetic-nonce'}));await assert.rejects(reclaimAbandonedMaintenance(root,{async processState(){return {alive:true};}},true),/still present or uncertain/);assert.equal(await reclaimAbandonedMaintenance(root,{async processState(){return {alive:false};}},true),true);await setLifecycle(root,'stopped');assert.equal((await lifecycleState(root)).desired,'stopped');
});

test('awake helpers follow explicit policy changes and release on maintenance or Stop without touching OS power settings',async t=>{
 const {root}=await fixture(t);await atomicJson(path.join(root,'data/config.json'),{keepAwake:'ac'});await setLifecycle(root,'running');const starts=[],released=[];
 const guardian=new OwnedGuardian({root,port:{power(mode){starts.push(mode);return {stdin:{end(){released.push(mode);}}};}}});await guardian.readState();guardian.updatePower();guardian.updatePower();assert.deepEqual(starts,['ac']);
 await atomicJson(path.join(root,'data/config.json'),{keepAwake:'always'});await guardian.readState();guardian.updatePower();assert.deepEqual(starts,['ac','always']);assert.deepEqual(released,['ac']);
 await setLifecycle(root,'maintenance');await guardian.readState();guardian.updatePower();assert.deepEqual(released,['ac','always']);await setLifecycle(root,'stopped');await guardian.readState();guardian.updatePower();assert.deepEqual(starts,['ac','always']);
});

test('an already-created owned web child remains starting until its authenticated health arrives',async t=>{
 const {root,base}=await fixture(t),b=await bundle(base,'1.2.0'),record=await stagePayload(root,b.directory,b.sha),state=await readInstallation(root);await atomicJson(path.join(root,'installation.json'),{...state,active:record});await atomicJson(path.join(root,'data/config.json'),{webPort:await freePort(),keepAwake:'never'});await setLifecycle(root,'running');let starts=0;
 const guardian=new OwnedGuardian({root,port:{start(){starts++;const child=new EventEmitter();child.pid=12345;queueMicrotask(()=>child.emit('spawn'));return child;},async creation(){return 'synthetic-creation';},async inspect(){return {alive:true,owned:true};}},fetchImpl:async()=>{throw Error('Synthetic starting web');}});await guardian.readState();await guardian.startWeb(record.id);await guardian.startWeb(record.id);assert.equal(starts,1);assert.equal(guardian.web.ready,false);assert.equal(guardian.web.state,'starting');
});

test('manual Start waits for authenticated readiness rather than the spawn acknowledgement',async t=>{
 const {root,base}=await fixture(t),b=await bundle(base,'1.2.0'),record=await stagePayload(root,b.directory,b.sha),state=await readInstallation(root);await atomicJson(path.join(root,'installation.json'),{...state,active:record});await atomicJson(path.join(root,'data/config.json'),{webPort:await freePort(),keepAwake:'never'});await setLifecycle(root,'maintenance');await fs.writeFile(path.join(root,'data/host-token'),crypto.randomBytes(32).toString('base64url'));let ready=false,starts=0;
 const port={start(){starts++;const child=new EventEmitter();child.pid=12345;queueMicrotask(()=>child.emit('spawn'));return child;},async creation(){return 'synthetic-creation';},async inspect(){return {alive:true,owned:true};}};
 const guardian=new OwnedGuardian({root,port,fetchImpl:async()=>{if(!ready)throw Error('Synthetic starting web');return Response.json({installationId:state.id,pid:12345,role:'web',payloadId:record.id});}});await guardian.listen();t.after(()=>guardian.close());const host=new InstallationHost(root,port);let completed=false;const work=host.startDeliberately().then(result=>{completed=true;return result;});await new Promise(resolve=>setTimeout(resolve,100));assert.equal(completed,false);ready=true;assert.equal((await work).ready,true);assert.equal(starts,1);
});

test('Stop waits for the recorded guardian to end and rejects a different acknowledged identity',async t=>{
 const {root}=await fixture(t),state=await readInstallation(root),token=crypto.randomBytes(32).toString('base64url');await fs.writeFile(path.join(root,'data/host-token'),token);await atomicJson(path.join(root,'data/guardian-owner.json'),{pid:12345,node:'synthetic-node',script:'synthetic-script',creation:'synthetic-creation'});let alive=true,pid=12345,inspections=0,observeAlive;const observed=new Promise(resolve=>observeAlive=resolve);
 const server=net.createServer(socket=>{socket.once('data',bytes=>{const message=JSON.parse(bytes.toString());assert.equal(message.token,token);socket.end(JSON.stringify({ok:true,installationId:state.id,pid,role:'guardian',stopped:true})+'\n');});});await new Promise(resolve=>server.listen(hostPipe(state.id),resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));const host=new InstallationHost(root,{async inspect(){inspections++;const result={alive,owned:true};if(alive)observeAlive();return result;}});let stopped=false;const stopping=host.stopDeliberately().then(value=>{stopped=true;return value;});await observed;assert.equal(stopped,false);alive=false;await stopping;assert.equal(alive,false);assert.ok(inspections>=2);assert.equal((await lifecycleState(root)).desired,'stopped');
 pid=54321;inspections=0;await assert.rejects(host.stopDeliberately(),/identity changed/);assert.equal(inspections,0);assert.equal((await lifecycleState(root)).desired,'stopped');
});



test('transient Windows lock-open refusals retry acquisition without changing durable Stop prematurely',{skip:process.platform!=='win32'},async t=>{
const {root}=await fixture(t);await setLifecycle(root,'stopped');const file=path.join(root,'data/lifecycle.lock'),original=fs.open;let refused=0;
fs.open=async(target,...args)=>{if(target===file&&refused++<2)throw Object.assign(Error('Synthetic Windows delete-pending refusal'),{code:'EPERM'});return original(target,...args);};
try{await setLifecycle(root,'running');assert.equal((await lifecycleState(root)).desired,'running');assert.equal(refused,3);await assert.rejects(fs.access(file),{code:'ENOENT'});}finally{fs.open=original;}
});
