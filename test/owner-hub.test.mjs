import {accountFixture} from './editor-account-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once,EventEmitter} from 'node:events';
import {WebSocket} from 'ws';
import {OwnerHub,RoutedRpc} from '../src/owner-hub.mjs';
import {watchSavedState} from '../src/saved-state-watch.mjs';
import {BridgeService} from '../src/service.mjs';
import {PendingNativeRequests} from '../src/pending-native-requests.mjs';

test('owner channel rejects malformed envelopes without crashing the server',async t=>{
  const server=http.createServer(),hub=new OwnerHub(server,'test-only');
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{hub.close();server.close();});
  for(const message of [null,[],{type:'hello',ownerId:'test',threads:Array(5001).fill('test')},
    {type:'hello',ownerId:'test',threads:[],requests:null},
    {type:'hello',ownerId:'test',threads:[],requestsComplete:true},
    {type:'hello',ownerId:'test',threads:['thread'],requests:[{id:0,method:'item/tool/requestUserInput',params:{threadId:'other'}}]},
    {type:'hello',ownerId:'test',threads:['thread'],requests:[{id:{bad:true},method:'item/tool/requestUserInput',params:{threadId:'thread'}}]}
  ]){
    const ws=new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`,{headers:{Authorization:'Bearer test-only'}});
    await once(ws,'open');const closed=once(ws,'close');ws.send(JSON.stringify(message));
    assert.equal((await closed)[0],1008);
  }
  assert.equal(hub.owners.size,0);
});

test('native owners route controls and notifications to the same writer without ID collisions',async t=>{
  const server=http.createServer(),hub=new OwnerHub(server,'secret');
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const fallback=new EventEmitter();fallback.epoch=1;fallback.ready=true;fallback.request=async()=>({fallback:true});
  const rpc=new RoutedRpc(fallback,hub),events=[],questions=[];rpc.on('notification',m=>events.push(m));rpc.on('request',m=>questions.push(m));
  const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/api/owner',{headers:{Authorization:'Bearer secret'}});
  t.after(()=>{rpc.dispose();ws.terminate();hub.close();server.close();});await once(ws,'open');
  const route=once(hub,'routeChanged');ws.send(JSON.stringify({type:'hello',ownerId:'native',version:'matching-editor',threads:['thread1']}));await route;
  assert.notEqual(rpc.epochFor('thread1'),rpc.epoch);assert.deepEqual(await rpc.request('thread/read',{threadId:'other'}),{fallback:true});
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='request')ws.send(JSON.stringify({type:'reply',id:m.id,result:{native:true,method:m.method}}));});
  assert.deepEqual(await rpc.request('thread/goal/set',{threadId:'thread1',status:'paused'}),{native:true,method:'thread/goal/set'});
  const message={method:'item/agentMessage/delta',params:{threadId:'thread1',itemId:'message',delta:'direct'}};
  const seen=once(rpc,'notification');ws.send(JSON.stringify({type:'native',message}));await seen;
  fallback.emit('notification',message);assert.equal(events.length,1);
  const question=once(rpc,'request');ws.send(JSON.stringify({type:'native',message:{id:7,method:'item/tool/requestUserInput',params:{threadId:'thread1'}}}));await question;
  assert.notEqual(questions[0].id,7);
  const answer=once(ws,'message');await rpc.respond(questions[0].id,{answers:{}});assert.equal(JSON.parse((await answer)[0]).id,7);
  const lost=once(hub,'routeChanged');ws.close();await lost;assert.equal(hub.routes.has('thread1'),false);
});

test('database commit notifications refresh foreign queues without polling or hardcoded versions',()=>{
  let changed;const watcher=new EventEmitter();watcher.close=()=>{};
  const calls=[],streams={watches:new Map([['foreign',{latest:{params:{detail:{controlled:false}}}}],['shared',{latest:{params:{detail:{controlled:true}}}}]]),queueChanged:id=>calls.push('queue:'+id),invalidate:id=>calls.push('goal:'+id)};
  const stop=watchSavedState(streams,{home:'fixture',watchDirectory:(_path,_options,fn)=>{changed=fn;return watcher;}});
  changed('change','queue_42.sqlite-wal');changed('rename','goals_99.sqlite');changed('change','logs_2.sqlite-wal');
  assert.deepEqual(calls,['queue:foreign','goal:foreign']);stop();
});

test('pending native callbacks survive service startup ordering and owner reconnect, with offline answers reconciled',async t=>{
  const server=http.createServer(),hub=new OwnerHub(server,'fixture'),sockets=[];
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const fallback=new EventEmitter();fallback.epoch=1;fallback.ready=true;
  const rpc=new RoutedRpc(fallback,hub),native=new PendingNativeRequests();
  t.after(()=>{rpc.dispose();for(const ws of sockets)ws.terminate();hub.close();server.close();});
  const question=id=>({id,method:'item/permissions/requestApproval',params:{threadId:'thread',turnId:'turn',permissions:{network:{enabled:true},fileSystem:null}}});
  native.observe(question(0));native.observe(question('0'));
  async function connect(){
    const ws=new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`,{headers:{Authorization:'Bearer fixture'}});sockets.push(ws);await once(ws,'open');
    accountFixture(ws);
    const ready=once(hub,'requestsSnapshot');ws.send(JSON.stringify({type:'hello',ownerId:'native',threads:['thread'],requests:native.snapshot(),requestsComplete:native.complete}));await ready;return ws;
  }
  let ws=await connect();
  // The relay connected before the service installed its request listener.
  const service=new BridgeService(rpc,{},{requestScope:'same-native-engine'});
  assert.equal(service.approvals.size,2);const first=[...service.approvals.values()].find(q=>JSON.parse(q.rpcId)[2]===0),second=[...service.approvals.values()].find(q=>JSON.parse(q.rpcId)[2]==='0');
  const received=once(ws,'answerFrame'),answer=service.answer(first.id,{decision:'decline'});
  const frame=JSON.parse((await received)[0]);assert.equal(frame.type,'answer');assert.equal(frame.id,0);assert.deepEqual(frame.result,{permissions:{},scope:'turn'});
  native.observe({method:'serverRequest/resolved',params:{requestId:0}});
  ws.send(JSON.stringify({type:'native',message:{method:'serverRequest/resolved',params:{threadId:'thread',requestId:0}}}));await answer;
  assert.equal(service.approvals.size,1);
  let lost=once(hub,'routeChanged');ws.close();await lost;
  assert.equal(service.approvalViews('thread')[0].status,'offline');
  ws=await connect();assert.equal(service.approvals.size,1);assert.equal([...service.approvals.keys()][0],second.id);assert.equal(service.approvalViews('thread')[0].status,'pending');
  lost=once(hub,'routeChanged');ws.close();await lost;
  // Answering in the primary app while the web channel is down must not leave
  // a stale phone card or resend an old response when the relay reconnects.
  native.observe({method:'serverRequest/resolved',params:{requestId:'0'}});
  ws=await connect();assert.equal(service.approvals.size,0);
  const recreated=new BridgeService(rpc,{},{requestScope:'same-native-engine'});assert.equal(recreated.approvals.size,0);
});
