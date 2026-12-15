import fs from 'node:fs';
import path from 'node:path';
import {nativeRecords} from './native-records.mjs';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import WebSocket from 'ws';
import {installSharedEditor} from './shared-editor.mjs';
import {MAX_EDITOR_CONTROLS,PendingNativeRequests} from './pending-native-requests.mjs';
import {ROOT,RUNTIME,loadConfig,secrets,webUrl,safeEnv} from './config.mjs';

const native=process.env.CODEX_BRIDGE_NATIVE_CLI;
if(!native || !path.isAbsolute(native) || !fs.existsSync(native))throw Error('The editor did not supply its matching Codex executable.');
const args=process.argv.slice(2),at=args.indexOf('app-server');
const relay=at>=0 && (!args[at+1] || args[at+1].startsWith('-'));
const child=spawn(native,args,{windowsHide:true,env:safeEnv(),stdio:relay?['pipe','pipe','inherit']:'inherit'});
child.on('error',e=>{finished=true;clearTimeout(retry);socket?.close();process.stdin.destroy();process.stderr.write('Codex: '+e.message+'\n');process.exitCode=1;});
child.on('exit',code=>{process.exitCode=code??1;finished=true;clearTimeout(retry);socket?.close();process.stdin.destroy();});
let finished=false,retry,socket,attempt=0,version='',initialized=false;
if(relay){
  const ownerId=crypto.randomUUID(),prefix='bridge_'+crypto.randomUUID()+'_',pending=new Map(),nativeRequests=new Map(),threads=new Set();
  const pendingQuestions=new PendingNativeRequests();
  let sequence=0, connectedBefore=false;
  let sharedEditor,initializeParams;
  // The mirror is auxiliary. Retiring it must leave the child's transport alone.
  child.stdin.on('error',()=>{});
  const send=frame=>{
    if(socket?.readyState!==WebSocket.OPEN)return;
    // Silent loss would leave replies pending and the observed history stale.
    // Retire only this mirror; reconnect reconciles without replaying commands.
    if(socket.bufferedAmount>=8*1024*1024){socket.terminate();return;}
    socket.send(JSON.stringify(frame));
  };
  const claim=(id,fresh=false)=>{
    if(typeof id!=='string' || (!fresh && threads.has(id)))return;
    threads.add(id);
    send({type:'claim',threadId:id});
  };
  const observe=line=>{
    let m;try{m=JSON.parse(line);}catch{return;}
    if(!m || typeof m!=='object')return;
    pendingQuestions.observe(m);
    if(m.id!==undefined && !m.method){
      const key=String(m.id),request=pending.get(key);
      if(request){pending.delete(key);send({type:'reply',id:request,...(m.error?{error:m.error}:{result:m.result})});return;}
      const requestInfo=nativeRequests.get(key),method=requestInfo?.method;nativeRequests.delete(key);
      if(!m.error && ['thread/start','thread/resume','thread/fork'].includes(method))claim(m.result?.thread?.id,true);
      if(!m.error && requestInfo?.params?.threadId && /^(?:thread\/(?:queue\/(?:add|update|delete|start|clear|reorder)|goal\/(?:set|clear)|settings\/update)|turn\/(?:start|steer|interrupt))$/.test(method))send({type:'native',message:{method:'bridge/ownerMutation',params:{threadId:requestInfo.params.threadId,method}}});
      if(method==='initialize' && !m.error){version=m.result?.userAgent || '';initialized=true;sharedEditor=installSharedEditor({child,output,nativeRequests,initializeParams});connect();}
      return;
    }
    if(!m.method)return;
    if(m.method==='thread/started')claim(m.params?.thread?.id);
    send({type:'native',message:m});
  };
  // Responses to Bridge-injected IDs are removed from the editor's output.
  // Only synthesized shared-editor records need a new delimiter.
  const output=nativeRecords(child.stdout);
  output.on('line',line=>{
    let intercepted=false;
    try{const m=JSON.parse(line);intercepted=!m.method && String(m.id).startsWith(prefix);}catch{}
    observe(line);
    if(!intercepted && !process.stdout.write(Buffer.isBuffer(line)?line:line+'\n'))child.stdout.pause();
  });
  process.stdout.on('drain',()=>child.stdout.resume());
  nativeRecords(process.stdin).on('line',line=>{
    try{const m=JSON.parse(line);if(m.id!==undefined && m.method)nativeRequests.set(String(m.id),{method:m.method,params:m.params});if(m.method==='initialize')initializeParams=m.params;}catch{}
    if(!child.stdin.write(line))process.stdin.pause();
  });
  child.stdin.on('drain',()=>process.stdin.resume());
  process.stdin.on('end',()=>{finished=true;clearTimeout(retry);socket?.close();child.stdin.end();});
  async function connect(){
    if(finished || !initialized || socket && [WebSocket.CONNECTING,WebSocket.OPEN].includes(socket.readyState))return;
    const config=loadConfig();
    try{await fetch(webUrl(config)+'/healthz',{signal:AbortSignal.timeout(1000)});}catch{
      const managedRoot=process.env.CODEX_BRIDGE_INSTALLATION_ROOT;
      if(managedRoot){
        // A disconnected observer never overrides the managed Stop choice.
        try{
          const {lifecycleState}=await import('./install-files.mjs');
          const {readInstallation}=await import('./installation-payload.mjs');
          if((await lifecycleState(managedRoot)).desired==='running'&&!(await readInstallation(managedRoot)).transaction){
            const {ensureHost,controlHost}=await import('./installation-control.mjs');
            const {WindowsInstallPort}=await import('./windows-install-port.mjs');
            await ensureHost(managedRoot,new WindowsInstallPort({scripts:path.join(ROOT,'scripts')}));
            await controlHost(managedRoot,'resume');
          }
        }catch{/* Preserve the native transport and leave uncertain recovery stopped. */}
      }else{
      const log=fs.openSync(path.join(RUNTIME,'bridge.log'),'a');
      const web=spawn(process.execPath,[path.join(ROOT,'src/server.mjs')],{cwd:ROOT,windowsHide:true,detached:true,env:safeEnv(),stdio:['ignore',log,log]});web.on('error',()=>{});web.unref();fs.closeSync(log);
      }
    }
    const ws=socket=new WebSocket(webUrl(config).replace('http:','ws:')+'/api/owner',{headers:{Authorization:'Bearer '+secrets().backendToken},handshakeTimeout:5000,perMessageDeflate:false,maxPayload:64*1024*1024});
    ws.on('open',()=>{
      attempt=0;
      ws.send(JSON.stringify({type:'hello',ownerId,version,reconnecting:connectedBefore,
        threads:[...threads],requests:pendingQuestions.snapshot(),requestsComplete:pendingQuestions.complete}));
      connectedBefore=true;
    });
    ws.on('error',()=>{});
    ws.on('message',data=>{
      if(ws.readyState!==WebSocket.OPEN || socket!==ws)return;
      let frame;try{frame=JSON.parse(data.toString());}catch{return;}
      if(frame.type==='request'){
        // Retire only the mirror. Never replay unanswered controls or leak
        // late injected replies onto the native editor's stream.
        if(pending.size>=MAX_EDITOR_CONTROLS){ws.terminate();return;}
        const id=prefix+(++sequence);pending.set(id,frame.id);
        child.stdin.write(JSON.stringify({id,method:frame.method,params:frame.params})+'\n');
      }else if(frame.type==='answer')child.stdin.write(JSON.stringify({id:frame.id,...(frame.error?{error:frame.error}:{result:frame.result})})+'\n');
    });
    ws.on('close',()=>{
      // Unknown deliveries are never retried. The browser's receipt journal
      // reconciles them; a new connection starts with current native history.
      pending.clear();if(finished)return;
      retry=setTimeout(connect,Math.min(10000,250*2**Math.min(6,attempt++))+Math.random()*150);retry.unref();
    });
  }
}
