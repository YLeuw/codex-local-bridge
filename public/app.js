import {nativeReview,installNativeReview} from './native-review.js';
import {isContinuableNativeReview,isNativePrecaution} from './review-state.js';
import {ComposerDrafts} from './composer-drafts.js';
import {ChildChats} from './child-chats.js';
import {installSupervisors} from './supervisors.js';
import {imageDrafts} from './attachments.js';
import {RequestDismissals,HomeAttention} from './attention.js';
import {localScheduleValue,scheduleMaximum,creditsResetTime,suggestedScheduleZone,scheduleZones} from './schedule-time.js';
import {sessionControls} from './session-controls.js';
import {installModelControls} from './model-controls.js';
import {mobileLayout,fitPhoneViewport} from './viewport.js';
import {toolCard} from './tool-card.js';
import { LiveSocket } from './live-socket.js';
import { encryptedProtocol } from './channel-crypto.js';
import {DeviceIdentity} from './device-identity.js';
import {installDevices} from './devices.js';
import { LiveState,stableThreadOrder,promptSegment,threadStatusLabel } from './live-state.js';
import { PendingRequestsView } from './requests.js';
import { QueuedMessagesView, displayUserText } from './queue.js';
import { QueueActionAttempts } from './queue-attempts.js';
import { ComposerAttempts } from './composer-attempts.js';
import { StopAttempts } from './stop-attempts.js';
import { validMediaId, threadMediaUrl } from './media-url.js';
import { closeComposerOptions, renderComposer, renderComposerAttempts, renderCurrentStop, renderStopAttempts, wireComposer, wireUsage } from './composer.js';

const $ = id => document.getElementById(id);
let state = { threadId: null, detail: null, threads: [], nextCursor: null, status: null, historyCursor: null };
const updateNativeReview = installNativeReview(() => state.detail,api,refreshDetail,()=>{renderHeader();renderThreads();});
const modelControls=installModelControls({api,getDetail:()=>state.detail,refresh:refreshDetail,notice,requestId:()=>id()});
let socket, fallback, reconnectTimer, searchTimer, busy = false, noticeTimer, renderFrame;
let viewGeneration = 0, loadingHistory = false, historyPaged = false, threadListVersion = 0;
const dirtyItems = new Set();
const items = new Map();
const live = new LiveState(items);
const renderedItems = new Map();
let streamConnected = false;
let booting=false,initialized=false,pairToken=null,pendingBuild=false,updating=false;
let pushedQueue=null;
let listTimer;
let olderBacklog=[];
let navigation=0;
const loadedBuild=document.querySelector('meta[name="bridge-build"]')?.content;
const deviceIdentity=new DeviceIdentity({checkAccess:requirePhoneAccess,onAccessDisabled:showPhoneDisabled,transport:(path,body)=>socket?.ready?socket.request({path,body}):null,onChange:device=>{const button=$('devices');if(button){button.textContent=device?.status==='approved'?'Devices':'Pair browser';button.title=device?`Browser ${device.status}`:'Pair this browser';}}});

let scheduleDraft = null, scheduleSaving = false, schedulesReading = false;
let schedulesAgain = false;
let scheduleJobs = [], allScheduleJobs = [];
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const id = () => crypto.randomUUID ? crypto.randomUUID() : 'web_' + Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const composerAttempts=new ComposerAttempts(id);
const stopAttempts=new StopAttempts(id);
const stopRecoveries=new Map(),stopRecoveryErrors=new Set(),stopRecoveryAgain=new Set(),stopRecoveryLimits=new Map(),stopRecoveryReady=new Set(),stopChecks=new Map();
const preparedComposerAttempts=new WeakMap(),composerRecoveries=new Map(),composerRecoveryErrors=new Set(),composerRecoveryAgain=new Set();
let dismissals=new RequestDismissals();
const homeAttention=new HomeAttention($('home-attention'),{dismissals,open:openThread,changed:()=>{homeAttention.render(!state.threadId);renderApprovals();renderHeader();}});
const pendingRequests = new PendingRequestsView($('approvals'), {
  send:(request, body) => api(`/api/approvals/${request}`, body), refresh:() => refreshDetail(), notice, requestId:id,dismissals,changed:()=>{homeAttention.render(!state.threadId);renderHeader();}
});
async function refreshAttention(){
  try{const value=await api('/api/attention');$('attention-unavailable').textContent=value.loading?'Checking questions…':'Some chats could not be checked. Reconnecting…';$('attention-unavailable').hidden=Boolean(state.threadId)||!value.incomplete;homeAttention.receive(value,{home:!state.threadId});renderThreads();}
  catch{$('attention-unavailable').hidden=Boolean(state.threadId);}
}
window.addEventListener('storage',event=>{if(event.key!=='bridge-dismissed-requests')return;dismissals=new RequestDismissals();homeAttention.dismissals=pendingRequests.dismissals=dismissals;homeAttention.render(!state.threadId);renderApprovals();renderHeader();});
const queuedMessages = new QueuedMessagesView({
  onAction:queueAction,
  panel:$('queued-panel'), list:$('queued-messages'), count:$('queued-count'), help:$('queued-help'), more:$('more-queued'),
  loadMore:cursor=>api(`/api/threads/${state.threadId}/queue?cursor=${encodeURIComponent(cursor)}`),
  actionState:(thread,queuedId)=>pendingQueueActions.view(thread,queuedId),
  actionAttempts:thread=>pendingQueueActions.forThread(thread)
});

let queueEdit=null;
const pendingQueueActions=new QueueActionAttempts(id);
async function queueAction(action,item,detail,editedText) {
  const thread=detail.thread.id;
  if(thread!==state.threadId || queuedMessages.suspended ||
      (action!=='retry' && !queuedMessages.visibleIds.has(item.id))){
    const message='Wait for the queue to refresh, then check the message again.';
    if(action==='edit' && editedText!==undefined)$('queue-edit-error').textContent=message;
    else notice(message,true);
    return;
  }
  if (action==='edit' && editedText===undefined) {
    queueEdit={item,detail}; $('queue-edit-text').value=item.controls.editText;
    $('queue-edit-error').textContent=''; $('queue-edit').showModal(); return;
  }
  const editOwner=queueEdit?.item.id===item.id&&queueEdit.detail.thread.id===thread?queueEdit:null;
  let attempt;
  try {
    attempt=action==='retry'?pendingQueueActions.retry(thread,item.id):pendingQueueActions.begin(thread,item.id,{queuedId:item.id,action,
      queueRevision:item.controls.revision,
      ...(action==='steer'?{expectedTurnId:detail.activeTurn.id}:{}),
      ...(action==='reorder'?editedText:{}),
      ...(action==='edit'?{text:editedText,expectedText:item.controls.editText}:{})});
    if(!attempt)return;
    if(thread===state.threadId)queuedMessages.render(state.detail,false,true);
    const outcome=await api(attempt.path,attempt.body);
    pendingQueueActions.success(attempt);
    const completedAction=attempt.body.action;
    if (thread===state.threadId) queuedMessages.accepted.delete(item.id);
    if (completedAction==='edit'&&editOwner&&queueEdit===editOwner) $('queue-edit').close();
    notice(({recover:outcome?.status==='already_delivered'?'This message was already delivered.':'Message queued in Codex.',reorder:'Queue order updated in Codex.',edit:'Queued message updated.',delete:'Queued message deleted.',steer:'Steer delivered.',start:'Response started.'})[completedAction]);
  } catch(e) {
    if(attempt)pendingQueueActions.failure(attempt,e);
    if (action==='edit') {if(editOwner&&queueEdit===editOwner)$('queue-edit-error').textContent=e.message;}
    else notice(e.message,true);
  } finally {if(thread===state.threadId&&state.detail)queuedMessages.render(state.detail,false,true);}
}
$('cancel-queue-edit').onclick=()=>$('queue-edit').close();
$('queue-edit-form').onsubmit=e=>{
  e.preventDefault();
  if (queueEdit) queueAction('edit',queueEdit.item,queueEdit.detail,$('queue-edit-text').value);
};

const attachments=imageDrafts({render:renderHeader,notice,changed:()=>composerDrafts.touch(),release:image=>composerAttempts.references(image)?Promise.resolve():api('/api/uploads/'+image+'/release',{requestId:id()}),upload:uploadImage});
async function uploadImage(file) {
  requirePhoneAccess();
  const binary=new Uint8Array(await file.arrayBuffer());
  requirePhoneAccess();
  const proof=await deviceIdentity.proof('/api/uploads',{mime:file.type},binary);
  requirePhoneAccess();
  try {
    if(socket?.ready){
      const result=await socket.request({path:'/api/uploads',body:{mime:file.type},binary,...(proof?{proof}:{})});
      requirePhoneAccess();return result;
    }
    const response=await fetch('/api/uploads',{method:'POST',headers:{'Content-Type':file.type,...(proof?{'X-Bridge-Device-Proof':JSON.stringify(proof)}:{})},body:file});
    const result=await response.json();
    if(!response.ok)throw Object.assign(Error(result.error||'Photo upload failed.'),{status:response.status,code:result.code});
    requirePhoneAccess();return result;
  } catch(error) {
    if(error.code==='phone_access_disabled')showPhoneDisabled();
    throw error;
  }
}

