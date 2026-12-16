import fs from 'node:fs';
import crypto from 'node:crypto';
import {readProtectedFile,writeProtectedFile} from './protected-storage.mjs';

const hex=/^[a-f0-9]{64}$/;
const fail=()=>{throw Error('Schedule integrity verification failed. Scheduled delivery is disabled; reconcile the signed store, signing key and receipts before restoring a consistent backup.');};
export function canonical(value){
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
  return JSON.stringify(value);
}
export const auditHash=value=>crypto.createHash('sha256').update(canonical(value)).digest('hex');
const bytesHash=value=>crypto.createHash('sha256').update(value).digest('hex');
const normalized=value=>JSON.parse(JSON.stringify(value));
const entryBody=entry=>{const {hash,signature,...body}=entry;return body;};
function jobHashes(jobs){
  if(!Array.isArray(jobs))fail();const hashes=Object.create(null);
  for(const job of jobs){if(!job||typeof job.id!=='string'||!/^[a-zA-Z0-9_-]+$/.test(job.id)||Object.hasOwn(hashes,job.id))fail();hashes[job.id]=auditHash(job);}
  return hashes;
}
// Walk backwards from the independently pinned current key. The outgoing
// signer binds both tips, and the incoming signer signs the enclosing record.
export function auditSigners(records, current, stream) {
  let signer = current;
  const keys = new Map(), seen = new Set();
  const encode = key => key.export({ type: 'spki', format: 'pem' }).toString();
  seen.add(encode(current));
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (!Object.hasOwn(record, 'handover')) continue;
    const { signature, ...body } = record.handover;
    if (
      body.domain !== 'codex-bridge.audit-handover.v1' ||
      body.to !== encode(signer) ||
      typeof body.from !== 'string' || body.from.length > 128 ||
      seen.has(body.from) ||
      typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature) ||
      (stream === 'device' && record.kind !== 'key-rotation') ||
      (stream === 'schedule' && (!i || record.changes.length ||
        record.stateHash !== records[i - 1].stateHash))
    ) fail();
    for (const tip of [body.schedule, body.device]) {
      if (!Number.isSafeInteger(tip.sequence) || tip.sequence < 0 ||
        (tip.sequence === 0 ? tip.hash !== null :
          typeof tip.hash !== 'string' || !hex.test(tip.hash))) fail();
    }
    if (!body.schedule.sequence || body[stream].sequence !== i ||
        body[stream].hash !== record.previous) fail();
    const prior = crypto.createPublicKey(body.from);
    if (prior.asymmetricKeyType !== 'ed25519' || encode(prior) !== body.from ||
        !crypto.verify(null, Buffer.from(canonical(body)), prior, Buffer.from(signature, 'hex'))) fail();
    keys.set(i, signer);
    seen.add(body.from);
    signer = prior;
  }
  return { initial: signer, changes: keys };
}

// Only call after verifying the complete record chain against the current pin.
export function verifiedPrefixKey(records, sequence, current) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > records.length)
    throw Error('Invalid audit checkpoint sequence.');
  for (let i = sequence; i < records.length; i++)
    if (records[i].handover) return records[i].handover.from;
  return current;
}

export function verifyScheduleAudit(audit,trustedPublicKey,checkpoint){
  const key=crypto.createPublicKey(trustedPublicKey);if(key.asymmetricKeyType!=='ed25519')fail();
  const publicKey=key.export({type:'spki',format:'pem'}).toString();
  if(audit.format!=='codex-bridge-schedule-audit-v1'||audit.publicKey!==publicKey||!Array.isArray(audit.events)||!audit.events.length)fail();
  const signers = auditSigners(audit.events, key, 'schedule');
  let signer = signers.initial;
  let previous=null;const hashes=Object.create(null);
  for(const [index,event]of audit.events.entries()){
    signer = signers.changes.get(index) ?? signer;
    if (checkpoint && checkpoint.head?.sequence === index + 1 &&
        checkpoint.publicKey !== signer.export({type:'spki',format:'pem'}).toString()) fail();
    if(event.sequence!==index+1||event.previous!==previous||!hex.test(event.hash)||typeof event.signature!=='string'||!/^[a-f0-9]{128}$/.test(event.signature)||!Array.isArray(event.changes)||!hex.test(event.stateHash))fail();
    if(auditHash(entryBody(event))!==event.hash||!crypto.verify(null,Buffer.from(event.hash,'hex'),signer,Buffer.from(event.signature,'hex')))fail();
    const changed=new Set();
    for(const change of event.changes){
      if(typeof change.id!=='string'||!/^[a-zA-Z0-9_-]+$/.test(change.id)||changed.has(change.id)||change.before!==(hashes[change.id]||null)||(change.after!==null&&!hex.test(change.after)))fail();
      changed.add(change.id);if(change.after===null)delete hashes[change.id];else hashes[change.id]=change.after;
    }
    if(!Array.isArray(event.order)||new Set(event.order).size!==event.order.length||event.order.length!==Object.keys(hashes).length||event.order.some(id=>!Object.hasOwn(hashes,id))||auditHash({hashes,order:event.order})!==event.stateHash)fail();previous=event.hash;
  }
  const head=audit.events.at(-1);
  if(audit.head?.sequence!==head.sequence||audit.head?.hash!==head.hash)fail();
  if(checkpoint&&(!Number.isSafeInteger(checkpoint.head?.sequence)||checkpoint.head.sequence<1||audit.events[checkpoint.head.sequence-1]?.hash!==checkpoint.head.hash))fail();
  return {hashes,head:audit.head,publicKey};
}

