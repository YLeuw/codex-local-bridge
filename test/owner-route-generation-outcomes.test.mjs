import {accountFixture} from './editor-account-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { OwnerHub, RoutedRpc } from '../src/owner-hub.mjs';
import { BridgeService } from '../src/service.mjs';

test('a cached account cannot authorize dispatch while the fallback is disconnected at the same epoch',async t=>{
  const {rpc,fallback}=await fixture(t);
  let sends=0;
  fallback.request=async()=>({requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:'fixture',workspaceRouting:{chatgptAccountId:'fixture'}});
  const deliver=await rpc.beginDelivery('target');
  fallback.ready=false;
  await assert.rejects(deliver(()=>sends++),error=>error.code==='owner_changed');
  await assert.rejects(rpc.beginDelivery('target'),error=>error.code==='owner_changed');
  assert.equal(sends,0);
  fallback.ready=true;
  fallback.epoch++;
  await assert.rejects(deliver(()=>sends++),error=>error.code==='owner_changed');
  const fresh=await rpc.beginDelivery('target');
  await fresh(()=>sends++);
  assert.equal(sends,1);
});

test('a closing editor cannot authorize delivery before its route is retired',async t=>{
  const f=await fixture(t);
  const editor=await f.connect('editor',['target']);
  accountFixture(editor);
  f.fallback.ready=false;
  const deliver=await f.rpc.beginDelivery('target');
  let sends=0;
  await deliver(()=>sends++);
  f.rpc.hub.routes.get('target').ws.close();
  await assert.rejects(deliver(()=>sends++),error=>error.code==='owner_changed');
  assert.equal(sends,1);
});

test('fallback reconnect requires a new account observation even without an account notification',async t=>{
  const {rpc,fallback}=await fixture(t);
  let probes=0;
  fallback.request=async()=>({requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:String(++probes),workspaceRouting:{chatgptAccountId:'fixture'}});
  await rpc.beginDelivery('target');
  fallback.ready=false;
  fallback.emit('disconnected');
  fallback.epoch++;
  fallback.ready=true;
  await rpc.beginDelivery('target');
  assert.equal(probes,2);
});

test('a fallback still initializing cannot even start a delivery account probe',async t=>{
  const {rpc,fallback}=await fixture(t);
  fallback.ready=false;
  let probes=0;
  fallback.request=async()=>{probes++;return {requiresOpenaiAuth:false};};
  await assert.rejects(rpc.beginDelivery('target'),error=>error.code==='owner_changed');
  assert.equal(probes,0);
});

