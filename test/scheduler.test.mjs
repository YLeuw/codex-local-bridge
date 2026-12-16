import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageScheduler, scheduleTime, deliveryId } from '../src/scheduler.mjs';
import { DeliveryOwners } from '../src/delivery-owners.mjs';
import { Journal, HttpError } from '../src/journal.mjs';

const START = Date.parse('2026-12-03T10:00:00Z');
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-schedules-'));
  t.after(() => {
    const target = fs.realpathSync(dir), parent = fs.realpathSync(os.tmpdir());
    if (path.dirname(target) !== parent || !path.basename(target).startsWith('codex-bridge-schedules-')) throw new Error('Unexpected cleanup path');
    fs.rmSync(target, { recursive: true, force: true });
  });
  let now = START, online = true, calls = [];
  const file = path.join(dir,'schedules.json'), journal = new Journal(path.join(dir,'receipts.jsonl'));
  const config = {
    file, now: () => now, ready: () => online,
    receipt: id => journal.entries.get(id),
    deliver: (job, id) => journal.run(id, `send:${job.threadId}`, { mode: job.mode, text: job.text }, async () => {
      calls.push(job);
      if (options.action) return options.action(job);
      return { threadId: job.threadId, status: job.mode === 'queue' ? 'queued' : 'steered', queuedId: 'queue-item' };
    })
  };
  return { file, journal, config, scheduler: new MessageScheduler(config), calls,
    advance: ms => { now += ms; }, online: value => { online = value; } };
}
const message = extra => ({ threadId:'thread1', threadTitle:'Test chat', text:'Run the next check', mode:'queue', dueLocal:'2026-12-03T11:01', timeZone:'Europe/Amsterdam', ...extra });
function simulateClaim(file) {
  const data = JSON.parse(fs.readFileSync(file,'utf8')); data.jobs[0].status = 'dispatching';
  fs.writeFileSync(file, JSON.stringify(data));
}

test('Amsterdam schedules resolve winter/summer offsets and reject ambiguous times', () => {
  assert.equal(Date.parse(scheduleTime('2027-01-05T12:00','Europe/Amsterdam',Date.parse('2027-01-01T10:00Z')).dueAt),Date.parse('2027-01-05T11:00Z'));
  assert.equal(Date.parse(scheduleTime('2027-07-05T12:00','Europe/Amsterdam',Date.parse('2027-07-01T10:00Z')).dueAt),Date.parse('2027-07-05T10:00Z'));
  for (const local of ['2027-03-28T02:30','2027-10-31T02:30','2027-02-30T12:00']) assert.throws(()=>scheduleTime(local,'Europe/Amsterdam',START),/invalid or ambiguous/);
  assert.throws(()=>scheduleTime('2026-12-03T10:59','Europe/Amsterdam',START),/future/);
});

test('one-calendar-month limit clamps month ends and uses the selected time zone across DST',()=>{
  const now=Date.parse('2027-01-31T11:00:00Z');
  assert.equal(scheduleTime('2027-02-28T12:00:00','Europe/Amsterdam',now).dueAt,'2027-02-28T11:00:00Z');
  assert.throws(()=>scheduleTime('2027-02-28T12:00:01','Europe/Amsterdam',now),/one month/);
  const spring=Date.parse('2027-03-15T11:00Z');
  assert.equal(scheduleTime('2027-04-15T12:00','Europe/Amsterdam',spring).dueAt,'2027-04-15T10:00:00Z');
  assert.throws(()=>scheduleTime('2027-04-15T12:01','Europe/Amsterdam',spring),/one month/);
});

