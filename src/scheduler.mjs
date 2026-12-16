import fs from 'node:fs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Temporal } from '@js-temporal/polyfill';
import { HttpError } from './journal.mjs';
import { checkId, checkText } from './service.mjs';
import { checkAttachmentIds } from './uploads.mjs';

export const DEFAULT_TIME_ZONE = 'Europe/Amsterdam';
const STEER_GRACE_MS = 60000;
const copy = value => structuredClone(value);
// Temporal omits zero fractional seconds. Lexical order would put .001Z before Z.
const byDeadline = (a, b) =>
  Date.parse(a.dueAt) - Date.parse(b.dueAt) || Date.parse(a.createdAt) - Date.parse(b.createdAt);
function listedJob(job) {
  const { ownerDigest, ...visible } = job;
  return copy(visible);
}
export const deliveryId = id => `scheduled_${id}`;

export function deliverScheduled(journal, service, job, requestId) {
  const body = { requestId, text: job.text, mode: job.mode };
  // Keep the original fingerprint for existing text-only receipts.
  if (job.attachments !== undefined) {
    const ids = checkAttachmentIds(job.attachments);
    if (ids.length) body.attachments = ids;
  }
  return journal.run(requestId, `send:${job.threadId}`, body,
    () => service.send(job.threadId, body, { expectedOwner: job.ownerDigest }),
    { surface: 'scheduled_message' });
}

export function scheduleTime(local, zone = DEFAULT_TIME_ZONE, now = Date.now(), {immediate=false} = {}) {
  if (!immediate && (typeof local !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(local))) throw new HttpError(400, 'Choose a valid date and time.');
  if (typeof zone !== 'string' || zone.length > 100) throw new HttpError(400, 'Choose a valid time zone.');
  let time;
  try {
    time = immediate ? Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone) : Temporal.ZonedDateTime.from(`${local}[${zone}]`, { disambiguation: 'reject', overflow: 'reject' });
  } catch { throw new HttpError(400, 'That time is invalid or ambiguous because of a clock change. Choose another time.'); }
  if (!immediate && time.epochMilliseconds <= now) throw new HttpError(400, 'Choose a time in the future.');
  const maximum=Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).add({months:1});
  if(time.epochMilliseconds>maximum.epochMilliseconds)throw new HttpError(400,'Schedule messages no more than one month ahead.');
  return { dueAt: time.toInstant().toString(), dueLocal: immediate?time.toPlainDateTime().toString({smallestUnit:'second'}):local, timeZone: time.timeZoneId };
}

// Claim on disk before dispatch. The delivery journal settles crash recovery:
// a completed receipt is recovered, an uncertain receipt is never re-sent.
export class MessageScheduler extends EventEmitter {
  constructor({ file, deliver, ready = () => true, prepare, receipt, storage, now = Date.now, requireOwner = false }) {
    super();
    this.requireOwner = requireOwner;
    this.file = file; this.deliver = deliver; this.ready = ready;
    this.storage=storage;this.receipt = receipt; this.now = now; this.prepare=prepare;this.prepared=new Set();this.prepareRetry=new Map();this.generation=0; this.jobs = new Map(); this.running = false;
    const saved=storage?storage.read():fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
    if (saved) {
      if (saved.version !== 1 || !Array.isArray(saved.jobs)) throw new Error('Unrecognized schedule storage format.');
      for (const job of saved.jobs) this.jobs.set(job.id, job);
      let changed = false;
      for (const job of this.jobs.values()) {
        if (job.status !== 'dispatching') continue;
        const receiptValue = this.receipt?.(deliveryId(job.id));
        if (receiptValue?.state === 'complete') {
          job.status = 'delivered'; job.result = receiptValue.result; job.deliveredAt = receiptValue.at;
        } else if (this.receipt && !receiptValue) {
          // The journal is flushed before any upstream action. No receipt means
          // dispatch had not begun, so this claim can safely return to pending.
          job.status = 'scheduled'; delete job.dispatchingAt;
        } else {
          job.status = 'unknown'; job.error = 'Delivery was interrupted. Check the chat before scheduling this message again.';
        }
        changed = true;
      }
      if (changed) this.save();
    }
  }

