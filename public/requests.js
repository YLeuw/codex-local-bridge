import {reviewPermissions,approvalChoices} from './permission-profile.js';
import {mcpToolApproval} from './mcp-tool-approval.js';

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

// Reconcile individual cards: new questions and streaming snapshots must not
// replace inputs the user is editing. Answers live in this tab's DOM only.
export class PendingRequestsView {
  constructor(container, { send, refresh, notice, requestId,dismissals,changed=()=>{} }) {
    Object.assign(this, { container, send, refresh, notice, requestId,dismissals,changed });
    this.cards = new Map(); this.resolved = new Set();
  }
  clear() { this.cards.clear(); this.resolved.clear(); this.container.replaceChildren(); }
  resolve(id) {
    this.resolved.add(id);
    if (this.resolved.size > 1000) this.resolved.delete(this.resolved.values().next().value);
    this.cards.get(id)?.node.remove(); this.cards.delete(id);
  }
  render(requests = []) {
    const pending = new Set(requests.filter(a => !this.resolved.has(a.id)).map(a => a.id));
    for (const [id, card] of this.cards) if (!pending.has(id)) { card.node.remove(); this.cards.delete(id); }
    for (const a of requests) {
      if (this.resolved.has(a.id)) continue;
      const signature = JSON.stringify([a.method, a.params]);
      let card = this.cards.get(a.id);
      if (!card || card.signature !== signature) {
        card?.node.remove(); card = this.create(a); card.signature = signature;
        this.cards.set(a.id, card); this.container.append(card.node);
      }
      const wasUnverified = card.request?.status === 'unverified';
      card.request = a;
      card.collapse?.(this.isDismissed(a));
      if (!card.busy && a.status && a.status !== 'pending') {
        card.controls.disabled = true;
        card.offline=a.status==='offline';
        card.status.textContent = card.offline?'Waiting for Codex to reconnect. Your answers are kept here.':a.status==='unverified'?'Check this request in Codex before answering here.':a.status === 'queued' ? 'Answer queued. It will reach Codex when this chat is ready.' : a.status === 'sending' ? 'Sending answer…' : 'Answer delivery is uncertain. Check the chat before trying again.';
      }else if(!card.busy&&(card.offline||(wasUnverified&&a.status==='pending'))){
        card.offline=false;card.controls.disabled=false;card.status.textContent='';
      }
    }
  }
  create(a) {
    const node = el('form', 'approval'), controls = el('fieldset', 'request-controls');
    node.dataset.requestId = a.id;
    const question = a.method === 'item/tool/requestUserInput';
    const header=el('div','request-heading'),title=el('h3','',question?'Question from Codex':'Codex needs your attention'),close=el('button','request-dismiss','×'),restore=el('button','subtle',question?'Open question':'Open request'),body=el('div','request-body');
    close.type=restore.type='button';close.setAttribute('aria-label','Dismiss this request');restore.setAttribute('aria-label','Open dismissed request');
    header.append(title,restore,close);node.append(header,body);
    const note = el('p', 'request-note', question
      ? a.delivery === 'queue' ? 'Saved question from this chat. Your answer will be queued back to Codex.' : a.params.isBlocking === false ? 'You can answer while Codex continues. Reply here or in VS Code.' : 'Waiting for your answer. Reply here or in VS Code.'
      : 'Respond here or in VS Code.');
    body.append(note, controls);
    if (question && a.params.questions?.length > 1) controls.append(el('p', 'request-note', `${a.params.questions.length} questions — scroll to answer each, then tap Send answers.`));
    const status = el('p', 'request-status'); status.setAttribute('role', 'status'); body.append(status);
    const card = { node, controls, status, busy:false, request:a };
    card.collapse=value=>{body.hidden=value;node.classList.toggle('request-collapsed',value);close.hidden=value;restore.hidden=!value;title.textContent=value?'Saved for later':question?'Question from Codex':'Codex needs your attention';restore.setAttribute('aria-expanded',String(!value));};
    close.onclick=()=>{this.dismissals?.set(a.params.threadId,a.id,true);card.collapse(true);this.changed();restore.focus({preventScroll:true});};
    restore.onclick=()=>{this.dismissals?.set(a.params.threadId,a.id,false);card.collapse(false);this.changed();controls.querySelector('input,textarea,button')?.focus();};
    const submit = async body => {
      if (card.busy || card.controls.disabled) return;
      card.busy = true; controls.disabled = true; status.classList.remove('request-error'); status.textContent = 'Sending answer…';
      // Reusing this receipt after a network error cannot send the answer twice.
      const fingerprint = JSON.stringify(body);
      if (card.fingerprint !== fingerprint) { card.fingerprint = fingerprint; card.receipt = this.requestId(); }
      try {
        const result = await this.send(a.id, { ...body, requestId:card.receipt, ...(a.params.threadId?{threadId:a.params.threadId}:{}) });
        if (result?.status === 'queued') {
          status.textContent = 'Answer queued. It will reach Codex when this chat is ready.';
          this.notice('Answer queued for this chat.');
        } else {
          this.resolve(a.id); this.notice(question ? 'Answer sent to Codex.' : 'Response sent to Codex.');
        }
        this.refresh().catch(() => {});
      } catch (e) {
        if (e.code === 'request_resolved') {
          this.resolve(a.id); this.notice('This question was already answered or closed.');
        } else {
          status.textContent = e.message + ' Your answers are kept here.'; status.classList.add('request-error');
          controls.disabled = e.code === 'delivery_unknown';
        }
        this.refresh().catch(() => {});
      } finally { card.busy = false; }
    };
    if (question) {
      const answers = [];
      for (const [index, q] of (a.params.questions || []).entries()) {
        const group = el('fieldset', 'question-group'), legend = el('legend', '', q.question);
        group.append(legend);
        if (q.header) group.append(el('p', 'question-header', q.header));
        const name = `question-${a.id}-${index}`;
        const input = el(q.isSecret ? 'input' : 'textarea', 'question-answer');
        if (q.isSecret) input.type = 'password'; else input.rows = 2;
        input.maxLength = 5000; input.autocomplete = 'off'; input.id = name + '-text';
        input.spellcheck = !q.isSecret;
        if (q.isSecret) { input.autocapitalize = 'none'; input.setAttribute('data-secret', 'true'); }
        if (q.options?.length) {
          const choices = [];
          for (const option of q.options) {
            const label = el('label', 'question-option'), radio = el('input');
            radio.type = 'radio'; radio.name = name; radio.value = option.label;
            const text = el('span'); text.append(el('strong', '', option.label));
            if (option.description) text.append(el('small', '', option.description));
            label.append(radio, text); group.append(label); choices.push(radio);
          }
          let other;
          if (q.isOther) {
            const label = el('label', 'question-option'); other = el('input');
            other.type = 'radio'; other.name = name;
            label.append(other, el('span', '', 'Write another answer')); group.append(label, input);
            input.hidden = true; input.setAttribute('aria-label', q.question + ' — your answer');
            for (const radio of [...choices, other]) radio.addEventListener('change', () => { input.hidden = !other.checked; if (other.checked) input.focus(); });
          }
          answers.push({ id:q.id, read:() => other?.checked ? input.value : choices.find(r => r.checked)?.value || '', group });
        } else {
          input.setAttribute('aria-label', q.question); group.append(input);
          answers.push({ id:q.id, read:() => input.value, group });
        }
        controls.append(group);
      }
      const button = el('button', '', 'Send answers'); button.type = 'submit'; controls.append(button);
      node.addEventListener('submit', event => {
        event.preventDefault();
        const missing = answers.find(q => !q.read().trim());
        if (missing) {
          status.textContent = 'Answer each question before sending.'; status.classList.add('request-error');
          missing.group.querySelector('input, textarea')?.focus(); return;
        }
        submit({ answers:Object.fromEntries(answers.map(q => [q.id, q.read()])) });
      });
    } else if(a.method==='item/permissions/requestApproval'){
      const review=reviewPermissions(a.params.permissions);
      if(a.params.reason)controls.append(el('p','',a.params.reason));
      controls.append(el('pre','',review.text),el('p','request-note','Access expires after this turn.'));
      if(!review.supported)controls.append(el('p','request-note','Review this permission format in Codex. You can decline here.'),el('pre','',JSON.stringify(a.params.permissions,null,2)));
      for(const [decision,label]of [['accept','Allow for this turn'],['decline','Decline']]){
        const button=el('button',decision==='decline'?'subtle':'',label);button.type='button';button.disabled=decision==='accept'&&!review.supported;
        button.onclick=()=>submit({decision});controls.append(button);
      }
      node.onsubmit=event=>event.preventDefault();
    } else if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(a.method)) {
      if(a.params.reason)controls.append(el('p','',a.params.reason));
      if(a.params.command)controls.append(el('pre','',a.params.command));
      if(a.params.cwd)controls.append(el('p','request-note','In '+a.params.cwd));
      if(a.params.grantRoot)controls.append(el('pre','','Requested write access: '+a.params.grantRoot));
      if(a.params.additionalPermissions){const review=reviewPermissions(a.params.additionalPermissions);controls.append(el('pre','',review.supported?review.text:JSON.stringify(a.params.additionalPermissions,null,2)));}
      if(a.params.networkApprovalContext)controls.append(el('pre','',JSON.stringify(a.params.networkApprovalContext,null,2)));
      const choices=approvalChoices(a.params);
      if(!choices.length)controls.append(el('p','request-note','Respond to this approval in Codex.'));
      for (const {decision,label} of choices) {
        const button = el('button', decision === 'decline' ? 'subtle' : '', label); button.type = 'button';
        button.onclick = () => submit({ decision }); controls.append(button);
      }
      node.onsubmit = event => event.preventDefault();
    } else if (a.method === 'mcpServer/elicitation/request' && mcpToolApproval(a.params)) {
      const review = mcpToolApproval(a.params);
      controls.append(el('p', '', review.message), el('p', 'request-note', `${review.server} — ${review.tool}`));
      if (review.description) controls.append(el('p', '', review.description));
      // Review canonical arguments, never the optional native display projection.
      controls.append(el('pre', '', review.argumentsText), el('p', 'request-note', 'Allow once applies only to this tool call. No session or permanent permission is saved.'));
      for (const [decision, label] of [['accept', 'Allow once'], ['decline', 'Decline']]) {
        const button = el('button', decision === 'decline' ? 'subtle' : '', label); button.type = 'button';
        button.onclick = () => submit({decision}); controls.append(button);
      }
      node.onsubmit = event => event.preventDefault();
    } else controls.append(el('p', '', 'Handle this tool request in its originating VS Code window.'));
    return card;
  }
  isDismissed(request){return this.dismissals?.has(request.params?.threadId,request.id)||false;}
}
