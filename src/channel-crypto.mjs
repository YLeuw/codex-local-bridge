import {BinaryReader,BinaryWriter} from '@bufbuild/protobuf/wire';

export const encryptedProtocol='codex-bridge.aesgcm.protobuf.v2';
const utf8=new TextEncoder(),text=new TextDecoder();
function concat(...parts){
  const result=new Uint8Array(parts.reduce((n,part)=>n+part.length,0));
  let offset=0;for(const part of parts){result.set(part,offset);offset+=part.length;}return result;
}
function record(kind,data,salt,sequence=0){
  const writer=new BinaryWriter().uint32(8).uint32(kind).uint32(18).bytes(data);
  if(salt)writer.uint32(26).bytes(salt);
  if(sequence)writer.uint32(32).uint32(sequence);
  const bytes=writer.finish(),output=new Uint8Array(5+bytes.length);
  new DataView(output.buffer).setUint32(1,bytes.length);output.set(bytes,5);return output;
}
function readRecord(raw){
  const bytes=raw instanceof Uint8Array?raw:new Uint8Array(raw);
  if(bytes.length<5 || bytes[0]!==0 || new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(1)!==bytes.length-5)throw Error('Invalid encrypted record');
  const reader=new BinaryReader(bytes.subarray(5)),value={};
  while(reader.pos<reader.len){
    const [field,type]=reader.tag();
    if(field===1 && type===0)value.kind=reader.uint32();
    else if(field===2 && type===2)value.data=reader.bytes();
    else if(field===3 && type===2)value.salt=reader.bytes();
    else if(field===4 && type===0)value.sequence=reader.uint32();
    else reader.skip(type,field);
  }
  return value;
}
function nonce(sequence){const value=new Uint8Array(12);new DataView(value.buffer).setUint32(8,sequence);return value;}
function serialize(frame){
  const {binary,...meta}=frame,encoded=utf8.encode(JSON.stringify(meta));
  const result=new Uint8Array(4+encoded.length+(binary?.length || 0));
  new DataView(result.buffer).setUint32(0,encoded.length);result.set(encoded,4);
  if(binary)result.set(binary,4+encoded.length);return result;
}
function deserialize(bytes){
  if(bytes.length<4)throw Error('Invalid message');
  const length=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(0);
  if(length>4*1024*1024 || length>bytes.length-4)throw Error('Invalid message metadata');
  const value=JSON.parse(text.decode(bytes.subarray(4,4+length)));
  if(!value || typeof value!=='object' || Array.isArray(value))throw Error('Invalid message');
  if(bytes.length>4+length)value.binary=bytes.slice(4+length);
  return value;
}

// Ephemeral ECDH establishes separate AES-256-GCM keys for each direction.
// The authenticated WSS handshake supplies peer authentication. No channel
// keys are written to storage or reused after reconnecting.
export class SecureChannel {
  constructor(role){
    this.role=role;
    this.sent=0;
    this.received=0;
    this.pendingFrames=0;
    this.pendingBytes=0;
    this.replies=[];
    this.ordered=[];
    this.sending=Promise.resolve();
    this.receiving=Promise.resolve();
  }
  async prepare(){
    this.pair=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
    this.public=new Uint8Array(await crypto.subtle.exportKey('raw',this.pair.publicKey));
    this.salt=crypto.getRandomValues(new Uint8Array(32));
  }
  async offer(){await this.prepare();return record(1,this.public,this.salt);}
  async derive(peer){
    if(peer.data?.length!==65 || peer.salt?.length!==32)throw Error('Invalid channel key');
    const remote=await crypto.subtle.importKey('raw',peer.data,{name:'ECDH',namedCurve:'P-256'},false,[]);
    const secret=new Uint8Array(await crypto.subtle.deriveBits({name:'ECDH',public:remote},this.pair.privateKey,256));
    const key=await crypto.subtle.importKey('raw',secret,'HKDF',false,['deriveKey']);
    secret.fill(0);
    const client=this.role==='client';
    const salt=await crypto.subtle.digest('SHA-256',concat(client?this.salt:peer.salt,client?peer.salt:this.salt,client?this.public:peer.data,client?peer.data:this.public));
    const derive=direction=>crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt,info:utf8.encode(encryptedProtocol+'|'+direction)},key,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    [this.outbound,this.inbound]=await Promise.all([derive(client?'client':'server'),derive(client?'server':'client')]);
    this.pair=null;this.ready=true;
  }
  async handshake(raw){
    const value=readRecord(raw);
    if(this.ready)throw Error('Channel already initialized');
    if(this.role==='server'){
      if(value.kind!==1)throw Error('Client key required');
      await this.prepare();await this.derive(value);return record(2,this.public,this.salt);
    }
    if(value.kind!==2)throw Error('Server key required');
    await this.derive(value);return null;
  }
  seal(frame,{reply=false}={}){
    // Include active encryption and waiting plaintext, before socket buffering.
    // Snapshot once: a caller cannot grow or replace admitted content later.
    if(!this.ready || this.pendingFrames>=64)return Promise.reject(Error('Channel admission unavailable'));
    let bytes;
    try { bytes=serialize(frame); } catch(error) { return Promise.reject(error); }
    // Serialization can invoke getters/toJSON that enqueue more work.
    if(this.pendingFrames>=64 || bytes.length>32*1024*1024-this.pendingBytes)return Promise.reject(Error('Channel admission limit'));
    this.pendingFrames++;this.pendingBytes+=bytes.length;
    return new Promise((resolve,reject)=>{
      const lane=this.role==='server' && reply ? this.replies : this.ordered;
      lane.push({bytes,resolve,reject});
      if(this.pendingFrames===1)this.sending=this.#drain();
    });
  }
  async #drain(){
    // Choose before allocating a sequence. Ciphertext always leaves in nonce
    // order, and a continuous stream of replies cannot starve the transcript.
    let consecutive=0;
    while(this.pendingFrames){
      const reply=this.replies.length>0 && (consecutive<4 || !this.ordered.length);
      const {bytes,resolve,reject}=(reply ? this.replies : this.ordered).shift();
      consecutive=reply ? consecutive+1 : 0;
      try {
        if(!this.ready || this.sent>=0xffffffff)throw Error('Channel unavailable');
        const sequence=++this.sent,iv=nonce(sequence);
        const additionalData=utf8.encode(encryptedProtocol+'|'+this.role+'|'+sequence);
        const ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData,tagLength:128},this.outbound,bytes));
        resolve(record(3,ciphertext,null,sequence));
      } catch(error) {
        reject(error);
      } finally {
        this.pendingFrames--;
        this.pendingBytes-=bytes.length;
      }
    }
  }
  open(raw){
    const operation=this.receiving.then(async()=>{
      const value=readRecord(raw);
      if(!this.ready || value.kind!==3 || value.sequence!==this.received+1)throw Error('Out-of-order encrypted message');
      const direction=this.role==='client'?'server':'client';
      const additionalData=utf8.encode(encryptedProtocol+'|'+direction+'|'+value.sequence);
      const bytes=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:nonce(value.sequence),additionalData,tagLength:128},this.inbound,value.data));
      const frame=deserialize(bytes);this.received=value.sequence;return frame;
    });
    this.receiving=operation.catch(()=>{});return operation;
  }
}
