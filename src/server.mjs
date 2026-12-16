import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {uploadImage,imageLimit,configureUploadStorage,readUploadedImage,checkAttachmentIds} from './uploads.mjs';
import {UploadLifecycle} from './upload-lifecycle.mjs';
import { ROOT, RUNTIME, loadConfig, secrets, readCredential, delay } from './config.mjs';
import { connectBackend } from './backend.mjs';
import { BridgeService, checkId, limitOutput } from './service.mjs';
import {nativeModels} from './model-settings.mjs';
import {permissionSnapshot,updatePermissions} from './permission-settings.mjs';
import { HttpError, Journal } from './journal.mjs';
import { MessageScheduler, DEFAULT_TIME_ZONE, deliverScheduled } from './scheduler.mjs';
import { ThreadStreams } from './thread-streams.mjs';
import {ChildStreams} from './child-streams.mjs';
import {watchSavedState} from './saved-state-watch.mjs';
import {OwnerHub,RoutedRpc} from './owner-hub.mjs';
import {EditorHostHub} from './editor-host-hub.mjs';
import {EditorQueue,defaultEditorQueues} from './editor-queue.mjs';
import { SavedQuestions } from './saved-questions.mjs';
import { recoverBackend } from './recovery.mjs';
import { buildId } from './assets.mjs';
import { usageWindows } from './usage.mjs';
import {NativeQueueFallback} from './native-queue-fallback.mjs';
import {EditorDrafts,BridgeDrafts} from './editor-drafts.mjs';
import {EditorLiveDrafts} from './editor-live-drafts.mjs';
import {ScheduledEditor} from './scheduled-editor.mjs';
import {ScheduleStore} from './schedule-integrity.mjs';
import {AttentionIndex} from './attention.mjs';
import {StateMaintenance} from './state-maintenance.mjs';
import {AutomaticMaintenance} from './automatic-maintenance.mjs';
import {openPromptStorage} from './prompt-storage.mjs';
import {acquireStorageStartup} from './storage-startup.mjs';
import {loadStorageCipher,readProtectedFile} from './protected-storage.mjs';
import {DeviceAttribution} from './device-attribution.mjs';
import {createBridgeServer,createBrowserBoundary} from './http-server.mjs';
import {BridgeSupervisor} from './chat-supervisor.mjs';
import {installProtectedLogging,appendProtectedLog} from './protected-logging.mjs';
import {runtimeStorageUsage} from './runtime-storage.mjs';
import {PhoneAccessPolicy} from './phone-access.mjs';
import {quiesceWriters} from './lifecycle-quiescence.mjs';
import {createServerWriterBarrier} from './server-writer-barrier.mjs';
import {lifecycleState} from './install-files.mjs';
import {healthDisplay,backendHealth} from './health-report.mjs';
import {ComposerIntents} from './composer-intents.mjs';
import {ComposerIntentRoutes} from './composer-intent-routes.mjs';
import {StopRequests} from './stop-requests.mjs';

const config = loadConfig();
// Validate the existing credential pair before any startup writes or sockets.
const { accessToken, backendToken } = secrets();
const managedId=process.env.CODEX_BRIDGE_INSTALLATION_ID,managedRoot=process.env.CODEX_BRIDGE_INSTALLATION_ROOT;
let hostControlToken=null,lifecycleMaintenance=false;
if(managedId!==undefined||managedRoot!==undefined||process.argv.includes('--installation-id')){
  if(!managedRoot||!/^[a-f0-9-]{36}$/.test(managedId))throw Error('An explicit owned installation identity is required.');
  const record=JSON.parse(fs.readFileSync(path.join(managedRoot,'installation.json'),'utf8'));
  const samePath=(left,right)=>{const a=fs.realpathSync(left),b=fs.realpathSync(right);return process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;};
  if(record.id!==managedId||process.argv[2]!=='--installation-id'||process.argv[3]!==managedId||!samePath(RUNTIME,path.join(managedRoot,'data'))||!samePath(ROOT,path.join(managedRoot,'versions',record.active?.id||'')))throw Error('The active installation identity does not match this payload.');
  hostControlToken=readCredential(path.join(RUNTIME,'host-token'));
}
const restoreBlocked=config.restoreReviewRequired===true||fs.existsSync(path.join(RUNTIME,'restore-review.json'));
const storageStartup=await acquireStorageStartup(RUNTIME,config);
process.once('exit',()=>storageStartup.release());
const storageCipher=restoreBlocked?undefined:loadStorageCipher(RUNTIME,{create:true});
if(storageCipher){installProtectedLogging(RUNTIME,storageCipher);await openPromptStorage(RUNTIME,{cipher:storageCipher});}
const uploadLifecycle=storageCipher?new UploadLifecycle({runtime:RUNTIME,cipher:storageCipher}):null;
if(storageCipher)configureUploadStorage(storageCipher,{lifecycle:uploadLifecycle});
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const journal = new Journal(path.join(RUNTIME,restoreBlocked?'guarded-receipts-unused':'receipts.jsonl'),{autoCompact:!restoreBlocked,cipher:storageCipher});
const stopRequests=new StopRequests({journal});
const composerIntents=storageCipher?new ComposerIntents({runtime:RUNTIME,cipher:storageCipher}):null;
const composerIntentRoutes=composerIntents?new ComposerIntentRoutes({store:composerIntents,journal,validateAndPinMedia:async ids=>{
  for(const image of ids)await readUploadedImage(image,{cipher:storageCipher,allowRemote:false});
  uploadLifecycle.pinReferences({attachments:ids});
},retireDraft:(record,revision)=>bridgeDrafts.retireDelivered(record.threadId,{text:record.delivery.text,attachments:record.delivery.attachments,expectedRevision:revision})}):null;
journal.on('settled',({operation})=>{if(operation.startsWith('send:'))publish({method:'bridge/composerAttemptsChanged',params:{threadId:operation.slice(5)}});});
journal.on('settled',({operation})=>{if(operation.startsWith('stop:'))publish({method:'bridge/stopAttemptsChanged',params:{threadId:operation.slice(5)}});});
const clients = new Set();
const browserMutations=new Set(),pendingPromptWrites=new Set(),browserMutationContext=Symbol('browserMutation');
let activeMaintenanceMutation;
const streamId = crypto.randomUUID();
let streamRevision = 0;
const nextRevision = () => ++streamRevision;
const threadStreams = new ChildStreams({parents:new ThreadStreams({
  read: async (id, options) => {
    requireBackend();
    const detail = await service.read(id, undefined, options);
    // Service.read merges the current live cache synchronously before it
    // returns. This barrier includes every delta already in that snapshot.
    return { ...detail, revision: nextRevision() };
  },
  readSaved: async previous => {
    requireBackend();
    const detail = await service.readSaved(previous);
    return {...detail,revision:nextRevision()};
  },
  readQueue: id => { requireBackend(); return service.queue(id); },
  revision: nextRevision
}),service:()=>service,revision:nextRevision,related:parent=>[
  ...[...(service?.agentLinks||[])].filter(([,links])=>links.has(parent)).map(([id])=>({kind:'native',threadId:id})),
  ...(supervisor?.groups||[]).filter(group=>!group.closed&&group.parentThreadId===parent).flatMap(group=>group.workers.filter(worker=>worker.threadId).map(worker=>({kind:'bridge',threadId:worker.threadId})))
]});
const editorQueueFiles=()=>[...new Set([...defaultEditorQueues(),...defaultEditorQueues(path.join(RUNTIME,'vscode-data','User'))])];
const editorQueue=new EditorQueue(editorQueueFiles());
const editorDrafts=new EditorDrafts();
editorDrafts.on('changed',id=>threadStreams.invalidate(id,0));
editorQueue.on('changed',id=>{threadStreams.queueChanged(id);nativeFallback?.changed(id);});
const stopSavedStateWatch=watchSavedState(threadStreams);
const baseHosts = ['127.0.0.1', '[::1]', 'localhost', os.hostname().toLowerCase()];
const allowedHosts = new Set([...baseHosts, ...(config.allowedHosts || [])]);
let configModified = 0,configurationStale=false;
function refreshPublicConfig() {
  try{
    const modified = fs.statSync(path.join(RUNTIME, 'config.json')).mtimeMs;
    if(modified!==configModified){
      const updated=loadConfig();
      config.publicOrigin=updated.publicOrigin;config.timeZone=updated.timeZone;config.keepAwake=updated.keepAwake;
      allowedHosts.clear();for(const host of [...baseHosts,...(updated.allowedHosts||[])])allowedHosts.add(host.toLowerCase());
      configModified=modified;
    }
    configurationStale=false;
  }catch{configurationStale=true;}
}

