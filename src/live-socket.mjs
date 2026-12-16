import { WebSocketServer, WebSocket } from 'ws';
import {protocol,encodeFrame,decodeFrame} from '../public/wire.js';
import {encryptedProtocol,SecureChannel} from '../public/channel-crypto.js';
import { HttpError } from './journal.mjs';
import { checkId } from './service.mjs';
import {validateInput,apiUrl,RequestBudget} from './input-security.mjs';

// The outer TLS connection terminates at the PC's private Tailscale Serve route.
export function installLiveSocket(server,{validate,authorized,clients,threadStreams,streamId,dispatch,allowLegacy=false,localUpgradePaths=['/api/owner']}) {
  const sockets = new WebSocketServer({noServer:true, maxPayload:16*1024*1024+65536, perMessageDeflate:false,
    handleProtocols: offered => offered.has(encryptedProtocol) ? encryptedProtocol : offered.has(protocol) ? protocol : false});
  server.on('upgrade',(req,socket,head) => {
    if(localUpgradePaths.includes(req.url))return;
    try {
      if (req.url !== '/api/live') throw new HttpError(404,'Unknown socket.');
      validate(req);
      if (!authorized(req)) throw new HttpError(401,'Sign in.');
      if(sockets.clients.size>=32)throw new HttpError(429,'Too many live connections.');
      const offered=(req.headers['sec-websocket-protocol'] || '').split(',').map(p=>p.trim());
      if(!allowLegacy && !offered.includes(encryptedProtocol))throw new HttpError(400,'Encrypted protocol required.');
      sockets.handleUpgrade(req,socket,head,ws => sockets.emit('connection',ws,req));
    } catch (e) {
      socket.end('HTTP/1.1 '+(e.status || 400)+' Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  sockets.on('connection',(ws,req) => {
    let unsubscribe, pending = 0, alive = true;
    const channel=ws.protocol===encryptedProtocol?new SecureChannel('server'):null;
    let handshaking=false,decoding=0;
    const budget=new RequestBudget();
    const handshakeDeadline=setTimeout(()=>{if(channel&&!channel.ready)ws.close(1008,'Handshake timeout');},5000);
    handshakeDeadline.unref();
    let pendingRefresh;
    let writing = 0, writingBytes = 0;
    // Permission may expire while dispatch or encryption is pending. Closing
    // here affects only the viewer. A committed action keeps its receipt.
    const write = (data, signInRequired) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!signInRequired && !authorized(req)) return ws.close(1008,'Phone access expired');
      // bufferedAmount can drain before the write callbacks run. Account
      // until completion, allowing one final large record across the limit.
      if (writing >= 64 || writingBytes > 4 * 1024 * 1024) {
        ws.close(1013,'Live stream pressure');
        return;
      }
      const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      writing++;
      writingBytes += size;
      ws.send(data, error => {
        writing--;
        writingBytes -= size;
        if (error && ws.readyState === WebSocket.OPEN) ws.terminate();
      });
    };
    const send = (frame, signInRequired=false) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // Only a fixed denial can be delivered after expiry. Never forward
      // dispatch results, error details or event fields on this path.
      if (signInRequired) frame={id:frame.id,status:401,error:'Sign in.',code:'request_failed'};
      if (ws.bufferedAmount > 4*1024*1024) { ws.terminate(); return; }
      if(channel){
        if(!channel.ready)return;
        // Plain list invalidations carry no state. Keep every ownership hint,
        // receipt and transcript change, even if it has the same method name.
        const event=frame.event;
        const refresh=event?.method==='bridge/threadsChanged' &&
          event.params && Object.keys(event.params).length===0;
        if(refresh && pendingRefresh)return;
        pendingRefresh=refresh ? frame : null;
        channel.seal(frame,{reply:frame.id!==undefined}).then(data=>{
          if(pendingRefresh===frame)pendingRefresh=null;
          if(ws.readyState!==WebSocket.OPEN)return;
          // Encryption is asynchronous: earlier writes can fill the socket
          // after admission. Allow one large frame, then force resynchronization.
          if(ws.bufferedAmount>4*1024*1024){ws.close(1013,'Live stream pressure');return;}
          write(data,signInRequired);
        }).catch(()=>ws.close(1008,'Channel error'));
      } else write(ws.protocol === protocol ? encodeFrame(frame) : JSON.stringify(frame),signInRequired);
    };
    let savedHead, savedFields, patches=false;
    const client = {threadId:null,close:()=>ws.close(1008,'Device controls revoked'),send(event) {
      if(!authorized(req))return client.close();
      if (event.method === 'bridge/threadSnapshot') {
        const detail = event.params.detail;
        if (detail.historyView === 'saved') {
          const head = new Map(), changed = [];
          for (const entry of detail.items) {
            const id = entry.item.id, signature = JSON.stringify(entry.item);
            head.set(id,signature);
            if (savedHead?.get(id) !== signature) changed.push(entry);
          }
          if (patches) {
            const fields = new Map(), patch = {};
            for (const [key,value] of Object.entries(detail)) {
              if (['items','revision','queueRevision'].includes(key)) continue;
              const comparable = key === 'observed' && value ? {...value,updatedAt:undefined} : value;
              const signature = JSON.stringify(comparable);
              fields.set(key,signature);
              if (savedFields?.get(key) !== signature) patch[key] = value;
            }
            if (savedHead && savedFields && changed.length < detail.items.length) {
              if (changed.length) patch.items = changed;
              if (Object.keys(patch).length === 0) return;
              patch.queueRevision = detail.queueRevision;
              event = {...event,method:'bridge/threadPatch',params:{threadId:client.threadId,detail:patch}};
            }
            savedFields = fields;
          } else if (savedHead && changed.length < detail.items.length) {
            event = {...event,params:{...event.params,detail:{...detail,items:changed,partialItems:true}}};
          }
          savedHead = head;
        } else savedHead = null;
      }
      send({event:{...event,streamId}});
    }};

    clients.add(client);
    ws.on('error',() => ws.terminate());
    const heartbeat = setTimeout(function pingWhenIdle() {
      if (!alive || !authorized(req)) return ws.terminate();
      alive = false; ws.ping(); heartbeat.refresh();
    },30000);
    heartbeat.unref();
    const received = () => { alive = true; heartbeat.refresh(); };
    ws.on('pong',received);
    ws.on('close',() => { clearTimeout(handshakeDeadline); clearTimeout(heartbeat); unsubscribe?.(); clients.delete(client); });
    ws.on('message',async (raw,binary) => {
      received();
      if(!budget.take())return ws.close(1008,'Request rate exceeded');
      let frame;
      try {
        if(channel){
          if(!binary || ++decoding>32)throw Error('Invalid encrypted message');
          try {
            if(!channel.ready){
              if(handshaking)throw Error('Handshake already in progress');
              handshaking=true;
              ws.send(await channel.handshake(raw));return;
            }
            frame=await channel.open(raw);
          }finally{decoding--;}
        } else if (ws.protocol === protocol && binary) frame = decodeFrame(raw);
        else if (!ws.protocol && !binary) frame = JSON.parse(raw.toString());
      } catch {return ws.close(1008,'Invalid channel message');}
      if (!Number.isSafeInteger(frame?.id) || frame.id < 1 || pending >= 32) return ws.close(1008,'Invalid request');
      pending++;
      try {
        if (!authorized(req)) return send({id:frame.id},true);
        const {binary:attachment,...metadata}=frame;
        validateInput(metadata);
        if(attachment!==undefined && !(attachment instanceof Uint8Array))throw new HttpError(400,'Invalid attachment.');
        if (frame.subscribe !== undefined) {
          const id = frame.subscribe === null ? null : checkId(frame.subscribe);
          savedHead = null; savedFields = null; patches = frame.patches === true;
          if (id && id === client.threadId && unsubscribe) threadStreams.invalidate(id,0);
          else {
            unsubscribe?.(); unsubscribe = null; client.threadId = id;
            if (id) unsubscribe = threadStreams.subscribe(id,client.send);
          }
          send({id:frame.id,result:{threadId:id}});
        } else {
          if (typeof frame.path !== 'string' || frame.path.length > 8192 || !frame.path.startsWith('/api/')) throw new HttpError(400,'Invalid path.');
          const url = apiUrl(frame.path,req.headers.origin);
          const post = frame.body !== undefined;
          if (post && (!frame.body || typeof frame.body !== 'object' || Array.isArray(frame.body))) throw new HttpError(400,'Invalid request body.');
          if(attachment && (!post || url.pathname!=='/api/uploads'))throw new HttpError(400,'Attachments require the upload endpoint.');
          const result = await dispatch(req,post ? 'POST' : 'GET',url,() => ({...frame.body,...(frame.binary?{binary:frame.binary}:{})}),{proof:frame.proof,body:frame.body,binary:frame.binary,onActor:actor=>{client.deviceId=actor.deviceId;}});
          send({id:frame.id,result});
        }
      } catch (e) {
        send({id:frame.id,status:e.status || 502,error:e.message,code:e.code,threadId:e.threadId});
      } finally { pending--; }
    });
  });
}

