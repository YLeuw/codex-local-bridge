import {nativeReview} from './native-review.js';
const byId = id => document.getElementById(id);
const field = byId('message');
const form = byId('composer');
const menu = byId('composer-options');
const more = byId('composer-more');
const send = byId('queue');
const steer = byId('steer');
const stop = byId('stop');

export function closeComposerOptions() {
  menu.hidden = true;
  more.setAttribute('aria-expanded', 'false');
}

export function renderComposer(detail, busy, stopping, retryFor=()=>null) {
  const draft = Boolean(field.value.trim() || Number(form.dataset.imageCount));
  const review = Boolean(nativeReview(detail?.turns, detail?.reviewRequired));
  busy ||= form.dataset.uploading==='true';
  const active = Boolean(detail?.activeTurn);
  const canSteer = Boolean(detail?.controlled && active);
  const canStop = Boolean(detail?.controlled && (active || detail.goal?.status === 'active'));
  const queue = Boolean(detail && (!detail.controlled || active));
  const steerFirst = canSteer && localStorage.getItem('bridge-follow-up') === 'steer';
  const resume = detail?.controlled && !active && !draft && !canStop && detail.turns?.[0]?.status === 'interrupted';
  const primary = resume ? 'resume' : queue ? steerFirst ? 'steer' : 'queue' : 'start';
  const original=retryFor(resume?'Continue.':field.value,primary==='resume'?'start':primary);
  const retry=original?.status==='unknown'?original:null;
  const completed=original?.status==='complete'?original:null;
  const label = completed?'Confirm original delivery':retry?'Retry original '+({queue:'Queue',steer:'Steer',start:'send',auto:'send'})[retry.body.mode]+' message':{resume:'Resume',queue:'Queue message',steer:'Steer',start:'Send message'}[primary];
  const touch=matchMedia('(pointer:coarse)').matches;
  send.hidden = canStop && (!draft || busy);
  send.disabled = review || !detail || busy || (!draft && !resume);
  send.dataset.action = retry?retry.body.mode:primary;
  send.value = completed?'confirm:'+completed.body.requestId:retry?'retry:'+retry.body.requestId:primary;
  send.setAttribute('aria-label', label);
  send.title = label + (touch?'':' (Enter)');
  const alternate=steerFirst?'queue':'steer',previous=retryFor(field.value,alternate);
  const alternateRetry=previous?.status==='unknown'?previous:null;
  steer.value = alternateRetry?'retry:'+alternateRetry.body.requestId:alternate;
  byId('alternate-label').textContent = alternateRetry?'Retry original '+(alternate==='steer'?'Steer':'Queue'):steerFirst ? 'Queue instead' : 'Steer now';
  steer.hidden = (!canSteer&&!alternateRetry) || !draft;
  steer.disabled = review || (!canSteer&&!alternateRetry) || !draft || busy;
  const preference = byId('followup-preference');
  preference.hidden = !canSteer;
  preference.textContent = steerFirst ? 'Use Queue by default' : 'Use Steer by default';
  stop.hidden = !canStop || (draft && !busy);
  stop.disabled = stopping;
  const stopLabel = stopping ? 'Stopping…' : active ? 'Stop response' : 'Pause goal';
  stop.setAttribute('aria-label', stopLabel);
  stop.title = stopLabel;
  byId('schedule').disabled = !detail || busy;
  more.disabled = !detail;
  byId('delivery-note').textContent = touch
    ? 'Tap '+label+' to submit. Return adds a new line.'
    : canSteer
    ? label+' with Enter. More actions offers the other delivery mode.'
    : queue ? 'Enter queues a follow-up for this chat.' : 'Enter sends. Shift+Enter adds a new line.';
  if (review) byId('delivery-note').textContent = 'Review the flagged findings in the native app before continuing. Your draft is kept here.';
}

