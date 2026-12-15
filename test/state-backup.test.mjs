import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {Journal} from '../src/journal.mjs';
import {ScheduleStore} from '../src/schedule-integrity.mjs';
import {createStateBackup,verifyStateBackup,restoreStateBackup,automaticBackups,pruneAutomaticBackups} from '../src/state-backup.mjs';
import {StateMaintenance} from '../src/state-maintenance.mjs';

async function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-state-backup-')),runtime=path.join(root,'runtime');fs.mkdirSync(runtime);
  t.after(()=>{const resolved=fs.realpathSync(root);if(path.dirname(resolved)!==fs.realpathSync(os.tmpdir())||!path.basename(resolved).startsWith('bridge-state-backup-'))throw Error('Unexpected fixture');fs.rmSync(resolved,{recursive:true,force:true});});
  fs.writeFileSync(path.join(runtime,'config.json'),JSON.stringify({fixture:true}));for(const name of ['access-token','backend-token'])fs.writeFileSync(path.join(runtime,name),crypto.randomBytes(32).toString('base64url'));
  const journal=new Journal(path.join(runtime,'receipts.jsonl'),{autoCompact:false});await journal.run('known_request_1234','send:fixture',{},async()=>({status:'queued'}));
  const storage=new ScheduleStore(path.join(runtime,'schedules.json'),path.join(runtime,'schedule-signing-key.pem'));storage.read();storage.write({jobs:[]});
  fs.mkdirSync(path.join(runtime,'uploads'));const photo=crypto.randomUUID();fs.writeFileSync(path.join(runtime,'uploads',photo),Buffer.from('binary fixture\0with bytes'));
  return{root,runtime,journal,storage,photo};
}

test('restore never writes into a retained checkpoint through a direct or aliased parent', async (t) => {
  const f = await fixture(t);
  const snapshot = async () =>
    path.join(
      f.runtime,
      'backups',
      (await createStateBackup(f.runtime, { version: 'fixture' })).backupId
    );
  const checkpointBackup = await snapshot(),
    candidate = await snapshot(),
    key = f.storage.publicKey;
  for (const directory of [checkpointBackup, candidate]) {
    const alias = path.join(f.root, 'alias-' + path.basename(directory));
    fs.symlinkSync(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
    for (const parent of [directory, alias]) {
      const target = path.join(parent, 'nested');
      await assert.rejects(
        restoreStateBackup(candidate, target, key, { checkpointBackup }),
        /inside/i
      );
      assert.equal(fs.existsSync(target), false);
    }
    await verifyStateBackup(directory, key);
  }
});

test('insufficient destination space refuses a restore before writing any state', async (t) => {
  const f = await fixture(t);
  const saved = await createStateBackup(f.runtime, { version: 'fixture' });
  const backup = path.join(f.runtime, 'backups', saved.backupId),
    target = path.join(f.root, 'too-small');
  t.mock.method(fs.promises, 'statfs', async () => ({ bsize: 4096n, bavail: 0n }));
  await assert.rejects(restoreStateBackup(backup, target, f.storage.publicKey), { code: 'ENOSPC' });
  assert.equal(fs.existsSync(target), false);
  await verifyStateBackup(backup, f.storage.publicKey);
});

test('disk exhaustion after admission leaves a guarded partial restore and a reusable signed backup', async (t) => {
  const f = await fixture(t);
  const saved = await createStateBackup(f.runtime, { version: 'fixture' });
  const backup = path.join(f.runtime, 'backups', saved.backupId),
    target = path.join(f.root, 'partial');
  const open = fs.promises.open;
  const receiptPath = path.join(fs.realpathSync.native(f.root), 'partial', 'receipts.jsonl');
  const injected = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === receiptPath) throw Object.assign(Error('no space'), { code: 'ENOSPC' });
    return open(file, ...args);
  });
  await assert.rejects(restoreStateBackup(backup, target, f.storage.publicKey), { code: 'ENOSPC' });
  injected.mock.restore();
  assert.equal(fs.existsSync(path.join(target, 'restore-review.json')), true);
  assert.equal(fs.existsSync(path.join(target, 'config.json')), false);
  const another = path.join(f.root, 'fresh');
  const result = await restoreStateBackup(backup, another, f.storage.publicKey);
  assert.equal(result.reviewRequired, true);
  assert.deepEqual(
    [...new Journal(path.join(another, 'receipts.jsonl')).entries],
    [...f.journal.entries]
  );
});

