import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {ROOT} from '../src/config.mjs';
import {chromium,webkit} from 'playwright';
import {SecureChannel} from '../public/channel-crypto.js';
import {assets,assetContents,buildId} from '../src/assets.mjs';
import {queueControls} from '../src/queue-controls.mjs';

const browser=process.argv.includes('--webkit')?await webkit.launch():await chromium.launch({channel:'chrome',headless:true}),origin='http://127.0.0.1:38919';
try{
  const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  const page=await context.newPage(),errors=[],actions=[],requests=[],loadingFrames=[];let send,sockets=0,revision=0,holdLoading=true;
  const uploads=[],sent=[],savedDrafts=[],intents=new Map();let rejectUpload=false,holdUpload=false,releaseUpload;
  const pages=[];
  let tail='old-tail', heldPage;
  page.on('pageerror',error=>errors.push(error.message));
  const thread={id:'fixture',name:'Native queue fixture',cwd:'fixture'},nativeRevision='a'.repeat(64);
  let rows=[{id:'editor-one',clientUserMessageId:'one',source:'editor',nativeControls:true,nativeRevision,input:[{type:'text',text:'Caption with photo'},{type:'image',url:'/api/threads/fixture/media/photo'}]},{id:'editor-two',source:'editor',nativeControls:true,nativeRevision,input:[{type:'text',text:'Second'}]},{id:'external',input:[{type:'text',text:'Bridge message'},{type:'image',url:'/api/threads/fixture/media/photo'}]}];
  let activeTurn=null,controlled=false;
  const detail=()=>({thread,controlled,activeTurn,goal:null,items:[{item:{id:'demo-preview',type:'agentMessage',text:'Synthetic preview: queued messages remain visible while the native owner is unavailable.'}}],approvals:[],turns:[],queue:{data:queueControls(rows,{nativeControls:rows.filter(row=>row.source==='editor').every(row=>row.nativeControls),nativeDispatch:rows.filter(row=>row.source==='editor').every(row=>row.nativeDispatch),nativeRevision}),nextCursor:null}});
  const push=()=>send({event:{method:'bridge/threadSnapshot',streamId:'fixture',revision:++revision,params:{threadId:'fixture',detail:detail()}}});
  await page.route(origin+'/**',async route=>{
    const p=new URL(route.request().url()).pathname;if(p.startsWith('/api/'))requests.push(p);
    if(p==='/api/status')return route.fulfill({json:{backendReady:true,hostname:'fixture',workspaces:['fixture'],serverNow:new Date(),buildId}});
    if(p==='/api/threads/fixture')return route.fulfill({json:detail()});
    if(p==='/api/threads')return route.fulfill({json:{data:[thread]}});
    if(p==='/api/schedules')return route.fulfill({json:{data:[]}});
    if(p==='/api/threads/fixture/media/photo'||p.startsWith('/api/threads/fixture/media/draft-'))return route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64')});
    const asset=assets[p];assert.ok(asset,'Unexpected route '+p);return route.fulfill({contentType:asset[1],body:assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__',buildId)});
  });
  await page.routeWebSocket('**/api/live',socket=>{
    sockets++;const channel=new SecureChannel('server');send=async frame=>socket.send(Buffer.from(await channel.seal(frame)));
    socket.onMessage(async raw=>{
      if(!channel.ready){socket.send(Buffer.from(await channel.handshake(raw)));return;}
      const frame=await channel.open(raw);
      if(frame.path==='/api/threads/fixture/queue?cursor=after-head'){
        pages.push(tail);
        const reply={id:frame.id,result:{data:[{id:tail,input:[{type:'text',text:tail}]}],nextCursor:null}};
        if(tail==='delayed-tail'){heldPage=()=>send(reply);return;}
        return send(reply);
      }
      if(holdLoading&&(frame.subscribe||frame.path==='/api/threads/fixture')){loadingFrames.push(frame);return;}
      if(frame.subscribe!==undefined){if(frame.subscribe)await push();return send({id:frame.id,result:{threadId:frame.subscribe}});}
      if(frame.path==='/api/threads/fixture/composer-attempts/ack'){
        const entry=intents.get(frame.body.intentId);assert.ok(entry&&entry.receipt.state==='complete');intents.delete(entry.intentId);
        return send({id:frame.id,result:{status:'acknowledged'}});
      }
      if(frame.path==='/api/threads/fixture/composer-attempts'){
        if(!frame.body)return send({id:frame.id,result:{intents:[...intents.values()]}});
        const body=structuredClone(frame.body.delivery),entry={intentId:body.requestId,threadId:'fixture',body,receipt:{state:'prepared'}};
        intents.set(entry.intentId,entry);return send({id:frame.id,result:entry});
      }
      if(frame.path==='/api/uploads'){
        assert.ok(frame.binary instanceof Uint8Array);assert.ok(frame.binary.length>24);assert.equal(frame.body.mime,'image/png');
        uploads.push(frame.binary);
        if(holdUpload)await new Promise(resolve=>{releaseUpload=resolve;});
        if(rejectUpload){rejectUpload=false;return send({id:frame.id,error:'Synthetic upload failure',status:503});}
        return send({id:frame.id,result:{id:'11111111-2222-4333-8444-'+String(uploads.length).padStart(12,'0'),mime:'image/png'}});
      }
      if(frame.path==='/api/threads/fixture/draft'){
        if(frame.body)savedDrafts.push(frame.body);
        return send({id:frame.id,result:{draft:savedDrafts.length?{...savedDrafts.at(-1),revision:'saved',nativeSync:'unavailable'}:null}});
      }
      if(frame.path==='/api/threads/fixture/send'){
        const entry=intents.get(frame.body.requestId);assert.ok(entry);assert.deepEqual(entry.body,frame.body);
        sent.push(frame.body);
        rows=[...rows,{id:'editor-'+frame.body.requestId,clientUserMessageId:frame.body.requestId,source:'editor',input:[{type:'text',text:frame.body.text}]}];
        const result={status:'queued',queuedId:frame.body.requestId,source:'native'};entry.receipt={state:'complete',result};
        await push();return send({id:frame.id,result});
      }
      if(frame.path==='/api/threads/fixture/queue'&&frame.body){actions.push(frame.body);return send({id:frame.id,result:{status:frame.body.action}});}
      if(frame.path.startsWith('/api/threads/fixture'))return send({id:frame.id,result:detail()});
      return send({id:frame.id,result:{data:frame.path.startsWith('/api/threads?')?[thread]:[]}});
    });
  });
  await page.goto(origin+'/?chat=fixture');await page.locator('#message').waitFor();assert.equal(await page.locator('#archive-chat').isDisabled(),true,'Archive must wait for the selected chat snapshot');
  holdLoading=false;for(const frame of loadingFrames){if(frame.subscribe){await push();await send({id:frame.id,result:{threadId:frame.subscribe}});}else await send({id:frame.id,result:detail()});}
  await page.locator('#queued-panel > summary').waitFor();
  assert.equal(await page.locator('#queued-panel').evaluate(node=>node.open),false);
  await page.locator('#queued-panel > summary').click();
  const card=page.locator('[data-queued-id="editor-one"]');await card.waitFor();assert.equal(await page.locator('#archive-chat').isDisabled(),false);
  rows[0].nativeFailure=true;await push();
  const review=card.getByText('Review retry',{exact:true});
  await review.waitFor({timeout:3000});await review.click();
  assert.equal(await card.getByRole('button',{name:'Steer'}).count(),0);
  assert.equal(actions.length,0);
  await card.getByRole('button',{name:'Queue with current account'}).click();
  await page.waitForFunction(()=>document.body.innerText.includes('Message queued in Codex.'),null,{timeout:5000});
  assert.equal(actions.length,1);
  const reviewed=actions.pop();
  assert.equal(reviewed.action,'recover');assert.equal(reviewed.queueRevision,nativeRevision);
  assert.equal(reviewed.queuedId,'editor-one');assert.equal(reviewed.text,undefined);
  delete rows[0].nativeFailure;await push();await review.waitFor({state:'detached'});
  if(process.argv.includes('--screenshot')){
    fs.mkdirSync(path.join(ROOT,'runtime'),{recursive:true});
    await page.setViewportSize({width:1040,height:740});
    await page.screenshot({path:path.join(ROOT,'runtime','queue-fixture.png'),scale:'css'});
    await page.setViewportSize({width:390,height:844});
    console.log('Saved runtime/queue-fixture.png: real UI with synthetic fixture data only.');
  }
  await page.locator('#message').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'composer-more','Composer actions must be reachable by keyboard');
  await page.keyboard.press('Enter');
  await page.getByRole('button',{name:'Add photos',exact:true}).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#composer-options').isHidden(),true);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'composer-more','Escape returns focus to the menu trigger');
  assert.equal(await card.locator('img').count(),1);await card.locator('img').evaluate(async image=>{await image.decode();if(image.naturalWidth!==1)throw Error('Queued photo was not decoded');});assert.equal(await card.getByRole('button',{name:'Send now',exact:true}).isDisabled(),true);
  assert.equal(await page.getByText('Waiting in VS Code',{exact:false}).count(),0);
  const websiteCard=page.locator('[data-queued-id="external"]');
  assert.deepEqual(await card.locator('button').allTextContents(),['Move','Send now','Edit message','Delete queued message']);
  assert.deepEqual(await websiteCard.locator('button').allTextContents(),['Send now','Edit message','Delete queued message']);
  await card.getByRole('spinbutton').fill('2');await card.getByRole('button',{name:'Move',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('[data-queued-id="editor-one"] button')?.disabled===false);
  assert.equal(actions[0].action,'reorder');assert.equal(actions[0].queueRevision,nativeRevision);assert.deepEqual(actions[0].expectedOrder,['editor-one','editor-two']);assert.equal(actions[0].position,2);
  await card.locator('.queued-more summary').click();await card.getByRole('button',{name:'Edit message',exact:true}).focus();await page.keyboard.press('Enter');
  assert.equal(await page.locator('#queue-edit').evaluate(dialog=>dialog.contains(document.activeElement)),true,'Edit dialog must receive focus');
  await page.keyboard.press('Escape');
  await page.locator('#queue-edit').waitFor({state:'hidden'});
  assert.equal(await card.getByRole('button',{name:'Edit message',exact:true}).evaluate(button=>button===document.activeElement),true,'Dismissed dialog returns focus to its invoker');
  await card.getByRole('button',{name:'Edit message',exact:true}).click();await page.locator('#queue-edit-text').fill('New caption');
  await page.locator('#queue-edit-form').getByRole('button',{name:'Save',exact:true}).click();await page.locator('#queue-edit').waitFor({state:'hidden'});
  assert.equal(actions[1].action,'edit');assert.equal(actions[1].text,'New caption');assert.equal(actions[1].queueRevision,nativeRevision);assert.equal(actions[1].expectedText,'Caption with photo');assert.equal(await card.locator('img').count(),1);
  rows=[rows[2],rows[0],rows[1]];await push();await page.waitForFunction(()=>document.querySelector('[data-queued-id="editor-one"] input')?.value==='2');
  assert.equal(await card.getByRole('spinbutton').getAttribute('min'),'2');assert.equal(await card.getByRole('spinbutton').getAttribute('max'),'3');await card.getByRole('spinbutton').fill('1');await card.getByRole('button',{name:'Move',exact:true}).click();assert.equal(actions.length,2,'A position outside the native source group cannot submit');
  await card.getByRole('spinbutton').fill('3');await card.getByRole('button',{name:'Move',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-queued-id="editor-one"] button')?.disabled===false);assert.equal(actions[2].action,'reorder');assert.equal(actions[2].position,2);assert.deepEqual(actions[2].expectedOrder,['editor-one','editor-two']);
  rows=rows.map(row=>row.source==='editor'?{...row,nativeDispatch:true}:row);await push();await card.getByRole('button',{name:'Send now',exact:true}).click();await page.getByText('Response started.',{exact:true}).waitFor();assert.equal(actions[3].action,'start');assert.equal(actions[3].queueRevision,nativeRevision);assert.equal(actions[3].queuedId,'editor-one');
  activeTurn={id:'exact_native_turn'};await push();await card.getByRole('button',{name:'Steer',exact:true}).click();await page.getByText('Steer delivered.',{exact:true}).waitFor();assert.equal(actions[4].action,'steer');assert.equal(actions[4].expectedTurnId,activeTurn.id);assert.equal(actions[4].queueRevision,nativeRevision);
  rows=rows.map(row=>row.source==='editor'?{...row,nativeControls:false}:row);await push();await page.waitForFunction(()=>document.querySelector('[data-queued-id="editor-one"] button')?.disabled===true);
  await page.locator('#message').fill('New phone native queue input');await page.locator('#queue').click();await page.waitForFunction(()=>document.querySelector('#message').value==='');
  const admitted=page.locator('.queued-card').filter({hasText:'New phone native queue input'});assert.equal(await admitted.count(),1,'A native snapshot preceding its receipt must not leave a duplicate optimistic row');assert.ok((await admitted.getAttribute('data-queued-id')).startsWith('editor-'));
  rows=rows.map(row=>row.id==='external'?{...row,needsAccountReview:true}:row);
  controlled=true;await push();
  await websiteCard.getByText('No saved account.',{exact:false}).waitFor();
  assert.match(await websiteCard.textContent(),/before choosing Steer/);
  assert.equal(await card.getByText('No saved account.',{exact:false}).count(),0);
  await websiteCard.locator('.queued-more summary').click();await websiteCard.getByRole('button',{name:'Edit message',exact:true}).click();
  await page.locator('#queue-edit-text').fill('Website caption with photo');await page.locator('#queue-edit-form').getByRole('button',{name:'Save',exact:true}).click();await page.locator('#queue-edit').waitFor({state:'hidden'});
  assert.equal(actions.at(-1).action,'edit');assert.equal(actions.at(-1).queueRevision,queueControls([rows.find(row=>row.id==='external')],{} )[0].controls.revision);assert.equal(await websiteCard.locator('img').count(),1);
  await websiteCard.getByRole('button',{name:'Steer',exact:true}).click();await page.getByText('Steer delivered.',{exact:true}).waitFor();assert.equal(actions.at(-1).expectedTurnId,activeTurn.id);
  activeTurn=null;await push();await websiteCard.getByRole('button',{name:'Send now',exact:true}).click();await page.getByText('Response started.',{exact:true}).waitFor();assert.equal(actions.at(-1).action,'start');
  assert.match(await websiteCard.textContent(),/before choosing Send now/);
  assert.equal(actions.at(-1).queueRevision,queueControls([rows.find(row=>row.id==='external')],{} )[0].controls.revision);
  assert.equal(await card.locator('button').count(),4);assert.equal(await card.getByRole('button',{name:'Edit message',exact:true,includeHidden:true}).isDisabled(),true);assert.equal(sockets,1);assert.equal(requests.filter(p=>p.endsWith('/queue')).length,0);assert.deepEqual(errors,[]);
  console.log('PASS iPhone 13 Pro unified queue controls, origin-neutral waiting labels, photos, revision-aware edit/priority and disabled controls during reconnection; one encrypted socket, zero HTTP control requests');
  await page.locator('#message').fill('Clipboard caption');await page.locator('#message').focus();
  if(!process.argv.includes('--webkit')){
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin});
    await page.evaluate(()=>navigator.clipboard.writeText(' plus text'));
    await page.keyboard.press('Control+V');
    await page.waitForFunction(()=>document.getElementById('message').value==='Clipboard caption plus text');
    await page.evaluate(async()=>{const blob=await(await fetch('/api/threads/fixture/media/photo')).blob();await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);});
    await page.keyboard.press('Control+V');
  }else{
    assert.equal(await page.locator('#message').evaluate(node=>{const data=new DataTransfer();data.setData('text/plain','plain text');const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data});node.dispatchEvent(event);return event.defaultPrevented;}),false,'Ordinary text paste stays native');
    await page.locator('#message').evaluate(async node=>{const blob=await(await fetch('/api/threads/fixture/media/photo')).blob(),data=new DataTransfer();data.items.add(new File([blob],'clipboard.png',{type:'image/png'}));node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));});
  }
  await page.waitForFunction(()=>document.getElementById('composer').dataset.imageCount==='1'&&document.getElementById('composer').dataset.uploading==='false');
  assert.equal(await page.locator('#message').evaluate(node=>document.activeElement===node),true,'Pasting does not move focus');
  const caption=await page.locator('#message').inputValue();assert.ok(caption.startsWith('Clipboard caption'));
  await page.locator('#image-drafts img').evaluate(image=>image.decode());
  await page.locator('#queue').click();await page.waitForFunction(()=>document.getElementById('message').value==='');
  assert.equal(sent.at(-1).text,caption);assert.deepEqual(sent.at(-1).attachments,['11111111-2222-4333-8444-000000000001']);
  assert.equal(await page.locator('#image-drafts img').count(),0);
  await page.locator('#message').evaluate(async node=>{const blob=await(await fetch('/api/threads/fixture/media/photo')).blob(),data=new DataTransfer();for(let n=0;n<5;n++)data.items.add(new File([blob],'paste-'+n+'.png',{type:'image/png'}));node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));});
  await page.getByText('Attach up to four images.',{exact:true}).waitFor();
  assert.equal(await page.locator('#image-drafts img').count(),4);
  await page.locator('#image-drafts button').first().click();rejectUpload=true;
  await page.locator('#message').evaluate(async node=>{const blob=await(await fetch('/api/threads/fixture/media/photo')).blob(),data=new DataTransfer();data.items.add(new File([blob],'failure.png',{type:'image/png'}));node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));});
  await page.getByText('Synthetic upload failure',{exact:true}).waitFor();
  assert.equal(await page.locator('#image-drafts img').count(),3,'An upload failure keeps the other images');
  await page.locator('#back').click();await page.locator('#chat').waitFor({state:'hidden'});
  assert.equal(savedDrafts.at(-1).attachments.length,3,'Clipboard-only draft edits are persisted on departure');
  await page.locator('#threads button').first().click();await page.waitForFunction(()=>document.querySelectorAll('#image-drafts img').length===3);
  while(await page.locator('#image-drafts button').count())await page.locator('#image-drafts button').first().click();
  await page.locator('#message').fill('Keep caption during upload');holdUpload=true;
  await page.locator('#message').evaluate(async node=>{const blob=await(await fetch('/api/threads/fixture/media/photo')).blob(),data=new DataTransfer();data.items.add(new File([blob],'pending.png',{type:'image/png'}));node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));});
  for(let end=Date.now()+5000;!releaseUpload&&Date.now()<end;)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(releaseUpload);await page.locator('#back').click();
  assert.equal(await page.locator('#chat').isVisible(),true,'Navigation must wait for the pending upload before capturing the draft');
  releaseUpload();holdUpload=false;await page.locator('#chat').waitFor({state:'hidden'});
  assert.equal(savedDrafts.at(-1).text,'Keep caption during upload');assert.equal(savedDrafts.at(-1).attachments.length,1);
  await page.locator('#threads button').first().click();await page.waitForFunction(()=>document.getElementById('message').value==='Keep caption during upload'&&document.querySelectorAll('#image-drafts img').length===1);
  console.log('PASS Navigating away during an image upload saves its completed identity with the original caption and restores both in the same chat.');
  assert.equal(sockets,1);assert.equal(requests.filter(p=>p==='/api/uploads').length,0);assert.deepEqual(errors,[]);
  console.log('PASS Clipboard images preserve text and focus, upload binary data through the encrypted socket, reach the send payload, respect four-image limits, retain other images on failure, and save image-only drafts. Chromium also exercises actual Ctrl+V.');
  const head={data:[{id:'unchanged-head',input:[{type:'text',text:'Unchanged head'}]}],nextCursor:'after-head'};
  const refreshQueue=()=>send({event:{method:'bridge/queueSnapshot',streamId:'fixture',revision:++revision,params:{threadId:'fixture',queue:head}}});
  const row=name=>page.locator('[data-queued-id="'+name+'"]');
  await refreshQueue();
  await row('unchanged-head').waitFor({state:'attached',timeout:3000});
  if(!await page.locator('#queued-panel').evaluate(node=>node.open))await page.locator('#queued-panel > summary').click();
  await page.locator('#more-queued').click();
  await row('old-tail').waitFor({timeout:3000});
  tail='replacement-tail';
  await refreshQueue();
  await row(tail).waitFor({timeout:3000});
  assert.equal(await row('old-tail').count(),0);
  tail='delayed-tail';
  await refreshQueue();
  await row('replacement-tail').waitFor({state:'detached',timeout:3000});
  for(let n=0;n<100&&!heldPage;n++)await page.waitForTimeout(20);
  assert.ok(heldPage);
  tail='current-tail';
  await refreshQueue();
  await heldPage();
  await row(tail).waitFor({timeout:3000});
  assert.equal(await row('delayed-tail').count(),0);
  assert.deepEqual(pages,['old-tail','replacement-tail','delayed-tail','current-tail']);
  await send({event:{method:'bridge/disconnected',streamId:'fixture',revision:++revision,params:{}}});
  await page.waitForFunction(()=>document.querySelector('#queued-panel').inert,null,{timeout:3000});
  tail='reconnected-tail';
  const snapshot=()=>send({event:{method:'bridge/threadSnapshot',streamId:'fixture',revision:++revision,params:{threadId:'fixture',detail:{...detail(),queue:head}}}});
  await snapshot();
  await row(tail).waitFor({timeout:3000});
  assert.equal(await page.locator('#queued-panel').evaluate(node=>node.inert),false);
  assert.equal(await row('current-tail').count(),0);
  await snapshot();
  head.nextCursor=null;
  await refreshQueue();
  await row(tail).waitFor({state:'detached',timeout:3000});
  assert.equal(pages.length,5,'Unrelated snapshots must not refetch the open pages');
  assert.equal(await page.locator('#more-queued').isVisible(),false);
  assert.equal(sockets,1);
  assert.deepEqual(errors,[]);
  console.log('PASS An unchanged queue head refreshes loaded pages, and a delayed obsolete page cannot restore removed rows.');
}finally{await browser.close();}