for (const surface of ['list', 'delivery']) {
  test(`overdue ${surface} orders whole seconds before fractional Now deadlines after restart`, async t => {
    const f = fixture(t);
    const first = f.scheduler.create(message({ text: 'Continue' }));
    f.advance(60001);
    const next = f.scheduler.create(message({ text: 'Follow up', timing: 'now', dueLocal: '' }));
    f.advance(99);
    const last = f.scheduler.create(message({ text: 'Last', timing: 'now', dueLocal: '' }));
    const restored = new MessageScheduler(f.config);
    const expected = [first.id, next.id, last.id];
    if (surface === 'list') {
      assert.deepEqual(restored.list().map(job => job.id), expected);
      return;
    }
    await restored.tick();
    await new MessageScheduler(f.config).tick();
    assert.deepEqual(f.calls.map(job => job.id), expected);
    assert.ok(f.calls.every(job => job.mode === 'queue'));
    for (const id of expected) assert.equal(f.journal.entries.get(deliveryId(id)).state, 'complete');
  });
}

test('a clock rollback delays the wake and a later readiness event catches up without replay', async t => {
  const f = fixture(t);
  const timers = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const timer = { callback, delay, unref() {} };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', () => {});
  const job = f.scheduler.create(message());
  f.scheduler.start();
  t.after(() => f.scheduler.stop());
  assert.equal(timers[0].delay, 60000);
  f.advance(-3600000);
  await timers[0].callback();
  assert.equal(f.calls.length, 0);
  assert.equal(timers[1].delay, 3660000);
  f.advance(7200000);
  f.scheduler.arm();
  assert.equal(timers[2].delay, 0);
  await timers[2].callback();
  await timers[1].callback();
  assert.deepEqual(f.calls.map(row => row.id), [job.id]);
  assert.equal(f.journal.entries.get(deliveryId(job.id)).state, 'complete');
});

test('scheduled images survive restart and caption edits, and reach Queue exactly once in order', async t => {
  const f = fixture(t);
  const ids = ['12345678-1000-4000-8000-123456789abc','12345678-1000-4000-8000-123456789def'];
  const original = f.scheduler.create(message({ attachments: [...ids] }));
  assert.deepEqual(original.attachments, ids);
  const restored = new MessageScheduler(f.config);
  restored.update(original.id, message({ text:'New caption' }));
  assert.deepEqual(restored.get(original.id).attachments, ids);
  const calls = [];
  const { deliverScheduled } = await import('../src/scheduler.mjs');
  const service = {send: async (threadId,body) => {
    calls.push({threadId,body});
    return {status:'queued'};
  }};
  f.advance(60001);
  const deliver = (job,id) => deliverScheduled(f.journal, service, job, id);
  await new MessageScheduler({...f.config,deliver}).tick();
  await new MessageScheduler({...f.config,deliver}).tick();
  assert.deepEqual(calls, [{ threadId:'thread1',body:{
    requestId:deliveryId(original.id), text:'New caption', mode:'queue',attachments:ids
  }}]);
  await assert.rejects(deliver({...original,text:'New caption',attachments:ids.slice().reverse()},deliveryId(original.id)),{status:409});
});

test('an image-only schedule requires valid distinct upload IDs and cannot silently become empty', t => {
  const f = fixture(t);
  const id = '12345678-1000-4000-8000-123456789abc';
  for (const attachments of [null, id, [id,id], ['file.png'], [{}], Array(5).fill(id)]) {
    assert.throws(() => f.scheduler.create(message({attachments})), {status:400});
  }
  const job = f.scheduler.create(message({text:'',attachments:[id]}));
  assert.throws(() => f.scheduler.update(job.id,message({text:'',attachments:[]})), {status:400});
  assert.deepEqual(f.scheduler.get(job.id).attachments,[id]);
  assert.throws(() => f.scheduler.create(message({text:' '.repeat(50001),attachments:[id]})),{status:400});
});