test('maintenance CLI enforces checkpoint history on verify and restore, including later schedules', async (t) => {
  const f = await fixture(t),
    keyFile = path.join(f.root, 'trusted.pem');
  fs.writeFileSync(keyFile, f.storage.publicKey);
  const snapshot = async () =>
    path.join(
      f.runtime,
      'backups',
      (await createStateBackup(f.runtime, { version: 'fixture' })).backupId
    );
  const before = await snapshot(),
    destination = path.join(f.root, 'guarded');
  f.storage.write({ jobs: [] }, { kind: 'later' });
  const after = await snapshot();
  const run = (action, source, checkpoint) =>
    execFileSync(
      process.execPath,
      [
        'scripts/state-maintenance.mjs',
        action,
        '--backup',
        source,
        '--trusted-key',
        keyFile,
        '--checkpoint-backup',
        checkpoint,
        ...(action === 'restore' ? ['--destination', destination] : [])
      ],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true }
    );
  for (const action of ['verify', 'restore'])
    assert.throws(
      () => run(action, before, after),
      (error) => error.status === 1 && /schedule checkpoint/i.test(error.stderr)
    );
  assert.equal(fs.existsSync(destination), false);
  assert.throws(
    () => run('verify', after, after),
    (error) => error.status === 1 && /independently retained/i.test(error.stderr)
  );
  assert.equal(JSON.parse(run('verify', after, before)).verified, true);
  assert.equal(JSON.parse(run('restore', after, before)).reviewRequired, true);
  assert.equal(fs.existsSync(path.join(destination, 'restore-review.json')), true);
});

test('backup checkpoints reject a signed receipt fork, reordered identities and a corrupt witness', async (t) => {
  const f = await fixture(t),
    key = f.storage.publicKey,
    file = path.join(f.runtime, 'receipts.jsonl');
  const snapshot = async () =>
    path.join(
      f.runtime,
      'backups',
      (await createStateBackup(f.runtime, { version: 'fixture' })).backupId
    );
  const initial = await snapshot();
  await f.journal.run('known_request_5678', 'send:fixture', {}, async () => ({ status: 'queued' }));
  await f.journal.compact();
  const checkpointBackup = await snapshot();
  const check = (source) => verifyStateBackup(source, key, { checkpointBackup });
  await assert.rejects(check(initial), /receipt checkpoint/i);
  const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  fs.writeFileSync(file, rows.slice().reverse().join('\n') + '\n');
  await assert.rejects(check(await snapshot()), /receipt checkpoint/i);
  const entry = JSON.parse(rows[1]);
  entry.result = { status: 'different' };
  fs.writeFileSync(file, rows[0] + '\n' + JSON.stringify(entry) + '\n');
  await assert.rejects(check(await snapshot()), /receipt checkpoint/i);
  fs.writeFileSync(file, rows.join('\n') + '\n');
  const valid = await snapshot();
  await check(valid);
  fs.appendFileSync(path.join(checkpointBackup, 'receipts.jsonl'), 'damaged');
  await assert.rejects(check(valid), /integrity/i);
});