let service, rpc, backendState, supervisor, backendError = 'Connecting to the local Codex backend…';
const attention=new AttentionIndex({service:()=>service});
attention.on('changed',value=>publish({method:'bridge/attention',params:value}));
attention.on('unavailable',()=>publish({method:'bridge/attentionUnavailable',params:{}}));
const nativeFallback=new NativeQueueFallback({editorQueue,journal,service:()=>service,onError:(id,error)=>{console.error('A native queue fallback needs reconciliation; it was not automatically retried.');publish({method:'bridge/queueDeferred',params:{threadId:id,message:String(error.message).slice(0,1000)}});}});
let scheduler, schedulerError = null;
let recovery, shuttingDown=false;
const scheduledEditor=new ScheduledEditor({
  file:path.join(RUNTIME,'scheduled-editor-starts.json'),cipher:storageCipher,
  hasOwner:id=>ownerHub.routes.has(id),
  workspace:async id=>{
    if(rpc?.ready){const {thread}=await rpc.request('thread/read',{threadId:id,includeTurns:false});if(thread?.cwd)return thread.cwd;}
    return config.workspaces[0];
  }
});
if(!restoreBlocked)try {
  scheduler = new MessageScheduler({
    requireOwner: true,
    file: path.join(RUNTIME, 'schedules.json'),
    storage:new ScheduleStore(path.join(RUNTIME,'schedules.json'),path.join(RUNTIME,'schedule-signing-key.pem'),{cipher:storageCipher}),
    ready: () => Boolean(service && rpc?.ready && !schedulerError),
    prepare:async job=>{await scheduledEditor.prepare(job);},
    receipt: id => journal.entries.get(id),
    deliver: (job, requestId) => deliverScheduled(journal,service,job,requestId)
  });
  scheduler.on('changed', params => publish({ method: 'bridge/schedulesChanged', params }));
  scheduler.on('fault', error => { schedulerError = error.message; scheduler.stop(); console.error('Schedule storage error: ' + error.message); });
} catch (e) { schedulerError = e.message; console.error('Schedule delivery disabled: ' + e.message); }
const maintenance=new StateMaintenance({runtime:RUNTIME,cipher:storageCipher,journal,scheduler,service:()=>service,version,restoreBlocked,uploadLifecycle,isSuspended:()=>lifecycleMaintenance,pendingPromptWrites:()=>[...pendingPromptWrites],pendingBackground:()=>[...nativeFallback.pending.values(),...[...browserMutations].filter(operation=>operation!==activeMaintenanceMutation)],onIdle:()=>supervisor?.flush()});
// Keep per-chat draft serialization across backend service replacement.
const bridgeDrafts=new BridgeDrafts({runtime:RUNTIME,cipher:storageCipher,native:new EditorLiveDrafts({mirror:editorDrafts,hosts:()=>editorHosts}),pendingWrites:pendingPromptWrites,isMaintenance:()=>maintenance.busy||lifecycleMaintenance});
let deviceAttribution;
if(!restoreBlocked&&scheduler){
  scheduler.storage.export();
  deviceAttribution=new DeviceAttribution({runtime:RUNTIME,cipher:storageCipher,signingKey:readProtectedFile(path.join(RUNTIME,'schedule-signing-key.pem'),storageCipher),origin:[...(config.publicOrigin?[config.publicOrigin]:[]),`http://127.0.0.1:${config.webPort}`,`http://localhost:${config.webPort}`,...(config.webHost==='::1'?[`http://[::1]:${config.webPort}`]:[])]});
}
process.once('exit',()=>uploadLifecycle?.stop());
const automaticMaintenance=new AutomaticMaintenance(maintenance,{enabled:config.automaticBackups!==false});
if(!restoreBlocked)supervisor=new BridgeSupervisor({runtime:RUNTIME,cipher:storageCipher,service:()=>service,emit:event=>publish(event),isMaintenance:()=>maintenance.busy||lifecycleMaintenance});
const writerBarrier=createServerWriterBarrier({service:()=>service,scheduler,automaticMaintenance,uploadLifecycle,journal,maintenance,supervisor:()=>supervisor,background:()=>[...nativeFallback.pending.values(),...browserMutations,...pendingPromptWrites],blocked:()=>lifecycleMaintenance,setBlocked:value=>{lifecycleMaintenance=value;},canResume:async()=>!shuttingDown&&!restoreBlocked&&(!managedId||(await lifecycleState(managedRoot)).desired==='running')});
const phoneAccess=storageCipher?new PhoneAccessPolicy({runtime:RUNTIME,token:accessToken,cipher:storageCipher}):null;
const stopPhoneAccessWatch=phoneAccess?.watch(()=>{for(const client of clients)client.close?.();});
const boundary=createBrowserBoundary({config,accessToken,allowedHosts,available:()=>phoneAccess?.available()??true});
const {sessionCodec,requestCookie,loopback,origin,authorized,checkOrigin}=boundary;
function publish(event) {
  threadStreams.event(event);
  if(event.method==='bridge/childLinksChanged')return;
  try{supervisor?.observe(event);}catch{console.error('Supervisor status could not be saved; existing chats were kept.');}
  if(/^(?:bridge\/(?:approval|requestResolved|ownerChanged)|serverRequest\/resolved|thread\/(?:status|name)\/)/.test(event.method))attention.invalidate();
  const stamped = { ...event, streamId, revision: nextRevision() };
  const threadId = event.params?.threadId || event.params?.thread?.id;
  if(event.method==='bridge/ownerMutation' && threadId){
    if(event.params.method.startsWith('thread/queue/'))threadStreams.queueChanged(threadId);
    else threadStreams.invalidate(threadId,0);
    return;
  }
  if(event.method==='bridge/ownerChanged' && threadId){
    const watch=threadStreams.watches.get(threadId);if(watch)watch.initial=true;
    threadStreams.invalidate(threadId,0);
  }
  if (threadId && ['thread/queue/changed','bridge/queueChanged'].includes(event.method)) {
    threadStreams.queueChanged(threadId);
    return;
  }
  if (threadId && /^(?:turn\/(started|completed)|thread\/(queue|goal|status|name)\/|bridge\/(approval|queueChanged|requestResolved|goalChanged|settingsChanged)|serverRequest\/resolved)/.test(event.method)) threadStreams.invalidate(threadId);
  if (/^bridge\/(?:ownerChanged|statusesChanged|goalChanged|approval|requestResolved)$/.test(event.method) || /^(?:turn\/(started|completed)|thread\/(started|archived|unarchived|name\/updated|status\/changed|goal\/.*))$/.test(event.method)) {
    for (const client of clients) client.send({method:'bridge/threadsChanged',streamId,revision:stamped.revision,params:event.method==='bridge/ownerChanged'?{statusUnavailableFor:threadId}:{}});
  }
  const visibleItems = ['userMessage','agentMessage','plan','commandExecution','mcpToolCall','fileChange','dynamicToolCall','imageView','collabAgentToolCall'];
  if (!event.method.startsWith('bridge/') &&
      !['turn/started','turn/completed','item/agentMessage/delta','item/plan/delta','item/commandExecution/outputDelta'].includes(event.method) &&
      !(['item/started','item/completed'].includes(event.method) && visibleItems.includes(event.params?.item?.type))) return;
  // Bound only public frames that will actually be forwarded.
  if (!clients.size) return;
  const publicEvent=stamped.params?.item ? {...stamped,params:{...stamped.params,item:service.publicItem(threadId,stamped.params.item,stamped.params.turnId)}}:stamped;
  const frame = event.method.startsWith('bridge/') ? publicEvent : limitOutput(publicEvent);
  for (const client of clients) {
    if (threadId && threadId !== client.threadId && event.method !== 'bridge/schedulesChanged') continue;
    client.send(frame);
  }
}
function requireBackend() { if (!service || !rpc?.ready) throw new HttpError(503, backendError || 'Codex backend is reconnecting.'); }
function requireScheduler() {
  if (!scheduler || schedulerError) throw new HttpError(503, 'Scheduled messages are unavailable: ' + schedulerError);
  try{scheduler.storage.assertUnchanged();}catch(error){schedulerError=error.message;scheduler.stop();throw new HttpError(503,'Scheduled messages are unavailable: '+schedulerError);}
}
function scheduleReceipt(job) { return { scheduleId: job.id, threadId: job.threadId, status: job.status, mode: job.mode, dueAt: job.dueAt }; }
function clientSurface(req) {
  const ua = req.headers['user-agent'] || '';
  return {
    surface: /iPhone|iPad|iPod/i.test(ua) ? 'ios_browser' : /Android/i.test(ua) ? 'android_browser' : 'other_client',
    privateTailscaleProxy: Boolean(loopback(req) && req.headers['tailscale-user-login']),
    ...(req.deviceActor?{attribution:req.deviceActor}:{attribution:{kind:'system_or_legacy_unattributed'}})
  };
}

