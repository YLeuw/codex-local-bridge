import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {chromium,webkit} from 'playwright';
import {BridgeService} from '../src/service.mjs';
import {SecureChannel} from '../public/channel-crypto.js';
import {assets,assetContents,buildId} from '../src/assets.mjs';

// Account-free native protocol -> service -> encrypted socket -> real phone UI.
// Responses end in a fixture RPC object; no host permission is granted.
const rpc=new EventEmitter();rpc.epoch=1;rpc.sent=[];
let ownerAvailable=true;rpc.canRespond=()=>ownerAvailable;
rpc.respond=async(id,result)=>{
  rpc.sent.push({id,result});
  queueMicrotask(()=>rpc.emit('notification',{method:'serverRequest/resolved',params:{threadId:'fixture',requestId:id}}));
};
const service=new BridgeService(rpc,{workspaces:[]});
const thread={id:'fixture',name:'Permission fixture',cwd:'fixture'};
const threads=[thread,{id:'other',name:'Other fixture',cwd:'fixture'}];
const detail=(id='fixture')=>({thread:threads.find(thread=>thread.id===id),controlled:ownerAvailable,activeTurn:{id:'fixture-turn'},goal:null,items:[],turns:[],queue:{data:[]},approvals:service.approvalViews(id)});
const attention=()=>({data:threads.map(thread=>({threadId:thread.id,title:thread.name,requests:service.approvalViews(thread.id).map(request=>({id:request.id,label:request.params.questions?.[0]?.question||request.params.reason,status:request.status}))})).filter(group=>group.requests.length)});
let send,revision=0,selected=null;
const push=async()=>{if(!send)return;await send({event:{method:'bridge/attention',params:attention()}});if(selected)await send({event:{method:'bridge/threadSnapshot',streamId:'fixture',revision:++revision,params:{threadId:selected,detail:detail(selected)}}});};
service.on('event',push);
const ask=(id,method,params)=>rpc.emit('request',{id,method,params:{threadId:'fixture',turnId:'fixture-turn',itemId:id,...params}});
const permissions={network:{enabled:true},fileSystem:{read:['/fixture/<svg onload="window.permissionXss=true">'],write:['/fixture/output'],entries:[{path:{type:'glob_pattern',pattern:'/fixture/*.txt'},access:'write'}]}};
ask('permission','item/permissions/requestApproval',{reason:'Native permission fixture',permissions});
const browser=process.argv.includes('--webkit')?await webkit.launch():await chromium.launch({channel:'chrome',headless:true}),origin='http://127.0.0.1:38919';
try{
  const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  const page=await context.newPage(),errors=[],requests=[];let sockets=0;
  page.on('pageerror',error=>errors.push(error.message));
  await page.route(origin+'/**',async route=>{
    const p=new URL(route.request().url()).pathname;if(p.startsWith('/api/'))requests.push(p);
    if(p==='/api/status')return route.fulfill({json:{backendReady:true,hostname:'fixture',workspaces:['fixture'],serverNow:new Date(),buildId}});
    if(p==='/api/threads/fixture')return route.fulfill({json:detail()});
    if(p==='/api/threads')return route.fulfill({json:{data:[thread]}});
    if(p==='/api/schedules')return route.fulfill({json:{data:[]}});
    const asset=assets[p];assert.ok(asset,'Unexpected route '+p);
    return route.fulfill({contentType:asset[1],body:assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__',buildId)});
  });
  await page.routeWebSocket('**/api/live',socket=>{
    sockets++;const channel=new SecureChannel('server');send=async frame=>socket.send(Buffer.from(await channel.seal(frame)));
    socket.onMessage(async raw=>{
      if(!channel.ready){socket.send(Buffer.from(await channel.handshake(raw)));return;}
      const frame=await channel.open(raw);
      if (typeof frame.path === 'string' && frame.path.endsWith('/composer-attempts') && !frame.body) return send({id:frame.id,result:{intents:[]}});
      try{
        if(frame.subscribe!==undefined){selected=frame.subscribe;await push();return send({id:frame.id,result:{threadId:selected}});}
        let result;
        if(frame.path.startsWith('/api/approvals/'))result=await service.answer(frame.path.split('/').at(-1),frame.body);
        else if(frame.path==='/api/attention')result=attention();
        else if(frame.path.startsWith('/api/threads/fixture'))result=detail();
        else if(frame.path.startsWith('/api/threads/other'))result=detail('other');
        else result={data:frame.path.startsWith('/api/threads?')?threads:[]};
        await send({id:frame.id,result});
      }catch(error){await send({id:frame.id,error:{message:error.message,code:error.code}});}
    });
  });
  await page.goto(origin+'/?chat=fixture');
  const card=page.locator('form.approval').filter({hasText:'Native permission fixture'});await card.waitFor();
  assert.match(await card.textContent(),/Internet access: requested/);assert.match(await card.textContent(),/Write: \/fixture\/output/);
  assert.equal(await card.locator('svg,img').count(),0);assert.equal(await page.evaluate(()=>window.permissionXss),undefined);
  const reads=requests.length;
  await card.getByRole('button',{name:'Allow for this turn'}).click();await card.waitFor({state:'detached'});
  assert.deepEqual(rpc.sent[0],{id:'permission',result:{permissions,scope:'turn'}});
  ask('future','item/permissions/requestApproval',{reason:'Future permission fixture',permissions:{futureAccess:{all:true}}});
  const future=page.locator('form.approval').filter({hasText:'Future permission fixture'});await future.waitFor();
  assert.equal(await future.getByRole('button',{name:'Allow for this turn'}).isDisabled(),true);
  await future.getByRole('button',{name:'Decline',exact:true}).click();await future.waitFor({state:'detached'});
  assert.deepEqual(rpc.sent[1],{id:'future',result:{permissions:{},scope:'turn'}});
  ask('command','item/commandExecution/requestApproval',{reason:'Command permission fixture',command:'echo exact-command',cwd:'/fixture'});
  const command=page.locator('form.approval').filter({hasText:'Command permission fixture'});await command.waitFor();
  assert.match(await command.textContent(),/echo exact-command/);
  await command.getByRole('button',{name:'Decline',exact:true}).click();await command.waitFor({state:'detached'});
  assert.deepEqual(rpc.sent[2],{id:'command',result:{decision:'decline'}});
  ask('session-command','item/commandExecution/requestApproval',{reason:'Native session choice fixture',command:'echo session-choice',availableDecisions:['acceptForSession','cancel']});
  const session=page.locator('form.approval').filter({hasText:'Native session choice fixture'});await session.waitFor();
  assert.equal(await session.getByRole('button',{name:'Allow once',exact:true}).count(),0);
  await session.getByRole('button',{name:'Allow for this session',exact:true}).click();await session.waitFor({state:'detached'});
  assert.deepEqual(rpc.sent[3],{id:'session-command',result:{decision:'acceptForSession'}});
  const questionParams={questions:[{id:'answer',question:'Reconnect draft fixture'}]};
  ask('draft-question','item/tool/requestUserInput',questionParams);
  const question=page.locator('form.approval').filter({hasText:'Reconnect draft fixture'});await question.waitFor();
  await question.locator('textarea').fill('Keep this phone answer');await question.evaluate(node=>window.fixtureQuestionCard=node);
  ownerAvailable=false;push();await page.waitForFunction(()=>document.querySelector('form.approval fieldset').disabled);
  assert.equal(await question.locator('textarea').inputValue(),'Keep this phone answer');assert.match(await question.textContent(),/Waiting for Codex to reconnect/);
  ownerAvailable=true;ask('draft-question','item/tool/requestUserInput',questionParams);push();
  await page.waitForFunction(()=>!document.querySelector('form.approval fieldset').disabled);
  assert.equal(await question.evaluate(node=>node===window.fixtureQuestionCard),true);assert.equal(await question.locator('textarea').inputValue(),'Keep this phone answer');
  await question.getByRole('button',{name:'Send answers'}).click();await question.waitFor({state:'detached'});
  assert.deepEqual(JSON.parse(JSON.stringify(rpc.sent[4])),{id:'draft-question',result:{answers:{answer:{answers:['Keep this phone answer']}}}});
  assert.equal(requests.length,reads);assert.equal(sockets,1);assert.deepEqual(errors,[]);
  ask('home-a','item/tool/requestUserInput',{questions:[{id:'home-a',question:'Home question A'}]});
  ask('home-b','item/tool/requestUserInput',{threadId:'other',questions:[{id:'home-b',question:'Home question B'}]});
  await page.locator('#back').click();await page.getByRole('heading',{name:'2 chats need your answer',exact:true}).waitFor();
  if(process.argv.includes('--screenshot'))await page.screenshot({path:'runtime/home-attention-fixture.png'});
  assert.equal(new URL(page.url()).search,'');
  const homeA=page.locator('.attention-card').filter({hasText:'Home question A'}),homeB=page.locator('.attention-card').filter({hasText:'Home question B'});
  await homeA.getByRole('button',{name:'Dismiss question for Permission fixture',exact:true}).click();
  await homeB.getByRole('button',{name:'Dismiss question for Other fixture',exact:true}).click();
  await page.locator('#home-attention summary').filter({hasText:'Saved for later (2)'}).waitFor();assert.equal(rpc.sent.length,5);
  await page.locator('#home-attention summary').click();
  await page.locator('.attention-card').filter({hasText:'Permission fixture'}).getByRole('button',{name:'Answer',exact:true}).click();
  const savedQuestion=page.locator('form.approval').filter({hasText:'Home question A'});await savedQuestion.waitFor();await savedQuestion.locator('textarea').fill('Keep while dismissed');
  await savedQuestion.getByRole('button',{name:'Dismiss this request',exact:true}).click();await push();
  assert.equal(await savedQuestion.locator('.request-body').isHidden(),true);assert.equal(await savedQuestion.locator('textarea').inputValue(),'Keep while dismissed');
  if(process.argv.includes('--screenshot'))await page.screenshot({path:'runtime/collapsed-question-fixture.png'});
  await savedQuestion.getByRole('button',{name:'Open dismissed request',exact:true}).click();assert.equal(await savedQuestion.locator('textarea').inputValue(),'Keep while dismissed');
  await savedQuestion.getByRole('button',{name:'Dismiss this request',exact:true}).click();await page.locator('#back').click();
  await page.goto(origin+'/');await page.locator('#home-attention summary').filter({hasText:'Saved for later (2)'}).waitFor();assert.equal(new URL(page.url()).search,'');
  ask('new-home','item/tool/requestUserInput',{questions:[{id:'new-home',question:'Only one chat needs an answer'}]});
  await page.waitForURL('**/?chat=fixture');await page.locator('form.approval').filter({hasText:'Only one chat needs an answer'}).waitFor();
  await page.locator('#back').click();await push();await page.locator('#home-attention').waitFor({state:'visible'});assert.equal(new URL(page.url()).search,'');
  assert.deepEqual(requests.slice(reads),['/api/status']);assert.deepEqual(errors,[]);
  // Original-engine inventory recovery must re-enable the existing typed card,
  // not merely change the server status while leaving its fieldset disabled.
  const scopedQuestionId=JSON.stringify(['owner','fixture-engine',29]);
  const scopedQuestion={id:scopedQuestionId,method:'item/tool/requestUserInput',params:{threadId:'fixture',turnId:'fixture-turn',itemId:'scoped-question',questions:[{id:'scoped-answer',question:'Original-engine inventory recovery'}]}};
  rpc.emit('request',scopedQuestion);
  await page.goto(origin+'/?chat=fixture');
  const recoveredQuestion=page.locator('form.approval').filter({hasText:'Original-engine inventory recovery'});
  await recoveredQuestion.waitFor();
  await recoveredQuestion.locator('textarea').fill('Keep this exact typed answer');
  await recoveredQuestion.evaluate(node=>window.fixtureScopedQuestion=node);
  const beforeScopedAnswer=rpc.sent.length;
  rpc.emit('requestsSnapshot',{ownerId:'fixture-engine',threadIds:['fixture'],requestIds:[],complete:false});
  await page.waitForFunction(()=>window.fixtureScopedQuestion.querySelector('fieldset.request-controls').disabled);
  assert.equal(await recoveredQuestion.locator('textarea').inputValue(),'Keep this exact typed answer');
  assert.equal(await recoveredQuestion.evaluate(node=>node===window.fixtureScopedQuestion),true);
  assert.equal(rpc.sent.length,beforeScopedAnswer);
  rpc.emit('request',structuredClone(scopedQuestion));
  rpc.emit('requestsSnapshot',{ownerId:'fixture-engine',threadIds:['fixture'],requestIds:[scopedQuestionId],complete:true});
  assert.equal(service.approvalViews('fixture').find(request=>request.params.itemId==='scoped-question')?.status,'pending','Native replay must have restored server answerability before checking the UI');
  await page.waitForFunction(()=>!window.fixtureScopedQuestion.querySelector('fieldset.request-controls').disabled,{},{timeout:5000});
  assert.equal(await recoveredQuestion.evaluate(node=>node===window.fixtureScopedQuestion),true);
  assert.equal(await recoveredQuestion.locator('textarea').inputValue(),'Keep this exact typed answer');
  assert.equal(rpc.sent.length,beforeScopedAnswer,'Replay must never answer automatically');
  await recoveredQuestion.getByRole('button',{name:'Send answers'}).click();
  await recoveredQuestion.waitFor({state:'detached'});
  assert.equal(rpc.sent.length,beforeScopedAnswer+1);
  assert.deepEqual(JSON.parse(JSON.stringify(rpc.sent.at(-1))),{id:scopedQuestionId,result:{answers:{'scoped-answer':{answers:['Keep this exact typed answer']}}}});
  const toolParams={pageId:7,type:'url',url:'https://example.test/fixture',timeout:30000};
  const mcpParams={serverName:'fixture_browser',environmentId:null,mode:'form',
    message:'Allow the fixture browser tool?',requestedSchema:{type:'object',properties:{}},
    _meta:{codex_approval_kind:'mcp_tool_call',persist:['session','always'],tool_name:'navigate_page',
      tool_description:'Fixture <img src=x onerror="window.mcpXss=true">',tool_params:toolParams,
      tool_params_display:[{name:'url',value:'misleading display value',display_name:'url'}]}};
  const beforeMcp=rpc.sent.length;
  ask('mcp-once','mcpServer/elicitation/request',mcpParams);
  const mcp=page.locator('form.approval').filter({hasText:'Allow the fixture browser tool?'});
  await mcp.waitFor();
  assert.equal(await mcp.getByRole('button',{name:'Allow once',exact:true}).count(),1);
  assert.equal(await mcp.getByRole('button',{name:'Decline',exact:true}).count(),1);
  assert.match(await mcp.textContent(),/fixture_browser/);assert.match(await mcp.textContent(),/navigate_page/);
  assert.match(await mcp.textContent(),/https:\/\/example.test\/fixture/);
  assert.doesNotMatch(await mcp.textContent(),/misleading display value|Allow for this session|Always allow/);
  assert.equal(await mcp.locator('img,svg').count(),0);
  assert.equal(await page.evaluate(()=>window.mcpXss),undefined);
  assert.equal(rpc.sent.length,beforeMcp,'Rendering cannot answer or persist approval');
  await mcp.getByRole('button',{name:'Allow once',exact:true}).click();await mcp.waitFor({state:'detached'});
  assert.deepEqual(rpc.sent.at(-1),{id:'mcp-once',result:{action:'accept',content:null}});
  ask('mcp-decline','mcpServer/elicitation/request',mcpParams);
  const declined=page.locator('form.approval').filter({hasText:'Allow the fixture browser tool?'});
  await declined.waitFor();await declined.getByRole('button',{name:'Decline',exact:true}).click();
  await declined.waitFor({state:'detached'});
  assert.deepEqual(rpc.sent.at(-1),{id:'mcp-decline',result:{action:'decline',content:null}});
  ask('mcp-generic','mcpServer/elicitation/request',{...mcpParams,message:'Unsupported generic form',
    requestedSchema:{type:'object',properties:{secret:{type:'string'}}}});
  const generic=page.locator('form.approval').filter({hasText:'originating VS Code window'});
  await generic.waitFor();assert.equal(await generic.locator('button').count(),2,'Only dismiss/restore controls');
  assert.equal(await generic.getByRole('button',{name:'Allow once',exact:true}).count(),0);
  assert.equal(rpc.sent.length,beforeMcp+2);
  assert.deepEqual(errors,[]);
  console.log('PASS Explicit MCP Allow once/Decline use the original callback with null content and no persistent grant; generic forms remain unsupported.');
  console.log('PASS Same-engine unverified question recovery re-enables the same typed card and sends one explicit answer to its original scoped callback.');
  console.log('PASS Home lists chats needing answers; X dismisses without responding, persists after reload, keeps typed input and remains reversible in both views. One new actionable chat opens automatically; Back stays home.');
  console.log('PASS Permission grants preserve exact native access with turn scope; unknown formats can be declined; command reason and command remain visible.');
  console.log('PASS iPhone 13 Pro UI replies through one encrypted socket, zero HTTP checks, no script injection, and exact backend request IDs.');
  console.log('PASS A native owner disconnect preserves the question card and typed phone answer, disables sending while offline, and re-enables it after replay.');
}finally{await browser.close();}