test('restore checks the supplied schedule history before creating a destination',async t=>{
  const f=await fixture(t),key=f.storage.publicKey,earlier=f.storage.export();
  const saved=await createStateBackup(f.runtime,{version:'fixture'});
  const backup=path.join(f.runtime,'backups',saved.backupId);
  const destination=path.join(f.root,'refused');
  f.storage.write({jobs:[]},{kind:'later'});
  const scheduleCheckpoint=f.storage.export();
  const keyFile=path.join(f.root,'trusted.pem'),auditFile=path.join(f.root,'schedule.json');
  fs.writeFileSync(keyFile,key);
  fs.writeFileSync(auditFile,JSON.stringify(scheduleCheckpoint));
  const args=['--backup',backup,'--trusted-key',keyFile,'--schedule-checkpoint',auditFile];
  const run=(action,...extra)=>execFileSync(process.execPath,['scripts/state-maintenance.mjs',action,...args,...extra],{encoding:'utf8',stdio:'pipe',windowsHide:true});
  const refused=error=>error.status===1 && /retained schedule checkpoint/i.test(error.stderr);
  assert.throws(()=>run('verify'),refused);
  assert.throws(()=>run('restore','--destination',destination),refused);
  assert.equal(fs.existsSync(destination),false);
  fs.writeFileSync(auditFile,JSON.stringify(earlier));
  assert.equal(JSON.parse(run('verify')).verified,true);
  assert.throws(()=>run('verify','--device-checkpoint',auditFile),error=>error.status===1 && /device history/i.test(error.stderr));
  await assert.rejects(restoreStateBackup(backup,destination,key,{scheduleCheckpoint}),/checkpoint/i);
  assert.equal(fs.existsSync(destination),false);
  await assert.rejects(verifyStateBackup(backup,key,{deviceCheckpoint:{}}),/checkpoint/i);
  await assert.rejects(verifyStateBackup(backup,key,{scheduleCheckpoint:null}));
  const tampered=structuredClone(earlier);
  tampered.events[0].context={kind:'wrong'};
  await assert.rejects(verifyStateBackup(backup,key,{scheduleCheckpoint:tampered}));
  const current=await createStateBackup(f.runtime,{version:'fixture'});
  await verifyStateBackup(path.join(f.runtime,'backups',current.backupId),key,{scheduleCheckpoint:earlier});
  // Two legitimate writers starting from the same signed prefix can
  // produce different heads of equal length under the same key.
  fs.copyFileSync(path.join(backup,'schedules.json'),f.storage.file);
  const fork=new ScheduleStore(f.storage.file,f.storage.keyFile);
  fork.read();
  fork.write({jobs:[]},{kind:'different'});
  const alternate=fork.export();
  assert.equal(alternate.head.sequence,scheduleCheckpoint.head.sequence);
  await assert.rejects(verifyStateBackup(path.join(f.runtime,'backups',current.backupId),key,{scheduleCheckpoint:alternate}),/checkpoint/i);
});

test('signed consistent backup restores exact state and photos into a fresh guarded destination',async t=>{
  const f=await fixture(t),result=await createStateBackup(f.runtime,{version:'fixture'}),backup=path.join(f.runtime,'backups',result.backupId),publicKey=f.storage.publicKey;
  const verified=await verifyStateBackup(backup,publicKey);assert.equal(verified.backupId,result.backupId);assert.equal(verified.files.some(file=>/backend\.json|bridge\.json/.test(file.name)),false);
  const destination=path.join(f.root,'restored'),restored=await restoreStateBackup(backup,destination,publicKey);assert.equal(restored.reviewRequired,true);assert.ok(fs.existsSync(path.join(destination,'restore-review.json')));assert.equal(JSON.parse(fs.readFileSync(path.join(destination,'config.json'),'utf8')).restoreReviewRequired,true);
  assert.deepEqual(fs.readFileSync(path.join(destination,'uploads',f.photo)),fs.readFileSync(path.join(f.runtime,'uploads',f.photo)));
  assert.deepEqual([...new Journal(path.join(destination,'receipts.jsonl'),{autoCompact:false}).entries],[...f.journal.entries]);
  const keyFile=path.join(f.root,'trusted-public.pem');fs.writeFileSync(keyFile,publicKey);assert.match(execFileSync(process.execPath,['scripts/state-maintenance.mjs','verify','--backup',backup,'--trusted-key',keyFile],{encoding:'utf8'}),/verified/);
  await assert.rejects(restoreStateBackup(backup,destination,publicKey),/EEXIST/);
});

test('backup tampering, foreign signing identity and unexpected files are refused before restore writes',async t=>{
  const f=await fixture(t),result=await createStateBackup(f.runtime,{version:'fixture'}),backup=path.join(f.runtime,'backups',result.backupId),key=f.storage.publicKey;
  const foreign=crypto.generateKeyPairSync('ed25519').publicKey.export({format:'pem',type:'spki'});await assert.rejects(verifyStateBackup(backup,foreign),/trusted key/);
  fs.writeFileSync(path.join(backup,'unexpected.txt'),'Not in manifest');await assert.rejects(verifyStateBackup(backup,key),/Unexpected file/);fs.unlinkSync(path.join(backup,'unexpected.txt'));
  fs.appendFileSync(path.join(backup,'receipts.jsonl'),'tampered');const target=path.join(f.root,'must-not-exist');await assert.rejects(restoreStateBackup(backup,target,key),/integrity/);assert.equal(fs.existsSync(target),false);
});

