import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {ROOT} from '../src/config.mjs';

test('production upgrade selection preserves the active installation over a fresh source checkout', t => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codex-bridge-upgrade-'));
  t.after(()=>{
    const root=fs.realpathSync(directory),parent=fs.realpathSync(os.tmpdir());
    if(path.dirname(root)!==parent||!path.basename(root).startsWith('codex-bridge-upgrade-'))throw Error('Unexpected upgrade fixture path');
    fs.rmSync(root,{recursive:true,force:true});
  });
  const source=path.join(directory,'fresh source é'),target=path.join(directory,'active installation é');
  for(const root of [source,target])fs.mkdirSync(path.join(root,'runtime'),{recursive:true});
  const original={codexPath:'fixture-old',workspaces:['chosen-workspace'],publicOrigin:'https://bridge.example.test:8449',allowedHosts:['bridge.example.test'],nativeQueueAdmission:true,supervisorPort:4924,futureSetting:{retain:['value']}};
  fs.writeFileSync(path.join(source,'runtime/config.json'),JSON.stringify({codexPath:'source-default',workspaces:['wrong-workspace'],supervisorPort:4864}));
  fs.writeFileSync(path.join(target,'runtime/config.json'),JSON.stringify(original));
  fs.writeFileSync(path.join(target,'runtime/installation.json'),'{}');
  const tokens={'access-token':'ab'.repeat(32)+'\r\n','backend-token':'CD'.repeat(32)};
  for(const root of [source,target])for(const [name,value] of Object.entries(tokens))fs.writeFileSync(path.join(root,'runtime',name),value);
  const script=path.join(directory,'verify.ps1');
  fs.writeFileSync(script,`param($Helper,$Source,$Target)\n$ErrorActionPreference='Stop'\n[Console]::Error.WriteLine('Upgrade fixture: script entered')\n. $Helper\n[Console]::Error.WriteLine('Upgrade fixture: helper loaded')\n$c=Get-BridgeUpgradeConfig -SourceRoot $Source -TargetRoot $Target\n[Console]::Error.WriteLine('Upgrade fixture: configuration selected')\nSet-BridgeManagedEngine -Config $c -CodexPath 'fixture-new' | ConvertTo-Json -Depth 20 -Compress\n`);
  const run=()=>{
    const result=spawnSync(process.platform==='win32'?'powershell.exe':'pwsh',['-NoProfile','-NonInteractive','-File',script,path.join(ROOT,'scripts/Installation-State.ps1'),source,target],{encoding:'utf8',timeout:process.platform==='win32'?60000:15000,windowsHide:true,maxBuffer:1024*1024});
    // Process startup is fixture infrastructure, separate from configuration assertions.
    if(result.error)throw Object.assign(Error(`Upgrade PowerShell fixture failed (${result.error.code || 'unknown'}); stderr: ${String(result.stderr || '').slice(-2000)}`),{code:result.error.code,cause:result.error});
    if(result.signal)throw Error(`Upgrade PowerShell fixture ended by ${result.signal}; stderr: ${String(result.stderr || '').slice(-2000)}`);
    return result;
  };
  const verify=run();assert.equal(verify.status,0,verify.stderr);
  assert.deepEqual(JSON.parse(verify.stdout),{...original,codexPath:'fixture-new',configVersion:1});
  for(const name of ['access-token','backend-token'])assert.equal(fs.readFileSync(path.join(target,'runtime',name),'utf8'),tokens[name]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target,'runtime/config.json'))),original,'Planning must not overwrite live configuration');
  fs.writeFileSync(path.join(target,'runtime/backend-token'),'');
  const damaged=run();assert.notEqual(damaged.status,0);assert.match(damaged.stderr,/credentials are missing or damaged/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target,'runtime/config.json'))),original);
  fs.writeFileSync(path.join(target,'runtime/backend-token'),tokens['backend-token']);
  fs.writeFileSync(path.join(target,'runtime/config.json'),JSON.stringify({...original,configVersion:99}));
  const incompatible=run();assert.notEqual(incompatible.status,0);assert.match(incompatible.stderr,/Unsupported configuration version/);
  fs.unlinkSync(path.join(target,'runtime/config.json'));
  const missing=run();assert.notEqual(missing.status,0);assert.match(missing.stderr,/authoritative installation configuration is missing/);
  fs.unlinkSync(path.join(target,'runtime/installation.json'));
  const initial=run();assert.equal(initial.status,0,initial.stderr);
  assert.deepEqual(JSON.parse(initial.stdout),{codexPath:'fixture-new',workspaces:['wrong-workspace'],supervisorPort:4864,configVersion:1});
});
