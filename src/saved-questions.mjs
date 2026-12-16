import {openRollout} from './rollout-file.mjs';
import { SavedTimeline } from './saved-timeline.mjs';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { HttpError } from './journal.mjs';
import {ProjectedMessageIds} from './projected-message-ids.mjs';

const MAX_LINE = 256 * 1024;
const questionId = (threadId, callId) => 'saved_' + crypto.createHash('sha256').update(JSON.stringify([threadId, callId])).digest('hex').slice(0, 40);
const questionReply = /^\s*<send_user_message_question_reply>\s*([\s\S]*)\s*<\/send_user_message_question_reply>\s*$/;

export function parseQuestionReply(text) {
  const match = typeof text === 'string' && questionReply.exec(text);
  if (!match) return [];
  try { const data = JSON.parse(match[1]); return Array.isArray(data) ? data.filter(q => typeof q.questionItemId === 'string' && typeof q.answer === 'string') : []; }
  catch { return []; }
}

export function validateQuestionAnswers(questions, body) {
  const answers = Object.create(null);
  for (const q of questions) {
    const answer = body.answers?.[q.id];
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 5000) throw new HttpError(400, 'Answer each question (up to 5,000 characters per answer).');
    if (q.options?.length && !q.isOther && !q.options.some(o => o.label === answer)) throw new HttpError(400, 'Choose one of the listed options.');
    answers[q.id] = { answers:[answer] };
  }
  return answers;
}