test('maintenance drains writers and suspends automatic queues before snapshot, then restores readiness',async t=>{
  const f=await fixture(t);let finish,began;const entered=new Promise(resolve=>began=resolve),service={maintenance:false,queues:{suspended:false},queueOperations:new Map(),waitingQueues:new Set(),advanceQueue(){}};
  const scheduler={started:true,storage:f.storage,stop(){this.started=false;},start(){this.started=true;},whenIdle:()=>Promise.resolve()};
  const maintenance=new StateMaintenance({...f,scheduler,service:()=>service,version:'fixture'});
  const active=f.journal.run('held_backup_request','send:fixture',{},async()=>{began();await new Promise(resolve=>finish=resolve);return{status:'queued'};});await entered;
  const backing=maintenance.run('backup_request_123','backup');await new Promise(setImmediate);assert.equal(service.maintenance,true);assert.equal(service.queues.suspended,true);assert.equal(scheduler.started,false);
  finish();await active;const result=await backing;assert.equal(service.maintenance,false);assert.equal(scheduler.started,true);
  const backup=path.join(f.runtime,'backups',result.backupId);await verifyStateBackup(backup,f.storage.publicKey);assert.equal(new Journal(path.join(backup,'receipts.jsonl'),{autoCompact:false}).entries.get('held_backup_request').state,'complete');
  const blocked=new StateMaintenance({...f,scheduler,service:()=>service,version:'fixture',restoreBlocked:true});await assert.rejects(blocked.run('blocked_request_12','compact'),/reconciliation/);
});

import {AutomaticMaintenance} from '../src/automatic-maintenance.mjs';

test('automatic generations are bounded without deleting manual, damaged or partial backups',async t=>{
 const f=await fixture(t),manual=await createStateBackup(f.runtime,{version:'fixture'}),generated=[];
 for(let n=0;n<5;n++)generated.push(await createStateBackup(f.runtime,{version:'fixture',purpose:'automatic'}));
 const damaged=path.join(f.runtime,'backups',generated[0].backupId);fs.appendFileSync(path.join(damaged,'receipts.jsonl'),'damaged');
 const partial=path.join(f.runtime,'backups',crypto.randomUUID()+'.partial');fs.mkdirSync(partial);fs.writeFileSync(path.join(partial,'retained'),'unfinished');
 assert.equal(await pruneAutomaticBackups(f.runtime,f.storage.publicKey,3),1);
 assert.equal((await automaticBackups(f.runtime,f.storage.publicKey)).length,3);
 assert.ok(fs.existsSync(damaged));assert.ok(fs.existsSync(partial));assert.ok(fs.existsSync(path.join(f.runtime,'backups',manual.backupId)));
 for(const snapshot of await automaticBackups(f.runtime,f.storage.publicKey))assert.equal(new Journal(path.join(snapshot.directory,'receipts.jsonl'),{autoCompact:false}).entries.get('known_request_1234').state,'complete');
});
test('automatic maintenance wakes on startup and due durable changes, coalesces, and honors restore/disable guards',async t=>{
 const f=await fixture(t),scheduler={started:false,storage:f.storage,stop(){},whenIdle:()=>Promise.resolve()},maintenance=new StateMaintenance({...f,scheduler,service:()=>null,version:'fixture'});
 let now=Date.now();const automatic=new AutomaticMaintenance(maintenance,{now:()=>now});t.after(()=>automatic.stop());automatic.start();await automatic.pending;
 assert.equal((await automaticBackups(f.runtime,f.storage.publicKey)).length,1);assert.equal(automatic.error,null);
 f.journal.emit('settled',{operation:'send:fixture'});assert.equal(automatic.pending,null);
 now=Date.parse((await automaticBackups(f.runtime,f.storage.publicKey))[0].createdAt)+86400001;f.journal.emit('settled',{operation:'send:fixture'});const pending=automatic.pending;f.journal.emit('settled',{operation:'send:fixture'});assert.equal(automatic.pending,pending);await pending;
 assert.equal((await automaticBackups(f.runtime,f.storage.publicKey)).length,2);
 const count=f.journal.listenerCount('settled');for(const opts of [{enabled:false},{restore:true}]){const other=new AutomaticMaintenance({...maintenance,restoreBlocked:opts.restore===true},opts);other.start();assert.equal(other.pending,undefined);other.stop();}assert.equal(f.journal.listenerCount('settled'),count);
});

