import {once} from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {ROOT,runtimeDirectory} from '../src/config.mjs';
import {createInstallation,verifyPayload,stagePayload,activatePayload,rollbackPayload,recoverActivation,readInstallation} from '../src/installation-payload.mjs';
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
async function fixture(t) {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'codex-bridge-payload-'));
  t.after(async()=>{
    const resolved=await fs.realpath(directory),parent=await fs.realpath(os.tmpdir());
    if(path.dirname(resolved)!==parent||!path.basename(resolved).startsWith('codex-bridge-payload-'))throw Error('Unexpected fixture path');
    await fs.rm(resolved,{recursive:true,force:true});
  });
  const root=path.join(directory,'installation é');await createInstallation(root);
  const data=path.join(root,'data');
  // Synthetic immutable sentinels, not a second storage format or real receipts.
  const saved=Buffer.from('synthetic-protected-state-sentinel');
  await fs.writeFile(path.join(data,'pending.cbp'),saved);
  const events=[];
  // This lifecycle fixture has no running writer or serialized receipt format.
  // Actual target readers and race outcomes are verified in separate suites.
  const host={async verifyStoredState(){},async withWriterDrain(callback){return callback();},async enterMaintenance(){events.push('enter');},async start(c){events.push('start:'+c.record.id);assert.equal(c.dataRoot,data);},async ready(c){events.push('ready:'+c.record.id);return true;},async stop(c){events.push('stop:'+c.record.id);},async leaveMaintenance(){events.push('leave');}};
  async function bundle(version) {
    const bundle=path.join(directory,'bundle-'+version);await fs.mkdir(bundle);
    const bytes=Buffer.from('synthetic source '+version);await fs.writeFile(path.join(bundle,'app.mjs'),bytes);
    const manifest={format:1,version,sourceCommit:'a'.repeat(40),distribution:'source-only',dataSchema:1,files:[{name:'app.mjs',bytes:bytes.length,sha256:hash(bytes)}]};
    const raw=JSON.stringify(manifest);await fs.writeFile(path.join(bundle,'payload-manifest.json'),raw);
    return {bundle,manifest,sha256:hash(raw)};
  }
  return {directory,root,data,saved,events,host,bundle};
}

test('complete versioned payloads activate and roll back without copying persistent state',async t=>{
  const f=await fixture(t),one=await f.bundle('1.0.0'),two=await f.bundle('1.0.1');
  const first=await stagePayload(f.root,one.bundle,one.sha256);
  await assert.rejects(stagePayload(f.root,one.bundle,one.sha256));
  assert.deepEqual(await fs.readdir(path.join(f.root,'versions')),[first.id],'Duplicate staging must preserve the complete version and remove its own partial directory');
  assert.deepEqual(f.events,[],'Staging must precede maintenance');
  assert.equal((await readInstallation(f.root)).active,null);
  await activatePayload(f.root,first,f.host);
  const second=await stagePayload(f.root,two.bundle,two.sha256);
  let state=await activatePayload(f.root,second,f.host);
  assert.deepEqual(state.active,second);assert.deepEqual(state.previous,first);
  state=await rollbackPayload(f.root,f.host);assert.deepEqual(state.active,first);assert.deepEqual(state.previous,second);
  assert.deepEqual(await fs.readFile(path.join(f.data,'pending.cbp')),f.saved);
  assert.deepEqual(await fs.readdir(path.join(f.root,'versions',second.id)),['app.mjs','payload-manifest.json']);
  assert.equal(f.events.some(event=>event.includes('native')),false,'No native process API exists in this boundary');
});