export function renderComposerAttempts(threadId,attempts,onRetry,blocked,onConfirm=()=>{},recovery={}) {
  const panel=byId('unconfirmed-panel'),list=byId('unconfirmed-messages');
  if(!panel||!list)return;
  if(panel.dataset.thread!==String(threadId||'')){panel.open=false;panel.dataset.thread=String(threadId||'');delete list.dataset.signature;}
  panel.hidden=!attempts.length&&!recovery.error;
  byId('unconfirmed-count').textContent=attempts.length?'('+attempts.length+')':'';
  const signature=JSON.stringify([attempts.map(attempt=>[attempt.body.requestId,attempt.status]),blocked,Boolean(recovery.error)]);
  if(list.dataset.signature===signature)return;list.dataset.signature=signature;list.replaceChildren();
  if(recovery.error){
    const error=document.createElement('p');error.textContent='Saved message checks could not load. Your original messages are kept.';
    const retry=document.createElement('button');retry.type='button';retry.className='subtle';retry.textContent='Retry saved message check';retry.onclick=recovery.retry;list.append(error,retry);
  }
  for(const attempt of attempts){
    const card=document.createElement('article');card.className='queued-card unconfirmed-card';card.dataset.requestId=attempt.body.requestId;
    const title=document.createElement('h4');title.textContent=({queue:'Queue',steer:'Steer',start:'Send',auto:'Send'})[attempt.body.mode]+' · '+(attempt.status==='pending'?'Sending…':attempt.status==='complete'?'Delivered':'Unconfirmed');
    const text=document.createElement('p');text.textContent=attempt.body.text||'[Photo message]';card.append(title,text);
    if(attempt.body.attachments.length){const photos=document.createElement('p');photos.className='muted';photos.textContent=attempt.body.attachments.length+' photo(s) retained for this message';card.append(photos);}
    const retry=document.createElement('button');retry.type='button';retry.className='subtle';retry.textContent=attempt.status==='complete'?'Confirm delivery':'Retry original message';retry.disabled=blocked||attempt.status==='pending';
    retry.onclick=()=>attempt.status==='complete'?onConfirm(attempt.body.requestId):onRetry(attempt.body.requestId);card.append(retry);list.append(card);
  }
}

export function renderCurrentStop(detail, available, pending, onChoose) {
  let action = byId('stop-current');
  if (!action) {
    action = document.createElement('button');
    action.id = 'stop-current';
    action.type = 'button';
    menu.append(action);
  }
  const active = Boolean(detail?.activeTurn);
  action.hidden =
    !available || !detail?.controlled || (!active && detail.goal?.status !== 'active');
  action.disabled = pending;
  action.textContent = active ? 'Stop current response' : 'Pause current goal';
  action.title = active
    ? 'Stop the response shown now. The earlier Stop stays unconfirmed.'
    : 'Pause the current goal. The earlier Stop stays unconfirmed.';
  action.onclick = onChoose;
}

export function renderStopAttempts(
  threadId,
  attempts,
  onRetry,
  recovery = {},
  canRetry = () => true
) {
  let panel = byId('unconfirmed-stops');
  if (!panel) {
    panel = document.createElement('details');
    panel.id = 'unconfirmed-stops';
    panel.className = 'queued-panel';
    const summary = document.createElement('summary');
    summary.textContent = 'Unconfirmed Stops';
    const list = document.createElement('div');
    list.id = 'unconfirmed-stop-list';
    panel.append(summary, list);
    byId('unconfirmed-panel').after(panel);
  }
  const list = byId('unconfirmed-stop-list');
  if (panel.dataset.thread !== String(threadId || '')) {
    panel.open = false;
    panel.dataset.thread = String(threadId || '');
    delete list.dataset.signature;
  }
  panel.hidden =
    !attempts.length && !recovery.error && !recovery.truncated && !recovery.legacyUnknown;
  const signature = JSON.stringify([
    attempts.map((attempt) => [
      attempt.body.requestId,
      attempt.status,
      canRetry(attempt.body.requestId)
    ]),
    Boolean(recovery.error),
    Boolean(recovery.truncated),
    recovery.legacyUnknown || 0
  ]);
  if (list.dataset.signature === signature) return;
  list.dataset.signature = signature;
  list.replaceChildren();
  if (recovery.error) {
    const error = document.createElement('p');
    error.textContent = 'Saved Stop checks could not load. Original requests are kept.';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'subtle';
    retry.textContent = 'Retry saved Stop check';
    retry.onclick = recovery.retry;
    list.append(error, retry);
  }
  if (recovery.truncated || recovery.legacyUnknown) {
    const limits = document.createElement('p');
    limits.className = 'muted';
    limits.textContent = recovery.legacyUnknown
      ? 'Some older Stops have no recoverable target. Check their status in VS Code before acting again.'
      : 'Only the most recent saved Stops are shown. Unresolved requests are listed first.';
    list.append(limits);
  }
  for (const attempt of attempts) {
    const card = document.createElement('article');
    card.className = 'queued-card';
    card.dataset.requestId = attempt.body.requestId;
    const title = document.createElement('h4');
    title.textContent = attempt.status === 'pending' ? 'Stop · Sending…' : 'Stop · Unconfirmed';
    const text = document.createElement('p');
    text.textContent = 'Retry uses the original Stop request.';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'subtle';
    retry.textContent = 'Retry original Stop';
    retry.disabled = attempt.status === 'pending' || !canRetry(attempt.body.requestId);
    retry.onclick = () => onRetry(attempt.body.requestId);
    card.append(title, text, retry);
    list.append(card);
  }
}