function deviceSession(req){const auth=authorized(req);if(!auth)throw new HttpError(401,'Sign in.');return auth==='cookie'?sessionCodec.deviceSession(requestCookie(req)):crypto.createHmac('sha256',accessToken).update('device-session-bearer-v1\0'+req.headers.authorization).digest('hex');}
function headerProof(req){const value=req.headers['x-bridge-device-proof'];if(value===undefined)return undefined;if(typeof value!=='string'||value.length>4096)throw new HttpError(400,'Invalid device proof.');try{return JSON.parse(value);}catch{throw new HttpError(400,'Invalid device proof.');}}
function revokeConnections(id){for(const client of clients)if(client.deviceId===id)client.close?.();}
function dispatch(req,method,url,getBody,transport={}){
  if(method!=='GET'&&(maintenance.busy||lifecycleMaintenance))return Promise.reject(new HttpError(503,'Bridge state maintenance is running. Try again after it completes.'));
  // Register before any async body read or proof write can run. Maintenance
  // drains the entire request, including its audit outcome after journal.run.
  const operation=Promise.resolve().then(()=>dispatchVerified(req,method,url,getBody,{...transport,mutationPromise:operation}));
  if(method!=='GET'){
    browserMutations.add(operation);
    operation.then(()=>browserMutations.delete(operation),()=>browserMutations.delete(operation));
  }
  return operation;
}
async function dispatchVerified(req,method,url,getBody,transport={}){
  if(method!=='GET'&&(maintenance.busy||lifecycleMaintenance))throw new HttpError(503,'Bridge state maintenance is running. Try again after it completes.');
  if(restoreBlocked)return dispatchAction(req,method,url,getBody);
  const session=deviceSession(req),actualOrigin=origin(req),target=url.pathname+url.search;
  if(deviceAttribution&&config.publicOrigin)deviceAttribution.origins.add(config.publicOrigin);
  if(url.pathname.startsWith('/api/devices')){
    if(!deviceAttribution)throw new HttpError(503,'Device attribution is unavailable.');
    if(method==='GET'&&url.pathname==='/api/devices/challenge')return deviceAttribution.issueEnrollment(session,actualOrigin);
    if(method==='GET'&&url.pathname==='/api/devices/nonces')return deviceAttribution.issueNonces(session,url.searchParams.get('deviceId'),actualOrigin,url.searchParams.has('count')?Number(url.searchParams.get('count')):32);
    if(method==='GET'&&url.pathname==='/api/devices')return {data:deviceAttribution.list(),capacity:deviceAttribution.capacity};
    if(method==='GET'&&url.pathname==='/api/devices/audit')return deviceAttribution.exportAudit();
    if(method==='POST'&&url.pathname==='/api/devices/enroll'){const before=deviceAttribution.list().length,result=deviceAttribution.enroll(session,await getBody(),actualOrigin);if(deviceAttribution.list().length!==before)publish({method:'bridge/devicesChanged',params:{deviceId:result.id,status:result.status}});return result;}
    if(method==='POST'&&url.pathname==='/api/devices/operator/challenge')return deviceAttribution.operatorChallenge(session,{...await getBody(),origin:actualOrigin});
    if(method==='POST'&&url.pathname==='/api/devices/operator/commit'){
      const actor=deviceAttribution.verifyOperatorAction(session,await getBody()),p=actor.proof.payload;
      const result=p.action==='approve'?deviceAttribution.approve(actor,p.deviceId,p.label??undefined):deviceAttribution.revoke(actor,p.deviceId);
      publish({method:'bridge/devicesChanged',params:{deviceId:result.id,status:result.status}});if(p.action==='revoke')revokeConnections(p.deviceId);deviceAttribution.recordOutcome(actor,{state:'complete'});return result;
    }
  }
  if(method==='GET')return dispatchAction(req,method,url,getBody);
  if(!deviceAttribution)throw new HttpError(503,'Signed device controls are unavailable.');
  const value=transport.body??await getBody(),proof=transport.proof??headerProof(req);
  if(!proof)throw new HttpError(403,'Pair and approve this browser in Devices before using controls.','device_pairing_required');
  const actor=deviceAttribution.verify(session,{proof,method,path:target,body:value,binary:transport.binary,origin:actualOrigin}),scoped=Object.create(req);
  Object.defineProperty(scoped,'deviceActor',{value:actor});transport.onActor?.(actor);
  Object.defineProperty(scoped,browserMutationContext,{value:transport.mutationPromise});
  const priorReceipt=value.requestId?journal.entries.get(value.requestId):null;
  let result;
  try{
    if(composerIntentRoutes?.reserves(value.requestId)&&!/^\/api\/threads\/[a-zA-Z0-9_-]+\/send$/.test(url.pathname))throw new HttpError(409,'This request ID belongs to an original saved message. Its delivery was kept.');
    if(url.pathname!=='/api/uploads'&&!/^\/api\/uploads\/[a-f0-9-]{36}\/release$/.test(url.pathname))uploadLifecycle?.pinReferences(value);
    const match=/^\/api\/devices\/([a-f0-9-]{36})\/(approve|revoke)$/.exec(url.pathname);
    if(method==='POST'&&match){result=match[2]==='approve'?deviceAttribution.approve(actor,match[1],value.label):deviceAttribution.revoke(actor,match[1]);publish({method:'bridge/devicesChanged',params:{deviceId:result.id,status:result.status}});if(match[2]==='revoke')revokeConnections(match[1]);}
    else result=await dispatchAction(scoped,method,url,()=>url.pathname==='/api/uploads'?{...value,binary:transport.binary}:value);
  }catch(error){try{deviceAttribution.recordOutcome(actor,{state:error.code!=='delivery_unknown'&&error.status&&error.status<500?'rejected':'uncertain',code:/^[a-zA-Z0-9_-]{1,80}$/.test(error.code||'')?error.code:'request_failed'});}catch{console.error('Device outcome evidence could not be committed.');}throw error;}
  try{deviceAttribution.recordOutcome(actor,{state:'complete',...(priorReceipt?.state==='complete'?{code:'idempotent_replay'}:{}),resultHash:crypto.createHash('sha256').update(JSON.stringify(result??null)).digest('hex')});}
  catch{throw new HttpError(503,'The action may have completed, but its audit outcome could not be saved. Check its original receipt before retrying.','delivery_unknown');}
  return result;
}