  save(context) {
    if(this.storage){try{return this.storage.write({jobs:[...this.jobs.values()]},context);}catch(error){this.emit('fault',error);throw error;}}
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ version: 1, jobs: [...this.jobs.values()] }, null, 2)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, this.file);
  }

  changed(job) { this.arm(); this.emit('changed', { threadId: job.threadId, scheduleId: job.id }); }

  needsReview(job) {
    return this.requireOwner && job.status === 'scheduled' && !job.ownerDigest;
  }

  reviewCount() {
    let count = 0;
    for (const job of this.jobs.values()) if (this.needsReview(job)) count++;
    return count;
  }

  list(threadId) {
    if (threadId) checkId(threadId);
    return [...this.jobs.values()].filter(j => !threadId || j.threadId === threadId)
      .sort((a,b) => {
        const ap = a.status === 'scheduled' || a.status === 'dispatching';
        const bp = b.status === 'scheduled' || b.status === 'dispatching';
        return ap !== bp ? (ap ? -1 : 1) : ap ? byDeadline(a,b) : b.createdAt.localeCompare(a.createdAt);
      }).map(j => {
        const needsAccountReview = this.needsReview(j);
        const due = !needsAccountReview && j.status === 'scheduled' && Date.parse(j.dueAt) <= this.now();
        return {
          ...listedJob(j),
          needsAccountReview,
          waitingForPc: due && !this.ready(j),
          waitingForEditor: Boolean(due && this.prepare && !this.prepared.has(j.id))
        };
      });
  }

  get(id) {
    checkId(id); const job = this.jobs.get(id);
    if (!job) throw new HttpError(404, 'Scheduled message not found.');
    return copy(job);
  }

  fields(input, priorAttachments = []) {
    checkId(input.threadId);
    const attachments = checkAttachmentIds(input.attachments === undefined ? priorAttachments : input.attachments);
    if (!attachments.length || typeof input.text !== 'string' || input.text.trim() || input.text.length > 50000)
      checkText(input.text);
    if (!['queue', 'steer'].includes(input.mode)) throw new HttpError(400, 'Choose Queue or Steer.');
    if(input.timing!==undefined&&!['now','custom'].includes(input.timing))throw new HttpError(400,'Choose a valid scheduling option.');
    return {
      threadId: input.threadId, threadTitle: String(input.threadTitle || 'Local chat').slice(0, 180),
      text: input.text, mode: input.mode,
      ...(attachments.length || priorAttachments.length ? { attachments } : {}),
      ...scheduleTime(input.dueLocal, input.timeZone, this.now(),{immediate:input.timing==='now'})
    };
  }

  create(input,context,ownerDigest) {
    if ([...this.jobs.values()].filter(j => ['scheduled','dispatching'].includes(j.status)).length >= 100) throw new HttpError(409, 'There are already 100 pending messages. Cancel one before adding another.');
    const fields = this.fields(input);
    const job = { id: crypto.randomUUID(), ...(ownerDigest ? {ownerDigest} : {}), ...fields, status: 'scheduled', createdAt: new Date(this.now()).toISOString() };
    this.jobs.set(job.id, job);
    try { this.save(context); } catch (e) { this.jobs.delete(job.id); throw e; }
    this.changed(job); return copy(job);
  }

  async updateVerified(id, input, context, rpc, assertDevice) {
    const saved = this.get(id);
    const revision = this.jobs.get(id);
    const dispatch = await rpc.beginDelivery(saved.threadId, {
      durable: true,
      expectedOwner: saved.ownerDigest
    });
    return dispatch(ownerDigest => {
      // Another edit can commit in the same millisecond as this one.
      if (this.jobs.get(id) !== revision)
        throw new HttpError(409, 'The schedule changed. Reload it before editing.', 'schedule_changed');
      assertDevice();
      return this.update(id, input, context, ownerDigest);
    });
  }

  update(id, input,context, verifiedOwner) {
    const previous = this.get(id);
    if (previous.status !== 'scheduled') throw new HttpError(409, 'This message has already started delivery and cannot be edited.');
    const job = { ...previous, ...this.fields({ ...input, threadId: previous.threadId, threadTitle: previous.threadTitle }, previous.attachments), updatedAt: new Date(this.now()).toISOString() };
    if (!job.ownerDigest && verifiedOwner) job.ownerDigest = verifiedOwner;
    this.jobs.set(id, job);
    try { this.save(context); } catch (e) { this.jobs.set(id, previous); throw e; }
    this.prepared.delete(id);this.prepareRetry.delete(id);
    this.changed(job); return copy(job);
  }

  cancel(id,context) {
    const previous = this.get(id);
    if (previous.status === 'cancelled') return previous;
    if (previous.status !== 'scheduled') throw new HttpError(409, 'This message has already started delivery. Check the chat before taking another action.');
    const job = { ...previous, status: 'cancelled', cancelledAt: new Date(this.now()).toISOString() };
    this.jobs.set(id, job);
    try { this.save(context); } catch (e) { this.jobs.set(id, previous); throw e; }
    this.prepared.delete(id);this.prepareRetry.delete(id);
    this.changed(job); return copy(job);
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    const generation=this.generation;
    try {
      this.storage?.assertUnchanged();
      const due = [...this.jobs.values()].filter(j => j.status === 'scheduled' && !this.needsReview(j) && Date.parse(j.dueAt) <= this.now())
        .sort(byDeadline);
      for (const job of due) {
        if(generation!==this.generation)break;
        // A preceding awaited dispatch may have allowed an edit or cancellation.
        if (this.jobs.get(job.id) !== job || job.status !== 'scheduled' || Date.parse(job.dueAt) > this.now()) continue;
        if (job.mode === 'steer' && this.now() - Date.parse(job.dueAt) > STEER_GRACE_MS) {
          job.status = 'failed'; job.error = 'The PC was over a minute late. Steer was not sent.'; this.save(); this.changed(job); continue;
        }
        if (this.prepare) {
          if((this.prepareRetry.get(job.id)||0)>this.now())continue;
          this.prepareRetry.set(job.id,this.now()+30000);
          this.emit('changed',{threadId:job.threadId,scheduleId:job.id});
          let prepared=false;
          try{await this.prepare(copy(job));delete job.preparationError;if(generation===this.generation&&this.jobs.get(job.id)===job)this.prepared.add(job.id);this.prepareRetry.delete(job.id);prepared=true;}
          catch{job.preparationError='Could not open the editor yet. Open Microsoft VS Code and the scheduled chat; this message is still pending.';}
          this.emit('changed',{threadId:job.threadId,scheduleId:job.id});
          if(generation!==this.generation||this.jobs.get(job.id)!==job||job.status!=='scheduled'||Date.parse(job.dueAt)>this.now())continue;
          if(!prepared)continue;
        }
        if (!this.ready(job)) continue;
        this.prepareRetry.delete(job.id);
        job.status = 'dispatching'; job.dispatchingAt = new Date(this.now()).toISOString();
        try { this.save(); }
        catch (e) { job.status = 'scheduled'; delete job.dispatchingAt; throw e; }
        this.changed(job);
        try {
          job.result = await this.deliver(copy(job), deliveryId(job.id));
          job.status = 'delivered'; job.deliveredAt = new Date(this.now()).toISOString();
        } catch (e) {
          job.status = /delivery_unknown|timed out|connection closed|not connected/i.test(`${e.code || ''} ${e.message}`) ? 'unknown' : 'failed';
          job.error = String(e.message).slice(0, 1500);
        }
        this.prepared.delete(job.id);this.prepareRetry.delete(job.id);
        this.save(); this.changed(job);
      }
    } finally { this.running = false; this.emit('idle'); }
  }

  // Wake at the next delivery deadline or when backend readiness changes.
  arm() {
    clearTimeout(this.timer);
    if (!this.started || this.running) return;
    const now = this.now();
    let next = Infinity;
    for (const job of this.jobs.values()) {
      if (job.status !== 'scheduled' || this.needsReview(job)) continue;
      const due = Date.parse(job.dueAt);
      if (due > now) next = Math.min(next,due);
      else if(this.prepare&&!this.prepared.has(job.id))next=Math.min(next,Math.max(due,this.prepareRetry.get(job.id)||0));
      else if(this.ready(job))next=Math.min(next,due);
      else if (job.mode === 'steer') next = Math.min(next,due + STEER_GRACE_MS + 1);
    }
    if (!Number.isFinite(next)) return;
    const generation = this.generation;
    this.timer = setTimeout(() => {
      // Clearing a timer cannot retract a callback already queued by the host.
      // A retired wakeup must not regain authority after Stop and restart.
      if (!this.started || generation !== this.generation) return;
      return this.tick().then(() => {
        if (this.started && generation === this.generation) this.arm();
      }, error => this.emit('fault',error));
    },
      Math.max(0,Math.min(next-now,2147483647)));
    this.timer.unref();
  }
  start() {
    this.started = true;
    if (!this.running) return this.arm();
    // A previous generation can still be awaiting editor startup. Its retired
    // timer cannot re-arm this generation, so give the new start its own wake.
    if (this.startWhenIdle) return;
    const generation = this.generation;
    this.startWhenIdle = () => {
      this.startWhenIdle = null;
      if (this.started && this.generation === generation) this.arm();
    };
    this.once('idle', this.startWhenIdle);
  }
  whenIdle(){return this.running?new Promise(resolve=>this.once('idle',resolve)):Promise.resolve();}
  stop() {
    this.started = false;
    this.generation++;
    if (this.startWhenIdle) this.off('idle', this.startWhenIdle);
    this.startWhenIdle = null;
    this.prepared.clear();
    this.prepareRetry.clear();
    clearTimeout(this.timer);
  }
}
