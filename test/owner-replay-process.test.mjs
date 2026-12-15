import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import path from 'node:path';import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import {spawn} from 'node:child_process';import readline from 'node:readline';import {once,EventEmitter} from 'node:events';
import {ROOT,RUNTIME} from '../src/config.mjs';import {OwnerHub,RoutedRpc} from '../src/owner-hub.mjs';import {BridgeService} from '../src/service.mjs';

const nativeSource=String.raw`
import readline from 'node:readline';
const write=message=>process.stdout.write(JSON.stringify(message)+'\n');
const question=id=>write({id,method:'item/permissions/requestApproval',params:{threadId:'fixture',turnId:'fixture-turn',permissions:{network:{enabled:true},fileSystem:null}}});
readline.createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);
  if(m.method==='initialize')write({id:m.id,result:{userAgent:'fixture-native'}});
  else if(m.method==='initialized'){write({method:'thread/started',params:{thread:{id:'fixture'}}});question(0);}
  else if(m.method==='fixture/pid')write({id:m.id,result:{pid:process.pid}});
  else if(m.method==='thread/resume')write({id:m.id,result:{thread:{id:m.params.threadId}}});
  else if(m.method==='fixture/resolve'){write({method:'serverRequest/resolved',params:{threadId:'fixture',requestId:m.params.requestId}});write({id:m.id,result:{}});}
  else if(m.method==='fixture/ask'){question(m.params.requestId);write({id:m.id,result:{}});}
  else if(!m.method&&m.id!==undefined){write({method:'fixture/answered',params:{requestId:m.id,result:m.result}});write({method:'serverRequest/resolved',params:{threadId:'fixture',requestId:m.id}});}
});
`;

