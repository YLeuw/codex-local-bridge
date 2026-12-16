import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import path from 'node:path';import os from 'node:os';import {once} from 'node:events';
import {WebSocket,WebSocketServer} from 'ws';import {EditorHostHub} from '../src/editor-host-hub.mjs';import {EditorHostClient} from '../editor-owner/editor-host-client.cjs';
import auth from '../editor-owner/editor-channel-auth.cjs';import {SecureChannel,encryptedProtocol} from '../public/channel-crypto.js';
import {readFileSync} from 'node:fs';
import {installLiveSocket} from '../src/live-socket.mjs';

const queuePath=path.join(os.tmpdir(),'bridge-editor-channel-fixture','queued-follow-ups.json'),token='fixture-only',revision='a'.repeat(64);
const loadChannel=async()=>({SecureChannel,encryptedProtocol});
async function fixture(t){
 const server=http.createServer(),hub=new EditorHostHub(server,token,{allowedQueueFiles:()=>[queuePath]});
 installLiveSocket(server,{localUpgradePaths:['/api/owner',auth.endpoint],validate(){throw Error('Native clients must not enter the phone channel');},authorized:()=>false,clients:new Set(),threadStreams:{},streamId:'fixture',dispatch:async()=>{throw Error('Not used');}});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(()=>{hub.close();server.close();});return {server,hub,url:'ws://127.0.0.1:'+server.address().port+auth.endpoint};
}
function client(t,url,nativeHost,extra={}){
 const instance=new EditorHostClient({getConnection:async()=>({url,token,queuePath,version:'fixture'}),getNativeHost:async()=>nativeHost,loadChannel,retryMs:100000,...extra});t.after(()=>instance.stop());return instance;
}

test('unsupported queue versions keep a read-only draft visible without issuing writes', async t => {
  const {hub, url} = await fixture(t);
  const expectedRevision = '11111111-2222-4333-8444-555555555555:1';
  let writes = 0;
  const editor = client(t, url, {
    snapshot: async () => ({queueEditingVersion: 3, nativeDraftVersion: 1}),
    draftSnapshot: async threadId => ({
      draft: {threadId, text: 'Readable', revision: expectedRevision, canWriteText: false, hasRichContext: true},
      preservesNativeContext: true
    }),
    async draftCompareAndSet() {
      writes++;
      return {applied: true, conflict: false, revision: expectedRevision.replace(':1', ':2')};
    }
  });
  const online = once(editor, 'online');
  editor.start();
  await online;
  assert.equal(hub.status(queuePath).reason, 'native_queue_unsupported');
  assert.equal((await hub.draftSnapshot('owned')).draft.text, 'Readable');
  assert.deepEqual(await hub.draftCompareAndSet('owned', {expectedRevision, text: 'Changed'}),
    {applied: false, conflict: true});
  assert.equal(writes, 0);
  assert.equal((await hub.draftSnapshot('owned')).draft.text, 'Readable');
});

// Exercise the current client with historical labels. No old extension is loaded.
const labels = JSON.parse(readFileSync(new URL('../docs/compatibility-targets.json', import.meta.url)));
const controls = JSON.parse(readFileSync(new URL('../editor-owner/controls-package.json', import.meta.url)));
for (const [operation, transient] of [['draft', false], ['queue', false], ['draft', true], ['queue', true]]) {
  test(`${transient ? 'a transient editor' : 'a new editor'} joining during ${operation} lookup invalidates the pending write`, {timeout: 5000}, async t => {
    const {hub, url} = await fixture(t);
    const second = path.join(path.dirname(queuePath), 'second', 'queued-follow-ups.json');
    hub.allowedQueueFiles = () => [queuePath, second];
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const expectedRevision = '11111111-2222-4333-8444-555555555555:1';
    const writes = [];
    async function join(file, version) {
      async function pause() {
        entered.resolve();
        await release.promise;
      }
      const native = {
        snapshot: async () => ({
          queueEditingVersion: 2, nativeDraftVersion: 1, serverQueueVersion: 1,
          nativeAdmissionVersion: 2, revision, ids: [], count: 0
        }),
        async serverQueueInfo() {
          await pause();
          return {serverQueueVersion: 1, ownsThread: true, observed: false};
        },
        async observeServerQueue() {},
        async admit(request) {
          writes.push(file);
          return {status: 'queued', messageId: request.id, revision};
        },
        async draftSnapshot(threadId) {
          await pause();
          return {draft: {
            threadId, text: 'Original', canWriteText: true,
            hasRichContext: false, revision: expectedRevision
          }, preservesNativeContext: true};
        },
        async draftCompareAndSet() {
          writes.push(file);
          return {applied: true, conflict: false, revision: expectedRevision.replace(':1', ':2')};
        }
      };
      const editor = client(t, url, native, {
        getConnection: async () => ({url, token, queuePath: file, version, companionVersion: controls.version})
      });
      const ready = once(editor, 'online');
      editor.start();
      await ready;
      return editor;
    }
    await join(queuePath, labels.nativeEditor.observedCombination.codexExtension);
    const submit = () => operation === 'draft'
      ? hub.draftCompareAndSet('owned', {expectedRevision, text: 'New draft'})
      : hub.admitQueue({threadId: 'owned', id: 'phone_message', text: 'New message', attachments: []});
    const pending = submit();
    await entered.promise;
    const other = await join(second, 'future-unknown');
    async function leave() {
      const retired = once(hub, 'changed');
      other.stop();
      await retired;
    }
    if (transient) await leave();
    release.resolve();
    await assert.rejects(pending, error => error.code === 'native_queue_conflict');
    assert.deepEqual(writes, []);
    if (!transient) await leave();
    const reply = await submit();
    assert.equal(operation === 'draft' ? reply.applied : reply.status, operation === 'draft' ? true : 'queued');
    assert.deepEqual(writes, [queuePath]);
  });
}