test('a reordered Queue batch keeps its Continue deadlines, media and identities across offline startup', async t => {
  const f = fixture(t);
  const image = '12345678-1000-4000-8000-123456789abc';
  const local = minute => '2026-12-03T11:0' + minute;
  const jobs = ['Follow-up A', 'Continue', 'Follow-up B', 'Continue', 'Last'].map((text,index) =>
    f.scheduler.create(message({
      text, dueLocal:local(index+1), ...(index===2 ? {attachments:[image]} : {})
    }))
  );
  // Order comes from the user's saved deadlines, independent of message wording.
  const order = [1,3,2,0,4];
  for (const [position,index] of order.entries()) {
    const job = jobs[index];
    f.scheduler.update(job.id,message({text:job.text,dueLocal:local(position+1)}));
  }
  f.scheduler.cancel(jobs[4].id);
  f.advance(24*60*60*1000);
  const expected = order.slice(0,4).map(index => jobs[index].id);
  const prepared = [];
  const config = {...f.config,prepare:async job=>{ prepared.push(job.id); }};
  const recovered = new MessageScheduler(config);
  assert.deepEqual(recovered.list().filter(job=>job.status==='scheduled').map(job=>job.id),expected);
  await Promise.all([recovered.tick(),recovered.tick()]);
  await new MessageScheduler(config).tick();
  assert.deepEqual(prepared,expected);
  assert.deepEqual(f.calls.map(job=>job.id),expected);
  assert.deepEqual(f.calls.map(job=>job.text),['Continue','Continue','Follow-up B','Follow-up A']);
  assert.deepEqual(f.calls[2].attachments,[image]);
  assert.ok(f.calls.every(job=>job.mode==='queue'));
  assert.deepEqual([...f.journal.entries.keys()],expected.map(deliveryId));
  assert.equal(recovered.get(jobs[4].id).status,'cancelled');
});

test('Now is persisted as immediately due and dispatches once through the normal journal',async t=>{
  const f=fixture(t),job=f.scheduler.create(message({timing:'now',dueLocal:''}));
  assert.equal(Date.parse(job.dueAt),START);await f.scheduler.tick();await f.scheduler.tick();
  assert.equal(f.calls.length,1);assert.equal(f.scheduler.get(job.id).status,'delivered');
  assert.throws(()=>f.scheduler.create(message({timing:'invalid'})),/scheduling option/);
  assert.throws(()=>f.scheduler.create(message({dueLocal:'2027-02-01T11:00'})),/one month/);
});

test('a scheduled message survives restart and overlapping ticks deliver it once', async t => {
  const f = fixture(t); const job = f.scheduler.create(message());
  const restarted = new MessageScheduler(f.config);
  await restarted.tick(); assert.equal(f.calls.length,0);
  f.advance(60001); await Promise.all([restarted.tick(),restarted.tick()]); await restarted.tick();
  assert.equal(f.calls.length,1); assert.equal(f.calls[0].text,'Run the next check');
  assert.equal(restarted.get(job.id).status,'delivered');
});

test('edited timing/text takes effect and cancellation persists across restart', async t => {
  const f = fixture(t), job = f.scheduler.create(message());
  f.scheduler.update(job.id, message({text:'Edited instruction',dueLocal:'2026-12-03T11:02'}));
  f.advance(60001); await f.scheduler.tick(); assert.equal(f.calls.length,0);
  const cancelled = f.scheduler.cancel(job.id); assert.equal(cancelled.status,'cancelled');
  f.advance(120000); const restarted = new MessageScheduler(f.config); await restarted.tick();
  assert.equal(f.calls.length,0); assert.equal(restarted.get(job.id).status,'cancelled');
});

test('an edited pending message delivers the revised content at the revised time', async t => {
  const f=fixture(t),job=f.scheduler.create(message());
  f.scheduler.update(job.id,message({text:'Revised',dueLocal:'2026-12-03T11:02'}));
  f.advance(120001);await f.scheduler.tick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].text,'Revised');
});

test('Queue waits for reconnection, while a stale Steer is skipped', async t => {
  const f=fixture(t); f.online(false);
  const queue=f.scheduler.create(message()),steer=f.scheduler.create(message({mode:'steer'}));
  f.advance(60001);await f.scheduler.tick();assert.equal(f.calls.length,0);assert.equal(f.scheduler.list()[0].waitingForPc,true);
  f.advance(60001); f.online(true);await f.scheduler.tick();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].mode,'queue');
  assert.equal(f.scheduler.get(queue.id).status,'delivered');assert.equal(f.scheduler.get(steer.id).status,'failed');
});