test('real owner relay recovers pending questions across a dropped channel without restarting native work or replaying answers',async t=>{
  await fs.mkdir(RUNTIME,{recursive:true});const directory=await fs.mkdtemp(path.join(RUNTIME,'owner-replay-test-'));
  const backendToken=crypto.randomBytes(32).toString('base64url');
  const server=http.createServer((_req,res)=>{res.end('{}');}),hub=new OwnerHub(server,backendToken);let offline=false;
  const accept=hub.accept.bind(hub);hub.accept=ws=>offline?ws.close():accept(ws);
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const fallback=new EventEmitter();fallback.epoch=1;fallback.ready=true;
  const rpc=new RoutedRpc(fallback,hub),service=new BridgeService(rpc,{},{requestScope:'fixture-engine'}),pending=new Map(),output=[];
  const resources=[{server,hub,rpc}];
  let child,exit,sequence=0,stderr='';
  t.after(async()=>{
    child?.stdin.end();
    if(exit){const timer=setTimeout(()=>child.kill(),5000);try{await exit;}finally{clearTimeout(timer);}}
    for(const resource of resources){resource.rpc.dispose();resource.hub.close();await new Promise(resolve=>resource.server.close(resolve));}
    const resolved=await fs.realpath(directory);if(path.dirname(resolved)!==await fs.realpath(RUNTIME)||!path.basename(resolved).startsWith('owner-replay-test-'))throw Error('Unexpected cleanup path');await fs.rm(resolved,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  await fs.mkdir(path.join(directory,'src'));await fs.mkdir(path.join(directory,'runtime'));
  for(const name of ['owner-proxy.mjs','native-records.mjs','shared-editor.mjs','rpc.mjs','version.mjs','config.mjs','item-history.mjs','pending-native-requests.mjs'])await fs.copyFile(path.join(ROOT,'src',name),path.join(directory,'src',name));
  await fs.copyFile(path.join(ROOT,'package.json'),path.join(directory,'package.json'));
  await fs.writeFile(path.join(directory,'native.mjs'),nativeSource);
  await fs.writeFile(path.join(directory,'runtime/config.json'),JSON.stringify({codexPath:process.execPath,workspaces:[directory],backendHost:'127.0.0.1',backendPort:server.address().port,webHost:'127.0.0.1',webPort:server.address().port}));
  await fs.writeFile(path.join(directory,'runtime/backend-token'),backendToken);await fs.writeFile(path.join(directory,'runtime/access-token'),crypto.randomBytes(32).toString('base64url'));
  child=spawn(process.execPath,[path.join(directory,'src/owner-proxy.mjs'),path.join(directory,'native.mjs'),'app-server'],{env:{...process.env,CODEX_BRIDGE_NATIVE_CLI:process.execPath},windowsHide:true,stdio:['pipe','pipe','pipe']});
  exit=once(child,'exit');child.stderr.on('data',data=>{stderr=(stderr+data).slice(-2000);});
  readline.createInterface({input:child.stdout}).on('line',line=>{
    const m=JSON.parse(line);output.push(m);if(!m.method&&pending.has(m.id)){const request=pending.get(m.id);pending.delete(m.id);clearTimeout(request.timer);m.error?request.reject(Error(m.error.message)):request.resolve(m.result);}
  });
  const request=(method,params={})=>new Promise((resolve,reject)=>{const id='editor_'+(++sequence),timer=setTimeout(()=>{pending.delete(id);reject(Error('Fixture request timeout: '+stderr));},5000);pending.set(id,{resolve,reject,timer});child.stdin.write(JSON.stringify({id,method,params})+'\n');});
  await request('initialize',{clientInfo:{name:'fixture',version:'1'}});
  const firstQuestion=once(rpc,'request');child.stdin.write(JSON.stringify({method:'initialized',params:{}})+'\n');await firstQuestion;
  const nativePid=(await request('fixture/pid')).pid;assert.equal(service.approvals.size,1);
  const original=hub.routes.get('fixture');
  const attached=once(hub,'routeChanged');
  await request('thread/resume',{threadId:'other'});
  await attached;
  const second=new WebSocket('ws://127.0.0.1:'+server.address().port+'/api/owner',{headers:{Authorization:'Bearer '+backendToken}});
  await once(second,'open');
  const moved=once(hub,'routeChanged');
  second.send(JSON.stringify({type:'hello',ownerId:'second',threads:['other']}));
  await moved;
  assert.equal(hub.routes.get('other').id,'second');
  offline=true;const lost=once(hub,'routeChanged');original.ws.terminate();await lost;
  assert.equal(service.approvalViews('fixture')[0].status,'offline');
  await request('fixture/resolve',{requestId:0});await request('fixture/ask',{requestId:'0'});
  const recovered=once(hub,'requestsSnapshot');offline=false;await recovered;
  assert.equal(hub.routes.get('other').id,'second','reconnection cannot claim stale history');
  const reclaimed=once(hub,'routeChanged',{signal:AbortSignal.timeout(3000)});
  await request('thread/resume',{threadId:'other'});
  await reclaimed;
  assert.equal(hub.routes.get('other').id,original.id,'a fresh native resume can reclaim the chat');
  const gone=once(second,'close');
  second.close();await gone;
  assert.equal((await request('fixture/pid')).pid,nativePid);
  assert.equal(service.approvals.size,1);const question=[...service.approvals.values()][0];assert.equal(JSON.parse(question.rpcId)[2],'0');
  // Replace the web hub and service while the exact same relay/native process
  // waits on its callback. The reconnect reloads only the fixture's web address.
  const replacementServer=http.createServer((_req,res)=>{res.end('{}');}),replacementHub=new OwnerHub(replacementServer,backendToken);
  replacementServer.listen(0,'127.0.0.1');await once(replacementServer,'listening');
  const replacementRpc=new RoutedRpc(fallback,replacementHub);resources.push({server:replacementServer,hub:replacementHub,rpc:replacementRpc});
  const configFile=path.join(directory,'runtime/config.json'),config=JSON.parse(await fs.readFile(configFile,'utf8'));config.webPort=replacementServer.address().port;await fs.writeFile(configFile,JSON.stringify(config));
  const restored=once(replacementHub,'requestsSnapshot');[...hub.owners.values()][0].ws.terminate();await restored;
  const replacementService=new BridgeService(replacementRpc,{},{requestScope:'fixture-engine'});
  assert.equal(replacementService.approvals.size,1);assert.equal([...replacementService.approvals.keys()][0],question.id);
  await replacementService.answer(question.id,{decision:'decline'});
  assert.equal((await request('fixture/pid')).pid,nativePid);
  assert.equal(output.filter(m=>m.method==='fixture/answered').length,1);
  assert.deepEqual(output.find(m=>m.method==='fixture/answered').params,{requestId:'0',result:{permissions:{},scope:'turn'}});
  assert.deepEqual(output.filter(m=>m.method==='item/permissions/requestApproval').map(m=>m.id),[0,'0']);
  assert.equal(replacementService.approvals.size,0);
  // Simulate a peer that has already timed out 128 controls while the
  // native process still has not returned their replies.
  const previous=replacementHub.routes.get('fixture');
  const fresh=once(replacementHub,'requestsSnapshot',{signal:AbortSignal.timeout(6000)});
  for(let id=1;id<=129;id++)
    previous.ws.send(JSON.stringify({type:'request',id,method:'fixture/noanswer',params:{}}));
  await fresh;
  assert.notEqual(replacementHub.routes.get('fixture'),previous);
  assert.equal((await request('fixture/pid')).pid,nativePid);
  const control=await replacementRpc.request('fixture/pid',{threadId:'fixture'},3000);
  assert.equal(control.pid,nativePid);
  await request('fixture/pid');
  assert.equal(output.some(message=>String(message.id).startsWith('bridge_')),false);
});