test('invalid manifests, changed bytes, links, unknown files and unsupported schemas refuse before maintenance',async t=>{
  const f=await fixture(t),source=await f.bundle('1.0.0');
  await assert.rejects(stagePayload(f.root,source.bundle,'b'.repeat(64)),/manifest digest mismatch/);
  await fs.writeFile(path.join(source.bundle,'obsolete.mjs'),'synthetic');
  await assert.rejects(stagePayload(f.root,source.bundle,source.sha256),/unlisted files/);
  await fs.unlink(path.join(source.bundle,'obsolete.mjs'));
  await fs.writeFile(path.join(source.bundle,'app.mjs'),'changed');
  await assert.rejects(stagePayload(f.root,source.bundle,source.sha256),/file integrity mismatch/);
  const incompatible=await f.bundle('2.0.0');incompatible.manifest.dataSchema=2;
  const raw=JSON.stringify(incompatible.manifest);await fs.writeFile(path.join(incompatible.bundle,'payload-manifest.json'),raw);
  await assert.rejects(stagePayload(f.root,incompatible.bundle,hash(raw)),/Unsupported payload data schema/);
  for(const name of ['../escape','C:/escape','app.mjs:stream','CON','runtime/config.json','node_modules/../escape','app.mjs']){
    const duplicate=await f.bundle('invalid-'+crypto.randomUUID());
    duplicate.manifest.files.push({...duplicate.manifest.files[0],name});
    const bytes=JSON.stringify(duplicate.manifest);await fs.writeFile(path.join(duplicate.bundle,'payload-manifest.json'),bytes);
    await assert.rejects(verifyPayload(duplicate.bundle,hash(bytes)),/inventory entry/);
  }
  const linked=await f.bundle('3.0.0');await fs.mkdir(path.join(f.directory,'synthetic-linked-target'));
  await fs.symlink(path.join(f.directory,'synthetic-linked-target'),path.join(linked.bundle,'linked'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(stagePayload(f.root,linked.bundle,linked.sha256),/Unsafe payload entry|Linked payload/);
  assert.deepEqual(f.events,[]);assert.equal((await readInstallation(f.root)).active,null);
  assert.deepEqual(await fs.readdir(path.join(f.root,'versions')),[]);
});

test('readiness failure restores the verified previous code and leaves data unchanged',async t=>{
  const f=await fixture(t),one=await f.bundle('1.0.0'),two=await f.bundle('1.0.1');
  const first=await stagePayload(f.root,one.bundle,one.sha256);await activatePayload(f.root,first,f.host);
  const second=await stagePayload(f.root,two.bundle,two.sha256);f.events.length=0;
  f.host.ready=async c=>c.record.id===first.id;
  await assert.rejects(activatePayload(f.root,second,f.host),/readiness was not confirmed/);
  assert.deepEqual((await readInstallation(f.root)).active,first);assert.equal((await readInstallation(f.root)).transaction,null);
  assert.deepEqual(f.events,['enter','start:'+second.id,'stop:'+second.id,'start:'+first.id,'leave']);
  assert.deepEqual(await fs.readFile(path.join(f.data,'pending.cbp')),f.saved);
});

test('interrupted activation is explicit and recoverable; a changed previous payload stays in maintenance',async t=>{
  const f=await fixture(t),one=await f.bundle('1.0.0'),two=await f.bundle('1.0.1');
  const first=await stagePayload(f.root,one.bundle,one.sha256);await activatePayload(f.root,first,f.host);
  const second=await stagePayload(f.root,two.bundle,two.sha256),state=await readInstallation(f.root);
  const pending={...state,active:second,transaction:{candidate:second,previous:first}};
  await fs.writeFile(path.join(f.root,'installation.json'),JSON.stringify(pending));
  await assert.rejects(activatePayload(f.root,second,f.host),/Recover the interrupted/);
  await recoverActivation(f.root,f.host);assert.deepEqual((await readInstallation(f.root)).active,first);
  await fs.writeFile(path.join(f.root,'installation.json'),JSON.stringify(pending));
  await fs.writeFile(path.join(f.root,'versions',first.id,'app.mjs'),'changed');f.events.length=0;
  await assert.rejects(recoverActivation(f.root,f.host),/file integrity mismatch/);
  // Invalid previous bytes must be detected before stopping the candidate.
  assert.deepEqual(f.events,[]);assert.ok((await readInstallation(f.root)).transaction);
});

test('concurrent maintenance, partial runtime bundles and missing host adapters fail closed',async t=>{
  const f=await fixture(t),one=await f.bundle('1.0.0'),first=await stagePayload(f.root,one.bundle,one.sha256);
  await assert.rejects(activatePayload(f.root,first),/owned Bridge host adapter/);
  await fs.writeFile(path.join(f.root,'maintenance.lock'),'synthetic interrupted maintenance');
  await assert.rejects(activatePayload(f.root,first,f.host),/maintenance is locked/);
  await fs.unlink(path.join(f.root,'maintenance.lock'));
  one.manifest.distribution='windows-runtime';one.manifest.platform='win32';one.manifest.arch='x64';one.manifest.node='v22.1.0';one.manifest.signing='unsigned';
  const raw=JSON.stringify(one.manifest);await fs.writeFile(path.join(one.bundle,'payload-manifest.json'),raw);
  await assert.rejects(verifyPayload(one.bundle,hash(raw)),/incomplete/);assert.deepEqual(f.events,[]);
  assert.equal(runtimeDirectory('/synthetic-source',f.data),f.data);
  assert.throws(()=>runtimeDirectory('/synthetic-source','relative'),/absolute persistent/);
});

test('source staging CLI verifies the exact candidate without build tools or process actions',async t=>{
  const f=await fixture(t),one=await f.bundle('1.0.0');
  const args=[path.join(ROOT,'scripts/installation-payload.mjs'),'stage','--root',f.root,'--bundle',one.bundle,'--sha256',one.sha256];
  const result=spawnSync(process.execPath,args,{encoding:'utf8',timeout:10000,windowsHide:true});
  assert.equal(result.status,0,result.stderr);assert.ok(JSON.parse(result.stdout).id.startsWith('1.0.0-'));
  assert.equal((await readInstallation(f.root)).active,null);
});

test('candidate readiness is bounded and first-install failure never activates partial state',async t=>{
  const f=await fixture(t),one=await f.bundle('1.0.0'),first=await stagePayload(f.root,one.bundle,one.sha256);
  f.host.ready=async(_context,{signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve(false),{once:true}));
  await assert.rejects(activatePayload(f.root,first,f.host,{readinessTimeout:20}),/readiness timed out/);
  const state=await readInstallation(f.root);assert.equal(state.active,null);assert.equal(state.transaction,null);
  assert.deepEqual(await fs.readFile(path.join(f.data,'pending.cbp')),f.saved);
});


test('Windows metadata replacement waits for a transient native read lock without deleting prior state',{skip:process.platform!=='win32'},async t=>{
const f=await fixture(t),one=await f.bundle('1.0.0'),script=path.join(f.directory,'hold-read.ps1');
await fs.writeFile(script,"param([string]$File)\n$handle=[IO.File]::Open($File,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)\ntry{[Console]::Out.WriteLine('LOCKED');[Console]::Out.Flush();[Console]::In.ReadLine()|Out-Null}finally{$handle.Dispose()}\n");
const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',script,path.join(f.root,'installation.json')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
t.after(async()=>{
  if(child.pid && child.exitCode===null && child.signalCode===null){
    const exited=once(child,'close');
    const terminate=setTimeout(()=>child.kill(),5000);
    try{child.stdin.end('release\n');await exited;}finally{clearTimeout(terminate);}
  }
});
child.stdin.on('error',()=>{}); // Early fixture exit is diagnosed by readiness, not a pipe write.
let observed='',stderr='';
child.stderr.on('data',bytes=>{stderr=(stderr+bytes).slice(-2000);});
await new Promise((resolve,reject)=>{
  const fail=(message,code)=>Object.assign(Error(`${message}; stderr: ${stderr}`),{code});
  const onError=error=>finish(fail(`Read lock fixture spawn failed (${error.code || 'unknown'})`,error.code));
  const onExit=(code,signal)=>finish(fail(`Read lock fixture exited before LOCKED (code ${code}, signal ${signal || 'none'})`,'FIXTURE_EARLY_EXIT'));
  const onData=bytes=>{observed=(observed+bytes).slice(-2000);if(observed.includes('LOCKED'))finish();};
  const timeout=setTimeout(()=>finish(fail('Read lock fixture readiness timed out','ETIMEDOUT')),60000);
  function finish(error){clearTimeout(timeout);child.stdout.off('data',onData);child.off('error',onError);child.off('exit',onExit);error?reject(error):resolve();}
  child.stdout.on('data',onData);child.once('error',onError);child.once('exit',onExit);
});
const before=await fs.readFile(path.join(f.root,'installation.json'));let done=false;const pending=stagePayload(f.root,one.bundle,one.sha256).then(value=>{done=true;return value;});
await new Promise(resolve=>setTimeout(resolve,150));assert.equal(done,false);assert.deepEqual(await fs.readFile(path.join(f.root,'installation.json')),before);
child.stdin.end('release\n');await pending;assert.equal((await readInstallation(f.root)).staged.length,1);
});