test('a Steer with no active response is reported as failed without Queue fallback', async t => {
  const f=fixture(t,{action:()=>{throw new HttpError(409,'No response is running. Steer was not sent.','no_active_turn');}});
  const job=f.scheduler.create(message({mode:'steer'}));f.advance(60001);await f.scheduler.tick();await f.scheduler.tick();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].mode,'steer');assert.equal(f.scheduler.get(job.id).status,'failed');
});

test('crash after a completed delivery receipt does not send the message again', async t => {
  const f=fixture(t),job=f.scheduler.create(message());simulateClaim(f.file);
  await f.config.deliver(job,deliveryId(job.id));assert.equal(f.calls.length,1);
  f.advance(60001);const recovered=new MessageScheduler(f.config);await recovered.tick();
  assert.equal(recovered.get(job.id).status,'delivered');assert.equal(f.calls.length,1);
});

test('an uncertain in-flight delivery is never re-sent after restart', async t => {
  const f=fixture(t),job=f.scheduler.create(message());simulateClaim(f.file);
  await f.journal.append({id:deliveryId(job.id),state:'pending',at:new Date(START).toISOString()});
  f.advance(60001);const recovered=new MessageScheduler(f.config);await recovered.tick();
  assert.equal(recovered.get(job.id).status,'unknown');assert.equal(f.calls.length,0);
});

test('a crash before the delivery journal was written returns safely to scheduled', async t => {
  const f=fixture(t),job=f.scheduler.create(message());simulateClaim(f.file);
  f.advance(60001);const recovered=new MessageScheduler(f.config);await recovered.tick();
  assert.equal(recovered.get(job.id).status,'delivered');assert.equal(f.calls.length,1);
});

test('an in-flight message cannot be cancelled while delivery may already occur', async t => {
  let finish;const gate=new Promise(r=>finish=r);
  const f=fixture(t,{action:()=>gate}),job=f.scheduler.create(message());f.advance(60001);
  const dispatch=f.scheduler.tick();await new Promise(setImmediate);
  assert.throws(()=>f.scheduler.cancel(job.id),/already started delivery/);
  finish({status:'queued'});await dispatch;assert.equal(f.scheduler.get(job.id).status,'delivered');
});

test('overdue Queue starts its editor before delivery and catches up once after restart',async t=>{
  const f=fixture(t),job=f.scheduler.create(message());let editor=false,starts=0;
  f.advance(24*60*60*1000);
  const config={...f.config,ready:()=>editor,prepare:async()=>{starts++;editor=true;}};
  const recovered=new MessageScheduler(config);await Promise.all([recovered.tick(),recovered.tick()]);
  assert.equal(starts,1);assert.equal(f.calls.length,1);assert.equal(recovered.get(job.id).status,'delivered');
  const restarted=new MessageScheduler(config);await restarted.tick();assert.equal(f.calls.length,1);assert.equal(starts,1);
});

test('cancellation or scheduler shutdown while opening VS Code cannot send the message',async t=>{
  for(const stop of [false,true]){
    const f=fixture(t);let finish,began;const entered=new Promise(resolve=>began=resolve);
    const scheduler=new MessageScheduler({...f.config,ready:()=>false,prepare:async()=>{began();await new Promise(resolve=>finish=resolve);}});
    const job=scheduler.create(message());f.advance(60001);const ticking=scheduler.tick();await entered;
    if(stop)scheduler.stop();else scheduler.cancel(job.id);
    finish();await ticking;assert.equal(f.calls.length,0);
    assert.equal(scheduler.get(job.id).status,stop?'scheduled':'cancelled');
  }
});

