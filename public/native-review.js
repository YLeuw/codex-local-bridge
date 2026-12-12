import {isContinuableNativeReview,isNativePrecaution} from './review-state.js';

// Only the latest authoritative turn can establish a current safety review.
// Never infer one from text, an ordinary approval, or a historical failed turn.
export function nativeReview(turns, available) {
  const turn = turns?.[0];
  if (!isNativePrecaution(turn)) return null;
  const explanation = turn.error?.misalignment?.detailedExplanation;
  const paused = isContinuableNativeReview(turn);
  const terminal = !paused && typeof explanation === 'string' && explanation.trim().length > 0;
  if (!paused && (available !== true || terminal)) return null;
  return {
    turnId: turn.id,
    kind: 'native-safety-review',
    explanation: typeof explanation === 'string' && explanation.trim() ? explanation : null
  };
}

export function installNativeReview(getDetail, api, refresh, changed = () => {}) {
  const byId = id => document.getElementById(id);
  const dialog = byId('native-review-dialog'), findings = byId('native-review-findings');
  const message = byId('native-review-help'), acknowledgment = byId('native-review-ack');
  const confirm = byId('continue-native-review'), sendToChat = byId('send-review-to-chat'), open = byId('review-findings');
  const shown = new Set();
  let key = '', generation = 0, review = null, loading = false, sending = false, findingsKey = '';
  const currentKey = () => { const d = getDetail(); const r = nativeReview(d?.turns, d?.reviewRequired); return r ? d.thread.id + ':' + r.turnId : ''; };
  function controls() { byId('refresh-native-review').hidden = loading || review?.canContinue === true && review?.canSendToChat === true; acknowledgment.disabled = loading || sending || review?.canContinue !== true; confirm.disabled = loading || sending || review?.canContinue !== true || !acknowledgment.checked || key !== currentKey(); sendToChat.disabled = confirm.disabled || review?.canSendToChat !== true; }
  async function load() {
    const mine = ++generation, detail = getDetail(), expected = key;
    const knownFindings = nativeReview(detail?.turns, detail?.reviewRequired)?.explanation || (findingsKey === expected ? findings.textContent : '');
    review = null; acknowledgment.checked = false; findings.textContent = knownFindings; findingsKey = expected; loading = true;
    message.textContent = 'Loading the native review…'; controls();
    try {
      const result = await api('/api/threads/' + detail.thread.id + '/review');
      if (mine !== generation || expected !== currentKey()) return;
      review = result.review;
      if (review?.turnId !== nativeReview(getDetail()?.turns, getDetail()?.reviewRequired)?.turnId) review = null;
      findings.textContent = review?.explanation || knownFindings;
      message.textContent = review?.canContinue === true
        ? 'Read the complete findings, then decide whether it is safe to continue this chat.'
        : 'This chat is paused. Native continuation is temporarily unavailable; you can read the findings and refresh the connection.';
    } catch {
      if (mine === generation && expected === currentKey()) {
        review = null;
        message.textContent = 'This chat is paused. Native continuation is temporarily unavailable; refresh to try again. Your decision has not been sent.';
      }
    }
    finally { if (mine === generation) { loading = false; controls(); } }
  }
  function show() { if (!currentKey()) return; void load(); if (!dialog.open) dialog.showModal(); }
  open.onclick = show;
  byId('close-native-review').onclick = () => dialog.close();
  byId('refresh-native-review').onclick = show;
  acknowledgment.onchange = controls;
  dialog.addEventListener('close', () => {
    // close is queued: the dialog may already belong to a newly opened review.
    if (dialog.open) return;
    generation++; loading = false; acknowledgment.checked = false; controls();
  });
  async function submit(action) {
    if (confirm.disabled || action==='send-to-chat'&&sendToChat.disabled) return;
    const selected = review, threadId = getDetail().thread.id, expected = key, mine = generation;
    sending = true; controls();
    message.textContent = 'Confirming your decision in Codex…';
    try {
      const result = await api('/api/threads/' + threadId + '/review', {requestId:crypto.randomUUID(),turnId:selected.turnId,revision:selected.revision,acknowledged:true,action});
      if (mine !== generation || expected !== currentKey()) return;
      if (result.status !== 'continued') throw Error('Native continuation was not confirmed. Check the chat before retrying.');
      dialog.close(); await refresh();
    } catch (error) {
      if (mine !== generation || expected !== currentKey()) return;
      review = null; acknowledgment.checked = false;
      message.textContent = error.message + ' The decision will not be automatically repeated. Refresh the review before taking any further action.';
    } finally { sending = false; controls(); }
  }
  confirm.onclick = () => submit('continue');
  sendToChat.onclick = () => submit('send-to-chat');
  return () => {
    const next = currentKey();
    if (next === key) return;
    key = next; generation++; review = null; loading = false; acknowledgment.checked = false; controls();
    if (dialog.open) {
      if (!next) dialog.close();
      else { findings.textContent = ''; message.textContent = 'This review is no longer current. Close this dialog and check the latest chat state.'; }
    }
    if (next && !shown.has(next)) { shown.add(next); show(); }
  };
}
