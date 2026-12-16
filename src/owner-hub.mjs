import { nativeScope as unscoped, originalFallback, scopeFallback } from './callback-ids.mjs';
import {QuestionOwners} from './question-owners.mjs';
import {DeliveryOwners} from './delivery-owners.mjs';
import {EventEmitter} from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {WebSocketServer,WebSocket} from 'ws';
import {HttpError} from './journal.mjs';
import {RpcError} from './rpc.mjs';
import {PendingNativeRequests} from './pending-native-requests.mjs';
import {writeProtectedFile} from './protected-storage.mjs';

const scoped=(owner,id)=>JSON.stringify(['owner',owner,id]);

// The editor keeps its own matching Codex executable and initialization. This
// connection branches JSON-RPC at the stdio boundary, never the webview DOM.
export class OwnerHub extends EventEmitter {
  constructor(server,token,{statusFile,questionFile,cipher}={}){
    super();this.owners=new Map();this.routes=new Map();this.routeEpochs=new Map();this.sequence=0;this.statusFile=statusFile;this.cipher=cipher;
    this.replayed = new WeakSet();
    this.disputed = new Set();
    if (questionFile) this.questionOwners = new QuestionOwners(questionFile, cipher);
    const wss=this.wss=new WebSocketServer({noServer:true,maxPayload:64*1024*1024,perMessageDeflate:false});
    server.on('upgrade',(req,socket,head)=>{
      if(req.url!=='/api/owner')return;
      const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const given=Buffer.from(req.headers.authorization || ''),expected=Buffer.from('Bearer '+token);
      if(!local || req.headers.origin || given.length!==expected.length || !crypto.timingSafeEqual(given,expected)){
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;
      }
      wss.handleUpgrade(req,socket,head,ws=>this.accept(ws));
    });
  }
  accept(ws){
    let owner,alive=true;
    const heartbeat=setInterval(()=>{if(!alive)return ws.terminate();alive=false;ws.ping();},30000);heartbeat.unref();
    ws.on('pong',()=>{alive=true;});
    ws.on('error',()=>ws.terminate());
    const ready=setTimeout(()=>{if(!owner)ws.terminate();},5000);ready.unref();
    ws.on('message',raw=>{
      alive=true;
      let frame;try{frame=JSON.parse(raw.toString());}catch{return ws.close(1008);}
      if(!frame || typeof frame!=='object' || Array.isArray(frame))return ws.close(1008);
      if(!owner){
        if(frame.type!=='hello' || typeof frame.ownerId!=='string' || !frame.ownerId.trim() || frame.ownerId.length>100 || !Array.isArray(frame.threads) || frame.threads.length>5000 || frame.requests!==undefined&&(!Array.isArray(frame.requests)||frame.requests.length>512))return ws.close(1008);
        if(frame.requestsComplete!==undefined&&(typeof frame.requestsComplete!=='boolean'||!Array.isArray(frame.requests)))return ws.close(1008);
        if(frame.requests?.some(m=>!m||typeof m.method!=='string'||!['string','number'].includes(typeof m.id)||!frame.threads.includes(m.params?.threadId)))return ws.close(1008);
        clearTimeout(ready);
        this.owners.get(frame.ownerId)?.ws.terminate();
        owner={id:frame.ownerId,ws,threads:new Set(),pending:new Map(),questions:new PendingNativeRequests(),epoch:crypto.randomUUID(),version:String(frame.version || '')};
        owner.restored=new Set();
        this.owners.set(owner.id,owner);
        // A reconnect lists every chat seen by this process. It cannot
        // supersede a different live editor's more recent attachment.
        for(const id of frame.threads){
          const current=this.routes.get(id);
          if(frame.reconnecting===true && current && current.id!==owner.id){
            // Neither restored inventory proves which editor most recently
            // attached. Keep the read route while retiring all send guards.
            if(current.restored.has(id)){
              owner.restored.add(id);
              if(!this.disputed.has(id)){
                this.disputed.add(id);
                this.routeEpochs.set(id,crypto.randomUUID());
                this.emit('routeChanged',id);
              }
            }
            continue;
          }
          this.claim(owner,id,frame.reconnecting===true);
        }
        for(const message of frame.requests||[])this.native(owner,message,true);
        if(frame.requestsComplete!==undefined)this.emit('requestsSnapshot',{ownerId:owner.id,threadIds:[...owner.threads],requestIds:owner.questions.snapshot().map(message=>message.id),complete:frame.requestsComplete&&owner.questions.complete});
        return;
      }
      if(frame.type==='claim')return this.claim(owner,frame.threadId);
      if(frame.type==='reply'){
        const pending=owner.pending.get(frame.id);if(!pending)return;
        clearTimeout(pending.timer);owner.pending.delete(frame.id);
        frame.error?pending.reject(new RpcError(frame.error)):pending.resolve(frame.result);return;
      }
      if(frame.type==='native' && typeof frame.message?.method==='string'){
        this.native(owner,frame.message);
      }
    });
    ws.on('close',()=>{
      clearTimeout(ready);clearInterval(heartbeat);if(!owner)return;
      if(this.owners.get(owner.id)===owner)this.owners.delete(owner.id);
      for(const id of owner.restored){
        if(this.disputed.has(id) && ![...this.owners.values()].some(other=>other.restored.has(id))){
          this.disputed.delete(id);
          this.routeEpochs.set(id,crypto.randomUUID());
          if(this.routes.get(id)!==owner)this.emit('routeChanged',id);
        }
      }
      // Retain the last route revision so returning to fallback cannot revive old reads.
      for(const id of owner.threads)if(this.routes.get(id)===owner){this.routes.delete(id);this.emit('routeChanged',id);}
      this.saveStatus();
      for(const p of owner.pending.values()){clearTimeout(p.timer);p.reject(Error('The editor connection closed. Check delivery before retrying.'));}
      owner.pending.clear();
    });
  }
  native(owner,message,replay=false){
    if(!message||typeof message.method!=='string')return;
    const threadId=message.params?.threadId||message.params?.thread?.id;
    if(threadId&&!owner.threads.has(threadId))return;
    // Callback identities belong to their original engine, even after a route moves.
    // Only that scoped resolution may pass; former-owner state stays filtered.
    if(threadId&&this.routes.get(threadId)!==owner&&message.method!=='serverRequest/resolved')return;
    if(message.method==='account/updated')this.emit('accountChanged',owner);
    let m=message;
    if(m.id!==undefined)m={...m,id:scoped(owner.id,m.id)};
    if(m.method==='serverRequest/resolved')m={...m,params:{...m.params,requestId:scoped(owner.id,m.params?.requestId)}};
    if (replay) this.replayed.add(m);
    owner.questions.observe(m);
    this.emit(m.id!==undefined?'request':'notification',m);
  }
  pendingRequests(){return [...this.owners.values()].flatMap(owner=>owner.questions.snapshot());}
  claim(owner,id,restored=false){
    if(typeof id!=='string' || !/^[\w-]{1,120}$/.test(id))return;
    owner.threads.add(id);
    if(restored)owner.restored.add(id);
    else owner.restored.delete(id);
    const resolved=!restored && this.disputed.delete(id);
    if(this.routes.get(id)!==owner || resolved){
      this.routes.set(id,owner);
      // Reclaiming a chat starts a new route lifetime even on the same connection.
      this.routeEpochs.set(id,crypto.randomUUID());
      this.saveStatus();this.emit('routeChanged',id);
    }
  }
  saveStatus(){if(this.statusFile)try{writeProtectedFile(this.statusFile,JSON.stringify({updatedAt:new Date().toISOString(),owners:[...this.owners.values()].map(o=>({id:o.id,version:o.version,threads:[...o.threads]}))}),this.cipher);}catch{}}
  request(owner,method,params,timeout=30000){
    if(owner.ws.readyState!==WebSocket.OPEN)return Promise.reject(Error('The editor is reconnecting.'));
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{owner.pending.delete(id);reject(Error(method+' timed out. Check delivery before retrying.'));},timeout);
      owner.pending.set(id,{resolve,reject,timer});
      owner.ws.send(JSON.stringify({type:'request',id,method,params}),error=>{
        if(error){clearTimeout(timer);owner.pending.delete(id);reject(error);}
      });
    });
  }
  respond(id,result,error){
    const key=unscoped(id),owner=key && this.owners.get(key[1]);
    if(!owner)throw Error('The original editor question is no longer connected.');
    return new Promise((resolve,reject)=>owner.ws.send(JSON.stringify({type:'answer',id:key[2],...(error?{error}:{result})}),e=>e?reject(e):resolve()));
  }
  close(){for(const o of this.owners.values())o.ws.close();this.wss.close();}
}