test('a queue capability failure keeps the independently validated review channel available',async t=>{
 const {hub,url}=await fixture(t);let closed=0,confirmed=0;
 const review={threadId:'owned',turnId:'paused',revision,explanation:'Synthetic full findings',canContinue:true,canSendToChat:true};
 const native={snapshot:async()=>{throw Error('Queue is initializing');},reviewSnapshot:async()=>({review}),confirmReview:async()=>{confirmed++;return {status:'continued',threadId:'owned',turnId:'paused'};},close(){closed++;}};
 const c=client(t,url,native),ready=once(c,'online');c.start();await ready;
 assert.equal(hub.status(queuePath).writable,false);assert.equal(closed,0);
 assert.deepEqual(await hub.request(queuePath,'reviewSnapshot',{threadId:'owned'}),{review});
 await assert.rejects(hub.request(queuePath,'mutate',{threadId:'owned',expectedRevision:revision,kind:'remove',id:'one'}));
 await hub.request(queuePath,'confirmReview',{threadId:'owned',turnId:'paused',revision,acknowledged:true,action:'send-to-chat'});
 assert.equal(confirmed,1);
});

test('new phone input reaches only its native owner through encrypted capability-gated admission',async t=>{
 const {hub,url}=await fixture(t),calls=[],wire=[],imageId='11111111-2222-4333-8444-555555555555';hub.wss.on('connection',ws=>ws.on('message',bytes=>wire.push(Buffer.from(bytes))));
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,nativeAdmissionVersion:2,revision,ids:[],count:0}),serverQueueInfo:async id=>({serverQueueVersion:1,ownsThread:id==='owned',observed:false}),observeServerQueue:async()=>{throw Error('Admission must not install a server adapter');},admit:async request=>{calls.push(request);return {status:'queued',messageId:request.id,revision};}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 const request={threadId:'owned',id:'phone_original',text:'PRIVATE_NEW_NATIVE_INPUT_123',attachments:[imageId]};
 assert.equal((await hub.admitQueue(request)).messageId,request.id);assert.deepEqual(calls,[request]);assert.ok(wire.length>0&&wire.every(bytes=>!bytes.includes(Buffer.from(request.text))&&!bytes.includes(Buffer.from(imageId))));
 await assert.rejects(hub.admitQueue({...request,threadId:'foreign'}),error=>error.code==='native_queue_unavailable');assert.equal(calls.length,1);
 await assert.rejects(hub.admitQueue({...request,cwd:'/browser-chosen'}),error=>error.code==='invalid_native_queue_operation');assert.equal(calls.length,1);
 native.admit=async()=>({status:'queued',messageId:'different',revision});await assert.rejects(hub.admitQueue(request),error=>error.code==='delivery_unknown');
});

test('a lost admission acknowledgement is uncertain and never replayed on the native channel',async t=>{
 const {hub,url}=await fixture(t);let calls=0,admitted;const entered=new Promise(resolve=>admitted=resolve);
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,nativeAdmissionVersion:2,revision,ids:[],count:0}),serverQueueInfo:async()=>({serverQueueVersion:1,ownsThread:true,observed:false}),observeServerQueue:async()=>{},admit:async()=>{calls++;admitted();return new Promise(()=>{});}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 t.mock.timers.enable({apis:['setTimeout']});
 const rejected=assert.rejects(hub.admitQueue({threadId:'owned',id:'original_phone',text:'Uncertain input',attachments:[]}),error=>error.code==='delivery_unknown');
 await entered;t.mock.timers.tick(hub.requestTimeout+1);await rejected;t.mock.timers.reset();assert.equal(calls,1);assert.equal(hub.hosts.values().next().value.pending.size,0);
});

