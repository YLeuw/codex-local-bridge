import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright';
import {SecureChannel} from '../public/channel-crypto.js';
import {assets,assetContents,buildId} from '../src/assets.mjs';

// Reproduce a live message arriving while an older page contains only hidden
// records. History must continue to its next page, independent of live growth.
const browser=process.argv.includes('--webkit')?await webkit.launch():await chromium.launch({channel:'chrome',headless:true}),origin='http://127.0.0.1:38919';
try{
  const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  const page=await context.newPage(),errors=[],requests=[],history=[];let send,sockets=0,revision=0;
  page.on('pageerror',error=>errors.push(error.message));
  const thread={id:'fixture',name:'History fixture',cwd:'fixture'},latest={id:'latest',type:'agentMessage',text:'Latest saved message'};
  let extraItems=[];
  const fullReads=[];
  const answer=turn=>'<send_user_message_question_reply>[{"question":"Continue?","answer":"'+turn+'"}]</send_user_message_question_reply>';
  // Capture what the browser would place on the clipboard without touching
  // the developer's clipboard or granting a browser-wide permission.
  await page.addInitScript(()=>{
    window.fixtureCopies=[];
    document.execCommand=()=>false;
    Object.defineProperty(navigator,'clipboard',{value:{
      async writeText(value){window.fixtureCopies.push(value);}
    }});
  });
  const detail=()=>({thread,controlled:true,activeTurn:{id:'running'},goal:null,items:[...extraItems,{item:latest}],approvals:[],turns:[],queue:{data:[]},nextCursor:'first',historyView:'full'});
  const push=()=>send({event:{method:'bridge/threadSnapshot',streamId:'fixture',revision:++revision,params:{threadId:'fixture',detail:detail()}}});
  await page.route(origin+'/**',async route=>{
    const p=new URL(route.request().url()).pathname;if(p.startsWith('/api/'))requests.push(p);
    if(p==='/api/status')return route.fulfill({json:{backendReady:true,hostname:'fixture',workspaces:['fixture'],serverNow:new Date(),buildId}});
    if(p==='/api/threads/fixture')return route.fulfill({json:detail()});
    if(p==='/api/threads')return route.fulfill({json:{data:[thread]}});
    if(p==='/api/schedules')return route.fulfill({json:{data:[]}});
    const asset=assets[p];assert.ok(asset,'Unexpected route '+p);return route.fulfill({contentType:asset[1],body:assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__',buildId)});
  });
  await page.routeWebSocket('**/api/live',socket=>{
    sockets++;const channel=new SecureChannel('server');send=async frame=>socket.send(Buffer.from(await channel.seal(frame)));
    socket.onMessage(async raw=>{
      if(!channel.ready){socket.send(Buffer.from(await channel.handshake(raw)));return;}
      const frame=await channel.open(raw);
      if (typeof frame.path === 'string' && frame.path.endsWith('/composer-attempts') && !frame.body) return send({id:frame.id,result:{intents:[]}});
      if(frame.subscribe!==undefined){if(frame.subscribe)push();return send({id:frame.id,result:{threadId:frame.subscribe}});}
      const url=new URL(frame.path,origin);let result;
      if(url.pathname==='/api/threads/fixture/messages/long-user/text'){
        const turnId=url.searchParams.get('turnId');
        fullReads.push(turnId);
        result={threadId:'fixture',turnId,itemId:'long-user',role:'user',text:answer(turnId)};
      }else if(url.pathname==='/api/threads/fixture/history'){
        const cursor=url.searchParams.get('cursor');history.push(cursor);
        if(cursor==='first'){
          await send({event:{method:'item/completed',streamId:'fixture',revision:++revision,params:{threadId:'fixture',turnId:'running',item:{id:'live-new',type:'agentMessage',text:'Concurrent new output'}}}});
          await page.locator('[data-item="live-new"]').waitFor();
          result={items:[{item:{id:'hidden-record',type:'contextCompaction'}}],nextCursor:'second',historyView:'full'};
        }else{assert.equal(cursor,'second');result={items:[{item:{id:'earlier',type:'agentMessage',text:'Actual earlier message'}}],nextCursor:null,historyView:'full'};}
      }else if(url.pathname==='/api/threads/fixture/tools/saved-row-9')result={input:'echo recovered',output:'Recovered full command output',display:{title:'Shell',command:'echo recovered'}};
      else if(url.pathname==='/api/threads/fixture')result=detail();
      else result={data:url.pathname==='/api/threads'?[thread]:[]};
      await send({id:frame.id,result});
    });
  });
  await page.goto(origin+'/?chat=fixture');await page.locator('[data-item="latest"]').waitFor();const reads=requests.length;
  await page.locator('#older').click();await page.locator('[data-item="earlier"]').waitFor({timeout:5000});
  assert.deepEqual(history,['first','second']);assert.equal(await page.locator('[data-item="live-new"]').count(),1);
  assert.equal(await page.locator('#older').isHidden(),true);
  latest.text='After-history snapshot received';await push();
  await page.waitForFunction(()=>document.querySelector('[data-item="latest"] .body')?.textContent==='After-history snapshot received');
  assert.equal(await page.locator('#older').isHidden(),true);
  const user=id=>({item:{id,type:'userMessage',clientId:'identity-client',content:[{type:'text',text:'Identity fixture prompt'}]}}),agent=id=>({item:{id,type:'agentMessage',text:'Identity fixture reply'}});
  extraItems=[agent('native-agent'),agent('item-51'),user('raw-user'),user('item-50')];await push();
  await page.waitForFunction(()=>[...document.querySelectorAll('.message.user .body')].filter(node=>node.textContent==='Identity fixture prompt').length===2);
  extraItems=[{item:{...agent('native-agent').item,bridgeLegacyId:'item-51'}},{item:{...user('bridge-user-stable').item,bridgeIdentity:true}}];await push();
  await page.waitForFunction(()=>[...document.querySelectorAll('.message.user .body')].filter(node=>node.textContent==='Identity fixture prompt').length===1);
  assert.equal(await page.getByText('Identity fixture reply',{exact:true}).count(),1);
  const preview=turnId=>({turnId,item:{id:'long-user',type:'userMessage',content:[{type:'text',text:'Question\n[…display shortened…]\nAnswer'}]}});
  const fenced={turnId:'answer-turn',item:{id:'code-answer',type:'agentMessage',text:'Example\n~~~js\n  const n = 2;\n~~~'}};
  extraItems=[fenced,preview('first-turn')];await push();
  const prompt=page.locator('[data-item="long-user"]'),reply=page.locator('[data-item="code-answer"]');
  await prompt.locator('.message-full-text').tap({timeout:5000});
  await page.waitForFunction(()=>document.querySelector('[data-item="long-user"] .body')?.textContent==='Continue?\n\nAnswer: first-turn',null,{timeout:4000});
  await prompt.getByLabel('Copy message').tap();
  await reply.getByLabel('Copy message').tap();
  await reply.locator('.message-code-copy').tap();
  assert.deepEqual(await page.evaluate(()=>window.fixtureCopies),['Continue?\n\nAnswer: first-turn',fenced.item.text,'  const n = 2;\n']);
  extraItems=[fenced,preview('second-turn')];await push();
  await prompt.locator('.message-full-text').tap({timeout:4000});
  await page.waitForFunction(()=>document.querySelector('[data-item="long-user"] .body')?.textContent==='Continue?\n\nAnswer: second-turn',null,{timeout:4000});
  assert.deepEqual(fullReads,['first-turn','second-turn']);
  console.log('PASS Touch copy keeps question text readable, preserves code indentation and invalidates expanded text when the turn changes.');
  extraItems=[agent('recovery-final'),{item:{id:'old-native-command',type:'commandExecution',bridgeTurnId:'completed-turn',command:'echo recovered',aggregatedOutput:'Native output',status:'completed'}},agent('recovery-before')];await push();
  await page.locator('[data-item="old-native-command"]').waitFor();
  extraItems=[agent('recovery-final'),{item:{id:'saved-row-9',type:'savedToolCall',bridgeRecoveredTurn:'completed-turn',toolTitle:'Shell',commandPreview:'echo recovered',outputPreview:'Recovered command output',status:'Finished'}},agent('recovery-before')];
  await send({event:{method:'bridge/threadSnapshot',streamId:'restarted-fixture',revision:1,params:{threadId:'fixture',detail:detail()}}});
  const restored=page.locator('[data-item="saved-row-9"]');await restored.waitFor();
  assert.equal(await page.locator('[data-item="old-native-command"]').count(),0);
  assert.equal(await restored.locator('.tool-command').textContent(),'$ echo recovered');
  const order=await page.locator('#message-items > [data-item]').evaluateAll(nodes=>nodes.map(node=>node.dataset.item));
  assert.ok(order.indexOf('recovery-before')<order.indexOf('saved-row-9')&&order.indexOf('saved-row-9')<order.indexOf('recovery-final'));
  await restored.locator('summary').click();
  await restored.locator('.tool-full-output').getByText('Recovered full command output',{exact:true}).waitFor();
  assert.equal(await page.locator('[data-item="earlier"]').count(),1);assert.equal(requests.length,reads);assert.equal(sockets,1);assert.deepEqual(errors,[]);
  console.log('PASS Concurrent live output cannot stop history on an invisible page; the next older page renders and a later snapshot cannot reopen exhausted history.');
  console.log('PASS iPhone 13 Pro history uses one encrypted socket, zero HTTP checks and no page reopening.');
  console.log('PASS Confirmed native message identities remove old projected duplicates from an already-open conversation.');
  console.log('PASS A restarted stream restores a completed shell card between its message anchors, replaces the prior native card once, and expands saved output over the same encrypted socket.');
}finally{await browser.close();}