async function dispatchAction(req, method, url, getBody) {
  if(restoreBlocked){
    if(url.pathname==='/api/status'&&method==='GET')return {backendReady:false,backendError:'Restored state requires delivery reconciliation.',workspaces:[],version,buildId,restoreReviewRequired:true,timeZone:DEFAULT_TIME_ZONE,serverNow:new Date().toISOString()};
    throw new HttpError(503,'Restored state requires delivery reconciliation. Data and agent controls are disabled.');
  }
  if(method!=='GET'&&(maintenance.busy||lifecycleMaintenance))throw new HttpError(503,'Bridge state maintenance is running. Try again after it completes.');
  if(method==='POST'&&url.pathname==='/api/uploads'){const value=await getBody();return uploadImage(value.binary,{owner:req.deviceActor?.deviceId});}
  const releaseUpload=/^\/api\/uploads\/([a-f0-9-]{36})\/release$/.exec(url.pathname);
  if(method==='POST'&&releaseUpload)return uploadLifecycle.release(releaseUpload[1],req.deviceActor?.deviceId);
  if(method==='POST'&&/^\/api\/maintenance\/(backup|compact|cleanup-uploads)$/.test(url.pathname)){
    const body=await getBody();
    if(maintenance.busy)throw new HttpError(503,'Bridge state maintenance is running. Try again after it completes.');
    activeMaintenanceMutation=req[browserMutationContext];
    try{return await maintenance.run(body.requestId,url.pathname.split('/').at(-1),{client:clientSurface(req)});}
    finally{activeMaintenanceMutation=undefined;}
  }
  if (url.pathname === '/api/storage' && method === 'GET') return runtimeStorageUsage(RUNTIME);
  if (url.pathname === '/api/health' && method === 'GET') return doctorSnapshot();
  const stopRoute=/^\/api\/threads\/([a-zA-Z0-9_-]+)\/(stop|stop-attempts)$/.exec(url.pathname);
  if(stopRoute){
    const threadId=stopRoute[1];
    if(method==='GET'&&stopRoute[2]==='stop-attempts')return stopRequests.list(threadId);
    if(method==='POST'&&stopRoute[2]==='stop'){
      const body=await getBody();
      return stopRequests.execute(threadId,body,original=>{requireBackend();return service.stop(threadId,original.turnId);},clientSurface(req));
    }
  }
  const composerRoute=/^\/api\/threads\/([a-zA-Z0-9_-]+)\/composer-attempts(\/ack)?$/.exec(url.pathname);
  if(composerRoute&&composerIntentRoutes){
    const threadId=composerRoute[1];
    if(method==='GET'&&!composerRoute[2])return composerIntentRoutes.list(threadId);
    if(method==='POST'){
      const body=await getBody();
      const result=composerRoute[2]?await composerIntentRoutes.acknowledge(threadId,body,clientSurface(req)):await composerIntentRoutes.prepare(threadId,body,clientSurface(req));
      publish({method:'bridge/composerAttemptsChanged',params:{threadId}});
      return result;
    }
  }
  if (url.pathname === '/api/status' && method === 'GET') return {
    hostname: os.hostname(), backendReady: Boolean(rpc?.ready), backendPid: backendState?.pid,
    backendError: rpc?.ready ? null : backendError, workspaces: config.workspaces,
    publicOrigin: config.publicOrigin || null, version, buildId,
    timeZone: config.timeZone || DEFAULT_TIME_ZONE, timeZoneConfigured: Boolean(config.timeZone), serverNow: new Date().toISOString(), schedulerError,
    restoreReviewRequired:restoreBlocked,deviceAttribution:{required:true,assurance:'approved_browser_key',namesVerified:false,readAccess:'shared_account',capacity:deviceAttribution?.capacity??null},maintenance:maintenance.busy||lifecycleMaintenance,configurationStale,storageProtection:storageCipher?{encrypted:true,format:'protobuf-aes256gcm-v1'}:null,receiptMaintenanceError:journal.maintenanceError||null,automaticBackupError:automaticMaintenance.error,lastAutomaticBackupAt:automaticMaintenance.lastBackupAt||null
  };
  if(url.pathname==='/api/schedules/audit'&&method==='GET'){requireScheduler();return scheduler.storage.export();}
  if (url.pathname === '/api/schedules' && method === 'GET') {
    requireScheduler(); return { data: scheduler.list(url.searchParams.get('threadId')), reviewCount: scheduler.reviewCount() };
  }
  const scheduleMatch = /^\/api\/schedules\/([a-zA-Z0-9_-]+)\/(cancel|update)$/.exec(url.pathname);
  if (method === 'POST' && (url.pathname === '/api/schedules' || scheduleMatch)) {
    requireScheduler(); const b = await getBody(); let operation, action;
    const verifyImages = async () => {
      if (b.attachments === undefined) return;
      for (const id of checkAttachmentIds(b.attachments))
        await readUploadedImage(id,{cipher:storageCipher,allowRemote:false});
    };
    if (!scheduleMatch) {
      requireBackend();
      checkId(b.threadId);
      operation = 'schedule:create';
      const sourceRpc = rpc;
      action = async () => {
        await verifyImages();
        const dispatch = await sourceRpc.beginDelivery(b.threadId, {durable:true});
        const { thread } = await dispatch(() => sourceRpc.request('thread/read', {threadId:b.threadId, includeTurns:false}));
        return dispatch(ownerDigest => {
          deviceAttribution.assertActiveActor(req.deviceActor);
          return scheduleReceipt(scheduler.create(
            { ...b, threadTitle: thread.name || thread.preview || 'Local chat' },
            {kind:'create',requestId:b.requestId,source:clientSurface(req)},
            ownerDigest
          ));
        });
      };
    } else {
      operation = `schedule:${scheduleMatch[2]}:${scheduleMatch[1]}`;
      const context={kind:scheduleMatch[2],requestId:b.requestId,source:clientSurface(req)};
      action = async () => {
        if (scheduleMatch[2] === 'cancel') return scheduleReceipt(scheduler.cancel(scheduleMatch[1], context));
        requireBackend();
        await verifyImages();
        return scheduleReceipt(await scheduler.updateVerified(
          scheduleMatch[1], b, context, rpc, () => deviceAttribution.assertActiveActor(req.deviceActor)
        ));
      };
    }
    return await journal.run(b.requestId, operation, b, action, clientSurface(req));
  }
  requireBackend();
  if(url.pathname==='/api/supervisors'&&method==='GET')return supervisor.list(url.searchParams.get('parentThreadId')||undefined);
  if(url.pathname==='/api/supervisors'&&method==='POST'){
    const b=await getBody();return journal.run(b.requestId,'supervisor:create',b,()=>supervisor.create(b),clientSurface(req));
  }
  const supervisorAction=/^\/api\/supervisors\/([a-zA-Z0-9_-]+)\/(reopen|add|prompt|stop|close)$/.exec(url.pathname);
  if(supervisorAction&&method==='POST'){
    const b=await getBody(),parent=supervisorAction[1],action=supervisorAction[2];
    return journal.run(b.requestId,`supervisor:${action}:${parent}`,b,()=>supervisor[action](parent,b),clientSurface(req));
  }
  if(url.pathname==='/api/attention'&&method==='GET')return attention.snapshot();
  if(url.pathname==='/api/uploads' && method==='POST') {
    const value=await getBody();return uploadImage(value.binary,{owner:req.deviceActor?.deviceId});
  }
  if (url.pathname === '/api/usage' && method === 'GET') {
    return usageWindows(await rpc.request('account/rateLimits/read', {}));
  }
  if (url.pathname === '/api/threads' && method === 'GET') return await service.list(url.searchParams.get('cursor'), url.searchParams.get('search'));
  if (url.pathname === '/api/models' && method === 'GET') {
    return nativeModels(rpc,url.searchParams.get('threadId')||undefined);
  }
  const permissionsRoute=/^\/api\/threads\/([a-zA-Z0-9_-]+)\/permissions$/.exec(url.pathname);
  if(permissionsRoute&&method==='GET')return permissionSnapshot(service,permissionsRoute[1]);
  if(permissionsRoute&&method==='POST'){
    const b=await getBody();
    return journal.run(b.requestId,'permissions:'+permissionsRoute[1],b,()=>updatePermissions(service,permissionsRoute[1],b),clientSurface(req));
  }
  const tool = /^\/api\/threads\/([a-zA-Z0-9_-]+)\/tools\/(saved-row-\d+)$/.exec(url.pathname);
  if (tool && method === 'GET') {
    const details = await service.toolDetails(tool[1],tool[2]);
    for (const key of ['input','output']) if (typeof details[key] === 'string') {
      details[key] = details[key].replaceAll(accessToken,'[access code]').replaceAll(backendToken,'[access code]');
    }
    return details;
  }
  const transcriptRoute=/^\/api\/threads\/([a-zA-Z0-9_-]+)\/transcript$/.exec(url.pathname);
  const reviewRoute=/^\/api\/threads\/([a-zA-Z0-9_-]+)\/review$/.exec(url.pathname);
  if(reviewRoute&&method==='GET')return service.readReview(reviewRoute[1]);
  if(reviewRoute&&method==='POST'){
    const b=await getBody();
    if(Object.keys(b).some(k=>!['requestId','turnId','revision','acknowledged','action'].includes(k)))throw new HttpError(400,'Unexpected native review input.');
    return journal.run(b.requestId,'native-review:'+reviewRoute[1],b,()=>service.confirmReview(reviewRoute[1],b),clientSurface(req));
  }
  if(transcriptRoute&&method==='GET'){const revision=nextRevision();return {...await service.transcript(transcriptRoute[1],url.searchParams.get('cursor')),revision,streamId};}
  const draftRoute=/^\/api\/threads\/([a-zA-Z0-9_-]+)\/draft$/.exec(url.pathname);
  if(draftRoute && ['GET','POST'].includes(method)){
    const id=draftRoute[1];
    const {thread}=await service.rpc.request('thread/read',{threadId:id,includeTurns:false});
    if(thread?.id!==id)throw new HttpError(404,'Chat not found.');
    const store=bridgeDrafts;
    if(method==='GET')return store.snapshot(id);
    const b=await getBody();return journal.run(b.requestId,'draft:'+id,b,()=>store.save(id,b),clientSurface(req));
  }
  const match = /^\/api\/threads\/([a-zA-Z0-9_-]+)(?:\/(send|stop|attach|resume-goal|queue|history|goal|settings|implement-plan|archive))?$/.exec(url.pathname);
  if (match?.[2] === 'history' && method === 'GET') {
    const cursor = url.searchParams.get('cursor');
    if (!cursor) throw new HttpError(400, 'A history cursor is required.');
    const revision=nextRevision();
    const page = await service.history(match[1], cursor);
    return { ...page, items:limitOutput(page.items.map(entry=>entry.item?{...entry,item:service.publicItem(match[1],entry.item,entry.turnId)}:service.publicItem(match[1],entry))), revision, streamId };
  }
  if (match?.[2] === 'queue' && method === 'GET') return await service.queue(match[1],url.searchParams.get('cursor'));
  if (match && !match[2] && method === 'GET') {
    const detail = await service.read(match[1], url.searchParams.get('cursor'));
    const revision = nextRevision();
    const client = clientSurface(req);
    if (client.surface !== 'other_client') appendProtectedLog(path.join(RUNTIME, 'phone-read-events.jsonl'), JSON.stringify({ at: new Date().toISOString(), threadId: match[1], itemCount: detail.items.length, controlled: detail.controlled, client }) + '\n',storageCipher);
    return { ...detail, revision, streamId };
  }
  if (method === 'POST') {
    let b = await getBody();
    let operation, action;
    if (url.pathname === '/api/threads') { operation = 'create'; action = () => service.create(b); }
    else if (match?.[2] === 'send') { b=composerIntentRoutes.delivery(match[1],b);operation = `send:${match[1]}`; action = () => service.send(match[1], b); }
    else if (match?.[2] === 'queue') {
      operation = `queue:${match[1]}`;
      action = () => b.action==='recover' ? nativeFallback.review(match[1],b) : service.changeQueued(match[1],b);
    }
    else if (match?.[2] === 'goal') {operation='goal:'+match[1];action=()=>service.goal(match[1],b);}
    else if (match?.[2] === 'settings') {operation='settings:'+match[1];action=()=>('model' in b||'effort' in b)?service.setModelSettings(match[1],b):service.setPlanMode(match[1],b.planMode);}
    else if (match?.[2] === 'implement-plan') {operation='implement-plan:'+match[1];action=()=>service.implementPlan(match[1],b);}
    else if (match?.[2] === 'archive') {operation='archive:'+match[1];action=()=>service.archive(match[1]);}
    else if (match?.[2] === 'resume-goal') { operation = `resume-goal:${match[1]}`; action = () => service.resumeGoal(match[1]); }
    else if (match?.[2] === 'attach') { operation = `attach:${match[1]}`; action = async () => { await service.attach(match[1]); return { threadId: match[1], status: 'attached' }; }; }
    else {
      const approval = /^\/api\/approvals\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
      if (approval) {
        operation = `approval:${approval[1]}`;
        const actor = req.deviceActor;
        action = () => service.answer(approval[1], b, () => deviceAttribution.assertActiveActor(actor));
      }
    }
    if (action) return await journal.run(b.requestId, operation, b, action, clientSurface(req));
  }
  throw new HttpError(404, 'Not found.');
}

