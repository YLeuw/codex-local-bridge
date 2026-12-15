// Bound both ends independently. The hub can time out before a native
// reply arrives, leaving the relay with a different outstanding count.
export const MAX_EDITOR_CONTROLS = 128;

// Keep unanswered native callbacks across a web-service reconnect. This is an
// in-memory view of requests, never a queue that executes or repeats an action.
export class PendingNativeRequests{
  constructor({maxRequests=512,maxBytes=16*1024*1024}={}){this.entries=new Map();this.bytes=0;this.maxRequests=maxRequests;this.maxBytes=maxBytes;this.complete=true;}
  observe(message){
    if(message?.method==='serverRequest/resolved'){this.remove(message.params?.requestId);return;}
    if(typeof message?.method!=='string'||message.id===undefined||!['string','number'].includes(typeof message.id)||!message.params?.threadId)return;
    const key=JSON.stringify(message.id),bytes=Buffer.byteLength(JSON.stringify(message));
    this.remove(message.id);
    if(bytes>this.maxBytes){this.complete=false;return;}
    this.entries.set(key,{message,bytes});this.bytes+=bytes;
    while(this.entries.size>this.maxRequests||this.bytes>this.maxBytes){this.complete=false;this.remove(JSON.parse(this.entries.keys().next().value));}
  }
  remove(id){const key=JSON.stringify(id),previous=this.entries.get(key);if(previous){this.bytes-=previous.bytes;this.entries.delete(key);}}
  snapshot(){return [...this.entries.values()].map(entry=>entry.message);}
}