const childChats=new ChildChats({api,notice,anchorExists:itemId=>items.has(itemId)});
const supervisorUI=installSupervisors({api,getThread:()=>state.threadId,childChats});
const composerDrafts=new ComposerDrafts({api,notice,onState:renderHeader,
  capture:()=>({text:$('message').value,attachments:attachments.ids().filter(Boolean),images:attachments.snapshot()}),
  restore:value=>{
    $('message').value=value.text||'';
    attachments.restore(value.images||(value.attachments||[]).filter(validMediaId).map(image=>({id:image,name:'Saved attachment',preview:threadMediaUrl(state.threadId,'draft-'+image,0)})).filter(image=>image.preview));
    renderHeader();
  }
});
$('message').addEventListener('input',()=>composerDrafts.touch());
async function leaveDraft({navigating=false}={}){const form=$('composer'),session=composerDrafts.current;if(navigating)form.inert=true;try{await attachments.whenIdle();if(composerDrafts.current===session)await composerDrafts.leave(id());}finally{if(navigating)form.inert=false;}}
function requirePhoneAccess() {
  if (state.recoveryCode) throw Object.assign(new Error($('protocol-title').textContent), {code:state.recoveryCode});
  if (!state.phoneAccessDisabled) return;
  const error = new Error('Phone access is turned off. Use the PC app to pair again.');
  error.status = 503; error.code = 'phone_access_disabled'; throw error;
}
function showRecovery(code) {
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  state.recoveryCode=code;
  if (code==='restore_review_required') {
    $('protocol-title').textContent='Review restored messages on your PC';
    $('recovery-instructions').textContent='To avoid sending messages twice, delivery is paused after a backup restore. Check which messages were already sent on your PC, complete the restore review, then reload this page.';
  }
  clearTimeout(reconnectTimer);
  reconnectTimer=null;
  pairToken=null;
  closeTransport();
  suspendQueue();
  $('app').hidden=true;
  $('login').hidden=true;
  $('reconnecting').hidden=true;
  $('protocol-draft').value=$('message').value;
  $('protocol-copy').hidden=!$('protocol-draft').value;
  $('phone-incompatible').hidden=false;
  $('phone-incompatible').focus({preventScroll:true});
}
$('protocol-reload').onclick=()=>location.reload();
function showPhoneDisabled() {
  const changed = !state.phoneAccessDisabled;
  state.phoneAccessDisabled = true;
  $('phone-incompatible').hidden=true;
  $('protocol-draft').value='';
  clearTimeout(reconnectTimer); reconnectTimer = null; pairToken = null;
  closeTransport();
  $('app').hidden = true; $('login').hidden = true; $('reconnecting').hidden = true;
  $('phone-disabled').hidden = false;
  if (changed) $('phone-disabled').focus?.({preventScroll:true});
}
async function api(url, data, proofRetried=false) {
  requirePhoneAccess();
  if (socket?.ready && !['/api/login','/api/logout','/api/connect'].includes(url)) {
    try {
      const proof=data?await deviceIdentity.proof(url,data):undefined;
      requirePhoneAccess();
      const frame={path:url,body:data,...(proof?{proof}:{})};
      const result = data?.mode==='queue' && data.requestId && url.endsWith('/send')
        ? await socket.queue(frame,()=>httpApi(url,data,true)) : await socket.request(frame);
      requirePhoneAccess();
      return result;
    }
    catch (e) {
      if(e.code==='phone_access_disabled')showPhoneDisabled();
      if(e.code==='restore_review_required')showRecovery(e.code);
      if(e.code==='device_nonce_invalid'&&data?.requestId&&!proofRetried){deviceIdentity.pool=[];return api(url,data,true);}
      if (e.status === 401) showLogin();
      throw e;
    }
  }
  return httpApi(url,data);
}
async function httpApi(url,data,probe=false,proofRetried=false) {
  requirePhoneAccess();
  let res,value;
  const proof=data&&!['/api/login','/api/logout'].includes(url)?await deviceIdentity.proof(url,data):undefined;
  requirePhoneAccess();
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),data?45000:20000);
  try{
    res = await fetch(url, { signal:controller.signal,credentials: 'same-origin', ...(data ? { method: 'POST', headers: { 'Content-Type': 'application/json',...(proof?{'X-Bridge-Device-Proof':JSON.stringify(proof)}:{}) }, body: JSON.stringify(data) } : {}) });
    if(url==='/api/status' && res.status===426)showRecovery('protocol_mismatch');
    value = await res.json();
  }catch{
    requirePhoneAccess();
    if(!probe)connectionLost();
    const error=new Error(data?'Connection lost. Check the chat before retrying. Your input is kept.':'Reconnecting to your PC…');error.network=true;throw error;
  }finally{clearTimeout(timeout);}
  if (!res.ok && value.code==='phone_access_disabled') showPhoneDisabled();
  if (!res.ok && value.code==='restore_review_required') showRecovery(value.code);
  requirePhoneAccess();
  if (!res.ok) {
    if(value.code==='device_nonce_invalid'&&data?.requestId&&!proofRetried){deviceIdentity.pool=[];return httpApi(url,data,probe,true);}
    if (res.status === 401) showLogin();
    const error = new Error(value.error || 'Request failed'); error.status=res.status;error.code = value.code; error.threadId = value.threadId; throw error;
  }
  return value;
}
function notice(text, error = false) {
  $('notice').textContent = text; $('notice').classList.toggle('error', error); $('notice').hidden = false;
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => $('notice').hidden = true, error ? 14000 : 6000);
}
function showLogin() {
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  clearTimeout(reconnectTimer);
  reconnectTimer=null;
  $('reconnecting').hidden=true;
  $('login').hidden=false;
  $('app').hidden=true;
  closeTransport();
}
async function login(token) {
  requirePhoneAccess();
  pairToken=token;
  try{await api('/api/login', { token });}catch(e){if(!e.network)pairToken=null;throw e;}
  pairToken=null;$('login-error').textContent = ''; await boot();
}
$('login-form').addEventListener('submit', async e => { e.preventDefault(); try { await login($('access-code').value); $('access-code').value = ''; } catch (e) { $('login-error').textContent = e.message; } });
$('logout').onclick = async () => { await api('/api/logout', {}); showLogin(); };
$('connect-phone').onclick = async () => {
  try {
    const connection = await api('/api/connect');
    $('phone-help').textContent = connection.configured ? 'Connect Tailscale on your phone, then scan this code with its camera. Your chats and tools run on this PC.' : 'Sign in to Tailscale on this PC and your phone. Then run the Connect Phone shortcut on your PC and return here for your private QR code.';
    $('phone-qr').hidden = !connection.configured; $('phone-link').hidden = !connection.configured; $('phone-private').hidden = !connection.configured;
    if (connection.configured) { $('phone-qr').src = connection.qr; $('phone-link').href = connection.url; }
    $('phone-dialog').showModal();
  } catch (e) { notice(e.message, true); }
};
$('close-phone').onclick = () => $('phone-dialog').close();