async function fixture(t) {
  const server = http.createServer(), hub = new OwnerHub(server, 'synthetic-only'), sockets = [];
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const fallback = new EventEmitter(); fallback.epoch = 1; fallback.ready = true;
  fallback.request = async () => { throw Error('Fixture must not use a model backend'); };
  const rpc = new RoutedRpc(fallback, hub), service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => { service.dispose(); rpc.dispose(); for (const ws of sockets) ws.terminate(); hub.close(); server.close(); });
  return {
    rpc, service, fallback,
    async connect(ownerId, threads, reconnecting = false) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`, { headers: { Authorization: 'Bearer synthetic-only' } });
      sockets.push(ws); await once(ws, 'open');
      const received = once(ws, 'pong');
      ws.send(JSON.stringify({ type: 'hello', ownerId, threads, reconnecting }));
      ws.ping(); await received;
      return ws;
    },
    async claim(ws, threadId) {
      const changed = once(hub, 'routeChanged'); ws.send(JSON.stringify({ type: 'claim', threadId })); await changed;
    },
    async disconnect(ws) {
      const changed = once(hub, 'routeChanged'); ws.close(); await changed;
    },
    async native(ws, message) {
      // Ping/pong is an ordered transport barrier even if the native frame is correctly filtered.
      ws.send(JSON.stringify({ type: 'native', message }));
      const received = once(ws, 'pong'); ws.ping(); await received;
    }
  };
}

test('two restored editor inventories need a fresh attachment before either can dispatch', {timeout:5000}, async t=>{
  const f=await fixture(t);
  const first=await f.connect('first',['target'],true);
  accountFixture(first);
  const before=await f.rpc.beginDelivery('target');
  const second=await f.connect('second',['target','other'],true);
  accountFixture(second);
  let sends=0;
  await assert.rejects(before(()=>sends++),error=>error.code==='owner_changed');
  await assert.rejects(f.rpc.beginDelivery('target'),error=>error.code==='owner_changed');
  const other=await f.rpc.beginDelivery('other');
  await other(()=>sends++);
  await f.claim(first,'target');
  await assert.rejects(before(()=>sends++),error=>error.code==='owner_changed');
  const ready=await f.rpc.beginDelivery('target');
  await ready(()=>sends++);
  assert.equal(sends,2);
});

test('conflicting inventory permits passive reads but no resume or fallback write after a disconnect', {timeout:5000}, async t=>{
  const f=await fixture(t);
  const first=await f.connect('first',['target'],true);
  const second=await f.connect('second',['target'],true);
  const observed=once(first,'message');
  const result=f.rpc.request('thread/read',{threadId:'target'});
  const frame=JSON.parse((await observed)[0].toString());
  assert.equal(frame.method,'thread/read');
  first.send(JSON.stringify({type:'reply',id:frame.id,result:{thread:{id:'target'}}}));
  assert.equal((await result).thread.id,'target');
  for(const method of ['thread/resume','thread/queue/start','turn/steer','thread/goal/set']){
    await assert.rejects(f.rpc.request(method,{threadId:'target'}),error=>error.code==='owner_changed');
  }
  await f.disconnect(first);
  await assert.rejects(f.rpc.request('turn/start',{threadId:'target'}),error=>error.code==='owner_changed');
  await f.disconnect(second);
  assert.equal(f.rpc.hub.disputed.size,0);
});

test('a replacement socket reusing the same editor identity cannot inherit its dispatch guard', {timeout:5000}, async t=>{
  const f=await fixture(t);
  const first=await f.connect('reused',['target']);
  accountFixture(first);
  const old=await f.rpc.beginDelivery('target');
  const next=await f.connect('reused',['target'],true);
  accountFixture(next);
  let sends=0;
  await assert.rejects(old(()=>sends++),error=>error.code==='owner_changed');
  const fresh=await f.rpc.beginDelivery('target');
  await fresh(()=>sends++);
  assert.equal(sends,1);
});

test('opening a disputed chat reads history without trying to resume either editor', {timeout:5000}, async t=>{
  const f=await fixture(t);
  const first=await f.connect('first',['target'],true);
  await f.connect('second',['target','other'],true);
  const calls=[];
  first.on('message',raw=>{
    const frame=JSON.parse(raw);
    calls.push(frame.method);
    const result=frame.method==='thread/read'?{thread:{id:'target',status:{type:'idle'}}}:
      frame.method==='thread/goal/get'?{goal:null}:
      frame.method==='thread/queue/list'?{data:[{id:'one',input:[{type:'text',text:'Waiting'}]}],nextCursor:null}:
      {data:[],nextCursor:null};
    first.send(JSON.stringify({type:'reply',id:frame.id,result}));
  });
  const detail=await f.service.read('target');
  assert.equal(detail.thread.id,'target');
  assert.equal(detail.controlled,false);
  assert.equal(detail.queue.data[0].input[0].text,'Waiting');
  assert.equal(detail.queue.data[0].controls,undefined);
  await assert.rejects(f.service.changeQueued('target',{queuedId:'editor-one',action:'delete'}),error=>error.code==='owner_changed');
  assert.ok(calls.includes('thread/items/list'));
  assert.ok(!calls.includes('thread/resume'));
});

test('a reconnecting mirror restores its free chats without stealing an active editor route', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const old = await f.connect('old', ['target', 'free']);
  const current = await f.connect('current', ['target']);
  const lifetime = f.rpc.epochFor('target');
  await f.disconnect(old);
  const returning = await f.connect('old', ['target', 'free'], true);
  assert.equal(f.rpc.epochFor('target'), lifetime);
  for (const [threadId, expected] of [['target', current], ['free', returning]]) {
    const observed = once(expected, 'message');
    const result = f.rpc.request('fixture/read', { threadId }, 2500);
    const frame = JSON.parse((await observed)[0].toString());
    assert.equal(frame.params.threadId, threadId);
    expected.send(JSON.stringify({ type: 'reply', id: frame.id, result: 'confirmed' }));
    assert.equal(await result, 'confirmed');
  }
  await f.claim(returning, 'target');
  assert.notEqual(f.rpc.epochFor('target'), lifetime);
});

test('A-B-A route replacement creates a new per-thread lifetime without changing unrelated routes', { timeout: 3000 }, async t => {
  const f = await fixture(t), a = await f.connect('synthetic-A', ['target', 'unrelated']);
  const first = f.rpc.epochFor('target'), unrelated = f.rpc.epochFor('unrelated');
  await f.connect('synthetic-B', ['target']);
  assert.notEqual(f.rpc.epochFor('target'), first);
  await f.claim(a, 'target');
  assert.notEqual(f.rpc.epochFor('target'), first, 'returning connection must not revive old attachment authority');
  assert.equal(f.rpc.epochFor('unrelated'), unrelated, 'another chat must keep its existing lifetime');
});

test('fallback-native-fallback handoff rejects pre-handoff resume without hiding later fallback reconnects', { timeout: 3000 }, async t => {
  const f = await fixture(t), pending = [];
  f.fallback.request = (method, params) => {
    assert.equal(method, 'thread/resume'); assert.equal(params.threadId, 'target');
    return new Promise(resolve => pending.push(resolve));
  };
  const old = f.service.attach('target').then(() => undefined, error => error);
  assert.equal(pending.length, 1);
  const native = await f.connect('synthetic-native', ['target']);
  await f.disconnect(native);
  pending[0]({ model: 'synthetic-pre-handoff', reasoningEffort: 'high' });
  assert.ok(await old instanceof Error, 'return to fallback must not revive pre-handoff attachment authority');
  assert.equal(f.service.settings.has('target'), false);
  assert.equal(f.service.subscribed.has('target'), false);
  const fresh = f.service.attach('target'); assert.equal(pending.length, 2);
  pending[1]({ model: 'synthetic-current-fallback' }); await fresh;
  assert.equal(f.service.settings.get('target').model, 'synthetic-current-fallback');
  f.fallback.epoch++;
  const reconnect = f.service.attach('target');
  assert.equal(pending.length, 3, 'a retained handoff marker must not mask fallback process replacement');
  pending[2]({ model: 'synthetic-reconnected-fallback' }); await reconnect;
  assert.equal(f.service.settings.get('target').model, 'synthetic-reconnected-fallback');
});

test('former owner settings cannot change current conversation state while current owner notifications still work', { timeout: 3000 }, async t => {
  const f = await fixture(t), a = await f.connect('synthetic-A', ['target']);
  const b = await f.connect('synthetic-B', ['target']);
  const notification = model => ({ method: 'thread/settings/updated', params: { threadId: 'target', threadSettings: { model, effort: 'low' } } });
  await f.native(b, notification('synthetic-current'));
  assert.equal(f.service.settings.get('target').model, 'synthetic-current');
  await f.native(a, notification('synthetic-former'));
  assert.equal(f.service.settings.get('target').model, 'synthetic-current', 'historical claim membership must not authorize state publication');
  await f.native(b, notification('synthetic-current-newer'));
  assert.equal(f.service.settings.get('target').model, 'synthetic-current-newer');
});

test('a displaced owner can confirm its original scoped answer without sending it to the current owner', { timeout: 3000 }, async t => {
  const f = await fixture(t), a = await f.connect('synthetic-A', ['target']);
  accountFixture(a);
  await f.native(a, { id: 17, method: 'item/permissions/requestApproval', params: {
    threadId: 'target', turnId: 'synthetic-turn-A', permissions: { network: { enabled: true }, fileSystem: null }
  } });
  const question = f.service.approvalViews('target')[0];
  assert.ok(question);
  const b = await f.connect('synthetic-B', ['target']), receivedByB = [];
  b.on('message', raw => receivedByB.push(JSON.parse(raw.toString())));
  const delivered = once(a, 'answerFrame');
  // Always observe rejection before assertions: fixture disposal must clean an unconfirmed answer.
  const answering = f.service.answer(question.id, { threadId: 'target', decision: 'decline' })
    .then(value => ({ value }), error => ({ error }));
  const frame = JSON.parse((await delivered)[0].toString());
  assert.equal(frame.type, 'answer'); assert.equal(frame.id, 17);
  assert.deepEqual(frame.result, { permissions: {}, scope: 'turn' });
  await f.native(a, { method: 'serverRequest/resolved', params: { threadId: 'target', requestId: 17 } });
  // Confirm all preceding B frames were processed without depending on a quiet-time sleep.
  const bBarrier = once(b, 'pong'); b.ping(); await bBarrier;
  assert.deepEqual(receivedByB, [], 'an answer to A must never be delivered to B');
  assert.equal(f.service.approvalViews('target').length, 0, 'original-owner resolution must remove the original question');
  assert.deepEqual(await answering, { value: { status: 'answered' } });
});

for (const mode of ['start', 'steer', 'queue']) {
  test(mode + ' cannot cross an account switch while a chat is attaching', async t => {
    const f = await fixture(t);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let userId = 'original';
    const writes = [];
    f.fallback.request = async (method, params) => {
      if (method === 'thread/read') return {thread:{id:params.threadId,status:{type:'idle'}}};
      if (method === 'account/read') {
        assert.deepEqual(params, {refreshToken:false});
        return {requiresOpenaiAuth:true,account:{type:'chatgpt'}, userId, workspaceRouting:{chatgptAccountId:'shared'}};
      }
      writes.push(method);
      return {turn:{id:'turn',status:'started'},turnId:'turn',queuedSubmission:{id:'row'}};
    };
    f.service.attach = async () => { entered.resolve(); await release.promise; };
    f.service.activeTurn = async () => null;
    const pending = f.service.send('target', {text:'synthetic',mode,expectedTurnId:'turn'});
    await entered.promise;
    userId = 'replacement';
    f.fallback.emit('notification',{method:'account/updated',params:{authMode:'chatgpt'}});
    release.resolve();
    await assert.rejects(pending, {code:'account_changed'});
    assert.deepEqual(writes, []);
  });
}

test('a same-account refresh during the active turn read preserves one send, a workspace change refuses it', async t => {
  const f = await fixture(t);
  let workspace = 'original', reads = 0;
  const writes = [];
  f.fallback.request = async (method, params) => {
    if (method === 'account/read') {
      reads++;
      return {requiresOpenaiAuth:true,account:{type:'chatgpt',planType:String(reads)}, userId:'user',workspaceRouting:{chatgptAccountId:workspace}};
    }
    writes.push(method);
    return {turn:{id:'turn',status:'started'}};
  };
  f.service.attach = async () => {};
  let switchWorkspace = false;
  f.service.activeTurn = async () => {
    if (switchWorkspace) workspace = 'other';
    f.fallback.emit('notification',{method:'account/updated',params:{authMode:'chatgpt'}});
    return null;
  };
  await f.service.send('target',{text:'first',mode:'start'});
  switchWorkspace = true;
  await assert.rejects(f.service.send('target',{text:'second',mode:'start'}), {code:'account_changed'});
  assert.deepEqual(writes,['turn/start']);
  assert.equal(reads,3);
});

test('owner handoff after an idle read cannot start a turn on a replacement editor', {timeout:3000}, async t => {
  const f = await fixture(t);
  f.fallback.request = async () => ({requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:'owner',workspaceRouting:{chatgptAccountId:'workspace'}});
  f.service.attach = async () => {};
  const deliveries = [];
  f.service.activeTurn = async () => {
    const ws = await f.connect('replacement',['target']);
    ws.on('message', raw => {
      const frame = JSON.parse(raw);
      deliveries.push(frame.method);
      ws.send(JSON.stringify({type:'reply',id:frame.id,result:{turn:{id:'turn',status:'started'}}}));
    });
    return null;
  };
  await assert.rejects(f.service.send('target',{text:'one',mode:'start'}),{code:'owner_changed'});
  assert.deepEqual(deliveries,[]);
});

test('editor and fallback account updates invalidate only their own send authority', {timeout: 5000}, async t => {
  const f = await fixture(t);
  const a = await f.connect('editor-a',['a']);
  const b = await f.connect('editor-b',['b']);
  const writes = [], reads = [];
  let workspace = 'first';
  for (const [socket, name] of [[a,'a'],[b,'b']]) {
    socket.on('message', raw => {
      const frame = JSON.parse(raw);
      const account = frame.method === 'account/read';
      if (account) {
        reads.push(name);
        assert.deepEqual(frame.params,{refreshToken:false});
      } else writes.push([name,frame.method]);
      const result = account
        ? {requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:'shared-user',workspaceRouting:{chatgptAccountId:name === 'a' ? workspace : 'unchanged'}}
        : {turn:{id:'started',status:'started'}};
      socket.send(JSON.stringify({type:'reply',id:frame.id,result}));
    });
  }
  const both = Promise.withResolvers(), release = Promise.withResolvers();
  let arrived = 0;
  f.service.attach = async () => { if (++arrived === 2) both.resolve(); await release.promise; };
  f.service.activeTurn = async () => null;
  const sends = Promise.allSettled(['a','b'].map(id => f.service.send(id,{mode:'start',text:'fixture'})));
  await both.promise;
  workspace = 'second';
  f.fallback.emit('notification',{method:'account/updated',params:{}});
  await f.native(a,{method:'account/updated',params:{authMode:'chatgpt'}});
  release.resolve();
  const [first,second] = await sends;
  assert.equal(first.reason?.code,'account_changed');
  assert.equal(second.value?.status,'started');
  assert.deepEqual(writes,[['b','turn/start']]);
  assert.deepEqual(reads.sort(),['a','a','b']);
});

test('a late identity read during a second account change cannot authorize an old send', async t => {
  const f = await fixture(t);
  const secondRead = Promise.withResolvers(), complete = Promise.withResolvers();
  const stable = {requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:'same',workspaceRouting:{chatgptAccountId:'same'}};
  let reads = 0;
  const writes = [];
  f.fallback.request = async method => {
    if (method !== 'account/read') { writes.push(method); return {}; }
    if (++reads === 1) return stable;
    secondRead.resolve();
    return complete.promise;
  };
  const change = () => f.fallback.emit('notification',{method:'account/updated',params:{}});
  f.service.attach = async () => {};
  f.service.activeTurn = async () => { change(); return null; };
  const result = f.service.send('target',{mode:'start',text:'fixture'});
  await secondRead.promise;
  change();
  complete.resolve(stable);
  await assert.rejects(result, {code:'account_changed'});
  assert.deepEqual(writes,[]);
});

test('signed-out and unavailable account checks never send, expose upstream text or poison a later retry',async t=>{
  const f=await fixture(t);
  let reads=0;
  const writes=[];
  f.fallback.request=async method=>{
    if(method==='account/read'){
      if(++reads===1)throw Error('private upstream content');
      if(reads===2)return {requiresOpenaiAuth:true,account:null};
      return {account:{type:'apiKey'},requiresOpenaiAuth:true};
    }
    writes.push(method);
    return {turn:{id:'turn',status:'started'}};
  };
  f.service.attach=async()=>{};
  f.service.activeTurn=async()=>null;
  const send=()=>f.service.send('target',{text:'fixture',mode:'start'});
  await assert.rejects(send(), e=>e.code==='account_unavailable' && !e.message.includes('private upstream'));
  await assert.rejects(send(), {code:'account_signed_out'});
  assert.deepEqual(writes,[]);
  await send();
  assert.deepEqual(writes,['turn/start']);
  f.service.activeTurn=async()=>{
    f.fallback.emit('notification',{method:'account/updated',params:{authMode:'apikey'}});
    return null;
  };
  await assert.rejects(send(), {code:'account_changed'});
  assert.deepEqual(writes,['turn/start']);
});

test('a malformed account reply is not evidence that a provider permits anonymous sends', async t => {
  const f = await fixture(t);
  const writes = [];
  f.fallback.request = async method => {
    if (method === 'account/read') return {};
    writes.push(method);
    return {turn:{id:'turn',status:'started'}};
  };
  f.service.attach = async () => {};
  f.service.activeTurn = async () => null;
  await assert.rejects(f.service.send('target',{text:'fixture',mode:'start'}), {code:'account_unavailable'});
  assert.deepEqual(writes,[]);
});

test('scheduled delivery refuses a different account after restart before attaching and accepts the original owner',async t=>{
  const f = await fixture(t);
  const {createHash} = await import('node:crypto');
  const ownerDigest = createHash('sha256').update(JSON.stringify(['chatgpt','original','workspace'])).digest('hex');
  let userId = 'different';
  const actions=[];
  f.fallback.request=async method=>{
    if(method==='account/read') return {requiresOpenaiAuth:true,account:{type:'chatgpt'},userId,workspaceRouting:{chatgptAccountId:'workspace'}};
    if(method==='thread/read') return {thread:{id:'target',status:{type:'idle'}}};
    actions.push(method);
    return {queuedSubmission:{id:'queued'}};
  };
  f.service.attach=async()=>actions.push('attach');
  f.service.advanceQueue=()=>{};
  const send=()=>f.service.send('target',{mode:'queue',text:'fixture',ownerDigest:'untrusted'},{expectedOwner:ownerDigest});
  await assert.rejects(send(),{code:'account_changed'});
  assert.deepEqual(actions,[]);
  userId='original';
  f.fallback.emit('notification',{method:'account/updated',params:{}});
  assert.equal((await send()).status,'queued');
  assert.deepEqual(actions,['attach','thread/queue/add']);
});

test('concurrent schedule admissions share a fresh owner read and cannot proceed without stable workspace evidence',async t=>{
  const f=await fixture(t);
  let reads=0, workspace='one';
  f.fallback.request=async()=> {
    reads++;
    return {requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:'owner',workspaceRouting:workspace ? {chatgptAccountId:workspace} : null};
  };
  const capture=async()=> {
    const dispatch = await f.rpc.beginDelivery('target',{durable:true});
    return dispatch(owner=>owner);
  };
  const [a,b]=await Promise.all([capture(),capture()]);
  assert.equal(a,b);
  assert.match(a,/^[a-f0-9]{64}$/);
  assert.equal(reads,1);
  workspace='two';
  await assert.rejects(f.rpc.beginDelivery('target',{expectedOwner:a}),{code:'account_changed'});
  assert.equal(reads,2);
  workspace=null;
  await assert.rejects(capture(),{code:'schedule_owner_unavailable'});
});

test('fallback callback IDs cannot replace or resolve another editor’s question', async t => {
  const f = await fixture(t);
  const editor = await f.connect('editor', ['native']);
  accountFixture(editor);
  const sent = [];
  f.fallback.request = async () => ({requiresOpenaiAuth:false,account:null});
  f.fallback.respond = async (id, result) => {
    sent.push([id,result]);
    f.fallback.emit('notification',{method:'serverRequest/resolved',params:{threadId:'target',requestId:id}});
  };
  const question = (threadId,id) => ({id,method:'item/commandExecution/requestApproval',
    params:{threadId,turnId:'one',command:'fixture'}});
  await f.native(editor,question('native',0));
  const original = f.service.approvalViews('native');
  assert.equal(original.length,1);
  const ids = ['["owner","editor",0]','fallback:["owner","editor",0]','{"0":"owner","1":"editor","2":0}',0,'0'];
  for (const id of ids) f.fallback.emit('request',question('target',id));
  assert.deepEqual(f.service.approvalViews('native'),original);
  const cards = f.service.approvalViews('target');
  assert.equal(cards.length,ids.length);
  for (const card of cards) await f.service.answer(card.id,{decision:'decline'});
  assert.deepEqual(sent,ids.map(id=>[id,{decision:'decline'}]));
  assert.deepEqual(f.service.approvalViews('target'),[]);
  assert.deepEqual(f.service.approvalViews('native'),original);
});

test('an unrelated fallback resolution cannot clear an editor card with the same serialized ID', async t => {
  const f = await fixture(t);
  const editor = await f.connect('editor', ['native']);
  accountFixture(editor);
  await f.native(editor,{id:'7',method:'item/fileChange/requestApproval',params:{threadId:'native'}});
  assert.equal(f.service.approvalViews('native').length,1);
  f.fallback.emit('notification',{method:'serverRequest/resolved',params:{requestId:'["owner","editor","7"]'}});
  assert.equal(f.service.approvalViews('native').length,1);
});

for (const mode of ['same','workspace','account','provider','signed-out']) {
  test('pending answer rechecks the original '+mode+' identity before replying', {timeout: 3000}, async t=>{
    const f=await fixture(t);
    const sent=[];
    let userId='one', workspace='original', provider='chatgpt';
    f.fallback.request=async(method, params)=>{
      assert.equal(method,'account/read');
      assert.deepEqual(params, {refreshToken:false});
      return {requiresOpenaiAuth:true,account:provider ? {type:provider}:null,userId,
        workspaceRouting:{chatgptAccountId:workspace}};
    };
    f.fallback.respond=async(id,result)=>{
      sent.push([id,result]);
      f.fallback.emit('notification',{method:'serverRequest/resolved',params:{threadId:'target',requestId:id}});
    };
    f.fallback.emit('request',{id:73,method:'item/commandExecution/requestApproval',
      params:{threadId:'target',turnId:'one',command:'fixture'}});
    await new Promise(setImmediate);
    const [card]=f.service.approvalViews('target');
    assert.equal(JSON.stringify(card).includes('original'),false);
    if(mode==='workspace') workspace='other';
    if(mode==='account') userId='two';
    if(mode==='provider') provider='apiKey';
    if(mode==='signed-out') provider=null;
    f.fallback.emit('notification',{method:'account/updated',params:{}});
    const answer=()=>f.service.answer(card.id,{threadId:'target',decision:'decline'});
    if(mode!=='same'){
      await assert.rejects(answer(),{code:mode==='signed-out'?'account_signed_out':'account_changed'});
      assert.deepEqual(sent,[]);
      assert.equal(f.service.approvalViews('target')[0].status,'pending');
      userId='one';workspace='original';provider='chatgpt';
      f.fallback.emit('notification',{method:'account/updated',params:{}});
    }
    assert.deepEqual(await answer(),{status:'answered'});
    assert.deepEqual(sent,[[73,{decision:'decline'}]]);
  });
}

test('a displaced editor cannot reuse a phone answer after changing its own account', {timeout: 5000}, async t=>{
  const f=await fixture(t);
  const a=await f.connect('first',['target']);
  let user='original';
  accountFixture(a,()=>user);
  const answered=[];
  a.on('answerFrame',raw=>answered.push(JSON.parse(raw)));
  const initialRead=once(a,'message');
  await f.native(a,{id:5,method:'item/commandExecution/requestApproval',params:{threadId:'target',turnId:'one',command:'fixture'}});
  await initialRead;
  const [card]=f.service.approvalViews('target');
  const b=await f.connect('second',['target']);
  const other=[];
  b.on('message',raw=>other.push(JSON.parse(raw)));
  user='replacement';
  const answer=()=>f.service.answer(card.id,{threadId:'target',decision:'decline'});
  await assert.rejects(answer(),{code:'account_changed'});
  assert.equal(f.service.approvalViews('target')[0].status,'pending');
  assert.deepEqual(answered,[]);
  user='original';
  const delivered=once(a,'answerFrame');
  const sent=answer();
  await delivered;
  await f.native(a,{method:'serverRequest/resolved',params:{threadId:'target',requestId:5}});
  assert.equal((await sent).status,'answered');
  assert.deepEqual(answered,[{type:'answer',id:5,result:{decision:'decline'}}]);
  assert.deepEqual(other,[]);
});