test('an editor-start failure stays pending with a bounded retry and never writes a send receipt',async t=>{
  const f=fixture(t);let starts=0;
  const scheduler=new MessageScheduler({...f.config,ready:()=>false,prepare:async()=>{starts++;throw Error('Missing editor');}});
  const job=scheduler.create(message());f.advance(60001);await scheduler.tick();await scheduler.tick();
  assert.equal(starts,1);assert.equal(f.calls.length,0);assert.equal(f.journal.entries.size,0);
  assert.equal(scheduler.get(job.id).status,'scheduled');assert.ok(scheduler.list()[0].waitingForEditor);
  f.advance(30000);await scheduler.tick();assert.equal(starts,2);
});

test('a missed Steer keeps its safety cutoff and never launches an editor',async t=>{
  const f=fixture(t);let starts=0;
  const scheduler=new MessageScheduler({...f.config,ready:()=>false,prepare:async()=>{starts++;}});
  const job=scheduler.create(message({mode:'steer'}));f.advance(120001);await scheduler.tick();
  assert.equal(starts,0);assert.equal(f.calls.length,0);assert.equal(scheduler.get(job.id).status,'failed');
});

test('editing during editor startup defers delivery and prepares the revised schedule again',async t=>{
  const f=fixture(t);let finish,began,starts=0;const entered=new Promise(resolve=>began=resolve);
  const scheduler=new MessageScheduler({...f.config,prepare:async()=>{if(++starts===1){began();await new Promise(resolve=>finish=resolve);}}});
  const job=scheduler.create(message());f.advance(60001);const ticking=scheduler.tick();await entered;
  scheduler.update(job.id,message({text:'Revised after launch',dueLocal:'2026-12-03T11:03'}));finish();await ticking;
  assert.equal(f.calls.length,0);f.advance(120000);await scheduler.tick();
  assert.equal(starts,2);assert.equal(f.calls.length,1);assert.equal(f.calls[0].text,'Revised after launch');
});

test('backend reconnection rechecks editor preparation and shutdown skips remaining overdue jobs',async t=>{
  const f=fixture(t);let online=false,starts=0;
  const scheduler=new MessageScheduler({...f.config,ready:()=>online,prepare:async()=>{starts++;}});
  scheduler.create(message());f.advance(60001);await scheduler.tick();assert.equal(f.calls.length,0);
  online=true;await scheduler.tick();assert.equal(starts,2);assert.equal(f.calls.length,1);
  let finish,began;const entered=new Promise(resolve=>began=resolve);
  const stopped=new MessageScheduler({...f.config,prepare:async()=>{starts++;began();await new Promise(resolve=>finish=resolve);}});
  stopped.create(message({dueLocal:'2026-12-03T11:03'}));stopped.create(message({dueLocal:'2026-12-03T11:03'}));
  f.advance(120000);const ticking=stopped.tick();await entered;const before=starts;stopped.stop();finish();await ticking;
  assert.equal(starts,before);assert.equal(f.calls.length,1);
});

test('a legacy job cannot wake the editor or deliver until reviewed, even after restart', async t => {
  const f = fixture(t), prepared = [];
  const legacy = f.scheduler.create(message());
  const before = fs.readFileSync(f.file);
  f.advance(61000);
  const scheduler = new MessageScheduler({
    ...f.config, requireOwner: true, prepare: async job => prepared.push(job.id)
  });
  scheduler.start();
  t.after(() => scheduler.stop());
  assert.equal(scheduler.timer, undefined);
  await scheduler.tick();
  assert.deepEqual(prepared, []);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.equal(scheduler.reviewCount(), 1);
  const [row] = scheduler.list();
  assert.equal(row.needsAccountReview, true);
  assert.equal(row.waitingForEditor || row.waitingForPc, false);
  await scheduler.updateVerified(legacy.id, message({ timing:'now', expectedRevision:row.revision }), undefined, editAccount(), () => {});
  assert.equal(scheduler.reviewCount(), 0);
  await scheduler.tick();
  assert.deepEqual(prepared, [legacy.id]);
  assert.deepEqual(f.calls.map(job => job.id), [legacy.id]);
  assert.equal(f.calls[0].text, legacy.text);
});

