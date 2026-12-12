import test from 'node:test';
import assert from 'node:assert/strict';
import { permissionSnapshot, updatePermissions } from '../src/permission-settings.mjs';
import { RoutedRpc } from '../src/owner-hub.mjs';
import { EventEmitter } from 'node:events';
import { BridgeService } from '../src/service.mjs';

const settings = () => ({cwd:'C:\\synthetic',model:'synthetic-sol',effort:'medium',approvalPolicy:'on-request',sandboxPolicy:{type:'workspaceWrite',networkAccess:false}});
test('explicit normal attachment retains native permission settings for passive controls',async t=>{
  const rpc=new EventEmitter();rpc.epoch=1;
  const native={thread:{id:'chat'},cwd:'C:\\synthetic',model:'synthetic-sol',reasoningEffort:'medium',approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:'workspaceWrite',networkAccess:false},activePermissionProfile:{id:'synthetic-workspace'}};
  rpc.request=async(method,params)=>{assert.equal(method,'thread/resume');assert.equal(params.threadId,'chat');return native;};
  const service=new BridgeService(rpc,{workspaces:[]});t.after(()=>service.dispose());await service.attach('chat');
  const saved=service.settings.get('chat');
  assert.equal(saved.cwd,native.cwd);assert.equal(saved.approvalPolicy,native.approvalPolicy);
  assert.deepEqual(saved.sandboxPolicy,native.sandbox);assert.equal(saved.approvalsReviewer,'user');
  assert.deepEqual(saved.activePermissionProfile,native.activePermissionProfile);assert.equal(saved.effort,'medium');
});
function fixture() {
  const saved=settings(),owner={},calls=[];
  const service={settings:new Map([['chat',saved]]),subscribed:new Map([['chat',1]]),emit(){},disposed:false};
  service.rpc={epoch:1,epochFor:()=>1,hub:{routes:new Map([['chat',owner]]),request:async(target,method,params)=>{
    assert.equal(target,owner);calls.push({method,params});
    if(method==='permissionProfile/list')return {data:[{id:'synthetic-full',allowed:true},{id:'blocked',allowed:false}]};
    assert.equal(method,'thread/settings/update');return {};
  }},request(){throw Error('Must retain original owner');}};
  return {service,calls,saved,owner};
}
test('permission catalogue reads original loaded owner and cwd without resuming',async()=>{
  const {service,calls}=fixture();const result=await permissionSnapshot(service,'chat');
  assert.equal(result.data[0].id,'synthetic-full');assert.match(result.expectedRevision,/^[a-f0-9]{64}$/);
  assert.deepEqual(calls,[{method:'permissionProfile/list',params:{cwd:'C:\\synthetic',limit:100}}]);
});
test('allowed named selection changes future permissions only and awaits native confirmation',async()=>{
  const {service,calls,saved}=fixture();const snapshot=await permissionSnapshot(service,'chat');calls.length=0;
  const result=await updatePermissions(service,'chat',{requestId:'synthetic',profileId:'synthetic-full',approvalPolicy:'never',expectedRevision:snapshot.expectedRevision});
  assert.deepEqual(calls[1],{method:'thread/settings/update',params:{threadId:'chat',permissions:'synthetic-full',approvalPolicy:'never'}});
  assert.equal(service.settings.get('chat'),saved);assert.equal(result.status,'submitted');
});
test('unknown, forbidden, stale and mixed settings cannot mutate',async()=>{
  for(const extra of [{profileId:'invented'},{profileId:'blocked'},{sandboxPolicy:{type:'dangerFullAccess'}},{model:'invented'},{approvalPolicy:'on-failure'},{expectedRevision:'0'.repeat(64)}]){
    const {service,calls}=fixture();const snapshot=await permissionSnapshot(service,'chat');calls.length=0;
    await assert.rejects(updatePermissions(service,'chat',{profileId:'synthetic-full',expectedRevision:snapshot.expectedRevision,...extra}));
    assert.ok(calls.every(call=>call.method==='permissionProfile/list'));
  }
});
test('unloaded chats and owner changes fail closed without acquiring writers',async()=>{
  const {service,calls}=fixture();service.subscribed.clear();await assert.rejects(permissionSnapshot(service,'chat'));assert.equal(calls.length,0);
  service.subscribed.set('chat',1);const snapshot=await permissionSnapshot(service,'chat');calls.length=0;
  const read=service.rpc.hub.request;service.rpc.hub.request=async(...args)=>{const result=await read(...args);service.rpc.hub.routes.set('chat',{});return result;};
  await assert.rejects(updatePermissions(service,'chat',{profileId:'synthetic-full',expectedRevision:snapshot.expectedRevision}));
  assert.equal(calls.length,1);
});
test('partial or cyclic catalogues cannot authorize an update',async()=>{
  const {service}=fixture();service.rpc.hub.request=async()=>({data:[],nextCursor:'same'});
  await assert.rejects(permissionSnapshot(service,'chat'),/finish/);
});
test('fallback catalogue requires existing matching subscription and never resumes',async()=>{
  const {service,calls}=fixture();service.rpc.hub.routes.clear();
  service.rpc.request=async(method,params)=>{calls.push({method,params});return {data:[]};};
  await permissionSnapshot(service,'chat');assert.equal(calls[0].method,'permissionProfile/list');
  service.rpc.epochFor=()=>2;await assert.rejects(permissionSnapshot(service,'chat'));
});
test('new native settings invalidate the selection and native failures remain visible',async()=>{
  const {service,saved}=fixture();const snapshot=await permissionSnapshot(service,'chat');
  const request=service.rpc.hub.request;
  service.rpc.hub.request=async(...args)=>{const response=await request(...args);service.settings.set('chat',{...saved,approvalPolicy:'untrusted'});return response;};
  await assert.rejects(updatePermissions(service,'chat',{profileId:'synthetic-full',expectedRevision:snapshot.expectedRevision}));
  service.settings.set('chat',saved);
  service.rpc.hub.request=async(...args)=>{if(args[1]==='thread/settings/update')throw Error('Native requirements rejected change');return request(...args);};
  await assert.rejects(updatePermissions(service,'chat',{profileId:'synthetic-full',expectedRevision:snapshot.expectedRevision}),/Native requirements/);
  assert.equal(service.settings.get('chat'),saved);
});
test('A to B to A owner handoff cannot revive an earlier permission selection',async()=>{
  const {service,owner,calls}=fixture();const rpc=service.rpc;
  owner.epoch='owner-A';rpc.fallback={epoch:1};rpc.hub.routeEpochs=new Map([['chat','initial-route']]);
  rpc.epochFor=RoutedRpc.prototype.epochFor.bind(rpc);service.subscribed.set('chat',rpc.epochFor('chat'));
  const snapshot=await permissionSnapshot(service,'chat');calls.length=0;
  const request=rpc.hub.request;rpc.hub.request=async(...args)=>{
    const result=await request(...args);
    rpc.hub.routes.set('chat',{epoch:'owner-B'});rpc.hub.routeEpochs.set('chat','replacement-route');
    rpc.hub.routes.set('chat',owner);rpc.hub.routeEpochs.set('chat','returned-route');
    return result;
  };
  await assert.rejects(updatePermissions(service,'chat',{profileId:'synthetic-full',expectedRevision:snapshot.expectedRevision}));
  assert.equal(calls.length,1);assert.equal(calls[0].method,'permissionProfile/list');
});
