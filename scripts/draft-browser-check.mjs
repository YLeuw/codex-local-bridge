import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {chromium,webkit} from 'playwright';
import {EditorDrafts} from '../src/editor-drafts.mjs';
import {SecureChannel} from '../public/channel-crypto.js';
import {assets,assetContents,buildId} from '../src/assets.mjs';
import {ScheduleStore,verifyScheduleAudit} from '../src/schedule-integrity.mjs';

// Account-free integration: real native storage format -> watch -> encrypted
// channel -> real application UI. No production database is opened for writing.
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-draft-browser-')),file=path.join(directory,'state.vscdb');
const auditStore=new ScheduleStore(path.join(directory,'schedules.json'),path.join(directory,'signing.pem'));auditStore.read();auditStore.write({jobs:[{id:'fixture',text:'Synthetic private prompt'}]});
const db=new DatabaseSync(file);db.exec('PRAGMA journal_mode=WAL;CREATE TABLE ItemTable (key TEXT PRIMARY KEY,value TEXT)');
const write=text=>db.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?,?)').run('openai.chatgpt',JSON.stringify({'persisted-atom-state':{'composer-prompt-drafts-v2':{'local:fixture':{prompt:text}}}}));
write('Native draft one');const mirror=new EditorDrafts({userRoot:null,files:[file]});
const browser=process.argv.includes('--webkit')?await webkit.launch():await chromium.launch({channel:'chrome',headless:true}),origin='http://127.0.0.1:38919';
try{
  const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block',timezoneId:'America/New_York'});
  const page=await context.newPage(),errors=[],requests=[],scheduled=[];let send,sockets=0,revision=0,activeTurn=null;
  const scheduleRows=()=>scheduled.map((body,index)=>({...body,id:'scheduled_'+index,status:'scheduled',threadTitle:'Synthetic schedule',createdAt:new Date().toISOString(),dueAt:new Date().toISOString()}));
  let reset=Math.floor(Date.now()/1000)+3600,usageAvailable=true;
  let savedDraft=null,holdDraftSave=false,releaseDraftSave;
  const draftWrites=[];
  const imageId='12345678-1000-4000-8000-123456789abc';
  page.on('pageerror',error=>errors.push(error.message));
  const thread={id:'fixture',name:'Draft integration fixture',cwd:'fixture'},detail=()=>({thread,controlled:true,activeTurn,goal:null,items:[],approvals:[],turns:[],queue:{data:[],nextCursor:null},nativeDraft:mirror.read('fixture')});
  const push=()=>send?.({event:{method:'bridge/threadSnapshot',streamId:'fixture',revision:++revision,params:{threadId:'fixture',detail:detail()}}});
  mirror.on('changed',push);
  await page.route(origin+'/**',async route=>{
    const url=new URL(route.request().url()),p=url.pathname;
    if(p.startsWith('/api/'))requests.push(p);
    if(p==='/api/status')return route.fulfill({json:{backendReady:true,hostname:'fixture',workspaces:['fixture'],serverNow:new Date(),buildId}});
    if(p==='/api/threads/fixture')return route.fulfill({json:detail()});
    if(p==='/api/threads')return route.fulfill({json:{data:[thread]}});
    if(p==='/api/schedules')return route.fulfill({json:{data:[]}});
    const asset=assets[p];assert.ok(asset,'Unexpected route '+p);
    return route.fulfill({contentType:asset[1],body:assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__',buildId)});
  });
  await page.routeWebSocket('**/api/live',socket=>{
    sockets++;const channel=new SecureChannel('server');
    send=async frame=>socket.send(Buffer.from(await channel.seal(frame)));
    socket.onMessage(async raw=>{
      if(!channel.ready){socket.send(Buffer.from(await channel.handshake(raw)));return;}
      const frame=await channel.open(raw);
      if(frame.path==='/api/uploads'){
        assert.ok(frame.binary.length>0);
        return send({id:frame.id,result:{id:imageId}});
      }
      if (typeof frame.path === 'string' && frame.path.endsWith('/composer-attempts') && !frame.body) return send({id:frame.id,result:{intents:[]}});
      if(frame.subscribe!==undefined){if(frame.subscribe)push();return send({id:frame.id,result:{threadId:frame.subscribe}});}
      if(frame.path==='/api/schedules/audit')return send({id:frame.id,result:auditStore.export()});
      if(frame.path==='/api/usage')return send({id:frame.id,result:{windows:usageAvailable?[{remainingPercent:0,resetsAt:reset}]:[]}});
      if(frame.path==='/api/schedules'&&frame.body){scheduled.push(frame.body);return send({id:frame.id,result:{status:'scheduled'}});}
      if(frame.path.startsWith('/api/schedules'))return send({id:frame.id,result:{
        data:scheduleRows(), reviewCount:scheduled.filter(job=>job.needsAccountReview).length
      }});
      if(frame.path==='/api/threads/fixture/draft'){
        if(frame.body){
          draftWrites.push(frame.body);
          if(holdDraftSave)await new Promise(resolve=>{releaseDraftSave=resolve;});
          savedDraft={text:frame.body.text,attachments:frame.body.attachments,revision:'draft_'+draftWrites.length,nativeSync:'unavailable'};
        }
        return send({id:frame.id,result:{draft:savedDraft,nativeDraft:mirror.read('fixture'),nativeWritable:false}});
      }
      if(frame.path.startsWith('/api/threads/fixture'))return send({id:frame.id,result:detail()});
      return send({id:frame.id,result:{data:frame.path.startsWith('/api/threads?')?[thread]:[]}});
    });
  });
  await page.goto(origin+'/?chat=fixture');await page.locator('#native-draft').waitFor({state:'visible'});
  assert.equal(await page.locator('#native-draft').evaluate(node=>node.open),false);
  await page.locator('#native-draft summary').click();
  assert.equal(await page.locator('#native-draft-text').textContent(),'Native draft one');
  await page.getByRole('button',{name:'Use text on phone'}).click();assert.equal(await page.locator('#message').inputValue(),'Native draft one');
  for(const size of [{width:390,height:844},{width:390,height:440},{width:844,height:390}]){
    await page.setViewportSize(size);
    const composer=await page.locator('#composer').boundingBox(),send=await page.locator('#queue').boundingBox();
    assert.ok(send && composer && composer.x+composer.width-(send.x+send.width)<=14,'Send stays at the right edge at '+JSON.stringify(size));
    assert.ok(send.x>composer.x+composer.width/2,'Send remains in the right half');
  }
  await page.setViewportSize({width:390,height:844});
  await page.locator('#message').fill('Keep my phone edit');const reads=requests.length;
  write('Native draft two');await page.waitForFunction(()=>document.getElementById('native-draft-text').textContent==='Native draft two');
  assert.equal(await page.locator('#message').inputValue(),'Keep my phone edit');
  // A slow background save must not make the composer inert when the user
  // comes back. Native snapshots must not replace the field or its selection.
  holdDraftSave=true;
  await page.locator('#message').focus();
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});
  await page.waitForFunction(()=>document.getElementById('message').value==='Keep my phone edit');
  for(let end=Date.now()+5000;!releaseDraftSave&&Date.now()<end;)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(releaseDraftSave,'Background save reached the encrypted channel');
  await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
  assert.equal(await page.locator('#composer').evaluate(node=>node.inert),false,'Background draft saves must not disable typing');
  await page.locator('#message').focus();await page.locator('#message').evaluate(node=>node.setSelectionRange(node.value.length,node.value.length));
  await page.keyboard.type(' while saving');push();
  assert.equal(await page.locator('#message').evaluate(node=>document.activeElement===node),true);
  releaseDraftSave();holdDraftSave=false;
  await page.waitForTimeout(100);
  await page.keyboard.type(' still typing');
  assert.equal(await page.locator('#message').inputValue(),'Keep my phone edit while saving still typing');
  assert.equal(await page.locator('#message').evaluate(node=>document.activeElement===node&&node.selectionStart===node.value.length),true);
  await page.locator('#back').click();
  await page.locator('#chat').waitFor({state:'hidden'});
  assert.equal(draftWrites.at(-1).text,'Keep my phone edit while saving still typing','Departure saves the newer text, not the earlier background snapshot');
  assert.equal(await page.getByText('Draft saved in Bridge. VS Code write-back is unavailable; its draft was kept.',{exact:true}).count(),0,'Routine draft saves are silent');
  await page.locator('#threads button').first().click();
  await page.waitForFunction(()=>document.getElementById('message').value==='Keep my phone edit while saving still typing');
  console.log('PASS Slow background draft saves and live snapshots preserve focus, selection and subsequent typing; navigation persists the latest edit.');
  await page.locator('#message').fill('Keep my phone edit');
  assert.equal(await page.locator('#native-draft').evaluate(node=>node.open),false);
  await page.locator('#native-draft summary').click();
  await page.getByRole('button',{name:'Use text on phone'}).click();assert.equal(await page.locator('#message').inputValue(),'Keep my phone edit');
  write('');await page.locator('#native-draft').waitFor({state:'hidden'});
  assert.equal(requests.length,reads);assert.equal(sockets,1);assert.deepEqual(errors,[]);
  assert.equal(await page.locator('#owner-note').count(),0);assert.equal(await page.locator('#composer-usage').count(),0);
  await page.locator('#image-files').setInputFiles({
    name:'synthetic.png',mimeType:'image/png',
    buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64')
  });
  await page.waitForFunction(()=>document.querySelector('#composer').dataset.imageCount==='1'&&document.querySelector('#composer').dataset.uploading==='false',null,{timeout:4000});
  await page.locator('#composer-more').click();await page.locator('#schedule').click();
  const maximum=await page.locator('#schedule-time').getAttribute('max');assert.ok(maximum);
  const {localScheduleValue}=await import('../public/schedule-time.js');
  for(const seconds of [0,17]){
    reset=Math.floor(Date.now()/60000)*60+3600+seconds;
    await page.locator('#schedule-when').selectOption('custom');
    await page.locator('#schedule-when').selectOption('reset');await page.waitForFunction(()=>!document.getElementById('save-schedule').disabled);
    const resetValue=await page.locator('#schedule-time').inputValue();assert.ok(resetValue);
    // datetime-local serializes a whole minute without :00. Compare its exact
    // wall-clock value, including nonzero seconds, independently of that spelling.
    const expected=Date.parse(localScheduleValue(new Date((reset+60)*1000),'America/New_York')+'Z');
    assert.ok(Number.isFinite(expected));assert.equal(Date.parse(resetValue+'Z'),expected);
  }
  assert.equal(await page.locator('#schedule-time-zone').inputValue(),'America/New_York');
  await page.locator('#schedule-time-zone').selectOption('Europe/Amsterdam');
  await page.waitForFunction(()=>!document.getElementById('save-schedule').disabled);
  assert.equal(Date.parse((await page.locator('#schedule-time').inputValue())+'Z'),Date.parse(localScheduleValue(new Date((reset+60)*1000),'Europe/Amsterdam')+'Z'));
  await page.locator('#schedule-when').selectOption('now');assert.equal(await page.locator('#schedule-time').isDisabled(),true);
  await page.locator('#save-schedule').click();await page.locator('#schedule-dialog').waitFor({state:'hidden'});
  assert.equal(scheduled.length,1);assert.equal(scheduled[0].timing,'now');assert.equal(scheduled[0].timeZone,'Europe/Amsterdam');
  assert.deepEqual(scheduled[0].attachments,[imageId]);
  assert.equal(await page.locator('#image-drafts .image-draft').count(),0);
  await page.locator('#scheduled-panel').getByRole('button',{name:'Edit',exact:true}).click();
  await page.locator('#schedule-dialog').waitFor({state:'visible'});
  assert.equal(await page.locator('#schedule-time-zone').inputValue(),'Europe/Amsterdam','An existing message keeps its own zone while the phone uses New York');
  assert.equal(await page.locator('#schedule-images').textContent(),'1 image attached');
  console.log('PASS Scheduling preserves the uploaded image ID, clears the submitted attachment and shows it on edit.');
  await page.locator('#cancel-schedule-dialog').click();
  await page.locator('#composer-more').click();await page.locator('#schedule').click();
  assert.equal(await page.locator('#schedule-time-zone').inputValue(),'America/New_York');
  usageAvailable=false;await page.locator('#schedule-when').selectOption('reset');
  await page.waitForFunction(()=>document.getElementById('schedule-when').value==='custom');
  assert.match(await page.locator('#schedule-shortcut-note').textContent(),/unavailable/);
  await page.locator('#schedule-time').fill('2099-01-01T12:00');
  assert.equal(await page.locator('#schedule-time').evaluate(node=>node.validity.customError),true);
  await page.locator('#cancel-schedule-dialog').click();
  await page.locator('#back').click();await page.locator('#all-schedules').click();
  const download=page.waitForEvent('download');await page.locator('#export-schedule-audit').click();
  const exported=JSON.parse(fs.readFileSync(await (await download).path(),'utf8'));
  assert.equal(verifyScheduleAudit(exported,auditStore.publicKey).head.sequence,1);
  assert.equal(JSON.stringify(exported).includes('Synthetic private prompt'),false);
  await page.locator('#close-schedules').click();
  scheduled.push({...scheduled[0],needsAccountReview:true,text:'Review this older message'});
  await page.locator('#all-schedules').click();
  await page.getByRole('button',{name:'Review schedule',exact:true}).click();
  assert.equal(await page.locator('#all-schedules').textContent(),'Schedules · 1 on hold');
  assert.equal(await page.locator('#schedule-message').inputValue(),'Review this older message');
  assert.match(await page.locator('#schedule-zone').textContent(),/account and workspace/);
  assert.equal(await page.locator('#save-schedule').textContent(),'Schedule with current account');
  await page.locator('#cancel-schedule-dialog').click();
  assert.equal(scheduled.length,2);
  scheduled.pop();
  console.log('PASS Held schedule opens with the original text and an explicit account choice without sending.');
  await page.locator('#threads button').first().click();
  console.log('PASS Schedule audit downloads verified signed revisions through the existing encrypted socket without prompt text or signing keys.');
  console.log('PASS Schedule shortcuts use live credits reset + 60 seconds, submit Now through the encrypted socket, retain Custom and reject dates beyond one month.');
  await page.locator('#message').fill('');activeTurn={id:'fixture-running'};push();await page.locator('#stop').waitFor({state:'visible'});
  for(const size of [{width:390,height:844},{width:390,height:440},{width:844,height:390}]){
    await page.setViewportSize(size);
    const composer=await page.locator('#composer').boundingBox(),stop=await page.locator('#stop').boundingBox();
    assert.ok(stop && composer && composer.x+composer.width-(stop.x+stop.width)<=14,'Stop stays at the right edge at '+JSON.stringify(size));
    assert.ok(stop.x>composer.x+composer.width/2,'Stop remains in the right half');
  }
  console.log('PASS Send and Stop stay right-aligned in iPhone 13 Pro portrait, reduced keyboard viewport and landscape.');
  console.log('PASS Native-format draft commits and deletion update the open phone view through one encrypted socket, with zero HTTP checks and no lost phone edits. Obsolete banner and duplicate Usage are absent.');
}finally{
  mirror.close();await browser.close();db.close();
  const resolved=fs.realpathSync(directory);if(path.dirname(resolved)!==fs.realpathSync(os.tmpdir())||!path.basename(resolved).startsWith('bridge-draft-browser-'))throw Error('Unexpected cleanup target');
  fs.rmSync(resolved,{recursive:true});
}