test('held Steer survives its grace period without delaying a bound queue or preventing cancellation', async t => {
  const f = fixture(t);
  const legacy = f.scheduler.create(message({mode:'steer'}));
  const bound = f.scheduler.create(message(), undefined, 'd'.repeat(64));
  f.advance(125000);
  const scheduler = new MessageScheduler({...f.config, requireOwner:true});
  await scheduler.tick();
  assert.deepEqual(f.calls.map(job => job.id), [bound.id]);
  assert.equal(scheduler.get(legacy.id).status, 'scheduled');
  assert.equal(scheduler.cancel(legacy.id).status, 'cancelled');
  assert.equal(scheduler.reviewCount(), 0);
});

function editAccount() {
  const owners = new DeliveryOwners();
  const rpc = {
    workspace: 'original',
    beginDelivery(thread, options) {
      assert.equal(thread, 'thread1');
      return owners.begin(rpc, async () => ({
        requiresOpenaiAuth:true, account: {type:'chatgpt'}, userId:'fixture-user',
        workspaceRouting:{chatgptAccountId:rpc.workspace}
      }), () => true, options);
    }
  };
  return rpc;
}

test('a different workspace cannot replace the original scheduled prompt even with a claimed digest', async t => {
  const f = fixture(t), rpc = editAccount();
  const dispatch = await rpc.beginDelivery('thread1', {durable:true});
  const job = await dispatch(owner => f.scheduler.create(message(), undefined, owner));
  rpc.workspace = 'other';
  await assert.rejects(f.scheduler.updateVerified(job.id, message({text:'replacement',ownerDigest:job.ownerDigest,expectedRevision:job.revision}), undefined, rpc, () => {}), {code:'account_changed'});
  assert.deepEqual(new MessageScheduler(f.config).get(job.id), job);
});

test('concurrent verified edits cannot overwrite a newer save and the legacy edit binds on disk', async t => {
  const f = fixture(t), rpc = editAccount();
  const job = f.scheduler.create(message());
  const edit = text => f.scheduler.updateVerified(job.id, message({text,expectedRevision:f.scheduler.get(job.id).revision}), undefined, rpc, () => {});
  const results = await Promise.allSettled([edit('first'), edit('second')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'schedule_changed');
  const saved = new MessageScheduler(f.config).get(job.id);
  assert.match(saved.ownerDigest, /^[a-f0-9]{64}$/);
  assert.equal(saved.text, results.find(r => r.status === 'fulfilled').value.text);
  await edit('same owner');
  assert.equal(f.scheduler.get(job.id).ownerDigest, saved.ownerDigest);
});

test('revocation before a verified schedule edit preserves all original fields', async t => {
  const f = fixture(t), job = f.scheduler.create(message());
  await assert.rejects(f.scheduler.updateVerified(job.id, message({text:'replacement',expectedRevision:job.revision}), undefined, editAccount(), () => {
    throw new HttpError(403, 'Revoked', 'device_not_approved');
  }), {code:'device_not_approved'});
  assert.deepEqual(new MessageScheduler(f.config).get(job.id), job);
});

test('editing and restarting a schedule preserves the original server owner without exposing it in listings', async t => {
  const f = fixture(t);
  const owner = 'b'.repeat(64);
  const job = f.scheduler.create(message({ownerDigest:'a'.repeat(64)}), undefined, owner);
  f.scheduler.update(job.id, message({ownerDigest:'c'.repeat(64),text:'edited'}));
  const recovered = new MessageScheduler(f.config);
  assert.equal(Object.hasOwn(recovered.list()[0], 'ownerDigest'), false);
  f.advance(61000);
  await recovered.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].ownerDigest, owner);
  assert.equal(f.calls[0].text,'edited');
});