export async function doctorSnapshot(){
  let installed=null,installationReady=false;
  try{
    if(managedId){
      const root=process.env.CODEX_BRIDGE_INSTALLATION_ROOT,state=JSON.parse(fs.readFileSync(path.join(root,'installation.json'),'utf8'));
      if(state.id!==managedId||!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,100}$/.test(state.active?.id||''))throw Error('Invalid active payload');
      const bytes=fs.readFileSync(path.join(root,'versions',state.active.id,'payload-manifest.json'));
      if(crypto.createHash('sha256').update(bytes).digest('hex')!==state.active.manifest)throw Error('Invalid active manifest');
      installed=JSON.parse(bytes).version;installationReady=!state.transaction;
    }else{installed=JSON.parse(fs.readFileSync(path.join(ROOT,'package.json'),'utf8')).version;installationReady=true;}
  }catch{}
  const watcher=stopSavedStateWatch.status?.(), draftWatcher=editorDrafts.status();
  // Disk measurement has its own bounded endpoint. Health must not perform a
  // second traversal while the local app requests both reports concurrently.
  const components={
    web:{state:lifecycleMaintenance?'stopped':'ready',code:lifecycleMaintenance?'web_stopped':'web_ready'},
    backend:await backendHealth(rpc),
    native:{state:ownerHub.routes.size?'partial':'unavailable',code:ownerHub.routes.size?'native_partial':'native_missing'},
    tailscale:{state:config.publicOrigin?'partial':'missing',code:config.publicOrigin?'tailscale_unavailable':'tailscale_missing'},
    installation:{state:installationReady?'ready':'partial',code:installationReady?'installation_ready':'installation_pending'},
    configuration:{state:configurationStale?'stale':'ready',code:configurationStale?'configuration_invalid':'configuration_ready'},
    storage:{state:restoreBlocked?'review_required':storageCipher?'ready':'failed',code:restoreBlocked?'storage_review':storageCipher?'storage_ready':'storage_failed'},
    watchers:{state:watcher?.state==='ready'&&draftWatcher.state==='ready'?'ready':'stale',code:watcher?.state==='ready'&&draftWatcher.state==='ready'?'watcher_ready':'watcher_stale'},
    phone:{state:phoneAccess?.available()?'pending':'disabled',code:phoneAccess?.available()?'phone_pending':'phone_disabled'}
  };
  const oneVersion=rows=>{const values=[...new Set([...rows].map(row=>row.companionVersion).filter(Boolean))];return values.length===1?values[0]:null;};
  return healthDisplay({components,versions:{installed,running:version,node:process.version,ownerRunning:oneVersion(ownerHub.owners.values()),controlsRunning:oneVersion(editorHosts.hosts.values())}});
}
export const server = createBridgeServer({config,accessToken,boundary,installationRoot:ROOT,restoreBlocked,refreshPublicConfig,requireBackend,readImage:(...args)=>service.image(...args),dispatch,clients,threadStreams,streamId,nextRevision,
  // The backend credential is already local operator authority in standalone
  // mode. Never substitute it for a managed host key or alias browser access.
  localInstallation:(managedId
    ? hostControlToken!==accessToken&&hostControlToken!==backendToken
    : backendToken!==accessToken)?{
    token:managedId?hostControlToken:backendToken,
    health:async()=>localHealth(),
    drainStatus:async()=>localHealth(),
    acquireDrain:async id=>{const held=await writerBarrier.acquire(id);return {...localHealth(),writerBarrier:held};},
    releaseDrain:async id=>{const released=await writerBarrier.release(id);return {...localHealth(),writerBarrier:released};},
    quiesce:async()=>{
      shuttingDown=true;
      lifecycleMaintenance=true;
      // This serialized tail remains assigned after resolution. Drain it once;
      // treating it as a pending-set entry would keep shutdown waiting forever.
      await supervisor?.operation;
      await quiesceWriters({service:()=>service,scheduler,automaticMaintenance,journal,background:()=>[...nativeFallback.pending.values(),...browserMutations,...pendingPromptWrites]});
      return {...localHealth(),quiesced:true};
    },
    onQuiesced:shutdownBridge
  }:undefined
});