async function refreshStatus() {
  const status = await api('/api/status').catch(error=>{
    if (error.status===426) showRecovery('protocol_mismatch');
    throw error;
  });
  // Older PCs did not advertise a version. A missing field is not proof
  // of incompatibility and must still allow normal negotiation.
  if (status.restoreReviewRequired===true) showRecovery('restore_review_required');
  else if (status.liveProtocol!==undefined && status.liveProtocol!==encryptedProtocol) showRecovery('protocol_mismatch');
  requirePhoneAccess();
  state.status = status;
  deviceIdentity.enabled=state.status.deviceAttribution?.required===true;
  $('devices').hidden=!deviceIdentity.enabled;
  if(deviceIdentity.enabled)deviceIdentity.ensure().catch(error=>notice(error.message,true));
  state.clockOffset = Date.parse(state.status.serverNow)-Date.now();
  deviceIdentity.clockOffset=state.clockOffset;
  $('reconnecting').hidden=true;maybeUpdate();
  $('host-label').textContent = state.status.backendReady ? `On ${state.status.hostname}` : 'Connecting to your PC…';
  $('connection-dot').classList.toggle('connected', state.status.backendReady);
  const current = $('workspace').value; $('workspace').replaceChildren();
  for (const w of state.status.workspaces) { const opt = el('option', '', w); opt.value = w; $('workspace').append(opt); }
  if (state.status.workspaces.includes(current)) $('workspace').value = current;
  return state.status.backendReady;
}
const deviceViews=installDevices({identity:deviceIdentity,api,notice});
async function refreshThreads(append = false) {
  const version = ++threadListVersion;
  const q = new URLSearchParams({ search: $('search').value });
  if (append && state.nextCursor) q.set('cursor', state.nextCursor);
  const page = await api('/api/threads?' + q);
  if (version !== threadListVersion) return;
  const previous=$('search').value===state.listSearch?state.threads:[];state.listSearch=$('search').value;
  const incoming=append?[...state.threads,...page.data]:page.data;
  state.threads = stableThreadOrder(previous,incoming); state.nextCursor = page.nextCursor;
  renderThreads();
}
function renderThreads(){
  const listTop=$('threads').scrollTop;
  $('threads').replaceChildren();
  for (const t of state.threads) {
    const button = el('button', `thread${t.id === state.threadId ? ' selected' : ''}`);
    button.append(el('strong', '', t.name || t.preview || 'Untitled chat'));
    const name = t.cwd?.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) || 'Local chat';
    const group=homeAttention.groups.find(group=>group.threadId===t.id);
    const activity=threadStatusLabel({...t,questionPending:group?.requests.some(request=>request.question),approvalPending:group?.requests.some(request=>!request.question)});
    button.title=t.statusStale||t.statusKnown===false?'Last observed activity. Connection status is shown separately.':activity;
    button.append(el('small', '', `${activity?'● '+activity+' · ':''}${name}`));
    button.dataset.id = t.id; button.onclick = () => openThread(t.id); $('threads').append(button);
  }
  if (!state.threads.length) $('threads').append(el('p', 'muted', 'No chats found.'));
  $('threads').scrollTop=listTop;
  $('more-chats').hidden = !state.nextCursor;
}
function staleThreadStatuses(id){
  state.threads=state.threads.map(thread=>!id||thread.id===id?{...thread,statusKnown:false,statusStale:true,statusSource:'unavailable'}:thread);
  renderThreads();
}
function itemObject(entry) { return entry.item || entry; }
function messageNode(item) {
  if (['reasoning', 'contextCompaction', 'enteredReviewMode', 'exitedReviewMode'].includes(item.type)) return null;
  if (item.type === 'userMessage' || item.type === 'agentMessage' || item.type === 'plan') {
    const text = item.type === 'userMessage' ? displayUserText((item.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n')) : item.text || '';
    const pictures=item.type==='userMessage'?(item.content || []).filter(c=>c.type==='image' && c.url?.startsWith('/api/')):[];
    if (!text && !pictures.length) return null;
    const node = el('article', `message ${item.type === 'userMessage' ? 'user' : 'assistant'}`);
    node.append(el('div', 'role', item.type === 'userMessage' ? 'You' : item.type === 'plan' ? 'Plan' : 'Codex'));
    if(text)node.append(el('div', 'body', text));
    if(pictures.length){
      const images=el('div','message-images');
      for(const picture of pictures){const image=el('img');image.loading='lazy';image.alt='Attached image';image.src=picture.url;images.append(image);}
      node.append(images);
    }
    return node;
  }
  const thread=state.threadId;
  const media=(row,index)=>threadMediaUrl(thread,row,index);
  if(item.type==='imageView') {
    const source=media(item.id,0);if(!source)return null;
    const card=el('article','message tool tool-card'),image=el('img');
    image.alt='Image viewed by Codex';image.loading='lazy';image.src=source;
    const pictures=el('div','tool-images');pictures.append(image);card.append(pictures);return card;
  }
  const card=toolCard(item,rowId=>api('/api/threads/'+thread+'/tools/'+rowId),media);
  if(card&&item.type==='collabAgentToolCall')for(const child of item.receiverThreadIds||[])childChats.mount(card,{kind:'native',itemId:item.id,threadId:child});
  return card;
}
function renderMessages(earlier = false) {
  const panel = $('messages'), nearEnd = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 150;
  const oldTop = panel.scrollTop, oldHeight = panel.scrollHeight;
  const container = $('message-items'), kept = new Set();
  let position = container.firstChild;
  for (const item of items.values()) {
    const previous = renderedItems.get(item.id);
    const signature = previous?.item === item ? previous.signature : JSON.stringify(item);
    let node = previous?.signature === signature ? previous.node : messageNode(item);
    if (!node) continue;
    if (previous?.node !== node) {
      const detailsOpen = previous?.node.querySelector('details')?.open;
      // Reuse the text node when only a streamed message body changed. Other
      // messages, tool expanders and the user's selection stay in the DOM.
      if (previous?.node.className === node.className && node.querySelector('.body')) {
        previous.node.querySelector('.body').textContent = node.querySelector('.body').textContent; node = previous.node;
      } else if (detailsOpen && node.querySelector('details')) node.querySelector('details').open = true;
    }
    if (node.dataset.item !== item.id) node.dataset.item = item.id;
    kept.add(node); renderedItems.set(item.id,{item,signature,node});
    if (node !== position) container.insertBefore(node,position);
    position = node.nextSibling;
  }
  for (const node of [...container.children]) if (!kept.has(node)) node.remove();
  for (const key of renderedItems.keys()) if (!items.has(key)) renderedItems.delete(key);
  if (!items.size) container.append(el('p', 'muted', 'No messages yet.'));
  if (earlier) panel.scrollTop = Math.max(0,oldTop + panel.scrollHeight - oldHeight);
  else panel.scrollTop = nearEnd && !loadingHistory ? panel.scrollHeight : oldTop;
}
const renderSessionControls=sessionControls({api,getDetail:()=>state.detail,refresh:refreshDetail,notice,requestId:id,
  archived:async thread=>{
    if(state.threadId===thread){state.threadId=null;state.detail=null;closeTransport();history.replaceState(null,'','/');$('app').classList.remove('chat-open');$('chat').hidden=true;$('empty').hidden=false;connectEvents();}
    await refreshThreads();
  }
});
function renderHeader() {
  const d = state.detail;
  const review = nativeReview(d?.turns, d?.reviewRequired);
  updateNativeReview();
  $('native-review').hidden = !review;
  renderSessionControls(d);
  modelControls.render(d);
  const stopTarget=d?.activeTurn?.id||null;
  const stopInChat=[...stopChecks.values()].some(target=>target.threadId===state.threadId);
  const checkingStop=stopChecks.has(JSON.stringify([state.threadId,stopTarget]));
  const composerBusy=busy||stopInChat||Boolean(composerAttempts.pendingFor(state.threadId))||composerRecoveries.has(state.threadId)||composerRecoveryErrors.has(state.threadId);
  const stoppingHere=checkingStop||Boolean(stopAttempts.pendingFor(state.threadId,stopTarget));
  renderComposer(d,composerBusy,stoppingHere,(text,mode)=>composerAttempts.find(state.threadId,text,attachments.ids(),mode));
  renderComposerAttempts(state.threadId,composerAttempts.forThread(state.threadId),retryComposerMessage,composerBusy||Boolean(review),confirmComposerMessage,{error:composerRecoveryErrors.has(state.threadId),retry:()=>recoverComposerMessages(state.threadId,composerDrafts.current)});
  const savedStops=stopAttempts.forThread(state.threadId);
  const originalStop=stopAttempts.find(state.threadId,stopTarget);
  if(originalStop?.status==='unknown'&&!stoppingHere&&!$('stop').hidden){$('stop').setAttribute('aria-label','Retry original Stop');$('stop').title='Retry original Stop';}
  if(checkingStop&&!stopAttempts.pendingFor(state.threadId,stopTarget)){$('stop').setAttribute('aria-label','Checking saved Stops…');$('stop').title='Checking saved Stops…';}
  const unconfirmedCurrent=savedStops.some(attempt=>attempt.status==='unknown'&&(attempt.body.turnId??null)===stopTarget);
  renderCurrentStop(d,unconfirmedCurrent,stoppingHere,()=>requestStop({newIntent:true}));
  renderStopAttempts(state.threadId,savedStops,retryStop,{error:stopRecoveryErrors.has(state.threadId),...stopRecoveryLimits.get(state.threadId),retry:()=>recoverStops(state.threadId)},requestId=>stopAttempts.canRetry(requestId));
  if (!d) { $('stop').hidden = true; $('resume-goal').hidden = true; $('native-draft').hidden = true; return; }
  $('chat-title').textContent = d.thread.name || d.thread.preview || 'Local chat';
  $('workspace-label').textContent = d.thread.cwd;
  const active = Boolean(d.activeTurn), goalActive = d.goal?.status === 'active';
  const observedActive = !d.controlled && Boolean(d.observed?.activeTurn);
  $('run-state').textContent = threadStatusLabel({...d,approvals:(d.approvals||[]).filter(request=>!pendingRequests.resolved.has(request.id))});
  $('run-state').classList.toggle('running', active || observedActive);
  $('stream-state').textContent = streamConnected ? d.controlled ? 'Live' : 'Live · saved progress' : 'Reconnecting…';
  $('stream-state').classList.toggle('connected', streamConnected);
  $('resume-goal').hidden = !d.controlled || !['paused', 'blocked'].includes(d.goal?.status);
  $('resume-goal').disabled = composerBusy;
  if (review) {
    $('run-state').textContent = 'Review';
    $('run-state').classList.remove('running');
    $('resume-goal').hidden = true;
  }
  const draftRecovery=['uncertain','conflict'].includes(composerDrafts.current?.nativeSync)&&composerDrafts.current?.nativeWritable;
  const liveDraft=composerDrafts.current?.liveNativeDraft;
  const reportedDraft=Object.hasOwn(d,'nativeDraft')?d.nativeDraft:liveDraft;
  const draft=liveDraft?.contextUnknown||draftRecovery?(liveDraft??reportedDraft):reportedDraft;
  $('native-draft').hidden=!draft?.text&&!draftRecovery;
  $('use-native-draft').textContent=draftRecovery?'Use current VS Code draft':'Use text on phone';
  $('native-draft-text').textContent=draft?.text || '';
  $('use-native-draft').disabled=Boolean(draft?.hasRichContext)||!composerDrafts.current?.loaded;
  $('native-draft-help').textContent=draft?.contextUnknown?'VS Code context could not be verified. Your draft is kept here.':draft?.ambiguousSource?'More than one VS Code profile has a draft for this chat. Continue in VS Code to select the correct draft.':draft?.hasRichContext?'This draft includes rich context. Continue it in VS Code to retain that context.':composerDrafts.current?.nativeWritable?'Imported once. Text edits sync to the live VS Code composer when you leave; newer native edits stay protected.':'Imported once when this chat opens. Phone edits are saved here when you leave; live sync becomes available in native views opened with the updated companion.';
}
function renderApprovals() {
  pendingRequests.render(state.detail?.approvals || []);
}
function applyDetail(data, earlier = false) {
  live.envelope(data);
  if (!earlier && pushedQueue && pushedQueue.streamId === data.streamId && pushedQueue.revision > (data.queueRevision ?? data.revision)) {
    data.queue = pushedQueue.queue;
    data.queueRevision = pushedQueue.revision;
  }
  if (!data.controlled && !data.observed && state.detail?.observed) data.observed = state.detail.observed;
  const entries = data.items.map(itemObject).reverse();
  const firstView = !state.detail && !earlier;
  if (!earlier && !data.partialItems && state.detail && entries.length &&
      (data.historyView !== state.detail.historyView || !entries.some(item => items.has(item.id)))) {
    items.clear(); live.revisions.clear(); historyPaged = false;
  }
  if (earlier) {
    historyPaged = true;
    live.prepend(entries,data.revision);
  } else {
    live.snapshot(entries, data.revision);
    const panel = $('messages');
    if (!data.partialItems && !historyPaged && !loadingHistory && items.size > 600 && panel.scrollHeight-panel.scrollTop-panel.clientHeight < 150) {
      const head = new Set(entries.map(item => item.id));
      for (const key of items.keys()) if (!head.has(key) && (live.revisions.get(key) || 0) <= data.revision) {
        items.delete(key); live.revisions.delete(key);
      }
    }
  }
  if (earlier || !historyPaged) state.historyCursor = data.nextCursor;
  live.orderSaved();
  if (!earlier && (data.revision || 0) >= live.turnRevision) state.detail = data;
  else if (!state.detail) state.detail = data;
  if(state.detail===data && !earlier && !data.partialItems && data.queue){
    if(data.queue.error)queuedMessages.suspend();
    else if(queuedMessages.suspended)queuedMessages.resume();
  }
  if(firstView){const draft=composerDrafts.open(state.threadId);recoverComposerMessages(state.threadId,composerDrafts.current,draft);refreshStopReceipts(state.threadId);supervisorUI.open();}
  $('older').hidden = !state.historyCursor&&!olderBacklog.length;
  renderHeader(); if (!data.partialItems || entries.length) renderMessages(earlier); if (firstView) $('messages').scrollTop = $('messages').scrollHeight; renderApprovals(); queuedMessages.render({...state.detail,items:[...items.values()]});
}
// Update an existing message directly on a delta. Large open histories are
// reconciled only when their structure changes.
function renderStreamedMessages(itemId) {
  dirtyItems.add(itemId);
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = null;
    const panel = $('messages'), follow = panel.scrollHeight-panel.scrollTop-panel.clientHeight < 150;
    for (const id of dirtyItems) {
      const row = renderedItems.get(id), item = items.get(id);
      const isCommand = item?.type === 'commandExecution';
      const target = row?.node.querySelector(isCommand ? '.tool-output' : '.body');
      if (!target || (!isCommand && !['agentMessage','plan'].includes(item?.type))) { renderMessages(); break; }
      target.textContent = isCommand ? item.aggregatedOutput || '' : item.text || '';
      const expanded=isCommand && row.node.querySelector('.tool-full-output');
      if (expanded) expanded.textContent=target.textContent;
      row.item = item; row.signature = JSON.stringify(item);
    }
    dirtyItems.clear();
    if (follow && !loadingHistory) panel.scrollTop = panel.scrollHeight;
  });
}
async function refreshDetail() {
  const thread = state.threadId, generation = viewGeneration;
  if (!thread) return;
  const data = await api('/api/threads/'+thread);
  if (generation === viewGeneration) applyDetail(data);
}
async function loadHistory() {
  if (loadingHistory || (!state.historyCursor&&!olderBacklog.length)) return;
  const generation=viewGeneration,thread=state.threadId,button=$('older');
  loadingHistory=true;historyPaged=true;button.disabled=true;button.textContent='Loading earlier messages…';
  const seen=new Set(),collected=[];let boundary=false,view=state.detail?.historyView,revision=live.revision;
  try {
    while(!boundary&&(olderBacklog.length||state.historyCursor)){
      if(!olderBacklog.length){
        const cursor=state.historyCursor;if(seen.has(cursor))throw Error('History did not advance. Try loading it again.');seen.add(cursor);
        const page=await api('/api/threads/'+thread+'/history?cursor='+encodeURIComponent(cursor));
        if(generation!==viewGeneration)return;
        olderBacklog=page.items||[];state.historyCursor=page.nextCursor;view=page.historyView;revision=Math.max(revision,page.revision||0);
      }
      const part=promptSegment(olderBacklog);
      collected.push(...part.items);olderBacklog=part.remaining;boundary=part.boundary;
    }
  } finally {
    if(generation===viewGeneration){
      // Apply once, including partial progress on a failed read. A concurrent
      // snapshot cannot replace this click's cursor or scroll destination.
      if(collected.length)applyDetail({items:collected,nextCursor:state.historyCursor,revision,historyView:view},true);
      loadingHistory=false;button.disabled=false;button.textContent='Load earlier messages';button.hidden=!state.historyCursor&&!olderBacklog.length;
      const first=collected.slice().reverse().find(entry=>renderedItems.has((entry.item||entry).id));
      if(first){const node=renderedItems.get((first.item||first).id).node;await new Promise(resolve=>requestAnimationFrame(resolve));if(generation===viewGeneration){const panel=$('messages');panel.scrollTop+=node.getBoundingClientRect().top-panel.getBoundingClientRect().top;}}
    }
  }
}
async function openThread(threadId) {
  if(!validMediaId(threadId)){notice('This chat link is invalid.',true);return;}
  const opening=++navigation;await leaveDraft({navigating:true});if(opening!==navigation)return;
  childChats.reset();
  for (const section of document.querySelectorAll('#chat details')) section.open = false;
  olderBacklog=[];
  attachments.restore([]);
  closeComposerOptions();
  state.threadId = threadId; state.detail = null; state.historyCursor = null; items.clear(); live.reset(); renderedItems.clear(); dirtyItems.clear(); pendingRequests.clear(); queuedMessages.clear();
  homeAttention.render(false);$('attention-unavailable').hidden=true;
  pushedQueue = null;
  viewGeneration++; historyPaged = false; loadingHistory = false;
  $('older').hidden = true; $('older').disabled = false; $('older').textContent = 'Load earlier messages';
  composerDrafts.prepare(threadId);
  connectEvents();
  $('empty').hidden = true; $('chat').hidden = false; $('app').classList.add('chat-open');
  $('messages').scrollTop = 0;
  $('chat-title').textContent = 'Opening chat…'; $('message-items').replaceChildren();
  renderHeader(); $('scheduled-messages').replaceChildren(); delete $('scheduled-messages').dataset.signature; $('schedule-count').textContent = '';
  history.replaceState(null, '', '/?chat=' + encodeURIComponent(threadId));
  for (const row of $('threads').children) row.classList.toggle('selected',row.dataset.id === threadId);
  if (socket?.ready || fallback) refreshSchedules().catch(() => {});
}
$('back').onclick = async () => {
  const leaving=++navigation;await leaveDraft({navigating:true});if(leaving!==navigation)return;composerDrafts.current=null;childChats.reset();
  homeAttention.stayHome();state.threadId=null;state.detail=null;viewGeneration++;pendingRequests.clear();
  $('app').classList.remove('chat-open');$('chat').hidden=true;$('empty').hidden=false;history.replaceState(null,'','/');
  homeAttention.render(true);if(socket?.ready)subscribe();else if(fallback)startFallback();refreshThreads().catch(()=>{});
};
$('older').onclick = () => loadHistory().catch(e => notice(e.message, true));
$('more-chats').onclick = () => refreshThreads(true).catch(e => notice(e.message, true));
$('search').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => refreshThreads().catch(e => notice(e.message, true)), 350); };
$('composer').addEventListener('submit', async e => {
  e.preventDefault(); if (busy || !state.threadId || !state.detail || composerAttempts.pendingFor(state.threadId) || composerRecoveries.has(state.threadId) || composerRecoveryErrors.has(state.threadId) || $('composer').dataset.uploading==='true') return;
  const action=e.submitter?.value || $('queue').value;
  if(action.startsWith('confirm:')){await confirmComposerMessage(action.slice(8));return;}
  if(action.startsWith('retry:')){await retryComposerMessage(action.slice(6));return;}
  const text = action==='resume' ? 'Continue.' : $('message').value; if (!text.trim() && !attachments.ids().length) return;
  const deliveryThread=state.threadId;
  const mode=action==='resume'?'start':action;
  if (mode==='steer' && (!state.detail.controlled || !state.detail.activeTurn)) return;
  const attempt=composerAttempts.begin({threadId:deliveryThread,text,attachments:attachments.ids(),mode,
    expectedTurnId:mode==='steer'?state.detail.activeTurn.id:undefined,capture:()=>{
      composerDrafts.touch();
      return Object.freeze({session:composerDrafts.current,version:composerDrafts.current?.changeVersion,text:$('message').value,attachments:Object.freeze(attachments.ids().slice())});
    }});
  if(attempt)await deliverComposerMessage(attempt);
});
async function retryComposerMessage(requestId){
  if(busy||nativeReview(state.detail?.turns,state.detail?.reviewRequired))return;
  const attempt=composerAttempts.retry(requestId);
  if(attempt)await deliverComposerMessage(attempt);
}
function composerIntentPath(threadId){return '/api/threads/'+encodeURIComponent(threadId)+'/composer-attempts';}
function captureRecoveredComposer(threadId,body,session){
  const matches=state.threadId===threadId&&composerDrafts.current===session&&$('message').value===body.text&&JSON.stringify(attachments.ids())===JSON.stringify(body.attachments);
  return Object.freeze({session:matches?session:null,version:matches?session?.changeVersion:undefined,text:body.text,attachments:Object.freeze(body.attachments.slice())});
}
async function recoverComposerMessages(threadId,session,draftReady=Promise.resolve()){
  if(!threadId)return;
  if(composerRecoveries.has(threadId))return composerRecoveries.get(threadId);
  const loading=Promise.resolve().then(async()=>{
    const [saved]=await Promise.all([api(composerIntentPath(threadId)),draftReady]);
    if(!Array.isArray(saved.intents))throw Error('Saved message checks could not load. Retry the check before sending.');
    for(const entry of saved.intents){
      if(entry.threadId!==threadId||!entry.intentId||!entry.body?.requestId||!['prepared','pending','uncertain','complete'].includes(entry.receipt?.state))throw Error('A saved message could not be verified. Its original delivery is kept.');
      const attempt=composerAttempts.recover(entry,()=>captureRecoveredComposer(threadId,entry.body,session));
      if(!attempt)continue;
      const prepared=preparedComposerAttempts.get(attempt);
      if(prepared&&prepared.intentId!==entry.intentId)throw Error('The saved original message identity changed. Its original receipt was kept.');
      if(!prepared)preparedComposerAttempts.set(attempt,{intentId:entry.intentId});
    }
    composerRecoveryErrors.delete(threadId);
  }).catch(error=>{composerRecoveryErrors.add(threadId);if(state.threadId===threadId)notice(error.message,true);})
    .finally(()=>{if(composerRecoveries.get(threadId)===loading)composerRecoveries.delete(threadId);renderHeader();if(composerRecoveryAgain.delete(threadId)&&state.threadId===threadId)recoverComposerMessages(threadId,composerDrafts.current);});
  composerRecoveries.set(threadId,loading);renderHeader();return loading;
}
async function confirmComposerMessage(requestId){
  const attempt=composerAttempts.forThread(state.threadId).find(value=>value.body.requestId===requestId&&value.status==='complete');
  if(!attempt)return;
  try{
    const confirmed=await acknowledgeComposerMessage(attempt,{explicit:true});
    if(confirmed)notice('Original message delivery confirmed.');
  }catch(error){notice(error.message,true);}finally{renderHeader();}
}
function clearDeliveredComposer({threadId,body,capture}){
  if(state.threadId===threadId&&composerDrafts.current===capture.session && composerDrafts.current?.changeVersion===capture.version && $('message').value===capture.text && JSON.stringify(attachments.ids())===JSON.stringify(capture.attachments)){
    attachments.clear(body.attachments || []);$('message').value='';composerDrafts.touch();
    return composerDrafts.current.changeVersion;
  }
}
async function acknowledgeComposerMessage(attempt,{clearedVersion,explicit=false}={}){
  const prepared=preparedComposerAttempts.get(attempt);
  if(!prepared?.intentId)throw Error('The saved original message could not be verified. Its delivery is kept.');
  if(prepared.acknowledging)return prepared.acknowledging;
  const acknowledging=Promise.resolve().then(async()=>{
    if(!prepared.ack){
      const observed=explicit&&Object.hasOwn(prepared,'confirmationRevision')?prepared.confirmationRevision:undefined;
      const proof=await composerDrafts.deliveryRevision(attempt.capture,{clearedVersion,...(observed!==undefined?{confirmationRevision:observed}:{})});
      prepared.ack={proof,body:Object.freeze({requestId:id(),intentId:prepared.intentId,expectedDraftRevision:observed!==undefined?observed:proof?.expectedRevision??null})};
    }
    const result=await api(composerIntentPath(attempt.threadId)+'/ack',prepared.ack.body);
    if(!['acknowledged','draft_changed'].includes(result.status))throw Error('Delivery was confirmed, but the saved draft could not be reconciled.');
    composerDrafts.retiredDelivery(attempt.capture,prepared.ack.proof,result);
    if(result.status==='draft_changed'){
      const draft=result.draft;
      if(draft?.text===attempt.body.text&&Array.isArray(draft.attachments)&&JSON.stringify(draft.attachments)===JSON.stringify(attempt.body.attachments)&&typeof draft.revision==='string')prepared.confirmationRevision=draft.revision;
      delete prepared.ack;
      composerAttempts.requireConfirmation(attempt);
      if(state.threadId===attempt.threadId)notice('Message delivered. A newer saved draft was kept; confirm delivery before clearing that copy.');
      return false;
    }
    composerAttempts.success(attempt);
    return true;
  }).catch(error=>{composerAttempts.requireConfirmation(attempt);throw error;})
    .finally(()=>{if(prepared.acknowledging===acknowledging)delete prepared.acknowledging;renderHeader();});
  prepared.acknowledging=acknowledging;return acknowledging;
}
async function deliverComposerMessage(attempt){
  const {threadId:deliveryThread,body,capture}=attempt,{text,mode,requestId}=body;
  renderHeader();
  try {
    let prepared=preparedComposerAttempts.get(attempt),cached=false,result;
    if(!prepared){
      const saved=await api(composerIntentPath(deliveryThread),{requestId:id(),delivery:body});
      if(saved.threadId!==deliveryThread||!saved.intentId||saved.body?.requestId!==requestId||!['prepared','pending','uncertain','complete'].includes(saved.receipt?.state))throw Error('The original message could not be saved safely. It has not been resent.');
      prepared={intentId:saved.intentId};preparedComposerAttempts.set(attempt,prepared);
      if(saved.receipt.state==='complete'){cached=true;result=saved.receipt.result;}
    }
    if(!cached)result=await api(attempt.path,body);
    const clearedVersion=clearDeliveredComposer(attempt);
    composerAttempts.success(attempt);
    acknowledgeComposerMessage(attempt,{clearedVersion}).catch(()=>{if(state.threadId===deliveryThread)notice('Message delivered. Draft cleanup could not be confirmed; use Confirm delivery to check the original receipt.',true);});
    if(state.threadId!==deliveryThread){notice(result.status==='queued'?'Queued in the previous chat.':'Instruction delivered to the previous chat.');return;}
    if(result.status==='queued'&&!cached&&!composerAttempts.wasRetried(attempt))queuedMessages.accept({id:result.queuedId,input:[{type:'text',text}],clientUserMessageId:requestId,...(result.source==='native'?{source:'editor'}:{})});
    notice(composerAttempts.wasRetried(attempt)?'Original message delivery confirmed.':result.status === 'queued' ? 'Message accepted. It will run when the chat is ready.' : mode === 'steer' ? 'Steer delivered to the running response.' : 'Response started.');
  } catch (e) { composerAttempts.failure(attempt); notice(e.message, true); }
  finally { renderHeader(); }
}
wireComposer(renderHeader);
wireUsage(api);
async function recoverStops(threadId) {
  if (!threadId) return;

  if (stopRecoveries.has(threadId)) return stopRecoveries.get(threadId);

  const loading = Promise.resolve()
    .then(async () => {
      let failure;

      do {
        stopRecoveryAgain.delete(threadId);

        try {
          const saved = await api(
            '/api/threads/' + encodeURIComponent(threadId) + '/stop-attempts'
          );

          stopAttempts.recover(threadId, saved.data);

          stopRecoveryLimits.set(threadId, {
            truncated: Boolean(saved.truncated),
            legacyUnknown: Number(saved.legacyUnknown) || 0
          });

          failure = null;
        } catch (error) {
          failure = error;
        }
      } while (stopRecoveryAgain.has(threadId));

      if (failure) throw failure;

      stopRecoveryErrors.delete(threadId);
      stopRecoveryReady.add(threadId);
    })
    .catch(() => {
      stopRecoveryErrors.add(threadId);
      stopRecoveryReady.delete(threadId);
    })

    .finally(() => {
      if (stopRecoveries.get(threadId) === loading) stopRecoveries.delete(threadId);
      renderHeader();
    });

  stopRecoveries.set(threadId, loading);
  return loading;
}

