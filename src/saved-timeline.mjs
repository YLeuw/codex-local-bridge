import { randomUUID } from 'node:crypto';
import { openRollout } from './rollout-file.mjs';
import {HttpError} from './journal.mjs';
import {describeCall,describeOutput,toolResults} from '../public/tool-format.js';
import {ToolInvocations} from './tool-invocations.mjs';
import {ProjectedToolHistory} from './projected-tool-history.mjs';

const bounded = (value,limit) => typeof value === 'string' ? value.slice(0,limit) : '';
const internalUser = /^\s*<(?:codex_internal_context|external_goal_objective|external_codex_apps_|environment_context)(?:\s|>|_)/;

// Keep the public conversation and tool activity in the order the IDE saved
// them. Never retain reasoning records, model instructions or raw tool results.
export class SavedTimeline {
  constructor(threadId, redact = text => text) {
    this.generation = randomUUID();
    this.redact = redact;
    this.invocations=new ToolInvocations();
    this.projectedTools=new ProjectedToolHistory();
    this.sessions=new Map();
    this.threadId = threadId;
    this.rows = [];
    this.pending = new Map();
    this.ranges = new Map();
    this.callRows = new Map();
    this.turnId = null;
    this.messageCount = 0;
    this.projectionOrdinal = 0;
    this.version=0;this.changed=new Map();
  }
  touch(item){if(item)this.changed.set(item.id,++this.version);}
  add(item,at) {
    const index = this.rows.length;
    this.rows.push({turnId:this.turnId,item:{...item,id:'saved-row-'+index,startedAtMs:at}});
    this.projectedTools.add(this.rows[index]);
    this.touch(this.rows[index].item);
    return this.rows[index].item;
  }
  finish(callId,at,status) {
    const item = this.pending.get(callId);
    if (!item) return;
    item.status = status; item.completedAtMs = at;
    this.touch(item);
    this.pending.delete(callId);
  }
  consume(record,range) {
    const p = record.payload || {};
    const at = Date.parse(record.timestamp) || null;
    if (record.type === 'event_msg') {
      if (p.type === 'task_started') this.turnId = p.turn_id;
      if (p.type === 'user_message' && typeof p.message==='string' && !internalUser.test(p.message)) {
        let row;
        if(p.message.trim()||['images','local_images','audio','local_audio'].some(key=>p[key]?.length))this.projectionOrdinal++;
        if(p.message.trim()){
          this.add({type:'userMessage',clientId:p.client_id,content:[{type:'text',text:bounded(p.message,18000)}]},at);
          row=this.rows.at(-1);this.messageCount++;
        }
        if(p.message.trim()||['images','local_images','audio','local_audio'].some(key=>p[key]?.length))this.projectedTools.message(row,p.message);
      }
      if (p.type === 'agent_message' && [undefined,null,'commentary','final_answer'].includes(p.phase) && p.message) {
        this.add({type:'agentMessage',text:bounded(p.message,18000),phase:p.phase,bridgeProjectedOrdinal:++this.projectionOrdinal},at);
        this.projectedTools.message(this.rows.at(-1),p.message,p.phase);
        this.messageCount++;
      }
      if (['task_complete','task_interrupted','turn_aborted'].includes(p.type)) {
        for (const id of this.pending.keys()) this.finish(id,at,p.type === 'task_complete' ? 'Ended' : 'Interrupted');
      }
      if (p.type === 'mcp_tool_call_end') this.finish(p.call_id,at,p.result?.Err ? 'Failed' : 'Finished');
      return;
    }
    if (record.type !== 'response_item') return;
    if (['custom_tool_call_output','function_call_output'].includes(p.type)) {
      const row = this.callRows.get(p.call_id);
      if (row && range) {
        this.touch(row);
        this.ranges.get(row.id).output = range;
        row.hasOutput = true;
        if (p.output !== undefined) {
          const preview=describeOutput(p.output);
          row.outputPreview=this.redact(preview.output).slice(0,1200);
          row.exitCode=preview.exitCode;
          if(Array.isArray(p.output))row.imageCount=p.output.filter(v=>v.type==='input_image' || v.type==='image').length;
        }
      }
      if(row) {
        const actions=this.ranges.get(row.id).actions || [];
        const results=toolResults(p.output);
        const partitioned=actions.length===results.length && results.length>0;
        const own=partitioned?results.filter((result,index)=>actions[index].kind==='shell'):p.output;
        if(partitioned){
          const ownPreview=describeOutput(own);row.outputPreview=this.redact(ownPreview.output).slice(0,8000);row.exitCode=ownPreview.exitCode;
          for(let index=0;index<actions.length;index++){
            const action=actions[index];
            if(action.kind!=='poll')continue;
            const target=this.rows.find(r=>r.item.id===this.sessions.get(action.session))?.item;
            if(!target)continue;
            this.touch(target);
            const result=describeOutput(results[index]);
            target.outputPreview=((target.outputPreview || '')+'\n'+this.redact(result.output)).trim().slice(-8000);
            if(result.exitCode!==undefined){target.exitCode=result.exitCode;target.status='Finished';}
            (this.ranges.get(target.id).outputs ||= []).push({range,callId:p.call_id,filter:index});
          }
        }
        const target=!partitioned && row.outputTarget ? this.rows.find(r=>r.item.id===row.outputTarget)?.item : row;
        this.touch(target);
        const raw=p.output;
        const visit=value=>{
          if(Array.isArray(value)){for(const part of value)visit(part);return;}
          if(value && typeof value==='object'){
            if(value.session_id!=null)this.sessions.set(String(value.session_id),target.id);
            for(const child of Object.values(value))visit(child);
          } else if(typeof value==='string') {
            const cell=/Script running with cell ID ([\w:.-]+)/.exec(value)?.[1];
            if(cell)this.sessions.set(cell,target.id);
            if(/^\s*[\[{]/.test(value))try{visit(JSON.parse(value));}catch{}
          }
        };
        visit(raw);
        const ranges=this.ranges.get(target.id);
        if(range)(ranges.outputs ||= []).push({range,callId:p.call_id,...(partitioned?{own:true}:{})});
        if(!partitioned && row!==target) {
          const result=describeOutput(raw);
          target.outputPreview=((target.outputPreview || '')+'\n'+this.redact(result.output)).trim().slice(-8000);
          if(result.exitCode!==undefined){target.exitCode=result.exitCode;target.status='Finished';}
        }
      }
      this.finish(p.call_id,at,'Finished'); return;
    }
    if (!['function_call','custom_tool_call'].includes(p.type) || !p.call_id || !p.name) return;
    const name = bounded(p.name,180);
    let label = '', command = '';
    if (p.type === 'function_call') {
      try {
        const input = JSON.parse(p.arguments);
        label = bounded(input.title,180);
        if (/(^|[.])exec_command$/.test(name)) command = bounded(input.cmd,1200);
      } catch {}
    }
    const raw = typeof p.input === 'string' ? p.input : p.arguments;
    const nested = typeof raw === 'string' ? [...raw.matchAll(/\btools\.([\w]+)\s*\(/g)].slice(0,3).map(m=>m[1]) : [];
    const preview = label || command || [...new Set(nested)].join(', ') || bounded(raw,120).split('\n')[0];
    const item = this.add({type:'savedToolCall',tool:name,label:bounded(preview,120),status:'Running'},at);
    const polled=/(?:session_id|cell_id)["']?\s*:\s*["']?([\w:.-]+)/.exec(raw || '')?.[1];
    const display=describeCall(name,raw,label || command || [...new Set(nested)].join(', '));
    const commands=this.invocations.inspect(typeof raw==='string'?raw:'');
    const actions=this.invocations.actions;
    if(polled && this.sessions.has(polled) && !commands.length){item.outputTarget=this.sessions.get(polled);item.hidden=true;}
    if(commands.length) {display.title='Shell';display.command=commands.join('\n$ ');}
    item.toolTitle=display.title;
    if(/(?:view_image|emitImage)\s*\(/.test(raw || '') || /view_image$/.test(name)) {
      item.toolTitle='Image';item.imageCount=1;
    }
    item.commandPreview=this.redact(display.command).slice(0,4000);
    this.ranges.set(item.id,{input:range,callId:p.call_id,actions});
    this.callRows.set(p.call_id,item);
    this.pending.set(p.call_id,item);
  }
  oversized(prefix,range) {
    // The rollout stores the event and call identifiers ahead of the payload.
    // Index only that header. The complete result stays on disk until opened.
    const header = prefix.slice(0,1024);
    const payloadAt = header.indexOf('"payload"');
    if (payloadAt < 0 || !/"type"\s*:\s*"response_item"/.test(header.slice(0,payloadAt))) return;
    const type = /"payload"\s*:\s*\{\s*"type"\s*:\s*"(function_call(?:_output)?|custom_tool_call(?:_output)?)"/.exec(header)?.[1];
    const call_id = /"call_id"\s*:\s*"([a-zA-Z0-9_-]+)"/.exec(header)?.[1];
    if (!type || !call_id) return;
    const name = /"name"\s*:\s*"([\w.:-]+)"/.exec(header)?.[1];
    const timestamp = /"timestamp"\s*:\s*"([^"]+)"/.exec(header)?.[1];
    this.consume({type:'response_item',timestamp,payload:{type,call_id,name}},range);
  }
  async openRanges(path) {
    const { handle, reset } = await openRollout(path, this.checkpoint);
    if (this.checkpoint && reset) {
      await handle.close();
      throw new HttpError(409, 'The saved transcript changed. Refresh the chat.');
    }
    return handle;
  }
  async details(path,id) {
    const ranges = this.ranges.get(id);
    if (!ranges) throw new HttpError(404,'Tool call unavailable.');
    const file = await this.openRanges(path);
    const read = async (range,output,callId=ranges.callId,filter) => {
      if (!range) return null;
      if (range.length > 16*1024*1024) return 'This individual tool record is over 16 MB. Open it in VS Code.';
      const buffer = Buffer.alloc(range.length);
      let offset = 0;
      while (offset < buffer.length) {
        const {bytesRead} = await file.read(buffer,offset,buffer.length-offset,range.start+offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const record = JSON.parse(buffer.toString('utf8',0,offset));
      const p = record.payload;
      const types = output ? ['function_call_output','custom_tool_call_output'] : ['function_call','custom_tool_call'];
      if (record.type !== 'response_item' || p?.call_id !== callId || !types.includes(p.type)) throw new HttpError(409,'The saved tool record changed. Reopen this chat.');
      if(output && filter!==undefined)return describeOutput(toolResults(p.output)[filter]).output;
      let value = output ? p.output : p.input ?? p.arguments;
      if (output && Array.isArray(value)) value = value.map(v=>typeof v==='string' ? v : typeof v.text==='string' ? v.text : '['+(v.type || 'attachment')+']').join('\n');
      if (!output && p.type === 'function_call' && typeof value === 'string') {
        try { value = JSON.parse(value); } catch {}
      }
      if (typeof value !== 'string') value = JSON.stringify(value ?? '',null,2);
      return value.length > 96000 ? value.slice(0,64000)+'\n[…output shortened…]\n'+value.slice(-32000) : value;
    };
    try {
      const [input,outputs] = await Promise.all([read(ranges.input,false),Promise.all((ranges.outputs || (ranges.output?[{range:ranges.output,callId:ranges.callId}]:[])).map(entry=>read(entry.range,true,entry.callId,entry.filter)))]);
      const output=outputs.length?outputs.join('\n'):null;
      // Format each saved receipt before joining. Otherwise two empty polling
      // wrappers become one string and only its first header can be recognized.
      const displayOutput=outputs.map(value=>describeOutput(value).output).filter(Boolean).join('\n');
      const row=this.rows.find(r=>r.item.id===id)?.item;
      return {input,output,...(row && row.toolTitle!=='Tool call'?{display:{title:row.toolTitle,command:row.commandPreview,output:displayOutput}}:{})};
    } finally { await file.close(); }
  }
  async image(path,id,index) {
    const range=this.ranges.get(id)?.output;
    if(!range || range.length>32*1024*1024)throw new HttpError(404,'Image unavailable.');
    const file=await this.openRanges(path);
    let record;
    try {
      const buffer=Buffer.alloc(range.length);
      let offset=0;
      while(offset<buffer.length) {
        const {bytesRead}=await file.read(buffer,offset,buffer.length-offset,range.start+offset);
        if(!bytesRead)break;offset+=bytesRead;
      }
      record=JSON.parse(buffer.toString('utf8',0,offset));
    } finally {await file.close();}
    const payload=record.payload;
    if(payload?.call_id!==this.ranges.get(id)?.callId)throw new HttpError(409,'This saved image changed.');
    const images=(Array.isArray(payload.output)?payload.output:[]).filter(v=>v.type==='input_image' || v.type==='image');
    const image=images[index],url=typeof image?.image_url==='string'?image.image_url:image?.image_url?.url;
    const match=/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(url || '');
    if(!match)throw new HttpError(404,'Image unavailable.');
    return {mime:match[1],bytes:Buffer.from(match[2],'base64')};
  }
  page(cursor) {
    const end = cursor ? Number(cursor.slice(6)) : this.rows.length;
    if (!Number.isSafeInteger(end) || end < 0 || end > this.rows.length) throw new HttpError(409,'This history changed. Reopen the chat to load it again.');
    const start = Math.max(0,end-50);
    const rows=this.rows.slice(start,end).filter(row=>!row.item.hidden);
    // Keep the latest instruction visible when a long run has produced more
    // than a page of tools. Earlier pages still use their original cursor.
    const latestUser=!cursor && this.rows.findLast(r=>r.item.type==='userMessage');
    if(latestUser && !rows.includes(latestUser))rows.unshift(latestUser);
    return {items:rows.reverse(),nextCursor:start ? 'saved:'+start : null,historyView:'saved',savedVersion:this.version,savedGeneration:this.generation};
  }
  since(previous) {
    if (previous.savedGeneration === this.generation && Number.isSafeInteger(previous.savedVersion) &&
        previous.savedVersion >= 0 && previous.savedVersion <= this.version) return this.updates(previous.savedVersion);
    return {...this.page(),partialItems:false};
  }
  updates(since){
    // A flush may contain more than one page. Send every changed public row,
    // including an earlier command whose output just completed.
    return {items:this.rows.filter(r=>(this.changed.get(r.item.id)||0)>since).reverse(),savedVersion:this.version,partialItems:true};
  }
}