export function wireComposer(render) {
  byId('followup-preference').onclick=()=>{
    localStorage.setItem('bridge-follow-up',localStorage.getItem('bridge-follow-up')==='steer'?'queue':'steer');
    render();
  };
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  byId('steer-shortcut').textContent = mac ? '⌘⇧↵' : 'Ctrl+Shift+↵';
  steer.setAttribute('aria-keyshortcuts', mac ? 'Meta+Shift+Enter' : 'Control+Shift+Enter');
  field.addEventListener('input', render);
  field.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.altKey) return;
    if (matchMedia('(pointer:coarse)').matches && !event.ctrlKey && !event.metaKey) return;
    if (event.shiftKey && !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const action = event.shiftKey ? steer : send;
    if (!event.repeat && !action.disabled && !action.hidden) form.requestSubmit(action);
  });
  more.addEventListener('click', () => {
    if (!menu.hidden) return closeComposerOptions();
    menu.hidden = false;
    more.setAttribute('aria-expanded', 'true');
  });
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('.composer-tools')) closeComposerOptions();
  });
  document.addEventListener('focusin', event => {
    if (!menu.hidden && !event.target.closest('.composer-tools')) closeComposerOptions();
  });
  menu.addEventListener('click', () => closeComposerOptions());
  form.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) {
      closeComposerOptions();
      more.focus();
      event.preventDefault();
    }
  });
}

function windowLabel({minutes, period}) {
  if (!minutes) return period === 'primary' ? 'Primary limit' : 'Secondary limit';
  if (minutes === 10080) return 'Weekly limit';
  if (minutes % 1440 === 0) return minutes / 1440 + '-day limit';
  if (minutes % 60 === 0) return minutes / 60 + '-hour limit';
  return minutes + '-minute limit';
}

export function wireUsage(api) {
  const dialog = byId('usage-dialog');
  const content = byId('usage-content');
  const refresh = byId('refresh-usage');
  async function load() {
    if (refresh.disabled) return;
    refresh.disabled = true;
    content.textContent = 'Loading limits…';
    try {
      const { windows } = await api('/api/usage');
      content.replaceChildren();
      if (!windows.length) content.textContent = 'Codex has no usage limits to display for this account.';
      for (const window of windows) {
        const row = document.createElement('section');
        const label = document.createElement('h3');
        label.textContent = window.label + ' · ' + windowLabel(window);
        const percent = document.createElement('strong');
        percent.textContent = window.remainingPercent + '% left';
        const meter = document.createElement('meter');
        meter.min = 0;
        meter.max = 100;
        meter.value = window.remainingPercent;
        meter.setAttribute('aria-label', label.textContent + ' remaining');
        row.append(label, percent, meter);
        if (window.resetsAt) {
          const reset = document.createElement('small');
          const when = new Date(window.resetsAt * 1000);
          reset.textContent = 'Resets ' + when.toLocaleString(undefined, {dateStyle:'medium', timeStyle:'short'});
          row.append(reset);
        }
        content.append(row);
      }
    } catch {
      content.textContent = 'Usage is unavailable. Try refreshing.';
    } finally {
      refresh.disabled = false;
    }
  }
  for (const id of ['sidebar-usage']) byId(id).onclick = () => {
    dialog.showModal();
    load();
  };
  byId('close-usage').onclick = () => dialog.close();
  refresh.onclick = load;
}