test('protected image capability never hides a competing legacy owner and is rechecked before admission',async t=>{
 const {hub,url}=await fixture(t),otherQueue=path.join(path.dirname(queuePath),'other-profile','queued-follow-ups.json');hub.protectedUploads=true;hub.allowedQueueFiles=()=>[queuePath,otherQueue];
 const probes=[],admissions=[];let oldOwns=true,newOwns=true;
 const native=(label,protectedUploadsVersion)=>({snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,nativeAdmissionVersion:2,protectedUploadsVersion,revision,ids:[],count:0}),serverQueueInfo:async()=>{probes.push(label);return {serverQueueVersion:1,ownsThread:label==='old'?oldOwns:newOwns,observed:false};},observeServerQueue:async()=>{},admit:async request=>{admissions.push(label);return {status:'queued',messageId:request.id,revision};}});
 const old=client(t,url,native('old',0)),oldReady=once(old,'online');old.start();await oldReady;
 const modern=client(t,url,native('new',1),{getConnection:async()=>({url,token,queuePath:otherQueue,version:'fixture'})}),newReady=once(modern,'online');modern.start();await newReady;
 const photo={threadId:'owned',id:'protected_photo',text:'Synthetic image',attachments:['11111111-2222-4333-8444-555555555555']};
 await assert.rejects(hub.admitQueue(photo),error=>error.code==='native_queue_conflict');assert.deepEqual(new Set(probes),new Set(['old','new']));assert.deepEqual(admissions,[]);
 newOwns=false;await assert.rejects(hub.admitQueue(photo),error=>error.code==='native_queue_unsupported');assert.deepEqual(admissions,[]);
 await assert.rejects(hub.request(queuePath,'admit',photo),error=>error.code==='native_queue_unsupported');assert.deepEqual(admissions,[]);
 await hub.admitQueue({...photo,attachments:[]});assert.deepEqual(admissions,['old']);
 oldOwns=false;newOwns=true;await hub.admitQueue(photo);assert.deepEqual(admissions,['old','new']);
});

test('older admission capabilities fall back before selecting or mutating the native queue',async t=>{
 const {hub,url}=await fixture(t);let calls=0;
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,nativeAdmissionVersion:1,revision,ids:[],count:0}),serverQueueInfo:async()=>{calls++;return {serverQueueVersion:1,ownsThread:true,observed:false};},observeServerQueue:async()=>{},admit:async()=>{calls++;throw Error('Legacy readiness contract must not be used');}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 const request={threadId:'owned',id:'phone_original',text:'Keep this input',attachments:[]};await assert.rejects(hub.admitQueue(request),error=>error.code==='native_queue_unsupported');await assert.rejects(hub.request(queuePath,'admit',request),error=>error.code==='native_queue_unsupported');assert.equal(calls,0);assert.equal(hub.status(queuePath).writable,true,'Other validated native queue controls remain available');
});

test('named native dispatch is capability gated, encrypted and validates its exact receipt',async t=>{
 const {hub,url}=await fixture(t),calls=[],native={snapshot:async()=>({queueEditingVersion:2,nativeDispatchVersion:1,revision,ids:['native_one'],count:1}),async dispatch(params){calls.push(params);return {status:'sent',kind:params.action,turnId:'confirmed',messageId:params.id};}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;assert.equal(hub.status(queuePath).nativeDispatchVersion,1);
 const params={threadId:'thread',expectedRevision:revision,id:'native_one',action:'steer',expectedTurnId:'running'};
 assert.equal((await hub.request(queuePath,'dispatch',params)).turnId,'confirmed');assert.deepEqual(calls,[params]);
 await assert.rejects(hub.request(queuePath,'dispatch',{...params,code:'never execute'}),error=>error.status===400);assert.equal(calls.length,1);
 native.dispatch=async()=>({status:'sent',kind:'steer',turnId:'confirmed',messageId:'different_message'});
 await assert.rejects(hub.request(queuePath,'dispatch',params),error=>error.code==='delivery_unknown');
});

test('legacy native helpers refuse dispatch and a lost dispatch acknowledgement is never replayed',async t=>{
 const {hub,url}=await fixture(t);let calls=0,dispatched;const entered=new Promise(resolve=>dispatched=resolve);
 const legacy=client(t,url,{snapshot:async()=>({queueEditingVersion:2,revision,ids:[],count:0})}),ready=once(legacy,'online');legacy.start();await ready;
 const params={threadId:'thread',expectedRevision:revision,id:'native_one',action:'start'};
 await assert.rejects(hub.request(queuePath,'dispatch',params),error=>error.code==='native_queue_unsupported');legacy.stop();await once(hub,'changed');
 const c=client(t,url,{snapshot:async()=>({queueEditingVersion:2,nativeDispatchVersion:1,revision,ids:['native_one'],count:1}),dispatch:async()=>{calls++;dispatched();return new Promise(()=>{});}}),online=once(c,'online');c.start();await online;
 t.mock.timers.enable({apis:['setTimeout']});
 const rejected=assert.rejects(hub.request(queuePath,'dispatch',params),error=>error.code==='delivery_unknown');
 await entered;t.mock.timers.tick(hub.requestTimeout+1);await rejected;t.mock.timers.reset();assert.equal(calls,1);assert.equal(hub.hosts.values().next().value.pending.size,0);
});

test('named server queue observation uses the encrypted channel and requires one current native owner',async t=>{
 const {hub,url}=await fixture(t),calls=[],changes=[],native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,revision,ids:[],count:0}),serverQueueInfo:async threadId=>({serverQueueVersion:1,ownsThread:threadId==='owned',observed:false}),observeServerQueue:async threadId=>{calls.push(threadId);return {serverQueueVersion:1,ownsThread:true,observed:true};}};hub.on('serverQueueObserved',id=>changes.push(id));
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 assert.equal((await hub.observeServerQueue('foreign')).observed,false);assert.deepEqual(calls,[]);
 assert.equal(hub.serverQueueStatus('foreign').reason,'no_attached_native_owner');
 assert.equal((await hub.observeServerQueue('owned')).observed,true);assert.deepEqual(calls,['owned']);
 assert.equal(hub.serverQueueStatus('owned').observed,true);
 const previousChanges=changes.length;await hub.observeServerQueue('owned');assert.equal(changes.length,previousChanges,'Unchanged attachment must not force another snapshot');
 await assert.rejects(hub.request(queuePath,'observeServerQueue',{threadId:'owned',code:'never execute'}),error=>error.status===400);
 const second=client(t,url,native),next=once(second,'online');second.start();await next;
 assert.equal((await hub.observeServerQueue('owned')).observed,false);assert.deepEqual(calls,['owned','owned'],'Ambiguous profiles cannot attach a second native adapter');
});

