import {encryptedProtocol,SecureChannel} from './channel-crypto.js';

// A connection carries concurrent requests, receipts and subscribed events.
// Dropping it rejects outstanding actions. Only the caller can retry an action.
export class LiveSocket {
  constructor(onEvent,onOpen,onClose) {
    this.lastMessageAt=0;
    this.pending = new Map();
    this.sequence = 0;
    const url = new URL('/api/live',location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = this.ws = new WebSocket(url,encryptedProtocol);
    const channel=this.channel=new SecureChannel('client');
    ws.binaryType = 'arraybuffer';
    let receiving=Promise.resolve(),queuedFrames=0,queuedBytes=0,opened=false;
    const active=()=>!this.closed&&!this.ended&&ws.readyState===WebSocket.OPEN;
    const opening = setTimeout(() => this.retire(),8000);
    ws.onopen = async () => {
      if(ws.protocol!==encryptedProtocol){
        this.closeReason='protocol_mismatch';
        this.retire();
        return;
      }
      try {const offer=await channel.offer();if(active())ws.send(offer);}catch{this.retire();}
    };
    ws.onmessage = ({data}) => {
      if(!active())return receiving;
      const bytes=data?.byteLength;
      // WebCrypto yields while deriving keys. Queue the whole hello/event
      // handler, not just decryptions, so a first event cannot enter a second
      // handshake. Bounds also cover slow key derivation and bursty peers.
      if(!Number.isSafeInteger(bytes)||bytes<1||queuedFrames>=256||queuedBytes+bytes>32*1024*1024){this.retire();return receiving;}
      queuedFrames++;queuedBytes+=bytes;
      receiving=receiving.then(async()=>{
        if(!active())return;
        if(ws.protocol!==encryptedProtocol)throw Error('Encrypted channel required');
        if(!opened){
          await channel.handshake(data);
          if(!active())return;
          if(!channel.ready)throw Error('Encrypted channel unavailable');
          opened=true;clearTimeout(opening);onOpen();return;
        }
        const m=await channel.open(data);
        if(!active())return;
        this.lastMessageAt=Date.now();
        if (m.event) { onEvent(m.event); return; }
        const p = this.pending.get(m.id);
        if (!p) return;
        clearTimeout(p.timer); this.pending.delete(m.id);
        if (m.error) p.reject(Object.assign(new Error(m.error),{status:m.status,code:m.code,threadId:m.threadId}));
        else p.resolve(m.result);
      }).catch(()=>{this.retire();}).finally(()=>{queuedFrames--;queuedBytes-=bytes;});
      return receiving;
    };
    const finish = () => {
      if(this.ended)return;
      this.ended=true;
      clearTimeout(opening);
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(this.lost(p.action)); }
      this.pending.clear();
      if (!this.closed) onClose(this.closeReason);
    };
    ws.onclose = finish;
    // The browser may wait for a close handshake long after our deadline.
    // Retire locally so a stalled network cannot strand pending requests.
    this.retire = () => {
      if (this.ended) return;
      try { ws.close(); } finally { finish(); }
    };
  }
  lost(action) {
    return Object.assign(new Error(action ? 'Connection lost. Check the chat before retrying. Your input is kept.' : 'Reconnecting to your PC…'),{network:true});
  }
  get ready() { return !this.closed&&!this.ended&&this.ws.readyState === WebSocket.OPEN && this.channel.ready; }
  // A phone can keep a half-open socket across a Wi-Fi or lid transition.
  // Only an explicitly submitted Queue uses this one-shot alternate path.
  // The identical durable request ID lets either path return the same receipt.
  queue(frame, backup) {
    const sentAt=Date.now();
    return new Promise((resolve,reject)=>{
      let settled=false, fallback;
      const finish=(callback,value)=>{
        if (settled) return;
        settled=true;clearTimeout(timer);callback(value);
      };
      const recover=()=>{
        if (!fallback) fallback=backup();
        return fallback;
      };
      const timer=setTimeout(()=>{
        if (settled || this.lastMessageAt>sentAt || navigator.onLine===false) return;
        // A failed probe leaves the original delivery free to finish.
        recover().then(value=>finish(resolve,value),()=>{});
      },3500);
      this.request(frame).then(value=>finish(resolve,value),error=>{
        if (settled) return;
        if (this.closed || !error.network || navigator.onLine===false) return finish(reject,error);
        recover().then(value=>finish(resolve,value),e=>finish(reject,e));
      });
    });
  }
  request(frame) {
    const action = frame.body !== undefined;
    if (!this.ready) return Promise.reject(this.lost(action));
    const id = ++this.sequence;
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => this.retire(),action ? 45000 : 25000);
      this.pending.set(id,{resolve,reject,timer,action});
      this.channel.seal({...frame,id}).then(data=>{
        if(this.pending.has(id)){
          if(this.ready)this.ws.send(data);
          else{clearTimeout(timer);this.pending.delete(id);reject(this.lost(action));}
        }
      }).catch(()=>this.retire());
    });
  }
  close() { this.closed = true; this.retire(); }
}

