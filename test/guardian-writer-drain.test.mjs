import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createInstallation, readInstallation } from '../src/installation-payload.mjs';
import { atomicJson } from '../src/install-files.mjs';
import { OwnedGuardian } from '../src/installation-guardian.mjs';

const barrierId='11111111-2222-4333-8444-555555555555';
async function fixture(t) {
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-guardian-drain-'));
  t.after(async()=>{
    const resolved=await fs.realpath(base);
    assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-guardian-drain-'));
    await fs.rm(resolved,{recursive:true});
  });
  const root=path.join(base,'installation');
  await createInstallation(root);
  const state=await readInstallation(root), owner={pid:12345,node:'fixture-node',script:'fixture-script',creation:'fixture-creation',payloadId:'fixture-A'};
  await atomicJson(path.join(root,'data/config.json'),{webHost:'127.0.0.1',webPort:49998});
  await atomicJson(path.join(root,'data/web-owner.json'),owner);
  const calls=[];
  let owned=true,unsupported=false;
  const guardian=new OwnedGuardian({root,port:{async inspect(){return {alive:true,owned};}},fetchImpl:async(url,options)=>{
    calls.push({url,body:options.body&&JSON.parse(options.body)});
    assert.equal(url.includes('/quiesce'),false,'A reversible drain must not use shutdown');
    if(unsupported)return Response.json({}, {status:404});
    const id=JSON.parse(options.body).barrierId;
    return Response.json({pid:owner.pid,role:'web',installationId:state.id,payloadId:owner.payloadId,writerBarrierVersion:1,writerBarrier:{id,state:url.endsWith('/acquire')?'held':'idle'}});
  }});
  await guardian.readState();guardian.token='a'.repeat(43);
  const command=(name,extra={})=>guardian.command({installationId:state.id,token:guardian.token,command:name,barrierId,webPid:owner.pid,webCreation:owner.creation,payloadId:owner.payloadId,...extra});
  return {calls,command,setOwned:value=>owned=value,setUnsupported:()=>unsupported=true};
}

test('owned guardian acquires and releases the exact web barrier without shutdown',async t=>{
  const f=await fixture(t);
  assert.equal((await f.command('drain')).drained,true);
  assert.equal((await f.command('release-drain')).released,true);
  assert.deepEqual(f.calls.map(v=>v.body),[{barrierId},{barrierId}]);
  assert.ok(f.calls[0].url.endsWith('/drain/acquire'));
  assert.ok(f.calls[1].url.endsWith('/drain/release'));
});

test('stale web identity and malformed barrier identities never reach an owned web',async t=>{
  const f=await fixture(t);
  for(const extra of [{webPid:99999},{webCreation:'changed'},{payloadId:'fixture-B'},{barrierId:'invalid'}])
    await assert.rejects(f.command('drain',extra));
  f.setOwned(false);await assert.rejects(f.command('drain'));
  assert.deepEqual(f.calls,[]);
});

test('an older web without a reversible capability is retained on drain refusal',async t=>{
  const f=await fixture(t);f.setUnsupported();
  await assert.rejects(f.command('drain'));
  assert.equal(f.calls.length,1);
  assert.ok(f.calls[0].url.endsWith('/drain/acquire'));
});