test('legacy helpers and multiple claiming profiles cannot be selected for native observation',async t=>{
 const {hub,url}=await fixture(t),calls=[],base={snapshot:async()=>({queueEditingVersion:2,revision,ids:[],count:0}),serverQueueInfo:async()=>{throw Error('Legacy method must not be used');},observeServerQueue:async()=>{throw Error('Legacy method must not be used');}};
 const legacy=client(t,url,base),first=once(legacy,'online');legacy.start();await first;assert.equal((await hub.observeServerQueue('owned')).observed,false);legacy.stop();
 const otherPath=path.join(os.tmpdir(),'bridge-other-profile','queued-follow-ups.json');hub.allowedQueueFiles=()=>[queuePath,otherPath];
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,revision,ids:[],count:0}),serverQueueInfo:async()=>({serverQueueVersion:1,ownsThread:true,observed:false}),observeServerQueue:async id=>{calls.push(id);return {serverQueueVersion:1,ownsThread:true,observed:true};}};
 const one=client(t,url,native),two=client(t,url,native,{getConnection:async()=>({url,token,queuePath:otherPath})}),readyOne=once(one,'online'),readyTwo=once(two,'online');one.start();two.start();await Promise.all([readyOne,readyTwo]);
 assert.equal((await hub.observeServerQueue('owned')).observed,false);assert.deepEqual(calls,[]);
});

test('a reconnect signal during native observation is drained and restored receipts never replay a send',async t=>{
 const {hub,url}=await fixture(t);hub.restoreServerQueues([{state:'complete',operation:'send:owned',result:{threadId:'owned',status:'queued'}},{state:'uncertain',operation:'send:unknown',result:{threadId:'unknown',status:'queued'}},{state:'complete',operation:'native-fallback:other',result:{threadId:'other',status:'queued'}}]);assert.deepEqual([...hub.requestedServerQueues],['owned']);
 let probes=0,observations=0,release,started;const began=new Promise(resolve=>started=resolve);
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,revision,ids:[],count:0}),serverQueueInfo:async()=>{if(++probes===1){started();await new Promise(resolve=>release=resolve);}return {serverQueueVersion:1,ownsThread:true,observed:false};},observeServerQueue:async()=>{observations++;return {serverQueueVersion:1,ownsThread:true,observed:true};}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;const observing=hub.observeServerQueue('owned');await began;hub.replayServerQueues();release();assert.equal((await observing).observed,true);assert.equal(probes,2);assert.equal(observations,2,'Only idempotent view attachment is repeated; no send method is exposed');
});

test('many restored view attachments drain within the channel request limit and retain newest receipts',async t=>{
 const {hub,url}=await fixture(t),observed=[];for(let i=0;i<1010;i++)hub.rememberServerQueue('old_'+i);assert.equal(hub.requestedServerQueues.size,1000);assert.equal(hub.requestedServerQueues.has('old_0'),false);assert.equal(hub.requestedServerQueues.has('old_1009'),true);hub.requestedServerQueues.clear();
 const ids=Array.from({length:24},(_,i)=>'owned_'+i);hub.restoreServerQueues(ids.map(id=>({state:'complete',operation:'send:'+id,result:{threadId:id,status:'queued'}})));
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,revision,ids:[],count:0}),serverQueueInfo:async()=>({serverQueueVersion:1,ownsThread:true,observed:false}),observeServerQueue:async id=>{observed.push(id);return {serverQueueVersion:1,ownsThread:true,observed:true};}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;await hub.replayServerQueues();assert.deepEqual(observed,ids);assert.equal([...hub.hosts.values()][0].pending.size,0);
});

test('transport reconnect revalidates the same native binding; an official version change retires it',async t=>{
 const {hub,url}=await fixture(t);hub.serverQueues=true;let version='native_one',created=0,snapshots=0,closed=0;
 const c=client(t,url,null,{getConnection:async()=>({url,token,queuePath,version}),getNativeHost:async()=>{created++;return {close(){closed++;},snapshot:async()=>{snapshots++;return {queueEditingVersion:2,revision,ids:[],count:0};}};}});
 let online=once(c,'online');c.start();await online;let offline=once(c,'offline');c.socket.terminate();await offline;online=once(c,'online');await c.connect();await online;
 assert.equal(created,1);assert.equal(snapshots,2);assert.equal(closed,0);
 offline=once(c,'offline');c.socket.terminate();await offline;version='native_two';online=once(c,'online');await c.connect();await online;assert.equal(created,2);assert.equal(closed,1);c.stop();assert.equal(closed,2);
});