export class RoutedRpc extends EventEmitter {
  constructor(fallback,hub){
    super();this.fallback=fallback;this.hub=hub;this.bindings=[];
    this.deliveryOwners=hub.deliveryOwners ??= new DeliveryOwners();
    const invalidate=owner=>this.deliveryOwners.invalidate(owner);
    hub.on('accountChanged',invalidate);this.bindings.push(()=>hub.off('accountChanged',invalidate));
    for(const source of [fallback,hub])for(const event of ['notification','request']){
      const listener=m=>{
        if(source===fallback && m.method==='account/updated')invalidate(fallback);
        const id=m.params?.threadId || m.params?.thread?.id;
        if(source===fallback && id && hub.routes.has(id))return;
        if (source === fallback) {
          if (event === 'request') m = {...m, id:scopeFallback(m.id)};
          else if (m.method === 'serverRequest/resolved' && m.params)
            m = {...m, params:{...m.params, requestId:scopeFallback(m.params.requestId)}};
        }
        this.emit(event,m);
      };
      source.on(event,listener);this.bindings.push(()=>source.off(event,listener));
    }
    const changed=id=>this.emit('routeChanged',id);hub.on('routeChanged',changed);this.bindings.push(()=>hub.off('routeChanged',changed));
    const snapshot=value=>this.emit('requestsSnapshot',value);hub.on('requestsSnapshot',snapshot);this.bindings.push(()=>hub.off('requestsSnapshot',snapshot));
    const disconnected=()=>{
      invalidate(fallback);
      this.emit('disconnected');
    };
    fallback.on('disconnected',disconnected);
    this.bindings.push(()=>fallback.off('disconnected',disconnected));
  }
  get ready(){return this.fallback.ready;}
  get epoch(){return this.fallback.epoch;}
  async captureAnswer(id,message){
    // A displaced editor can still own this callback. Never resolve it
    // through whichever process happens to display the chat now.
    const key=unscoped(id), hub=this.hub;
    const owner=key && hub.owners.get(key[1]);
    if(key && !owner)throw Error('The original editor is offline.');
    const source=owner || this.fallback, epoch=source.epoch;
    const read=()=>owner
      ? hub.request(owner,'account/read',{refreshToken:false},2500)
      : source.request('account/read',{refreshToken:false},2500);
    const current=()=>owner ? hub.owners.get(owner.id)===owner : source.ready && source.epoch===epoch;
    const replay = owner && hub.replayed?.has(message);
    const store = owner && hub.questionOwners;
    // A replay must use the original account, even if the new connection
    // already reports another login. Check the live login at answer time.
    const guard = store && replay ? null : await this.deliveryOwners.begin(source,read,current);
    const account = guard && await guard(value=>value);
    const binding = store && (replay || account) ? store.capture(message,replay,account) : null;
    const digest = binding?.original ?? account;
    const observations=this.deliveryOwners;
    return async dispatch=>{
      if(!digest)return guard(()=>dispatch());
      const live=key ? hub.owners.get(key[1]) : source;
      if(!live)throw Error('The original editor is offline.');
      const check=key ? ()=>hub.owners.get(key[1])===live : current;
      const lookup=key ? ()=>hub.request(live,'account/read',{refreshToken:false},2500) : read;
      const verify=await observations.begin(live,lookup,check,{expectedOwner:digest});
      return verify(()=>dispatch(binding?.beforeWrite));
    };
  }
  async queueTarget(id){
    const epoch=this.epochFor(id);
    const {thread}=await this.request('thread/read',{threadId:id,includeTurns:false});
    if(this.epochFor(id)!==epoch || this.hub.disputed?.has(id))
      throw new HttpError(409,'The chat connection changed. Refresh before sending again.','owner_changed');
    if(!thread || thread.id!==id)
      throw new HttpError(409,'Could not verify the queued chat.','queue_target_unavailable');
    return thread;
  }
  beginDelivery(id,options){
    const owner=this.hub.routes.get(id), source=owner || this.fallback, epoch=this.epochFor(id);
    const read=()=>owner
      ? this.hub.request(owner,'account/read',{refreshToken:false},2500)
      : this.fallback.request('account/read',{refreshToken:false},2500);
    // The route can outlive a closing socket. The fallback epoch advances
    // only after initialization, leaving a gap where its old value matches.
    const current=()=>{
      if(!this.bindings.length || this.epochFor(id)!==epoch || this.hub.disputed?.has(id))return false;
      if(!owner)return !this.hub.routes.has(id) && this.fallback.ready===true;
      return this.hub.routes.get(id)===owner && this.hub.owners.get(owner.id)===owner &&
        owner.ws.readyState===WebSocket.OPEN;
    };
    return this.deliveryOwners.begin(source,read,current,options);
  }
  pendingRequests(){return this.hub.pendingRequests();}
  canRespond(id){const key=unscoped(id);return key?this.hub.owners.get(key[1])?.ws.readyState===WebSocket.OPEN:Boolean(this.fallback.ready);}
  epochFor(id){
    const owner=this.hub.routes.get(id),routeEpoch=this.hub.routeEpochs?.get(id);
    if(owner)return routeEpoch ?? owner.epoch ?? this.epoch;
    // Both route handoffs and fallback reconnects invalidate earlier observations.
    return routeEpoch===undefined?this.epoch:JSON.stringify(['fallback',routeEpoch,this.epoch]);
  }
  request(method,params={},timeout){
    const id=params.threadId;
    if(this.hub.disputed?.has(id) && !['thread/read','thread/turns/list','thread/items/list','thread/queue/list','thread/goal/get'].includes(method)){
      return Promise.reject(new HttpError(409,'Open this chat in its original editor to confirm which window should receive changes.','owner_changed'));
    }
    const owner=this.hub.routes.get(id);
    return owner?this.hub.request(owner,method,params,timeout):this.fallback.request(method,params,timeout);
  }
  respond(id,result){return unscoped(id)?this.hub.respond(id,result):this.fallback.respond(originalFallback(id),result);}
  reject(id,message){return unscoped(id)?this.hub.respond(id,undefined,{code:-32601,message}):this.fallback.reject(originalFallback(id),message);}
  dispose(){for(const off of this.bindings)off();this.bindings=[];}
  close(){this.dispose();this.fallback.close();}
}