function refreshStopReceipts(threadId) {
  if (!threadId) return;

  stopRecoveryReady.delete(threadId);

  if (stopRecoveries.has(threadId)) stopRecoveryAgain.add(threadId);

  return recoverStops(threadId);
}

async function retryStop(requestId) {
  const attempt = stopAttempts.retry(requestId);

  if (attempt) await deliverStop(attempt);
}

async function deliverStop(attempt, { newIntent = false } = {}) {
  renderHeader();

  try {
    await api(attempt.path, attempt.body);

    stopAttempts.success(attempt);

    if (state.threadId === attempt.threadId) {
      const currentTarget = state.detail?.activeTurn?.id || null;

      const earlier = (attempt.body.turnId ?? null) !== currentTarget;

      notice(
        'Stop requested.' +
          (earlier ? ' It applies to the earlier response.' : '') +
          (newIntent ? ' Unconfirmed Stops are kept.' : '')
      );
    }
  } catch (error) {
    stopAttempts.failure(attempt);

    if (state.threadId === attempt.threadId) {
      const currentTarget = state.detail?.activeTurn?.id || null;

      const current =
        state.detail?.controlled &&
        (state.detail.activeTurn || state.detail.goal?.status === 'active') &&
        (attempt.body.turnId ?? null) === currentTarget;

      const hint = current
        ? ' More actions offers ' +
          (currentTarget ? 'Stop current response' : 'Pause current goal') +
          ' separately.'
        : '';

      notice(error.message + hint, true);
    }
  } finally {
    renderHeader();
  }
}