test('a restarted server can disable the coordinator adapter without cold native rediscovery',async t=>{
 const first=await fixture(t),second=await fixture(t);first.hub.serverQueues=true;let url=first.url,created=0,detached=0;
 const native={snapshot:async()=>({queueEditingVersion:2,revision,ids:[],count:0}),detachServerQueue(){detached++;}};
 const c=client(t,url,native,{getConnection:async()=>({url,token,queuePath,version:'same_native'}),getNativeHost:async()=>{created++;return native;}});let online=once(c,'online');c.start();await online;assert.equal(detached,0);
 const offline=once(c,'offline');c.socket.terminate();await offline;url=second.url;online=once(c,'online');await c.connect();await online;assert.equal(created,1);assert.equal(detached,1);
});
test('editor channel authenticates both peers, scopes profiles and carries queue data only as encrypted binary',async t=>{
 const {hub,url}=await fixture(t),wire=[];hub.wss.on('connection',ws=>{const send=ws.send;ws.send=function(bytes,...args){wire.push({bytes:Buffer.from(bytes),binary:typeof bytes!=='string'});return send.call(this,bytes,...args);};ws.on('message',(bytes,binary)=>wire.push({bytes:Buffer.from(bytes),binary}));});
 const calls=[],native={snapshot:async()=>({queueEditingVersion:2,revision,ids:['one'],count:1}),mutate:async request=>{calls.push(request);return {status:'updated',revision:'b'.repeat(64)};}};
 const c=client(t,url,native),online=once(c,'online');c.start();assert.deepEqual((await online)[0],{writable:true});
 assert.deepEqual(await hub.request(queuePath,'snapshot',{threadId:'thread'}),{queueEditingVersion:2,revision,ids:['one'],count:1});
 const text='PRIVATE_QUEUE_CAPTION_123456';await hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'edit',id:'one',text});
 assert.equal(calls.length,1);assert.equal(calls[0].text,text);assert.ok(wire.length>=8,'Both directions must actually be observed');assert.ok(wire.every(frame=>frame.binary));assert.ok(wire.every(frame=>!frame.bytes.includes(Buffer.from(text))&&!frame.bytes.includes(Buffer.from(token))));
 assert.ok(Object.values(auth.upgradeHeaders(token)).every(value=>!value.includes(token)));
 const remove={threadId:'thread',expectedRevision:revision,kind:'remove',id:'one'};
 await assert.rejects(hub.request(path.join(os.tmpdir(),'wrong','queued-follow-ups.json'),'mutate',remove),error=>error.code==='native_queue_unavailable');
 await assert.rejects(hub.request(queuePath,'evaluate',{threadId:'thread',code:'bad'}),/Unknown native queue operation/);
 await assert.rejects(hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'eval',code:'bad'}),error=>error.code==='invalid_native_queue_operation');assert.equal(calls.length,1);
 const other=client(t,url,native),secondOnline=once(other,'online');other.start();await secondOnline;assert.equal(hub.status(queuePath).reason,'native_queue_ambiguous');
 await assert.rejects(hub.request(queuePath,'mutate',remove),error=>error.code==='native_queue_ambiguous');
});
test('upgrade proofs cannot be replayed and channel proofs bind both records and peer role',async t=>{
 const {url}=await fixture(t),headers=auth.upgradeHeaders(token);
 const first=new WebSocket(url,encryptedProtocol,{headers});first.on('error',()=>{});await once(first,'open');const closed=once(first,'close');first.close();await closed;
 const second=new WebSocket(url,encryptedProtocol,{headers});second.on('error',()=>{});
 await new Promise(resolve=>second.once('unexpected-response',(_request,response)=>{assert.equal(response.statusCode,403);response.resume();second.terminate();resolve();}));
 const nonce=headers['x-bridge-editor-nonce'],offer=Buffer.from('client-key-record'),reply=Buffer.from('server-key-record'),proof=auth.channelProof(token,'server',nonce,offer,reply);
 for(const candidate of [auth.channelProof(token,'client',nonce,offer,reply),auth.channelProof(token,'server',nonce,Buffer.from('changed'),reply),auth.channelProof(token,'server',nonce,offer,Buffer.from('changed'))])assert.equal(auth.equal(candidate,proof),false);
});