const ownerHub=new OwnerHub(server,backendToken,{
  statusFile:restoreBlocked?undefined:path.join(RUNTIME,'native-owners.json'),
  questionFile:restoreBlocked?undefined:path.join(RUNTIME,'question-owners.bin'),
  cipher:storageCipher
});
ownerHub.on('routeChanged',()=>{scheduler?.arm();attention.invalidate();});
const editorHosts=new EditorHostHub(server,backendToken,{allowedQueueFiles:editorQueueFiles,serverQueues:config.nativeServerQueue===true,protectedUploads:true,readUpload:id=>readUploadedImage(id,{cipher:storageCipher,allowRemote:false})});
function localHealth() {
  return {
    ok: true,
    pid: process.pid,
    role: 'web',
    installationMode: managedId ? 'managed' : 'standalone',
    installationId: managedId ?? null,
    payloadId: managedId ? path.basename(ROOT) : null,
    // Same advisory root identity as /healthz; this never grants authority.
    rootFingerprint: crypto.createHash('sha256').update(ROOT.toLowerCase()).digest('hex').slice(0,16),
    version,
    backendReady: Boolean(rpc?.ready),
    nativeConnected: ownerHub.routes.size > 0,
    quiescing: lifecycleMaintenance,
    restoreReviewRequired: restoreBlocked,
    writerBarrierVersion: 1,
    writerBarrier: writerBarrier.status()
  };
}
editorHosts.on('serverQueueObserved',id=>threadStreams.queueChanged(id));
if(config.nativeServerQueue===true)editorHosts.restoreServerQueues(journal.entries.values());
ownerHub.on('routeChanged',id=>{if(config.nativeServerQueue===true&&editorHosts.requestedServerQueues.has(id))editorHosts.observeServerQueue(id).catch(()=>{});});
editorHosts.on('changed',file=>{
  if(config.nativeServerQueue===true)editorHosts.replayServerQueues();
  const known=[...editorQueue.files.keys(),...editorQueue.watchers.keys()].find(value=>process.platform==='win32'?value.toLowerCase()===file.toLowerCase():value===file)||file;
  editorQueue.add(known).then(()=>{
    for(const id of editorQueue.files.get(known)?.keys()||[]){threadStreams.queueChanged(id);nativeFallback.changed(id).catch(()=>{});}
  }).catch(()=>{});
});
server.requestTimeout = 45000;
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error('The bridge port is already in use; no second backend was started.');
  else console.error(e.message);
  process.exitCode = 1;
});
server.listen(config.webPort, config.webHost, async () => {
  storageStartup.release();
  const processFile=path.join(RUNTIME,'bridge.json'),processRecord={pid:process.pid,startedAt:new Date().toISOString()};
  let previousProcess=null;try{previousProcess=JSON.parse(fs.readFileSync(processFile,'utf8'));}catch{}
  uploadLifecycle?.beginWriter(previousProcess,processRecord);
  fs.writeFileSync(processFile,JSON.stringify(processRecord),{mode:0o600});
  console.log(`Codex Phone Control listening on ${config.webHost}:${config.webPort}.`);
  if(restoreBlocked){backendError='Restored state requires delivery reconciliation. Automatic recovery is disabled.';console.error(backendError);return;}
  uploadLifecycle?.start(()=>maintenance.run(crypto.randomUUID(),'cleanup-uploads',{automatic:true}));
  scheduler?.start();
  automaticMaintenance.start();
  recovery=recoverBackend({
    connect:()=>connectBackend(loadConfig(),backendToken),
    connected:state=>{
      const previousService=service,previousRpc=rpc;
      backendState=state;rpc=new RoutedRpc(state.rpc,ownerHub);service=new BridgeService(rpc,config,{previousService,editorQueue,editorDrafts,bridgeDrafts,editorHosts,journal,savedQuestions:new SavedQuestions({receipts:journal,redact:text=>text.replaceAll(accessToken,'[access code]').replaceAll(backendToken,'[access code]')}),requestScope:state.pid&&state.startedAt?JSON.stringify([state.pid,state.startedAt]):crypto.randomUUID()});
      previousService?.dispose();previousRpc?.dispose();
      service.maintenance=maintenance.busy||lifecycleMaintenance;service.queues.suspended=maintenance.busy||lifecycleMaintenance;
      service.on('event',event=>{publish(event);if(['bridge/queueResumed','bridge/settingsChanged'].includes(event.method))nativeFallback.changed(event.params.threadId).catch(()=>{});});backendError=null;threadStreams.reset();scheduler?.arm();
      attention.invalidate();
      service.recoverQueues(journal.entries.values()).then(()=>nativeFallback.recover()).catch(e=>console.error('Could not restore a queue observer: '+e.message));
      console.log('Connected to the shared local Codex backend.');publish({method:'bridge/connected',params:{}});
    },
    disconnected:()=>{backendError='Reconnecting to your local Codex session…';},
    error:e=>{backendError='Reconnecting to your local Codex session…';console.error(e.message);}
  });
});

// A bridge restart does not terminate the detached Codex backend or active jobs.
function shutdownBridge(){
  shuttingDown=true;service?.dispose();recovery?.stop();
  attention.close();
  scheduler?.stop();
  threadStreams.stop();
  stopSavedStateWatch();
  stopPhoneAccessWatch?.();
  editorQueue.close();
  editorDrafts.close();
  ownerHub.close();
  editorHosts.close();
  for (const client of clients) client.send({ method: 'bridge/disconnected', params: {} });
  automaticMaintenance.stop();
  for(const client of clients)client.close?.();
  rpc?.close(); server.close(() => process.exit(0));
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 2000).unref();
}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,shutdownBridge);