async function requestStop({ newIntent = false } = {}) {
  if (
    !state.detail?.controlled ||
    (!state.detail.activeTurn && state.detail.goal?.status !== 'active')
  )
    return;

  const target = { threadId: state.threadId, turnId: state.detail.activeTurn?.id || null };

  if (
    newIntent &&
    !stopAttempts
      .forThread(target.threadId)
      .some(
        (attempt) => attempt.status === 'unknown' && (attempt.body.turnId ?? null) === target.turnId
      )
  )
    return;

  const key = JSON.stringify([target.threadId, target.turnId]);

  if (stopChecks.has(key) || stopAttempts.pendingFor(target.threadId, target.turnId)) return;

  stopChecks.set(key, target);

  renderHeader();

  try {
    if (
      !stopAttempts.find(target.threadId, target.turnId) &&
      !stopRecoveryReady.has(target.threadId)
    )
      await recoverStops(target.threadId);

    if (
      !stopAttempts.find(target.threadId, target.turnId) &&
      !stopRecoveryReady.has(target.threadId)
    )
      throw Error(
        'Saved Stop checks could not load. The original request is kept; retry the check before stopping again.'
      );

    const attempt = newIntent
      ? stopAttempts.beginNew(target.threadId, target.turnId)
      : stopAttempts.begin(target.threadId, target.turnId);

    if (attempt) await deliverStop(attempt, { newIntent });
  } catch (error) {
    if (state.threadId === target.threadId) notice(error.message, true);
  } finally {
    if (stopChecks.get(key) === target) stopChecks.delete(key);

    renderHeader();
  }
}