test('refresh, stop and capability failure retire the binding while transport loss preserves it',async t=>{
 const {hub,url}=await fixture(t),created=[];let fail=false;
 const c=client(t,url,null,{getNativeHost:async()=>{const host={closed:false,close(){this.closed=true;},snapshot:async()=>({queueEditingVersion:2,revision,ids:['one'],count:1}),mutate:async()=>{if(fail)throw Object.assign(Error('Retired native context'),{code:'native_queue_unsupported'});return {status:'updated',revision};}};created.push(host);return host;}});
 let online=once(c,'online');c.start();await online;assert.equal(created[0].closed,false);
 online=once(c,'online');c.refresh();assert.equal(created[0].closed,true);await online;assert.equal(created[1].closed,false);
 fail=true;await assert.rejects(hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'remove',id:'one'}),error=>error.code==='native_queue_unsupported');assert.equal(created[1].closed,true);
 fail=false;online=once(c,'online');c.refresh();await online;
 const offline=once(c,'offline');c.socket.terminate();await offline;assert.equal(created[2].closed,false);
 online=once(c,'online');c.refresh();await online;assert.equal(created[2].closed,true);c.stop();assert.equal(created[3].closed,true);assert.equal(c.nativeHost,null);
});

test('a stale factory rejection cannot close the newer connected native context',async t=>{
 const {hub,url}=await fixture(t);let rejectOld,began,calls=0;
 const started=new Promise(resolve=>began=resolve),fresh={closed:false,close(){this.closed=true;},snapshot:async()=>({queueEditingVersion:2,revision,ids:[],count:0})};
 const c=client(t,url,null,{getNativeHost:async()=>{if(++calls===1){began();return new Promise((_resolve,reject)=>rejectOld=reject);}return fresh;}});
 c.start();await started;const online=once(c,'online');c.refresh();await online;rejectOld(Error('Old startup cancelled'));await new Promise(setImmediate);
 assert.equal(fresh.closed,false);assert.equal(c.nativeHost,fresh);assert.equal(hub.status(queuePath).writable,true);
});
test('wrong-profile and unsupported native hosts never become writable',async t=>{
 const {hub,url}=await fixture(t),native={snapshot:async()=>({queueEditingVersion:2,revision,ids:[],count:0}),mutate:async()=>{throw Error('Must not execute');}};
 const wrong=client(t,url,native,{getConnection:async()=>({url,token,queuePath:path.join(os.tmpdir(),'wrong','queued-follow-ups.json')})}),offline=once(wrong,'offline');wrong.start();await offline;wrong.stop();assert.equal(hub.hosts.size,0);
 const unsupported=client(t,url,{snapshot:async()=>{throw Error('Unsupported fixture');}}),online=once(unsupported,'online');unsupported.start();assert.deepEqual((await online)[0],{writable:false});assert.equal(hub.status(queuePath).reason,'native_queue_unsupported');
 await assert.rejects(hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'remove',id:'one'}),error=>error.code==='native_queue_unsupported');
});
test('stopping during a capability probe cannot create a late connection',async t=>{
 const {hub,url}=await fixture(t);let release,started;const began=new Promise(resolve=>started=resolve);
 const c=client(t,url,{snapshot:async()=>{started();await new Promise(resolve=>release=resolve);return {queueEditingVersion:2,revision,ids:[],count:0};}});
 c.start();await began;c.stop();release();await new Promise(resolve=>setImmediate(resolve));assert.equal(c.socket,null);assert.equal(hub.hosts.size,0);assert.equal(c.retry,null);
});
test('a runtime native capability change disables writes on the existing channel',async t=>{
 const {hub,url}=await fixture(t);let writes=0;
 const c=client(t,url,{snapshot:async()=>({queueEditingVersion:2,revision,ids:['one'],count:1}),mutate:async()=>{writes++;throw Object.assign(Error('Native format changed'),{code:'native_queue_unsupported'});}}),online=once(c,'online');c.start();await online;
 const changed=once(hub,'changed');await assert.rejects(hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'remove',id:'one'}),error=>error.code==='native_queue_unsupported');await changed;
 assert.equal(hub.status(queuePath).reason,'native_queue_unsupported');assert.equal(writes,1);
});
test('refresh cannot let an older capability probe replace the new connection',async t=>{
 const {hub,url}=await fixture(t);let release,started,reads=0,connections=0;hub.wss.on('connection',()=>connections++);
 const began=new Promise(resolve=>started=resolve),native={snapshot:async()=>{if(++reads===1){started();await new Promise(resolve=>release=resolve);}return {queueEditingVersion:2,revision,ids:[],count:0};}};
 const c=client(t,url,native);c.start();await began;const online=once(c,'online');c.refresh();await online;release();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(connections,1);assert.equal(hub.hosts.size,1);assert.equal(c.socket.readyState,WebSocket.OPEN);
});
test('lost mutation acknowledgement is uncertain and reconnect never replays the operation',async t=>{
 const {hub,url}=await fixture(t);let writes=0,release,started;
 const began=new Promise(resolve=>started=resolve),native={snapshot:async()=>({queueEditingVersion:2,revision,ids:['one'],count:1}),mutate:async()=>{writes++;started();await new Promise(resolve=>release=resolve);return {status:'updated',revision};}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 const pending=hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'remove',id:'one'}),rejected=assert.rejects(pending,error=>error.code==='delivery_unknown');
 await began;const offline=once(c,'offline');c.socket.terminate();await offline;await rejected;release();
 const reconnected=once(c,'online');c.refresh();await reconnected;assert.equal(writes,1);assert.equal((await hub.request(queuePath,'snapshot',{threadId:'thread'})).count,1);assert.equal(writes,1);
});
test('malformed mutation replies settle as unknown instead of stranding the pending request', {timeout:3000},async t=>{
 const {hub,url}=await fixture(t),c=client(t,url,{snapshot:async()=>({queueEditingVersion:2,revision,ids:['one'],count:1}),mutate:async()=>({status:'updated',revision:{toString:'not callable',valueOf:'not callable'}})}),online=once(c,'online');c.start();await online;
 await assert.rejects(hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'remove',id:'one'}),error=>error.code==='delivery_unknown');
 assert.equal([...hub.hosts.values()][0].pending.size,0);
});
test('invalid authentication and browser origins are rejected before editor registration',async t=>{
 const {hub,url}=await fixture(t);
 for(const headers of [auth.upgradeHeaders('wrong-secret'),{...auth.upgradeHeaders(token),Origin:'https://untrusted.invalid'}]){
  const ws=new WebSocket(url,encryptedProtocol,{headers});const rejected=new Promise(resolve=>ws.once('unexpected-response',(_request,response)=>{assert.equal(response.statusCode,403);response.resume();ws.terminate();resolve();}));ws.on('error',()=>{});await rejected;
 }
 assert.equal(hub.hosts.size,0);
});
test('a fake local server cannot send queue operations without the transcript-bound server proof',async t=>{
 const server=http.createServer(),wss=new WebSocketServer({server});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{for(const socket of wss.clients)socket.terminate();wss.close();server.close();});
 let mutations=0;wss.on('connection',ws=>{const channel=new SecureChannel('server');ws.on('error',()=>{});ws.on('message',async raw=>{if(!channel.ready){ws.send(await channel.handshake(raw));ws.send(await channel.seal({type:'request',id:1,method:'mutate',params:{threadId:'thread'}}));}});});
 const c=client(t,'ws://127.0.0.1:'+server.address().port+auth.endpoint,{snapshot:async()=>({queueEditingVersion:2,revision,ids:[],count:0}),mutate:async()=>{mutations++;}}),offline=once(c,'offline');c.start();await offline;c.stop();assert.equal(mutations,0);
});

