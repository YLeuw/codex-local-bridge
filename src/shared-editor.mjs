import crypto from 'node:crypto';
import {RpcClient} from './rpc.mjs';
import {backendUrl,loadConfig,secrets} from './config.mjs';
import {ItemHistory} from './item-history.mjs';

const threadOf=m=>m.params?.threadId || m.params?.thread?.id || m.params?.conversationId || m.params?.thread_id;

// Rejoin a phone-started session through its existing managed backend. The
// native editor remains the UI; neither the writer nor a running turn moves.
export class SharedEditor {
  constructor({rpc,write}){
    this.rpc=rpc;this.write=write;this.threads=new Map();this.questions=new Map();this.reverseQuestions=new Map();
    this.itemHistory=new ItemHistory(rpc);
    rpc.on('notification',m=>this.notification(m));
    rpc.on('request',m=>{
      if(!this.threads.has(threadOf(m)))return;
      const id='shared_question_'+crypto.randomUUID();this.questions.set(id,m.id);this.reverseQuestions.set(JSON.stringify(m.id),id);
      this.write({...m,id});
    });
    rpc.on('disconnected',()=>{
      for(const id of this.threads.keys())this.write({method:'thread/status/changed',params:{threadId:id,status:{type:'notLoaded'}}});
      this.threads.clear();this.questions.clear();this.reverseQuestions.clear();
    });
  }
  notification(message){
    const id=threadOf(message);if(!this.threads.has(id))return;
    const p=message.params || {};
    if(message.method==='thread/status/changed')this.threads.set(id,p.status);
    if(message.method==='turn/started')this.threads.set(id,{type:'active',activeFlags:[]});
    if(message.method==='turn/completed')this.threads.set(id,{type:'idle'});
    if(message.method==='serverRequest/resolved'){
      const key=JSON.stringify(p.requestId),question=this.reverseQuestions.get(key);
      if(question){message={...message,params:{...p,requestId:question}};this.reverseQuestions.delete(key);this.questions.delete(question);}
    }
    this.write(message);
  }
  async adopt(request){
    if(request.method!=='thread/resume' || !request.params?.threadId)return false;
    await this.rpc.connect();const id=request.params.threadId;let cursor,found=false;
    do{
      const page=await this.rpc.request('thread/loaded/list',{limit:100,...(cursor?{cursor}:{})});
      found=page.data.includes(id);cursor=page.nextCursor;
    }while(!found && cursor);
    // A foreign writer is never bypassed. Only an already-loaded managed
    // fallback can be shared with the returning native editor.
    if(!found)return false;
    const result=await this.rpc.request(request.method,request.params);
    this.threads.set(id,result.thread.status || {type:'idle'});
    this.write({id:request.id,result});return true;
  }
  handles(message){return this.threads.has(threadOf(message)) || !message.method && this.questions.has(message.id);}
  async dispatch(message){
    if(!message.method){
      const id=this.questions.get(message.id);this.questions.delete(message.id);this.reverseQuestions.delete(JSON.stringify(id));
      if(message.error)this.rpc.ws.send(JSON.stringify({id,error:message.error}));else await this.rpc.respond(id,message.result);
      return;
    }
    try{
      const result=message.method==='thread/items/list'?await this.itemHistory.list(message.params):await this.rpc.request(message.method,message.params);
      if(message.id!==undefined)this.write({id:message.id,result});
    }catch(error){if(message.id!==undefined)this.write({id:message.id,error:{code:typeof error.code==='number'?error.code:-32603,message:error.message,...(error.data?{data:error.data}:{})}});}
  }
  merge(method,message){
    if(!message.result || !Array.isArray(message.result.data))return message;
    if(method==='thread/loaded/list' && !message.result.nextCursor)return {...message,result:{...message.result,data:[...new Set([...message.result.data,...this.threads.keys()])]}};
    if(method==='thread/list')return {...message,result:{...message.result,data:message.result.data.map(t=>this.threads.has(t.id)?{...t,status:this.threads.get(t.id)}:t)}};
    return message;
  }
  close(){this.rpc.close();}
}

export function installSharedEditor({child,output,nativeRequests,initializeParams,write=message=>process.stdout.write(JSON.stringify(message)+'\n'),rpc}){
  const config=loadConfig();
  const shared=new SharedEditor({rpc:rpc || new RpcClient(backendUrl(config),secrets().backendToken,'codex_editor_backup',{initializeParams}),write});
  const originalWrite=child.stdin.write.bind(child.stdin),originalLine=output.listeners('line')[0];
  if(!originalLine)throw Error('Native relay line reader is missing.');
  child.stdin.write=function(data,...args){
    let m;try{m=JSON.parse(String(data));}catch{}
    if(m && shared.handles(m)){
      nativeRequests.delete(String(m.id));shared.dispatch(m).catch(()=>{});
      const callback=args.find(value=>typeof value==='function');callback?.();return true;
    }
    return originalWrite(data,...args);
  };
  output.removeListener('line',originalLine);
  output.on('line',line=>{
    let m;try{m=JSON.parse(line);}catch{return originalLine(line);}
    if(!m || typeof m!=='object')return originalLine(line);
    const request=nativeRequests.get(String(m.id));
    if(request?.method==='thread/resume' && m.error && /active writer|writer lock|another app/i.test(m.error.message)){
      shared.adopt({id:m.id,...request}).then(adopted=>{
        if(adopted)nativeRequests.delete(String(m.id));else originalLine(line);
      }).catch(()=>originalLine(line));return;
    }
    const merged=shared.merge(request?.method,m);originalLine(merged===m?line:JSON.stringify(merged));
  });
  child.once('exit',()=>shared.close());
  return shared;
}
