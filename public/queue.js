const el=(tag,cls,text)=>{const node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined)node.textContent=text;return node;};

export function displayUserText(text, {answerFirst=false}={}) {
  const match=/^\s*<send_user_message_question_reply>\s*([\s\S]*)\s*<\/send_user_message_question_reply>\s*$/.exec(text);
  if (!match) return text;
  try {
    const answers=JSON.parse(match[1]);
    if(Array.isArray(answers)&&answers.every(a=>typeof a.question==='string'&&typeof a.answer==='string'))return answers.map(a=>answerFirst?'Answer: '+a.answer+'\n\n'+a.question:a.question+'\n\nAnswer: '+a.answer).join('\n\n');
  }catch{}
  return text;
}
function inputText(input=[]) {
  return displayUserText(input.map(c=>c.type==='text'?c.text:c.type==='image'?'[Image]':c.type==='localImage'?'[Local image]':'').filter(Boolean).join('\n'),{answerFirst:true});
}

export class QueuedMessagesView {
  constructor({panel,list,count,help,more,loadMore,onAction,actionState,actionAttempts}) {
    Object.assign(this,{panel,list,count,help,more,loadMore,onAction,actionState,actionAttempts});
    this.accepted=new Map();this.extra=new Map();this.visibleIds=new Set();this.signature='';this.headSignature='';this.cursor=null;this.loading=false;this.generation=0;
    this.depth=0;
    this.visited=new Set();
    more.onclick=()=>this.next();
  }
  clear(){
    this.accepted.clear();this.extra.clear();this.visibleIds.clear();this.signature='';this.headSignature='';
    this.detail=null;this.cursor=null;this.loading=false;this.generation++;
    this.depth=0;this.visited.clear();this.suspended=false;this.panel.inert=false;
    this.list.replaceChildren();this.panel.hidden=true;this.panel.open=false;this.more.disabled=false;this.more.hidden=true;
  }
  suspend(){
    this.suspended=true;
    this.panel.inert=true;
    this.generation++;
    this.headSignature=null;
  }
  resume(){
    this.suspended=false;
    this.panel.inert=false;
    this.headSignature=null;
  }
  fresh(detail){
    if (!detail.queue || detail.queue.error) {
      this.suspend();
    } else {
      this.resume();
    }
    // A native invalidation can affect only a later page. Even an identical
    // first page does not certify the old cursor chain.
    this.headSignature=null;
    this.render(detail);
  }
  accept(item){this.accepted.set(item.id,{...item,awaitingSnapshot:true});if(this.detail)this.render(this.detail,false,true);}
  next(){
    if(this.loading||this.suspended||!this.cursor)return;
    this.depth=this.visited.size+1;
    return this.fetchPages();
  }
  async fetchPages(){
    if(this.loading || this.suspended || !this.cursor || this.visited.size>=this.depth)return;
    const generation=this.generation;
    const request=Symbol();
    this.loading=request;this.more.disabled=true;
    try{
      while(this.cursor && this.visited.size<this.depth){
        const cursor=this.cursor;
        const page=await this.loadMore(cursor);
        if(generation!==this.generation)return;
        if(page.error || !Array.isArray(page.data) ||
            (page.nextCursor!=null && (typeof page.nextCursor!=='string'||!page.nextCursor)) ||
            page.nextCursor===cursor ||
            (page.nextCursor && this.visited.has(page.nextCursor)))throw Error('Invalid queue page');
        const seen=new Set([...this.detail.queue.data.map(q=>q.id),...this.extra.keys()]);
        for(const q of page.data){
          if(!q?.id||seen.has(q.id))throw Error('Overlapping queue page');
          seen.add(q.id);
        }
        this.visited.add(cursor);
        for(const q of page.data)this.extra.set(q.id,q);
        this.cursor=page.nextCursor;
        if(!this.cursor)this.depth=this.visited.size;
        this.render(this.detail,true);
      }
    }catch{
      if(generation===this.generation){
        this.depth=this.visited.size;
        this.help.textContent='Could not load more queued messages. Try again.';
      }
    }finally{
      // Multiple invalidations during one request need only one fresh chain.
      if(this.loading===request){
        this.loading=false;this.more.disabled=false;
        if(generation!==this.generation)this.fetchPages();
      }
    }
  }
  render(detail,paging=false,local=false){
    this.detail=detail;
    const queue=detail.queue||{data:[],nextCursor:null}, delivered=new Set((detail.items||[]).map(x=>x.item||x).filter(x=>x.type==='userMessage').map(x=>x.clientId).filter(Boolean));
    // A current snapshot replaces pages so consumed queue items cannot linger.
    const headSignature=JSON.stringify([queue.data,queue.nextCursor,detail.streamId]);
    if(!paging&&!local&&headSignature!==this.headSignature){
      this.generation++;
      this.extra.clear();this.visited.clear();
      this.cursor=queue.nextCursor;this.headSignature=headSignature;
      if(!this.cursor&&!queue.error)this.depth=0;
      this.fetchPages();
    }
    const saved=new Map([...(queue.data||[]),...this.extra.values()].map(q=>[q.id,{...q,starting:false}]));
    const savedClientIds=new Set([...saved.values()].map(q=>q.clientUserMessageId).filter(Boolean));
    for(const [id,q]of this.accepted){
      if(!local)q.awaitingSnapshot=false;
      // The native projection prefixes its row ID. A native snapshot can
      // arrive before the send receipt, so also match the durable input ID.
      if(saved.has(id)||q.clientUserMessageId&&savedClientIds.has(q.clientUserMessageId)){this.accepted.delete(id);continue;}
      if(!local && !q.awaitingSnapshot && !saved.has(id)){this.accepted.delete(id);continue;}
      if(delivered.has(q.clientUserMessageId)){this.accepted.delete(id);continue;}
      if(!saved.has(id))saved.set(id,{...q,starting:!q.awaitingSnapshot});
    }
    const rows=[...saved.values()].filter(q=>!delivered.has(q.clientUserMessageId));
    this.visibleIds=new Set(rows.map(q=>q.id));
    const attempts=this.actionAttempts?.(detail.thread.id)||[];
    this.panel.hidden=!rows.length&&!queue.error&&!attempts.length;
    this.count.textContent=queue.error?'(unavailable)':`(${rows.length}${this.cursor?'+' : ''})`;
    this.more.hidden=!this.cursor;
    this.help.textContent=queue.error||(detail.activeTurn?'Waiting until the current response finishes.':'Waiting for the chat to start the next message.');
    const interrupted=!detail.activeTurn && detail.turns?.[0]?.status==='interrupted';
    if(interrupted && rows.length && detail.controlled)this.help.textContent='Queue paused after Stop. Choose Send now to continue.';
    const signature=JSON.stringify([rows,detail.controlled,detail.activeTurn?.id,attempts.map(({queuedId,attempt})=>[queuedId,attempt.status])]);if(signature===this.signature)return;this.signature=signature;
    this.list.replaceChildren();
    const orders=new Map();
    for(const [index,row]of rows.entries()){
      if(!row.controls||row.starting)continue;
      const key=row.controls.orderKey,group=orders.get(key)||{order:[],offset:index,contiguous:true};
      group.contiguous&&=index===group.offset+group.order.length;group.order.push(row.id);orders.set(key,group);
    }
    for(const [index,q]of rows.entries()){
      const attempt=this.actionState?.(detail.thread.id,q.id);
      const card=el('article','queued-card');card.dataset.queuedId=q.id;
      card.append(el('h4','',`${index+1} · ${attempt?.status==='pending'?'Applying…':attempt?'Check action':q.starting?'Starting…':'Waiting'}`));
      card.append(el('p','',inputText(q.input)||'[Message with attachments]'));this.list.append(card);
      if(q.needsAccountReview){
        card.append(el('p','muted','No saved account. Check the message and Codex workspace before choosing '+(detail.activeTurn?'Steer':'Send now')+'. VS Code may still send it.'));
      }
      const pictures=(q.input || []).filter(c=>c.type==='image' && c.url?.startsWith('/api/'));
      if(pictures.length){
        const images=el('div','message-images');
        for(const picture of pictures){const image=el('img');image.alt='Queued image';image.src=picture.url;image.loading='lazy';images.append(image);}
        card.append(images);
      }
      if(attempt?.status==='unknown')this.retryAction(card,q,detail);
      if (!this.onAction || q.starting || !q.controls) continue;
      const controls=q.controls;
      if(controls.recover){
        const review=el('details','queue-recovery');
        review.append(el('summary','','Review retry'),el('p','muted','VS Code could not send this message. Check the message and current Codex account. Queueing it keeps the current response running.'));
        const retry=el('button','subtle','Queue with current account');
        retry.type='button';retry.disabled=Boolean(attempt);
        retry.onclick=()=>this.onAction('recover',q,detail);
        review.append(retry);card.append(review);
        continue;
      }
      const actions=el('div','queued-actions');
      const {order,offset,contiguous}=orders.get(controls.orderKey);
      if(order.length>1&&contiguous){
        const label=el('label','queue-position','Position '),position=el('input');
        position.type='number';position.inputMode='numeric';position.min=String(offset+1);position.max=String(offset+order.length);position.step='1';position.value=String(index+1);position.setAttribute('aria-label','Send position for queued message '+(index+1));
        const save=el('button','subtle','Move');save.type='button';save.disabled=position.disabled=Boolean(attempt)||!controls.reorder;
        save.onclick=async()=>{if(!position.reportValidity())return;save.disabled=true;try{await this.onAction('reorder',q,detail,{position:Number(position.value)-offset,expectedOrder:order});}finally{save.disabled=false;}};
        label.append(position);actions.append(label,save);
      }
      const button=(label,action,parent)=>{
        const node=el('button','subtle',label);node.type='button';
        node.disabled=Boolean(attempt)||(action==='edit'?!controls.edit:action==='delete'?!controls.delete:!controls.dispatch||(controls.requiresConnection&&!detail.controlled));
        if(node.disabled)node.title=controls.unavailable||'Waiting for the live connection.';
        node.onclick=()=>this.onAction(action,q,detail);
        parent.append(node);
      };
      button(detail.activeTurn?'Steer':'Send now',detail.activeTurn?'steer':'start',actions);
      const menu=el('details','queued-more');
      const toggle=el('summary','','•••');toggle.setAttribute('aria-label','Queued message actions');menu.append(toggle);
      button('Edit message','edit',menu);
      button('Delete queued message','delete',menu);
      actions.append(menu);card.append(actions);
      if(controls.unavailable)card.append(el('p','muted',controls.unavailable));
    }
    for(const {queuedId,attempt}of attempts){
      if(this.visibleIds.has(queuedId))continue;
      const card=el('article','queued-card');card.dataset.queuedId=queuedId;
      card.append(el('h4','','Previous queue action'));
      if(attempt.status==='unknown')this.retryAction(card,{id:queuedId},detail);
      else card.append(el('p','muted','Checking the original action…'));
      this.list.append(card);
    }
  }
  retryAction(card,item,detail){
    card.append(el('p','muted','The previous action may have completed. Retry keeps its original request and target.'));
    const retry=el('button','subtle','Retry original action');retry.type='button';
    retry.onclick=()=>this.onAction('retry',item,detail);card.append(retry);
  }
}
