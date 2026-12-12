import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerWriterBarrier } from '../src/server-writer-barrier.mjs';

const id='11111111-2222-4333-8444-555555555555';
function fixture(){
  let blocked=false,allowed=true;
  const events=[],inflight=new Map(),service={maintenance:false,queues:{suspended:false},queueOperations:new Map()};
  const scheduler={started:true,stop(){this.started=false;events.push('scheduler-pause');},start(){this.started=true;events.push('scheduler-resume');},async whenIdle(){}};
  const pausable=name=>({pause(){events.push(name+'-pause');return {name};},resume(snapshot){assert.equal(snapshot.name,name);events.push(name+'-resume');}});
  const barrier=createServerWriterBarrier({service:()=>service,scheduler,automaticMaintenance:pausable('backup'),uploadLifecycle:pausable('uploads'),journal:{inflight,writing:Promise.resolve()},maintenance:{busy:false,resumeAfterSuspension(){assert.equal(blocked,false);service.maintenance=false;service.queues.suspended=false;events.push('maintenance-resume');}},supervisor:()=>({operation:Promise.resolve(),flush(){events.push('supervisor-flush');}}),background:()=>[],blocked:()=>blocked,setBlocked:value=>{blocked=value;},canResume:async()=>allowed});
  return {barrier,events,inflight,service,scheduler,get blocked(){return blocked;},stop(){allowed=false;}};
}
test('real server adapter blocks synchronously, drains admitted work and restores captured background services',async()=>{
  const f=fixture();let release;const writing=new Promise(resolve=>release=resolve);
  f.inflight.set('request',{promise:writing});
  const held=f.barrier.acquire(id);
  assert.equal(f.blocked,true);assert.equal(f.scheduler.started,false);assert.equal(f.service.queues.suspended,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.barrier.status().state,'acquiring','Admitted work must finish before the drain is confirmed');
  f.inflight.delete('request');release();await held;
  await f.barrier.release(id);
  assert.equal(f.blocked,false);assert.equal(f.scheduler.started,true);assert.equal(f.service.queues.suspended,false);
  assert.deepEqual(f.events,['backup-pause','uploads-pause','scheduler-pause','maintenance-resume','scheduler-resume','backup-resume','uploads-resume','supervisor-flush']);
});
test('deliberate Stop keeps all writers paused when an owned barrier is released',async()=>{
  const f=fixture();await f.barrier.acquire(id);f.stop();await f.barrier.release(id);
  assert.equal(f.blocked,true);assert.equal(f.scheduler.started,false);assert.equal(f.service.queues.suspended,true);
  assert.equal(f.events.some(value=>value.endsWith('-resume')),false);
});
test('cancelled adapter drain cannot re-suspend services after a later completion',async()=>{
  const f=fixture();let release;const pending=new Promise(resolve=>release=resolve);
  f.inflight.set('request',{promise:pending});const held=f.barrier.acquire(id);await Promise.resolve();
  await f.barrier.release(id);await assert.rejects(held);
  f.inflight.delete('request');release();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.blocked,false);assert.equal(f.scheduler.started,true);assert.equal(f.barrier.status().state,'idle');
});