// A single atomic file contains jobs and signed revisions: a crash cannot leave
// an edited schedule with a separate, missing audit append. The private key is
// deliberately separate and never returned through the API.
export class ScheduleStore{
  constructor(file,keyFile,{cipher,legacy=false}={}){this.file=file;this.keyFile=keyFile;this.cipher=cipher;this.legacy=legacy;this.loaded=false;this.events=[];this.hashes=Object.create(null);this.expected=null;}
  loadKey(){
    this.privateKey=crypto.createPrivateKey(readProtectedFile(this.keyFile,this.cipher,{legacy:this.legacy}));if(this.privateKey.asymmetricKeyType!=='ed25519')fail();
    this.publicKey=crypto.createPublicKey(this.privateKey).export({type:'spki',format:'pem'}).toString();
  }
  ensureKey(){
    if(this.privateKey)return;
    if(fs.existsSync(this.keyFile)){this.loadKey();return;}
    const {privateKey}=crypto.generateKeyPairSync('ed25519');
    writeProtectedFile(this.keyFile,privateKey.export({type:'pkcs8',format:'pem'}),this.cipher,{exclusive:true});
    this.loadKey();
  }
  read(){
    if(this.loaded)throw Error('Schedule store is already loaded.');this.loaded=true;
    if(!fs.existsSync(this.file)){if(fs.existsSync(this.keyFile))fail();return null;}
    const raw=fs.readFileSync(this.file),saved=JSON.parse(readProtectedFile(this.file,this.cipher,{legacy:this.legacy}));this.expected=bytesHash(raw);
    if(saved.version===1){
      if(fs.existsSync(this.keyFile)||!Array.isArray(saved.jobs))fail();
      jobHashes(saved.jobs);
      // This establishes trust from now on; it cannot authenticate old edits.
      if(fs.existsSync(this.file+'.unsigned-backup'))fail();
      writeProtectedFile(this.file+'.unsigned-backup',readProtectedFile(this.file,this.cipher,{legacy:this.legacy}),this.cipher);
      this.write(saved,{kind:'legacy-baseline',source:'migration'});
      return {version:1,jobs:saved.jobs};
    }
    if(saved.version!==2||!fs.existsSync(this.keyFile))fail();this.loadKey();
    const verified=verifyScheduleAudit(saved.audit,this.publicKey),hashes=jobHashes(saved.jobs);
    if(canonical(hashes)!==canonical(verified.hashes)||canonical(saved.jobs.map(job=>job.id))!==canonical(saved.audit.events.at(-1).order))fail();
    this.events=saved.audit.events;this.hashes=hashes;
    return {version:1,jobs:saved.jobs};
  }
  assertUnchanged(){
    if(this.failed)fail();
    try{const actual=fs.existsSync(this.file)?bytesHash(fs.readFileSync(this.file)):null;if(actual!==this.expected)fail();}
    catch(error){this.failed=true;throw error;}
  }
  write(value,context={kind:'state-transition',source:'scheduler'}){
    this.assertUnchanged();this.ensureKey();
    const jobs=normalized(value.jobs),hashes=jobHashes(jobs),changes=[];
    for(const id of [...new Set([...Object.keys(this.hashes),...Object.keys(hashes)])].sort()){
      const before=this.hashes[id]||null,after=hashes[id]||null;if(before!==after)changes.push({id,before,after});
    }
    const order=jobs.map(job=>job.id),body={sequence:this.events.length+1,previous:this.events.at(-1)?.hash||null,at:new Date().toISOString(),context:normalized(context),changes,order,stateHash:auditHash({hashes,order})};
    const hash=auditHash(body),entry={...body,hash,signature:crypto.sign(null,Buffer.from(hash,'hex'),this.privateKey).toString('hex')};
    const events=[...this.events,entry],audit={format:'codex-bridge-schedule-audit-v1',publicKey:this.publicKey,events,head:{sequence:entry.sequence,hash}};
    const text=JSON.stringify({version:2,jobs,audit},null,2),temporary=this.file+'.'+crypto.randomUUID()+'.tmp';
    const output=this.cipher?this.cipher.seal(Buffer.from(text),'file:'+this.file.split(/[\\/]/).at(-1)):Buffer.from(text);
    const fd=fs.openSync(temporary,'wx',0o600);
    try{fs.writeFileSync(fd,output);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    this.assertUnchanged();fs.renameSync(temporary,this.file);
    this.events=events;this.hashes=hashes;this.expected=bytesHash(output);
  }
  export(){
    this.assertUnchanged();if(!this.events.length)this.write({jobs:[]},{kind:'empty-baseline',source:'scheduler'});
    return {format:'codex-bridge-schedule-audit-v1',publicKey:this.publicKey,events:structuredClone(this.events),head:{sequence:this.events.length,hash:this.events.at(-1).hash}};
  }
}