// Inspect only the public asynchronous question tool and public user replies.
// Other tool arguments/results and reasoning are discarded. Initial scans use
// bounded buffers; later reads consume only newly appended bytes.
export class SavedQuestions extends EventEmitter {
  constructor({ receipts, redact } = {}) { super(); this.redact = redact; this.files = new Map(); this.receipts = receipts; this.queued = new Map(); this.inflight = new Set(); }
  resolve(file,call) {
    file.calls.delete(call.callId); this.queued.delete(call.id);
    this.emit('resolved',{threadId:file.threadId,id:call.id});
  }
  async read(thread,{timeline = false} = {}) {
    if (!thread?.path?.endsWith('.jsonl')) return [];
    let file = this.files.get(thread.id);
    if (!file || file.path !== thread.path) {
      file = { threadId:thread.id, path:thread.path, offset:0, partial:'', skipping:false, decoder:new StringDecoder('utf8'), calls:new Map(),messageIds:new ProjectedMessageIds() };
      this.files.set(thread.id, file);
      while (this.files.size > 100) this.files.delete(this.files.keys().next().value);
    }
    // Serialize reads for a file; each caller subsequently checks for growth.
    const previous = file.busy || Promise.resolve();
    const current = previous.catch(() => {}).then(() => {
      if (timeline && !file.timeline) {
        file.timeline = new SavedTimeline(thread.id,this.redact);
        Object.assign(file,{offset:0,lineStart:0,partial:'',skipping:false,decoder:new StringDecoder('utf8'),calls:new Map(),messageIds:new ProjectedMessageIds()});
      }
      return this.scan(file);
    }); file.busy = current;
    try { await current; } finally { if (file.busy === current) file.busy = null; }
    return this.pending(file);
  }
  async scan(file) {
    const {handle,stat,reset,checkpoint} = await openRollout(file.path,file.checkpoint);
    try {
      if (reset) {
        file.latestUser = undefined;
        if (file.checkpoint || file.offset) {
          Object.assign(file, {
            timeline: file.timeline ? new SavedTimeline(file.threadId,this.redact) : null,
            offset: 0, lineStart: 0, partial: '', skipping: false,
            decoder: new StringDecoder('utf8'), calls: new Map(), messageIds: new ProjectedMessageIds()
          });
        }
      }
      const end = stat.size, buffer = Buffer.alloc(64 * 1024);
      while (file.offset < end) {
        const {bytesRead} = await handle.read(buffer,0,Math.min(buffer.length,end-file.offset),file.offset);
        if (!bytesRead) throw Error('Saved transcript changed during read.');
        let start = 0;
        while (start < bytesRead) {
          const newline = buffer.subarray(0,bytesRead).indexOf(10,start);
          const stop = newline < 0 ? bytesRead : newline;
          const part = buffer.subarray(start,stop);
          if (!file.skipping) {
            file.partial += file.decoder.write(part);
            if (file.partial.length > MAX_LINE) {
              file.partial = file.partial.slice(0,2048); file.skipping = true;
            }
          }
          if (newline < 0) break;
          const next = file.offset+newline+1;
          const range = {start:file.lineStart || 0,length:next-(file.lineStart || 0)};
          if (file.skipping) file.timeline?.oversized(file.partial,range);
          else this.consume(file,file.partial+file.decoder.end(),range);
          file.lineStart = next; file.partial = ''; file.skipping = false;
          file.decoder = new StringDecoder('utf8');
          start = newline+1;
        }
        file.offset += bytesRead;
      }
      file.checkpoint=checkpoint;
      if (file.timeline) file.timeline.checkpoint=checkpoint;
    } catch (error) {
      file.checkpoint=null;
      throw error;
    } finally { await handle.close(); }
  }
  consume(file, line, range) {
    let record; try { record = JSON.parse(line); } catch { return; }
    file.messageIds.consume(record);
    file.timeline?.consume(record,range);
    const p = record.payload || {};
    if(record.type==='event_msg' && p.type==='user_message' && typeof p.message==='string' && p.message.trim() && !/^\s*<(?:codex_internal_context|external_goal_objective|external_codex_apps_|environment_context)/.test(p.message)){
      const identity=p.client_id || crypto.createHash('sha256').update(record.timestamp+'\n'+p.message).digest('hex').slice(0,32);
      file.latestUser={id:'bridge-user-'+identity,type:'userMessage',clientId:p.client_id,startedAtMs:Date.parse(record.timestamp) || null,content:[{type:'text',text:(this.redact?this.redact(p.message):p.message).slice(0,18000)}]};
    }
    if (record.type === 'response_item' && p.type === 'function_call' && ['request_user_input_async','functions.request_user_input_async'].includes(p.name)) {
      let args; try { args = JSON.parse(p.arguments); } catch { return; }
      if (typeof p.call_id !== 'string' || !Array.isArray(args.questions)) return;
      const questions = args.questions.flatMap((q,index) => typeof q.title === 'string' && q.title.trim() ? [{
        id:JSON.stringify(['request_user_input_async',p.call_id,index]), header:args.questions.length > 1 ? `Question ${index+1}` : '', question:q.title,
        isOther:true, isSecret:Boolean(q.isSecret), options:Array.isArray(q.options) ? q.options.filter(o=>typeof o==='string').map(label=>({ label,description:'' })) : null
      }] : []);
      if (!questions.length) return;
      file.calls.set(p.call_id, { id:questionId(file.threadId,p.call_id), callId:p.call_id, questions, receivedAt:record.timestamp });
    }
    if (record.type === 'response_item' && p.type === 'function_call_output' && file.calls.has(p.call_id)) {
      try { if (JSON.parse(p.output)?.accepted === false) file.calls.delete(p.call_id); } catch { /* No public question data in other tool output. */ }
    }
    const messages = record.type === 'event_msg' && p.type === 'user_message' ? [p.message]
      : record.type === 'response_item' && p.type === 'message' && p.role === 'user' ? (p.content || []).filter(c=>c.type==='input_text').map(c=>c.text) : [];
    for (const message of messages) {
      const replies = parseQuestionReply(message);
      // These advisory questions belong to the current user turn. A new user
      // instruction supersedes old unanswered prompts; host bookkeeping does not.
      if (!replies.length && typeof message === 'string' && message.trim() && !/^\s*<(?:codex_internal_context|external_goal_objective|external_codex_apps_|environment_context)/.test(message)) {
        for (const call of file.calls.values()) this.resolve(file,call);
      }
      for (const answer of replies) {
      let identity; try { identity = JSON.parse(answer.questionItemId); } catch { continue; }
      if (!Array.isArray(identity) || identity[0] !== 'request_user_input_async') continue;
      const call = file.calls.get(identity[1]); if (!call) continue;
      call.questions = call.questions.filter(q=>q.id !== answer.questionItemId);
      if (!call.questions.length) this.resolve(file,call);
      }
    }
  }
  delivery(id, ignoreReceipt) {
    if (this.queued.has(id)) return { status:'queued',...this.queued.get(id) };
    const receipts = [...(this.receipts?.entries.values() || [])].filter(r=>r.operation === `approval:${id}` && r.id !== ignoreReceipt);
    const receipt = receipts.findLast(r=>r.state === 'complete' && r.result?.status === 'queued') || receipts.at(-1);
    if (receipt?.state === 'complete' && receipt.result?.status === 'queued') return { status:'queued', queuedId:receipt.result.queuedId };
    if (receipt && receipt.state !== 'complete') return { status:'unknown' };
    return { status:'pending' };
  }
  pending(file, ignoreReceipt) {
    return [...file.calls.values()].map(call => ({
      id:call.id, method:'item/tool/requestUserInput', delivery:'queue', ...this.delivery(call.id,ignoreReceipt), receivedAt:call.receivedAt,
      params:{ threadId:file.threadId, itemId:call.callId, isBlocking:false, questions:call.questions }
    }));
  }
  async answer(id, body, deliver) {
    const file = [...this.files.values()].find(f=>[...f.calls.values()].some(call=>call.id===id));
    if (!file) throw new HttpError(409, 'This question was already answered or is no longer pending.', 'request_resolved');
    if(body.threadId&&body.threadId!==file.threadId)throw new HttpError(400,'This question belongs to a different chat.');
    await this.read({ id:file.threadId, path:file.path });
    const question = this.pending(file,body.requestId).find(q=>q.id===id);
    if (!question) throw new HttpError(409, 'This question was already answered or is no longer pending.', 'request_resolved');
    if (question.status !== 'pending' || this.inflight.has(id)) throw new HttpError(409, 'An answer was already queued. Waiting for this chat to read it.', 'delivery_unknown');
    const answers = validateQuestionAnswers(question.params.questions,body);
    const reply = question.params.questions.map(q=>({questionItemId:q.id,question:q.question,answer:answers[q.id].answers[0]}));
    const text = '<send_user_message_question_reply>\n'+JSON.stringify(reply)+'\n</send_user_message_question_reply>';
    this.inflight.add(id);
    try {
      const result = await deliver(file.threadId,text);
      this.queued.set(id,{ queuedId:result.queuedId });
      return { ...result, questionId:id, delivery:'queue' };
    } finally { this.inflight.delete(id); }
  }
}