test('a legacy native helper cannot advertise write support without the corrected prompt protocol',async t=>{
 const {hub,url}=await fixture(t);let mutations=0;const native={snapshot:async()=>({revision,ids:['one'],count:1}),mutate:async()=>{mutations++;return{status:'updated',revision};}};
 const c=client(t,url,native),online=once(c,'online');c.start();assert.deepEqual((await online)[0],{writable:false});assert.equal(hub.status(queuePath).writable,false);await assert.rejects(hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'edit',id:'one',text:'Never send through legacy code'}),error=>error.code==='native_queue_unsupported');assert.equal(mutations,0);
});

test('the server refuses a legacy helper hello even when it still claims writable',async t=>{
 const {hub,url}=await fixture(t);let mutations=0;
 class LegacyHelloChannel extends SecureChannel {seal(frame){if(frame.type==='hello'){const {queueEditingVersion,...legacy}=frame;return super.seal(legacy);}return super.seal(frame);}}
 const native={snapshot:async()=>({queueEditingVersion:2,revision,ids:['one'],count:1}),mutate:async()=>{mutations++;return{status:'updated',revision};}},c=client(t,url,native,{loadChannel:async()=>({SecureChannel:LegacyHelloChannel,encryptedProtocol})}),online=once(c,'online');c.start();await online;
 assert.equal(hub.status(queuePath).writable,false);await assert.rejects(hub.request(queuePath,'mutate',{threadId:'thread',expectedRevision:revision,kind:'remove',id:'one'}),error=>error.code==='native_queue_unsupported');assert.equal(mutations,0);
});