test('automatic backup failures wait for later activity after backoff and retain state',async t=>{
 const f=await fixture(t);let now=Date.now(),attempts=0;
 const automatic=new AutomaticMaintenance({runtime:f.runtime,journal:f.journal,busy:false,restoreBlocked:false,run:async()=>{attempts++;throw Error('Synthetic disk failure');}},{now:()=>now});t.after(()=>automatic.stop());
 automatic.start();await automatic.pending;assert.equal(attempts,1);assert.match(automatic.error,/could not complete/);
 f.journal.emit('settled',{operation:'send:fixture'});assert.equal(automatic.pending,null);assert.equal(attempts,1);
 now+=300001;f.journal.emit('settled',{operation:'send:fixture'});await automatic.pending;assert.equal(attempts,2);
 assert.equal(f.journal.entries.get('known_request_1234').state,'complete');
});
test('archived schedule checkpoints require every signed segment in order and the independently retained tip', async t => {
  const f = await fixture(t);
  const archive = path.join(f.root, 'archive');
  const key = path.join(f.root, 'trusted.pem');
  const file = path.join(f.root, 'audit.json');
  fs.writeFileSync(key, f.storage.publicKey);
  const run = (...args) => JSON.parse(execFileSync(process.execPath,
    ['scripts/state-maintenance.mjs', ...args, '--trusted-key', key],
    { encoding: 'utf8', windowsHide: true, stdio: 'pipe' }));
  const append = (...args) => run('archive', '--schedule-checkpoint', file, '--destination', archive, ...args);
  const save = () => fs.writeFileSync(file, JSON.stringify(f.storage.export()));
  save();
  const first = append();
  assert.equal(first.head, f.storage.export().head.hash);
  const snapshot = async () => path.join(f.runtime, 'backups',
    (await createStateBackup(f.runtime, {version:'fixture'})).backupId);
  const old = await snapshot();
  f.storage.write({jobs:[]}, {kind:'later'});
  save();
  const second = append('--schedule-head', first.head);
  assert.equal(second.head, f.storage.export().head.hash);
  const current = await snapshot();
  const dest = path.join(f.root, 'restored');
  const restore = (backup, head) => run('restore', '--backup', backup, '--destination', dest,
    '--schedule-checkpoint', archive, '--schedule-head', head);
  const refused = error => error.status === 1 && /archive|checkpoint/i.test(error.stderr);
  assert.throws(() => restore(old, second.head), refused);
  assert.throws(() => append('--schedule-head', first.head), refused);
  const names = fs.readdirSync(archive).sort().map(name => path.join(archive, name));
  assert.equal(names.length, 2);
  const [a,b] = names.map(name => fs.readFileSync(name));
  fs.unlinkSync(names[1]);
  assert.throws(() => restore(current, second.head), refused);
  fs.writeFileSync(names[1], a);
  fs.writeFileSync(names[0], b);
  assert.throws(() => restore(current, second.head), refused);
  fs.unlinkSync(names[0]);
  assert.throws(() => restore(current, second.head), refused);
  assert.equal(fs.existsSync(dest), false);
  fs.writeFileSync(names[0], a);
  fs.writeFileSync(names[1], b);

  const bad = JSON.parse(b);
  bad.records[0].context = {kind:'forged'};
  fs.writeFileSync(names[1], JSON.stringify(bad));
  assert.throws(() => restore(current, second.head), error => error.status === 1 && /integrity/i.test(error.stderr));
  fs.writeFileSync(names[1], 'private-fixture-content');
  assert.throws(() => restore(current, second.head), error =>
    error.status === 1 && /archive/i.test(error.stderr) && !error.stderr.includes('private-fixture-content'));
  fs.writeFileSync(names[1], b);
  assert.deepEqual(append('--schedule-head', second.head), {head:second.head, appended:0});
  assert.equal(fs.readdirSync(archive).length, 2);
  assert.equal(fs.existsSync(dest), false);
  restore(current, second.head);
  assert.equal(fs.existsSync(path.join(dest,'restore-review.json')), true);
});