$('stop').onclick = () => requestStop();

$('resume-goal').onclick = async () => {
  if (busy) return; busy = true; renderHeader();
  try {
    await api(`/api/threads/${state.threadId}/resume-goal`, { requestId: id() });
    notice('Goal resumed on your PC.'); await refreshDetail();
  } catch (e) { notice(e.message, true); }
  finally { busy = false; renderHeader(); }
};
$('use-native-draft').onclick=async()=>{
  const session=composerDrafts.current;if(!session?.loaded)return;
  if($('message').value.length){notice('Your phone draft is already filled. Clear it before copying the VS Code draft.',true);return;}
  try{
    if(session.saving)await session.saving;
    if(composerDrafts.current!==session||$('message').value.length)return;
    const changeAtRead=session.changeVersion??session.edits;
    const value=await api('/api/threads/'+session.threadId+'/draft'),draft=value.nativeDraft;
    if(composerDrafts.current!==session||(session.changeVersion??session.edits)!==changeAtRead||$('message').value.length||!draft||typeof draft.text!=='string'||(!draft.text&&!['uncertain','conflict'].includes(value.draft?.nativeSync))||draft.hasRichContext)return;
    session.nativeRevision=draft.revision??null;
    if(value.nativeWritable&&attachments.ids().filter(Boolean).length===0){session.expectedRevision=value.draft?.revision??null;session.adoptNative=true;}
    $('message').value=draft.text;$('message').dispatchEvent(new Event('input',{bubbles:true}));$('message').focus();
    if(session.adoptNative)await composerDrafts.leave(id());
  }catch(error){notice(error.message,true);}
};
function newChat() { $('new-dialog').showModal(); modelControls.prepareNew(); $('first-message').focus(); }
$('new-chat').onclick = newChat; $('empty-new').onclick = newChat; $('cancel-new').onclick = () => $('new-dialog').close();
$('create-form').addEventListener('submit', async e => {
  e.preventDefault(); if (busy) return; busy = true; $('create').disabled = true;
  try {
    const result = await api('/api/threads', { requestId: id(), workspace: $('workspace').value, title: $('title').value, text: $('first-message').value, planMode:$('new-plan-mode').checked,...modelControls.newSelection() });
    $('new-dialog').close(); $('title').value = ''; $('first-message').value = ''; $('new-plan-mode').checked=false; await openThread(result.threadId); notice('Started on your PC.');
  } catch (e) {
    if (e.threadId) { $('new-dialog').close(); await openThread(e.threadId); }
    notice(e.message, true);
  } finally { busy = false; $('create').disabled = false; renderHeader(); }
});

function scheduleTimeLabel(job) {
  return new Intl.DateTimeFormat('en-GB', { timeZone:job.timeZone, dateStyle:'medium', timeStyle:'short' }).format(new Date(job.dueAt)) + ` · ${job.timeZone}`;
}
function scheduleExplanation() {
  $('schedule-explanation').textContent = $('schedule-mode').value === 'queue'
    ? 'Queue at this time. The message runs when the chat is ready. If the PC is offline, it waits until it reconnects.'
    : 'Steer the response running at delivery time. It is not sent if the chat is idle, live control is unavailable, or the PC is over a minute late.';
}
let scheduleResetVersion=0;
function scheduleImageLabel(ids) {
  return ids.length === 1 ? '1 image attached' : ids.length + ' images attached';
}
function openSchedule(job = null) {
  scheduleResetVersion++;
  const threadId = job?.threadId || state.threadId;
  if (!threadId) return;
  const media = job ? (job.attachments ?? []) : attachments.ids();
  if (!job && (attachments.uploading() || media.some(id => !id))) {
    notice('Wait for your photos to finish uploading before scheduling.', true);
    return;
  }
  if ($('schedules-dialog').open) $('schedules-dialog').close();
  const timeZone = job?.timeZone || (state.status?.timeZoneConfigured ? state.status.timeZone : suggestedScheduleZone(state.status?.timeZone || 'UTC'));
  const now = new Date(Date.now() + (state.clockOffset || 0));
  scheduleDraft = { threadId, id:job?.id || null, timeZone, composerText:job ? null : $('message').value };
  $('schedule-heading').textContent = job?.needsAccountReview ? 'Review scheduled message' : job ? 'Edit scheduled message' : 'Schedule a message';
  $('schedule-chat').textContent = job?.threadTitle || state.detail?.thread.name || state.detail?.thread.preview || 'Local chat';
  scheduleDraft.attachments = [...media];
  scheduleDraft.session = composerDrafts.current;
  scheduleDraft.version = composerDrafts.current?.changeVersion;
  $('schedule-message').value = job?.text ?? $('message').value;
  $('schedule-message').required = !media.length;
  $('schedule-images').hidden = !media.length;
  $('schedule-images').textContent = media.length ? scheduleImageLabel(media) : '';
  $('schedule-time').value = job?.dueLocal || localScheduleValue(new Date(now.getTime()+5*60000),timeZone);
  $('schedule-time').min = localScheduleValue(now,timeZone);
  $('schedule-time').max = scheduleMaximum(now,timeZone);
  $('schedule-time').setCustomValidity('');
  $('schedule-when').value='custom';$('schedule-time').disabled=false;$('schedule-time').required=true;
  $('schedule-shortcut-note').textContent='Choose a time within one month.';
  $('schedule-mode').value = job?.mode || 'queue';
  $('schedule-time-zone').replaceChildren(...scheduleZones(timeZone).map(zone=>{const option=document.createElement('option');option.value=option.textContent=zone;return option;}));
  $('schedule-time-zone').value=timeZone;
  $('schedule-zone').textContent = job?'This message keeps its saved time zone.':'Your phone’s time zone is suggested. You can choose another.';
  if (job?.needsAccountReview) {
    $('schedule-zone').textContent = 'Check the Codex account and workspace on your PC. Saving will use that account. If the time has passed, choose Now or a new time.';
  }
  $('save-schedule').textContent = job?.needsAccountReview ? 'Schedule with current account' : job ? 'Save changes' : 'Schedule';
  $('save-schedule').disabled=false;
  $('schedule-error').hidden = true; scheduleExplanation();
  $('schedule-dialog').showModal(); $('schedule-message').focus();
}
$('schedule').onclick = () => openSchedule();
$('schedule-mode').onchange = scheduleExplanation;
$('schedule-time-zone').onchange=()=>{
  if(!scheduleDraft)return;
  scheduleResetVersion++;
  scheduleDraft.timeZone=$('schedule-time-zone').value;
  const now=new Date(Date.now()+(state.clockOffset||0)),field=$('schedule-time');
  field.min=localScheduleValue(now,scheduleDraft.timeZone);field.max=scheduleMaximum(now,scheduleDraft.timeZone);
  field.setCustomValidity(field.value>field.max?'Schedule messages no more than one month ahead.':'');
  if($('schedule-when').value==='reset')$('schedule-when').onchange();
};
$('schedule-when').onchange=async()=>{
  const version=++scheduleResetVersion,draft=scheduleDraft,choice=$('schedule-when').value;if(!draft)return;
  $('save-schedule').disabled=scheduleSaving;
  const immediate=choice==='now';$('schedule-time').disabled=immediate;$('schedule-time').required=!immediate;
  $('schedule-time').setCustomValidity('');
  $('schedule-shortcut-note').textContent=immediate?'Send as soon as the PC and chat are ready.':'Choose a time within one month.';
  if(choice!=='reset')return;
  $('save-schedule').disabled=true;$('schedule-shortcut-note').textContent='Checking usage reset…';
  try{
    const {windows}=await api('/api/usage');if(scheduleDraft!==draft||version!==scheduleResetVersion||$('schedule-when').value!=='reset')return;
    const reset=creditsResetTime(windows,Date.now()+(state.clockOffset||0));
    if(!reset)throw Error('Usage reset time is unavailable. Choose a custom date and time.');
    const value=localScheduleValue(new Date(reset),draft.timeZone);
    if(value>$('schedule-time').max)throw Error('Usage reset is more than one month away. Choose a custom date and time.');
    $('schedule-time').value=value;$('schedule-shortcut-note').textContent='One minute after the next reset, or after all exhausted limits reset.';
  }catch(e){if(scheduleDraft===draft&&version===scheduleResetVersion&&$('schedule-when').value==='reset'){$('schedule-when').value='custom';$('schedule-shortcut-note').textContent=e.message;}}
  finally{if(version===scheduleResetVersion&&!scheduleSaving)$('save-schedule').disabled=false;}
};
$('schedule-time').oninput=()=>{scheduleResetVersion++;$('save-schedule').disabled=scheduleSaving;$('schedule-when').value='custom';$('schedule-shortcut-note').textContent='Choose a time within one month.';const field=$('schedule-time');field.setCustomValidity(field.value>field.max?'Schedule messages no more than one month ahead.':'');};
$('cancel-schedule-dialog').onclick = () => { if (!scheduleSaving) $('schedule-dialog').close(); };
$('schedule-form').addEventListener('submit', async e => {
  e.preventDefault(); if (scheduleSaving || !scheduleDraft) return;
  scheduleSaving = true; $('save-schedule').disabled = true; $('cancel-schedule-dialog').disabled = true; $('schedule-error').hidden = true;
  const draft = { ...scheduleDraft };
  try {
    if($('schedule-when').value!=='now'&&$('schedule-time').value>$('schedule-time').max)throw Error('Schedule messages no more than one month ahead.');
    const endpoint = draft.id ? `/api/schedules/${draft.id}/update` : '/api/schedules';
    await api(endpoint, { requestId:id(), threadId:draft.threadId, text:$('schedule-message').value, mode:$('schedule-mode').value,
      ...(draft.attachments.length ? {attachments:draft.attachments} : {}),
      dueLocal:$('schedule-time').value, timeZone:draft.timeZone, timing:$('schedule-when').value==='now'?'now':'custom' });
    $('schedule-dialog').close();
    if (!draft.id && draft.threadId === state.threadId && $('message').value === draft.composerText &&
        draft.session === composerDrafts.current && draft.version === composerDrafts.current?.changeVersion &&
        JSON.stringify(attachments.ids()) === JSON.stringify(draft.attachments)) {
      attachments.clear(draft.attachments);
      $('message').value = '';
      composerDrafts.touch();
      renderHeader();
    }
    await refreshSchedules(); $('scheduled-panel').open = true;
    notice(draft.id ? 'Scheduled message updated.' : 'Message scheduled on your PC.');
  } catch (e) { $('schedule-error').textContent = e.message; $('schedule-error').hidden = false; }
  finally { scheduleSaving = false; $('save-schedule').disabled = false; $('cancel-schedule-dialog').disabled = false; }
});