test('protected photos decrypt on the server and cross the existing encrypted channel only under an active admission grant',async t=>{
 const {hub,url}=await fixture(t);hub.protectedUploads=true;const wanted='11111111-2222-4333-8444-555555555555',other='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
 const image=Buffer.alloc(600*1024,73),marker=Buffer.from('PRIVATE_SERVER_DECRYPTED_IMAGE_51fda4');marker.copy(image,100);let reads=0,admitted=0;const wire=[];
 hub.readUpload=async id=>{assert.equal(id,wanted);reads++;return{mime:'image/png',bytes:image};};
 hub.wss.on('connection',ws=>{const original=ws.send.bind(ws);ws.send=(bytes,...args)=>{wire.push(Buffer.from(bytes));return original(bytes,...args);};});
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,nativeAdmissionVersion:2,protectedUploadsVersion:1,revision,ids:[],count:0}),serverQueueInfo:async()=>({serverQueueVersion:1,ownsThread:true,observed:false}),observeServerQueue:async()=>{},admit:async(request,context)=>{
   await assert.rejects(context.readImages([other]),error=>error.code==='native_queue_unavailable');assert.equal(reads,0);
   const loaded=await context.readImages(request.attachments);assert.equal(loaded[0].id,wanted);assert.deepEqual(Buffer.from(loaded[0].src.split(',')[1],'base64'),image);admitted++;
   await assert.rejects(context.readImages(request.attachments),error=>error.code==='native_queue_unavailable');assert.equal(reads,1);
   return{status:'queued',messageId:request.id,revision};
 }};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 await hub.admitQueue({threadId:'owned',id:'protected_photo_input',text:'Keep image',attachments:[wanted]});assert.equal(admitted,1);assert.equal(reads,1);assert.ok(wire.every(bytes=>!bytes.includes(marker)));
});
test('older companions refuse protected image admission before receiving a mutation while text stays available',async t=>{
 const {hub,url}=await fixture(t);hub.protectedUploads=true;let admissions=0;
 const native={snapshot:async()=>({queueEditingVersion:2,serverQueueVersion:1,nativeAdmissionVersion:2,revision,ids:[],count:0}),serverQueueInfo:async()=>({serverQueueVersion:1,ownsThread:true,observed:false}),observeServerQueue:async()=>{},admit:async request=>{admissions++;return{status:'queued',messageId:request.id,revision};}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 await assert.rejects(hub.admitQueue({threadId:'owned',id:'image_input',text:'Photo',attachments:['11111111-2222-4333-8444-555555555555']}),error=>error.code==='native_queue_unsupported');assert.equal(admissions,0);
 await hub.admitQueue({threadId:'owned',id:'text_input',text:'Text',attachments:[]});assert.equal(admissions,1);
});


test('health distinguishes the loaded companion version from the official Codex version',async t=>{
const {hub,url}=await fixture(t),c=client(t,url,{snapshot:async()=>({queueEditingVersion:2,revision,ids:[],count:0})},{getConnection:async()=>({url,token,queuePath,version:'26.1123.101703',companionVersion:'1.4.0'})}),online=once(c,'online');c.start();await online;const host=[...hub.hosts.values()][0];assert.equal(host.version,'26.1123.101703');assert.equal(host.companionVersion,'1.4.0');
});

test('live draft CAS uses the encrypted named channel and an exact acknowledged revision',async t=>{
 const {hub,url}=await fixture(t),epoch='11111111-2222-4333-8444-555555555555',calls=[],wire=[];
 hub.wss.on('connection',ws=>ws.on('message',bytes=>wire.push(Buffer.from(bytes))));
 let current=epoch+':1';
 const native={snapshot:async()=>({queueEditingVersion:2,nativeDraftVersion:1,revision,ids:[],count:0}),draftSnapshot:async id=>({draft:id==='owned'?{threadId:id,text:'PRIVATE_LIVE_DRAFT_ABC',canWriteText:true,hasRichContext:false,revision:current}:null,preservesNativeContext:true}),draftCompareAndSet:async body=>{calls.push(body);current=epoch+':2';return{applied:true,conflict:false,revision:current};}};
 const c=client(t,url,native),online=once(c,'online');c.start();await online;
 const before=await hub.draftSnapshot('owned');assert.equal(before.draft.revision,epoch+':1');
 const result=await hub.draftCompareAndSet('owned',{expectedRevision:epoch+':1',text:'PRIVATE_PHONE_REPLACEMENT_123'});
 assert.deepEqual(result,{applied:true,conflict:false,revision:epoch+':2'});assert.equal(calls.length,1);
 assert.deepEqual(await hub.draftCompareAndSet('owned',{expectedRevision:epoch+':1',text:'STALE_MUST_NOT_WRITE'}),{applied:false,conflict:true});assert.equal(calls.length,1);
 await assert.rejects(hub.request(queuePath,'draftCompareAndSet',{threadId:'owned',expectedRevision:current,text:'x',code:'never execute'}),error=>error.status===400);
 assert.ok(wire.length&&wire.every(bytes=>!bytes.includes(Buffer.from('PRIVATE_LIVE_DRAFT_ABC'))&&!bytes.includes(Buffer.from('PRIVATE_PHONE_REPLACEMENT_123'))));
});

test('competing live draft owners reject writes rather than selecting the first responder',async t=>{
 const {hub,url}=await fixture(t),otherQueue=path.join(path.dirname(queuePath),'other-profile','queued-follow-ups.json');hub.allowedQueueFiles=()=>[queuePath,otherQueue];let writes=0;
 const native=()=>({snapshot:async()=>({queueEditingVersion:2,nativeDraftVersion:1,revision,ids:[],count:0}),draftSnapshot:async id=>({draft:{threadId:id,text:'Synthetic draft',canWriteText:true,hasRichContext:false,revision:'11111111-2222-4333-8444-555555555555:1'},preservesNativeContext:true}),draftCompareAndSet:async()=>{writes++;throw Error('Must not write');}});
 const a=client(t,url,native()),ar=once(a,'online');a.start();await ar;
 const b=client(t,url,native(),{getConnection:async()=>({url,token,queuePath:otherQueue,version:'fixture'})}),br=once(b,'online');b.start();await br;
 await assert.rejects(hub.draftCompareAndSet('owned',{expectedRevision:'11111111-2222-4333-8444-555555555555:1',text:'Must stay local'}),error=>error.code==='native_queue_conflict');assert.equal(writes,0);
});
