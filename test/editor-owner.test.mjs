import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';

test('editor setup matches the installed version and never reloads or takes over a chat',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-owner-setup-')),install=path.join(dir,'install'),extension=path.join(dir,'codex'),runtime=path.join(install,'runtime'),packageDir=path.join(dir,'companion');
  t.after(()=>{if(path.dirname(fs.realpathSync(dir))!==fs.realpathSync(os.tmpdir()) || !path.basename(dir).startsWith('bridge-owner-setup-'))throw Error('Unexpected cleanup target');fs.rmSync(dir,{recursive:true,force:true});});
  for(const p of [runtime,path.join(install,'bin'),path.join(extension,'bin/windows-x86_64'),packageDir])fs.mkdirSync(p,{recursive:true});
  fs.writeFileSync(path.join(extension,'package.json'),JSON.stringify({name:'chatgpt',publisher:'openai',version:'future-version'}));
  fs.writeFileSync(path.join(extension,'bin/windows-x86_64/codex.exe'),'matching-native');fs.writeFileSync(path.join(install,'bin/codex-owner.exe'),'launcher');
  fs.writeFileSync(path.join(packageDir,'bridge.json'),JSON.stringify({install}));
  const rollout=path.join(runtime,'thread.jsonl');
  const event=type=>JSON.stringify({type:'event_msg',payload:{type}})+'\n';
  fs.writeFileSync(rollout,event('task_started'));
  const job={status:'armed',workspace:dir,path:rollout,threadId:'thread1'};fs.writeFileSync(path.join(runtime,'owner-handoff.json'),JSON.stringify(job));
  let configured,extensionLocation=extension,onExtensionChange;const commands=[],subscriptions=[],watchers=new Map();
  const fakeFs=Object.assign({},fs,{watch:(file,handler)=>{watchers.set(file,handler);return {close(){}};}});
  const vscode={ConfigurationTarget:{Global:1},Uri:{from:v=>v},workspace:{isTrusted:true,workspaceFolders:[{uri:{fsPath:dir}}],getConfiguration:()=>({get:()=>configured,inspect:()=>({globalValue:configured}),update:async(_key,value)=>{configured=value;}})},
    extensions:{getExtension:()=>({extensionPath:extensionLocation,packageJSON:{version:'future-version',contributes:{configuration:{properties:{'chatgpt.cliExecutable':{}}}}}}),onDidChange:callback=>{onExtensionChange=callback;return {dispose(){}};}},
    commands:{executeCommand:async name=>commands.push(name)},window:{createOutputChannel:()=>({appendLine(){},dispose(){}}),tabGroups:{all:[]},registerUriHandler:()=>({dispose(){}})}};
  const require=createRequire(new URL('../editor-owner/extension.cjs',import.meta.url)),module={exports:{}};
  const source=fs.readFileSync(new URL('../editor-owner/extension.cjs',import.meta.url),'utf8');
  vm.runInNewContext(source,{module,exports:module.exports,require:name=>name==='vscode'?vscode:name==='node:fs'?fakeFs:require(name),process,queueMicrotask,fetch,Buffer});
  await module.exports.activate({extensionPath:packageDir,globalStorageUri:{fsPath:path.join(dir,'Code/User/globalStorage/bridge.owner')},subscriptions});
  assert.ok(configured.endsWith('codex-owner.exe'));assert.deepEqual(commands,[]);
  const launcher=JSON.parse(fs.readFileSync(path.join(path.dirname(configured),'launcher.json'),'utf8'));
  assert.equal(launcher.nativeCli,path.join(extension,'bin/windows-x86_64/codex.exe'));
  const oldAdapter=configured;
  extensionLocation=path.join(dir,'updated-codex');fs.mkdirSync(path.join(extensionLocation,'bin/windows-x86_64'),{recursive:true});fs.writeFileSync(path.join(extensionLocation,'bin/windows-x86_64/codex.exe'),'updated-native');
  fs.writeFileSync(path.join(extensionLocation,'package.json'),JSON.stringify({name:'chatgpt',publisher:'openai',version:'future-version-2'}));
  await onExtensionChange();
  assert.notEqual(configured,oldAdapter);
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(configured),'launcher.json'),'utf8')).nativeCli,path.join(extensionLocation,'bin/windows-x86_64/codex.exe'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(oldAdapter),'launcher.json'),'utf8')).nativeCli,launcher.nativeCli);
  fs.appendFileSync(rollout,event('task_complete'));await new Promise(setImmediate);
  assert.deepEqual(commands,[]);assert.equal(watchers.size,0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runtime,'owner-handoff.json'),'utf8')).status,'armed');
});