function renderSchedules(container, jobs, global = false) {
  const signature = JSON.stringify(jobs);
  if (container.dataset.signature === signature) return;
  container.dataset.signature = signature; container.replaceChildren();
  if (!jobs.length) { container.append(el('p','muted',container.id==='delivery-history-items'?'No history yet.':'No messages scheduled.')); return; }
  for (const job of jobs) {
    const card = el('article','schedule-card'); card.dataset.scheduleId = job.id;
    card.append(el('h3','', `${job.mode === 'queue' ? 'Queue' : 'Steer'} · ${scheduleTimeLabel(job)}`));
    if (global) card.append(el('p','',job.threadTitle));
    const label = job.needsAccountReview ? 'On hold · Check account' :
      job.waitingForEditor ? 'Waiting for VS Code…' : job.waitingForPc ? 'Waiting for PC' : ({ scheduled:'Scheduled', dispatching:'Delivering…', delivered:job.mode === 'queue' ? 'Queued' : 'Steered', failed:'Not delivered', unknown:'Delivery uncertain', cancelled:'Cancelled' }[job.status] || job.status);
    card.append(el('p','schedule-status',label),el('p','',job.text.length > 200 ? job.text.slice(0,200)+'…' : job.text));
    if (job.attachments?.length) card.append(el('p','muted',scheduleImageLabel(job.attachments)));
    if (job.text.length > 200) { const details = el('details'); details.append(el('summary','','Full message'),el('pre','',job.text)); card.append(details); }
    if (job.error) card.append(el('p','schedule-error',job.error));
    if (job.needsAccountReview) card.append(el('p','muted','This older schedule has no saved account. Review it before it can run.'));
    else if (job.preparationError) card.append(el('p','schedule-error',job.preparationError));
    const buttons = el('div','schedule-buttons');
    if (job.status === 'scheduled') {
      const edit = el('button','subtle',job.needsAccountReview ? 'Review schedule' : 'Edit'), cancel = el('button','subtle','Cancel');
      edit.type = cancel.type = 'button'; edit.onclick = () => openSchedule(job);
      cancel.onclick = async () => {
        cancel.disabled = true;
        try { await api(`/api/schedules/${job.id}/cancel`,{requestId:id()}); await refreshSchedules(); notice('Scheduled message cancelled.'); }
        catch (e) { notice(e.message,true); cancel.disabled = false; }
      };
      buttons.append(edit,cancel);
    }
    if (global) { const open = el('button','subtle','Open chat'); open.type='button'; open.onclick=()=>{$('schedules-dialog').close();openThread(job.threadId);};buttons.append(open); }
    card.append(buttons); container.append(card);
  }
}
async function refreshSchedules() {
  if (schedulesReading) { schedulesAgain = true; return; }
  schedulesReading = true; const requested = state.threadId;
  try {
    const all = $('schedules-dialog').open;
    const page = await api('/api/schedules' + (all || !requested ? '' : '?threadId='+encodeURIComponent(requested)));
    $('all-schedules').textContent = page.reviewCount > 0 ? `Schedules · ${page.reviewCount} on hold` : 'Schedules';
    if (all) { allScheduleJobs = page.data; renderSchedules($('all-scheduled-messages'),allScheduleJobs.filter(job=>['scheduled','dispatching','failed','unknown'].includes(job.status)),true); }
    if (requested === state.threadId) {
      scheduleJobs = page.data.filter(job=>job.threadId===requested);
      const pendingJobs=scheduleJobs.filter(job=>['scheduled','dispatching','failed','unknown'].includes(job.status));
      $('scheduled-panel').hidden=!pendingJobs.length;
      renderSchedules($('scheduled-messages'),pendingJobs);
      const pending = scheduleJobs.filter(j=>['scheduled','dispatching'].includes(j.status)).length;
      $('schedule-count').textContent = pending ? `(${pending})` : '';
    }
  } catch (e) {
    for (const target of [$('scheduled-messages'),...($('schedules-dialog').open?[$('all-scheduled-messages')]:[])]) { target.dataset.signature=''; target.replaceChildren(el('p','schedule-error',e.message)); }
  } finally { schedulesReading = false; if (schedulesAgain) { schedulesAgain = false; refreshSchedules(); } }
}
$('all-schedules').onclick = async () => { $('schedules-dialog').showModal(); await refreshSchedules(); };
$('delivery-history').onclick=async()=>{
  await refreshSchedules();
  renderSchedules($('delivery-history-items'),scheduleJobs.filter(job=>['delivered','cancelled'].includes(job.status)));
  $('history-dialog').showModal();
};
$('close-history').onclick=()=>$('history-dialog').close();
$('close-schedules').onclick = () => $('schedules-dialog').close();
$('export-schedule-audit').onclick=async()=>{
  const button=$('export-schedule-audit');button.disabled=true;
  try{
    const audit=await api('/api/schedules/audit'),url=URL.createObjectURL(new Blob([JSON.stringify(audit,null,2)],{type:'application/json'}));
    const link=document.createElement('a');link.href=url;link.download='bridge-schedule-audit-'+new Date().toISOString().slice(0,10)+'.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(error){notice(error.message,true);}finally{button.disabled=false;}
};
function closeTransport() {
  socket?.close(); socket = null;
  clearTimeout(fallback?.confirmationTimer);
  fallback?.close(); fallback = null;
  streamConnected = false;
}
const narrowScreen = mobileLayout;
function refreshVisibleThreads() {
  if (!narrowScreen.matches || !$('app').classList.contains('chat-open')) return refreshThreads();
  return Promise.resolve();
}
narrowScreen.addEventListener('change',() => {
  if (!narrowScreen.matches && !$('app').hidden) refreshThreads().catch(() => {});
});
function listChanged() {
  if (listTimer) return;
  listTimer = setTimeout(() => { listTimer = null; refreshVisibleThreads().catch(() => {}); },180);
}
function receiveEvent(m) {
  if (state.phoneAccessDisabled) return;
  const p = m.params || {};
  if(m.method==='bridge/stopAttemptsChanged'){if(p.threadId===state.threadId)refreshStopReceipts(p.threadId);return;}
  if(m.method==='bridge/composerAttemptsChanged'){if(p.threadId===state.threadId){if(composerRecoveries.has(p.threadId))composerRecoveryAgain.add(p.threadId);recoverComposerMessages(p.threadId,composerDrafts.current);}return;}
  if(m.method==='bridge/devicesChanged'){
    if(p.deviceId===deviceIdentity.current?.id){deviceIdentity.invalidate();deviceIdentity.ensure().catch(error=>notice(error.message,true));}
    if($('devices-dialog').open)deviceViews.refresh().catch(()=>{});
    return;
  }
  if(m.method==='bridge/attention'){ $('attention-unavailable').textContent='Some chats could not be checked. Reconnecting…';$('attention-unavailable').hidden=Boolean(state.threadId)||!p.incomplete;homeAttention.receive(p,{home:!state.threadId});renderThreads();return;}
  if(m.method==='bridge/attentionUnavailable'){if(!state.threadId)$('attention-unavailable').hidden=false;return;}
  if (m.method === 'bridge/threadsChanged') { if(p.statusUnavailableFor)staleThreadStatuses(p.statusUnavailableFor);listChanged(); return; }
  if(m.method==='bridge/ownerChanged'){staleThreadStatuses(p.threadId);if(p.threadId===state.threadId){suspendQueue();streamConnected=false;renderHeader();}listChanged();return;}
  if (m.method === 'bridge/schedulesChanged') { refreshSchedules().catch(() => {}); return; }
  if (m.method === 'bridge/connected') {
    refreshStopReceipts(state.threadId);
    refreshStatus().then(() => Promise.all([refreshVisibleThreads(),refreshSchedules(),refreshAttention()])).catch(() => {}); return;
  }
  if (m.method === 'bridge/disconnected' || m.method === 'bridge/streamError') {
    if(m.method==='bridge/disconnected')suspendQueue();
    staleThreadStatuses(m.method==='bridge/streamError'?p.threadId:undefined);streamConnected = false; renderHeader(); return;
  }
  if (!state.threadId || (p.threadId || p.thread?.id) !== state.threadId) return;
  if(m.method==='bridge/supervisorChanged'){supervisorUI.receive(p.group);return;}
  if(m.method==='bridge/childStreamLimit'){notice('Some child outputs exceed the live subscription limit.',true);return;}
  if(m.method==='bridge/agentOutput'||m.method==='bridge/supervisorActivity'||m.method==='bridge/childTranscript'){childChats.event(m);return;}
  if(m.method==='bridge/queueDeferred'){notice(p.message||'Queue recovery needs attention. Your message was kept.',true);return;}
  live.envelope(m);
  if (m.method === 'bridge/queueSnapshot') {
    if(state.detail?.streamId===m.streamId && state.detail?.queueRevision>m.revision)return;
    if(pushedQueue?.streamId===m.streamId && pushedQueue?.revision>m.revision)return;
    pushedQueue = {streamId:m.streamId,revision:m.revision,queue:p.queue};
    if (state.detail) {
      state.detail.queue = p.queue;
      state.detail.queueRevision = m.revision;
      queuedMessages.fresh({...state.detail,items:[...items.values()]});
    }
    return;
  }
  if (m.method === 'bridge/threadPatch') {
    if (!state.detail || state.detail.historyView !== 'saved') { subscribe(); return; }
    streamConnected = true;
    applyDetail({...state.detail,...p.detail,items:p.detail.items || [],partialItems:true,revision:m.revision,streamId:m.streamId}); return;
  }
  if (m.method === 'bridge/threadSnapshot') {
    streamConnected = true; applyDetail({...p.detail,revision:m.revision,streamId:m.streamId});childChats.refreshAll();supervisorUI.refresh(); return;
  }
  if (m.method === 'bridge/requestResolved') { pendingRequests.resolve(p.id); renderHeader(); }
  if (live.event(m)) renderStreamedMessages(p.itemId || p.item?.id);
  if (state.detail && ['turn/started','turn/completed'].includes(m.method)) {
    state.detail.activeTurn = m.method === 'turn/started' ? p.turn : null;
    state.detail.reviewRequired = m.method === 'turn/completed' && isContinuableNativeReview(p.turn);
    if (p.turn?.id) state.detail.turns = [p.turn, ...(state.detail.turns || []).filter(t => t.id !== p.turn.id)];
    live.turnRevision = m.revision; renderHeader();
    if (m.method === 'turn/completed' && isNativePrecaution(p.turn)) refreshDetail().catch(() => {});
  }
}
function subscribe() {
  if (state.phoneAccessDisabled) return;
  const transport = socket, generation = viewGeneration;
  const threadId = state.threadId;
  const current = () => transport === socket && generation === viewGeneration && threadId === state.threadId;
  transport.request({subscribe:threadId,patches:true}).then(reply => {
    if (!current()) return;
    if (reply?.threadId !== threadId) { transport.retire(); return; }
    connectedTransport();
  }, e => {
    if (!current() || e.network) return;
    if (e.code==='phone_access_disabled') return showPhoneDisabled();
    if (e.code==='restore_review_required') return showRecovery(e.code);
    if (e.status===401) return showLogin();
    if (e.status===426) return showRecovery('protocol_mismatch');
    if ([502,503,504].includes(e.status)) { transport.retire(); return; }
    notice(e.message,true);
  });
}
function connectedTransport() {
  clearTimeout(reconnectTimer);
  reconnectTimer=null;
  state.reconnectFailures=0;
  streamConnected=true;
  renderHeader();
}
function startFallback() {
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  clearTimeout(fallback?.confirmationTimer);
  fallback?.close();
  const source = fallback = new EventSource('/api/events'+(state.threadId ? '?threadId='+encodeURIComponent(state.threadId) : ''));
  // The PC emits streamConnected immediately. A proxy may open but buffer the stream.
  source.confirmationTimer = setTimeout(() => {
    if (source !== fallback) return;
    closeTransport();
    connectionLost();
  }, 8000);
  source.onmessage = ({data}) => {
    if (source !== fallback) return;
    const event = JSON.parse(data);
    // A snapshot-first stream also proves that the selected chat is available.
    // Refresh missed receipts once per connection, never once per snapshot.
    const confirmed = event.method==='bridge/streamConnected' ||
      (event.method==='bridge/threadSnapshot' && state.threadId && event.params?.detail);
    if (source.confirmationTimer != null && confirmed && event.params?.threadId===state.threadId) {
      clearTimeout(source.confirmationTimer);
      source.confirmationTimer = null;
      connectedTransport();
      refreshStopReceipts(state.threadId);
      refreshVisibleThreads().catch(() => {});
      refreshSchedules().catch(() => {});
      refreshAttention();
    }
    receiveEvent(event);
  };
  source.onerror = () => { if (source === fallback) { closeTransport(); connectionLost(); } };
}
function connectEvents() {
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  if (socket?.ready) { subscribe(); return; }
  if (socket) return;
  if (fallback) { startFallback(); return; }
  let opened = false;
  const transport = socket = new LiveSocket(receiveEvent,() => {
    if (state.phoneAccessDisabled || socket !== transport) return;
    opened = true; subscribe();
    refreshStopReceipts(state.threadId);
    refreshVisibleThreads().catch(() => {}); refreshSchedules().catch(() => {});refreshAttention();
  },reason => {
    if (socket !== transport) return;
    socket = null;
    if (reason==='protocol_mismatch') { showRecovery('protocol_mismatch'); return; }
    if (opened) connectionLost(); else startFallback();
  });
}
async function boot() {
  if (booting || state.phoneAccessDisabled || state.recoveryCode) return;
  booting = true;
  try {
    await refreshStatus();
    if (state.phoneAccessDisabled || state.recoveryCode) return;
    $('login').hidden = true; $('app').hidden = false; initialized = true;
    const selected = new URLSearchParams(location.search).get('chat');
    if (selected) await openThread(selected); else connectEvents();
  } catch (e) {
    if(state.recoveryCode)return;
    if(e.network||[502,503,504].includes(e.status))connectionLost();
    else if($('app').hidden&&e.status!==401){showLogin();$('login-error').textContent=e.message;}
    else if($('login').hidden)notice(e.message,true);
  }
  finally { booting = false; }
}
function suspendQueue() {
  pushedQueue=null;
  queuedMessages.suspend();
}
function connectionLost() {
  suspendQueue();
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  staleThreadStatuses();streamConnected = false; $('host-label').textContent = 'Reconnecting…'; $('connection-dot').classList.remove('connected'); renderHeader();
  if ($('app').hidden) { $('login').hidden = true; $('reconnecting').hidden = false; }
  scheduleReconnect();
}
function scheduleReconnect(delay) {
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  if (delay===0) {
    // Safari can deliver pageshow, online and visibilitychange together.
    if (state.checkingConnection) return;
    clearTimeout(reconnectTimer);
  } else {
    if (reconnectTimer) return;
    const failures=state.reconnectFailures || 0;
    const ceiling=Math.min(30000,1200 * 2 ** failures);
    delay=Math.floor(ceiling * (0.5 + Math.random() / 2));
    state.reconnectFailures=Math.min(failures+1,5);
  }
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (state.phoneAccessDisabled || state.recoveryCode) return;
    state.checkingConnection=true;
    try {
      if (pairToken) await login(pairToken);
      else if (!initialized || $('app').hidden) await boot();
      else {
        await refreshStatus();
        if (!$('app').hidden) connectEvents();
      }
    } catch (e) {
      if (e.network || [502,503,504].includes(e.status)) scheduleReconnect();
    } finally { state.checkingConnection=false; }
  },delay);
}
function maybeUpdate(){
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  if ($('queue-edit').open || pendingQueueActions.size || composerAttempts.size) return;
  if(updating||!loadedBuild||loadedBuild.includes('__')||!state.status?.buildId||state.status.buildId===loadedBuild)return;
  pendingBuild=true;
  const answers=[...$('approvals').querySelectorAll('input,textarea')].some(input=>['radio','checkbox'].includes(input.type)?input.checked:Boolean(input.value));
  if(booting||busy||$('message').value||answers||document.querySelector('dialog[open]'))return;
  updating=true;location.reload();
}
$('message').addEventListener('input',()=>{if(pendingBuild)setTimeout(maybeUpdate,500);});
function foreground() {
  if (state.phoneAccessDisabled || state.recoveryCode) return;
  if ($('app').hidden) { if ($('login').hidden) scheduleReconnect(0); return; }
  if (fallback) closeTransport();
  if (!socket?.ready) { scheduleReconnect(0); return; }
  // An iOS tab may wake with a half-open connection. A single status request
  // checks it immediately; the request deadline drives recovery if needed.
  refreshStatus().then(() => { subscribe(); listChanged(); refreshSchedules(); }).catch(() => {});
}
document.addEventListener('visibilitychange',() => { if (!document.hidden) foreground();else leaveDraft(); });
fitPhoneViewport($('message'));
window.addEventListener('online',foreground);
window.addEventListener('pageshow',event => { if (event.persisted) foreground(); });
window.dispatchEvent(new Event('codex-phone-control-started'));
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.has('token')) {
  const token = fragment.get('token'); history.replaceState(null, '', location.pathname + location.search);
  login(token).catch(e => { if(!e.network){showLogin(); $('login-error').textContent = e.message;} });
} else boot();
if('serviceWorker' in navigator){
  navigator.serviceWorker.register('/sw.js',{updateViaCache:'none'}).then(registration=>{
    if(!registration)return;
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)registration.update().catch(()=>{});});
  }).catch(()=>{});
}
