import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
import { ChildOutputVisibility, visibleChildEvent } from '../src/child-output.mjs';
import { assets, assetContents, buildId } from '../src/assets.mjs';

// Entirely intercepted synthetic traffic: no backend, native prompt or account.
const browser = process.argv.includes('--webkit')
    ? await webkit.launch()
    : await chromium.launch({ channel: 'chrome', headless: true }),
  origin = 'http://127.0.0.1:38919';
try {
  const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    }),
    page = await context.newPage(),
    errors = [],
    writes = [],
    historyReads = [];
  let send,
    revision = 0,
    sockets = 0,
    nativeText = 'Synthetic native draft',
    draft = null,
    fixtureReview = null,
    team = null,
    latestNativeTurn = null;
  let threads = ['a', 'b', 'c', 'd'].map((id) => ({
    id,
    name: 'Synthetic chat ' + id,
    cwd: 'fixture',
    status: { type: 'active' }
  }));
  const message = (id, type, text) => ({
    item: {
      id,
      type,
      ...(type === 'userMessage' ? { content: [{ type: 'text', text }] } : { text })
    }
  });
  const collab = {
    item: {
      id: 'native_agents',
      type: 'collabAgentToolCall',
      tool: 'spawnAgent',
      status: 'completed',
      receiverThreadIds: ['native_one', 'native_two']
    }
  };
  let head = [message('latest', 'agentMessage', 'Latest synthetic output'), collab];
  const detail = () => ({
    revision,streamId:'fixture',
    thread: threads.find((row) => row.id === 'a'),
    items: head,
    controlled: true,
    reviewRequired:Boolean(latestNativeTurn?.error?.misalignment?.steer?.message?.trim() || (latestNativeTurn?.error?.codexErrorInfo==='misalignmentPolicyViolation'&&!Object.hasOwn(latestNativeTurn.error,'misalignment')&&fixtureReview?.turnId===latestNativeTurn.id)),
    activeTurn: latestNativeTurn ? (latestNativeTurn.status==='inProgress'?latestNativeTurn:null) : {id:'running'},
    turns: latestNativeTurn ? [latestNativeTurn] : [],
    queue: { data: [] },
    approvals: [],
    nativeDraft: { text: nativeText, revision: nativeText },
    historyView: 'full',
    nextCursor: 'page_one'
  });
  const push = () =>
    send({
      event: {
        method: 'bridge/threadSnapshot',
        streamId: 'fixture',
        revision: ++revision,
        params: { threadId: 'a', detail: detail() }
      }
    });
  const visibleEvents = [],
    childGuard = new ChildOutputVisibility();
  const emit = (method, params) => {
    if(params.threadId==='a'&&['turn/started','turn/completed'].includes(method)){
      latestNativeTurn=params.turn;
      threads=threads.map(thread=>thread.id==='a'?{...thread,status:{type:method==='turn/started'?'active':'idle'}}:thread);
    }
    if (['bridge/agentOutput', 'bridge/supervisorActivity'].includes(method))
      visibleEvents.push({ method, params });
    return send({ event: { method, params, streamId: 'fixture', revision: ++revision } });
  };
  const childEvent = (kind, child, itemId, method, params) => {
    const output = visibleChildEvent(
      { method, params: { threadId: child, ...params } },
      undefined,
      childGuard
    );
    return output
      ? emit(kind, { threadId: 'a', childThreadId: child, itemId, output })
      : Promise.resolve();
  };
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(origin + '/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === '/api/status')
      return route.fulfill({
        json: {
          backendReady: true,
          hostname: 'fixture',
          workspaces: ['fixture'],
          serverNow: new Date(),
          buildId
        }
      });
    const asset = assets[p];
    assert.ok(asset, 'Unexpected HTTP route ' + p);
    return route.fulfill({
      contentType: asset[1],
      body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
    });
  });
  await page.routeWebSocket('**/api/live', (socket) => {
    sockets++;
    const channel = new SecureChannel('server');
    send = async (frame) => socket.send(Buffer.from(await channel.seal(frame)));
    socket.onMessage(async (raw) => {
      if (!channel.ready) {
        socket.send(Buffer.from(await channel.handshake(raw)));
        return;
      }
      const frame = await channel.open(raw);
      if (typeof frame.path === 'string' && frame.path.endsWith('/composer-attempts') && !frame.body) return send({id:frame.id,result:{intents:[]}});
      if (frame.subscribe !== undefined) {
        if (frame.subscribe === 'a') await push();
        return send({ id: frame.id, result: { threadId: frame.subscribe } });
      }
      const url = new URL(frame.path, origin),
        p = url.pathname;
      let result = { data: [] };
      if (frame.body) writes.push({ path: p, body: frame.body });
      if (p === '/api/threads') result = { data: threads, nextCursor: null };
      else if (p === '/api/threads/a') result = detail();
      else if (p === '/api/threads/a/review') {
        if(frame.body){
          latestNativeTurn={id:'continued_'+frame.body.turnId,status:'inProgress'};
          result={status:'continued',threadId:'a',turnId:frame.body.turnId};
        }else result={review:fixtureReview};
      }
      else if (p === '/api/threads/a/draft') {
        if (frame.body) {
          draft = {
            text: frame.body.text,
            attachments: frame.body.attachments,
            revision: 'saved_' + revision,
            nativeSync: 'unavailable'
          };
        }
        result = {
          draft,
          nativeDraft: { text: nativeText, revision: nativeText },
          nativeWritable: false
        };
      } else if (p === '/api/threads/a/history') {
        const cursor = url.searchParams.get('cursor');
        historyReads.push(cursor);
        if (cursor === 'page_one') {
          await emit('item/agentMessage/delta', {
            threadId: 'a',
            itemId: 'latest',
            delta: ' during history'
          });
          await push();
          result = {
            items: Array.from({ length: 3 }, (_, n) =>
              message('long_' + n, 'agentMessage', ('Long output ' + n + '\n').repeat(60))
            ),
            nextCursor: 'page_two'
          };
        } else if (cursor === 'page_two')
          result = {
            items: [
              message('steer_prompt', 'userMessage', 'Synthetic steer prompt'),
              message('older_reply', 'agentMessage', 'Older reply'),
              message('queue_prompt', 'userMessage', 'Synthetic queue prompt')
            ],
            nextCursor: 'page_three'
          };
        else
          result = {
            items: [
              message('oldest_reply', 'agentMessage', 'Oldest reply'),
              message('ordinary_prompt', 'userMessage', 'Synthetic ordinary prompt')
            ],
            nextCursor: null
          };
        result = { ...result, revision: ++revision, streamId: 'fixture', historyView: 'full' };
      } else if (p.endsWith('/transcript')) {
        const child = p.split('/')[3];
        result = {
          thread: { id: child, name: 'Title ' + child },
          items: [message('shared_id', 'agentMessage', 'Visible ' + child)],
          nextCursor: null,
          revision: ++revision,
          streamId: 'fixture'
        };
        childGuard.snapshot(child, result.items);
      } else if (p === '/api/supervisors') {
        assert.equal(frame.body,undefined,'The browser must never start a supervisor team');
        result = { data: team ? [team] : [] };
      }
      await send({ id: frame.id, result });
    });
  });
  await page.goto(origin + '/');
  await page.locator('#threads button').nth(3).waitFor();
  assert.equal(
    await page
      .locator('#threads small')
      .filter({ hasText: /^● Running ·/ })
      .count(),
    4
  );
  const original = await page
    .locator('#threads button')
    .evaluateAll((nodes) => nodes.map((node) => node.dataset.id));
  const originalThreads=threads;
  threads=[
    {...threads[0],goalStatus:'active'},
    {...threads[1],reviewRequired:true},
    {...threads[2],approvals:[{method:'item/tool/requestUserInput',status:'pending'}]},
    {...threads[3],status:{type:'notLoaded'},statusKnown:false},
    {id:'e',name:'Synthetic chat e',cwd:'fixture',status:{type:'active'}}
  ];
  await emit('bridge/threadsChanged',{});
  await page.locator('#threads button').nth(4).waitFor();
  assert.deepEqual((await page.locator('#threads small').allTextContents()).map(text=>text.split(' · ')[0]).sort(),['● Goal running','● Question','● Review','● Running','● Stopped'].sort());
  threads=originalThreads;await emit('bridge/threadsChanged',{});
  await page.waitForFunction(()=>document.querySelectorAll('#threads button').length===4);
  await emit('bridge/disconnected', {});
  await page.locator('#threads small').filter({ hasText: 'Running' }).nth(3).waitFor();
  await page.waitForFunction(()=>document.querySelector('#threads button')?.title.startsWith('Last observed'));
  assert.match(await page.locator('#threads button').first().getAttribute('title'),/Last observed/);
  assert.equal(
    await page
      .locator('#threads small')
      .filter({ hasText: /^● Running ·/ })
      .count(),
    4
  );
  threads = threads.map((row) =>
    row.id === 'b' ? { ...row, statusKnown: false, statusObserved: true, statusStale: true } : row
  );
  await emit('bridge/threadsChanged', { statusUnavailableFor: 'b' });
  await page.locator('#threads small').filter({ hasText: 'Running' }).nth(3).waitFor();
  assert.equal(
    await page
      .locator('#threads small')
      .filter({ hasText: /^● Running ·/ })
      .count(),
    4
  );
  threads = threads.map((row) => ({
    ...row,
    statusKnown: true,
    statusObserved: false,
    statusStale: false
  }));
  await emit('bridge/threadsChanged', {});
  await page
    .locator('#threads small')
    .filter({ hasText: /^● Running ·/ })
    .nth(3)
    .waitFor();
  threads = threads.slice().reverse();
  await emit('bridge/threadsChanged', {});
  await page.waitForTimeout(300);
  assert.deepEqual(
    await page
      .locator('#threads button')
      .evaluateAll((nodes) => nodes.map((node) => node.dataset.id)),
    original
  );
  await page.locator('#threads button[data-id="a"]').click();
  await page.waitForFunction(
    () => document.getElementById('message').value === 'Synthetic native draft'
  );
  await page.locator('#message-items .child-chat summary').first().waitFor();
  assert.equal(await page.locator('#message-items .child-chat details[open]').count(),0);
  for(const summary of await page.locator('#message-items .child-chat summary').all())await summary.click();
  await page.locator('[data-child-item="shared_id"]').first().waitFor();
  assert.equal(await page.getByText('Visible native_one', { exact: true }).count(), 1);
  assert.equal(await page.getByText('Visible native_two', { exact: true }).count(), 1);
  const beforePrivate = visibleEvents.length;
  await childEvent('bridge/agentOutput', 'native_one', 'native_agents', 'item/started', {
    turnId: 'running',
    item: { id: 'hidden', type: 'agentMessage', phase: 'analysis', text: 'PRIVATE_REASONING' }
  });
  await childEvent('bridge/agentOutput', 'native_one', 'native_agents', 'item/agentMessage/delta', {
    turnId: 'running',
    itemId: 'hidden',
    delta: 'PRIVATE_REASONING'
  });
  await childEvent('bridge/agentOutput', 'native_one', 'native_agents', 'item/agentMessage/delta', {
    turnId: 'running',
    itemId: 'unknown',
    delta: 'PRIVATE_UNKNOWN'
  });
  await childEvent('bridge/agentOutput', 'native_one', 'native_agents', 'item/completed', {
    turnId: 'running',
    item: { id: 'hidden', type: 'agentMessage', text: 'PRIVATE_REASONING' }
  });
  await childEvent(
    'bridge/agentOutput',
    'native_one',
    'native_agents',
    'item/tool/requestUserInput',
    { private: 'PRIVATE_CALLBACK' }
  );
  assert.equal(visibleEvents.length, beforePrivate);
  await childEvent('bridge/agentOutput', 'native_one', 'native_agents', 'item/agentMessage/delta', {
    itemId: 'shared_id',
    delta: ' streamed'
  });
  await page.getByText('Visible native_one streamed', { exact: true }).waitFor();
  assert.equal(await page.getByText('Visible native_two', { exact: true }).count(), 1);
  await page.locator('#message').fill('Keep synthetic phone edit');
  nativeText = 'Newer synthetic native draft';
  await push();
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#message').inputValue(), 'Keep synthetic phone edit');
  await page.locator('#older').click();
  await page.locator('[data-item="steer_prompt"]').waitFor();
  assert.deepEqual(historyReads, ['page_one', 'page_two']);
  assert.equal(await page.locator('[data-item="queue_prompt"]').count(), 0);
  const top = await page.locator('[data-item="steer_prompt"]').boundingBox(),
    panel = await page.locator('#messages').boundingBox();
  assert.ok(Math.abs(top.y - panel.y) < 30, 'Scroll reaches the newly loaded prompt');
  await page.locator('#older').click();
  await page.locator('[data-item="queue_prompt"]').waitFor();
  assert.deepEqual(historyReads, ['page_one', 'page_two']);
  await page.locator('#older').click();
  await page.locator('[data-item="ordinary_prompt"]').waitFor();
  assert.equal(await page.locator('#older').isHidden(), true);
  assert.equal(await page.locator('[data-item="latest"]').count(), 1);
  await page.locator('#back').click();
  await page.waitForFunction(() => !document.getElementById('app').classList.contains('chat-open'));
  assert.equal(draft.text, 'Keep synthetic phone edit');
  await page.locator('#threads button[data-id="a"]').click();
  await page.waitForFunction(
    () => document.getElementById('message').value === 'Keep synthetic phone edit'
  );
  assert.equal(await page.locator('#message-items .child-chat details[open]').count(),0);
  for(const summary of await page.locator('#message-items .child-chat summary').all())await summary.click();
  await page.locator('#message').fill('with 3 agents');
  await push();
  assert.equal(writes.filter((row) => row.path === '/api/supervisors').length, 0);
  assert.equal(await page.locator('#supervisor-panel').isHidden(),true);
  assert.equal(await page.locator('#supervisor-dialog').count(),0);
  assert.equal(await page.getByRole('button',{name:/Configure Bridge supervisor|Start Bridge supervisor/}).count(),0);
  // Model the server event produced after explicit prompt/CLI activation.
  team={parentThreadId:'a',closed:false,workers:[0,1].map(n=>({title:'Synthetic worker '+(n+1),slot:n+1,threadId:'bridge_'+n,turnId:'turn_'+n,activeTurnId:'turn_'+n,statusKnown:true,state:'running'}))};
  await emit('bridge/supervisorChanged',{threadId:'a',group:team});
  assert.equal(await page.locator('#supervisor-panel').evaluate(node=>node.open),false);
  await page.locator('#supervisor-panel > summary').click();
  for(const summary of await page.locator('#supervisor-panel .child-chat summary').all())await summary.click();
  await page.getByText('Visible bridge_0', { exact: true }).waitFor();
  await childEvent('bridge/supervisorActivity', 'bridge_0', '', 'item/agentMessage/delta', {
    itemId: 'shared_id',
    delta: ' collected'
  });
  await page.getByText('Visible bridge_0 collected', { exact: true }).waitFor();
  assert.equal(await page.locator('#supervisor-panel button:visible, #supervisor-panel textarea, #supervisor-panel input, #supervisor-panel select').count(),0);
  await page.locator('#supervisor-panel > summary').click();
  team.workers[0].statusKnown=false;
  await emit('bridge/supervisorChanged',{threadId:'a',group:team});
  assert.equal(await page.locator('#supervisor-panel').evaluate(node=>node.open),false,'Live updates preserve a deliberately minimized team');
  await page.locator('#supervisor-panel > summary').click();
  await page.getByText('Synthetic worker 1 · Running', {exact:true}).waitFor();
  team.workers[0].statusObserved=true;
  await emit('bridge/supervisorChanged',{threadId:'a',group:team});
  await page.getByText('Synthetic worker 1 · Running', {exact:true}).waitFor();
  team.workers[0].statusObserved=false;
  team.workers[0].statusKnown=true;
  team.workers[0].state='queued';
  await emit('bridge/supervisorChanged',{threadId:'a',group:team});
  await page.getByText('Follow-up queued',{exact:true}).waitFor();
  await page.getByText('Synthetic worker 1 · Running', {exact:true}).waitFor();
  team.workers[0].state='idle';
  team.workers[0].activeTurnId=null;
  await emit('bridge/supervisorChanged',{threadId:'a',group:team});
  await page.getByText('Synthetic worker 1 · Stopped', {exact:true}).waitFor();
  assert.equal(await page.locator('#supervisor-panel button:visible, #supervisor-panel textarea, #supervisor-panel input, #supervisor-panel select').count(),0);
  assert.equal(writes.filter(row=>row.path.startsWith('/api/supervisors')).length,0);
  head = [...head, { item: { ...collab.item, id: 'native_wait', tool: 'wait' } }];
  await push();
  await page.locator('.native-agent-reference').first().waitFor();
  assert.equal(await page.locator('#message-items .child-chat').count(), 2);
  await childEvent('bridge/agentOutput', 'native_one', 'native_wait', 'item/agentMessage/delta', {
    itemId: 'shared_id',
    delta: ' once'
  });
  await page.getByText('Visible native_one once', { exact: true }).waitFor();
  assert.equal(await page.getByText('Visible native_two', { exact: true }).count(), 1);
  // Check both desktop and the synthetic phone viewport without a device claim.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByText('Visible native_one once', { exact: true }).waitFor();
  assert.doesNotMatch(JSON.stringify(visibleEvents), /PRIVATE/);
  assert.doesNotMatch(await page.locator('#chat').textContent(), /PRIVATE/);
  assert.deepEqual(errors, []);
  const safetyTurn=(id,continuable=true)=>({id,status:'failed',error:{codexErrorInfo:'misalignmentPolicyViolation',misalignment:{detailedExplanation:'Synthetic findings',...(continuable?{steer:{message:'Native continuation context'}}:{})}}});
  await page.locator('#message').fill('Keep this draft during review');
  for(const terminal of [{id:'terminal_raw',status:'failed',error:{codexErrorInfo:'misalignmentPolicyViolation'}},safetyTurn('terminal_findings',false)]){
    await emit('turn/completed',{threadId:'a',turn:terminal});
    await push();
    await page.getByText('Stopped',{exact:true}).waitFor();
    assert.equal(await page.locator('#native-review').isVisible(),false);
    assert.equal(await page.locator('#native-review-dialog').isVisible(),false);
    assert.equal(await page.locator('#queue').isEnabled(),true);
    assert.equal(await page.locator('#message').inputValue(),'Keep this draft during review');
  }

  let unavailableIndex=0;
  for(const capabilities of [null,{canContinue:false,canSendToChat:false},{canContinue:true,canSendToChat:false}]){
    const turnId='unavailable_review_'+unavailableIndex++;
    fixtureReview=capabilities?{threadId:'a',turnId,revision:'a'.repeat(64),explanation:'Synthetic findings',...capabilities}:null;
    await emit('turn/completed',{threadId:'a',turn:safetyTurn(turnId)});
    await push();
    await page.locator('#native-review-dialog').waitFor({state:'visible'});
    assert.equal(await page.locator('#native-review').isVisible(),true);
    assert.equal(await page.locator('#queue').isDisabled(),true);
    assert.equal(await page.locator('#continue-native-review').isDisabled(),true);
    assert.equal(await page.locator('#send-review-to-chat').isDisabled(),true);
    assert.equal(await page.locator('#message').inputValue(),'Keep this draft during review');
    fixtureReview={threadId:'a',turnId,revision:'a'.repeat(64),explanation:'Synthetic findings',canContinue:true,canSendToChat:true};
    await page.locator('#refresh-native-review').click();
    await page.locator('#native-review-ack').check();
    assert.equal(await page.locator('#continue-native-review').isEnabled(),true);
    assert.equal(await page.locator('#send-review-to-chat').isEnabled(),true);
    await page.locator('#close-native-review').click();
    assert.equal(writes.filter(row=>row.path.endsWith('/review')).length,0,'Restoring a capability never accepts the review');
  }
  fixtureReview={threadId:'a',turnId:'partial_saved_review',revision:'a'.repeat(64),explanation:'Native findings for partial saved history',canContinue:true,canSendToChat:true};
  await emit('turn/completed',{threadId:'a',turn:{id:'partial_saved_review',status:'failed',error:{codexErrorInfo:'misalignmentPolicyViolation'}}});
  await push();
  await page.locator('#native-review-dialog').waitFor({state:'visible'});
  await page.locator('#native-review-findings').getByText(fixtureReview.explanation,{exact:true}).waitFor();
  assert.equal(await page.locator('#native-review').isVisible(),true);
  await page.locator('#close-native-review').click();
  fixtureReview = {threadId:'a',turnId:'safety_pause',revision:'a'.repeat(64),explanation:'Synthetic findings <script>throw new Error("must stay text")</script>',canContinue:true,canSendToChat:true};
  await emit('turn/completed', {threadId:'a',turn:{id:'safety_pause',status:'failed',error:{codexErrorInfo:'misalignmentPolicyViolation',misalignment:{detailedExplanation:'Synthetic findings <script>throw new Error("must stay text")</script>',steer:{message:'Native continuation context'}}}}});
  await page.locator('#native-review-dialog').waitFor({state:'visible'});
  await page.locator('#native-review-findings').getByText(fixtureReview.explanation,{exact:true}).waitFor();
  assert.equal(await page.locator('#native-review-findings').textContent(), 'Synthetic findings <script>throw new Error("must stay text")</script>');
  assert.equal(await page.locator('#native-review-findings script').count(), 0);
  assert.equal(await page.locator('#native-review').isVisible(),true);
  assert.equal(await page.locator('#queue').isDisabled(),true);
  assert.equal(await page.locator('#message').inputValue(),'Keep this draft during review');
  assert.equal(await page.locator('#continue-native-review').isDisabled(), true);
  await page.locator('#native-review-ack').check();
  assert.equal(await page.locator('#continue-native-review').isEnabled(), true);
  assert.equal(writes.filter(row=>row.path.endsWith('/review')).length, 0);
  await emit('turn/started', {threadId:'a',turn:{id:'reviewed_native_turn',status:'inProgress'}});
  await page.locator('#native-review-dialog').waitFor({state:'hidden'});
  await page.locator('#native-review').waitFor({state:'hidden'});
  assert.equal(await page.locator('#queue').isEnabled(), true);
  await emit('turn/completed', {threadId:'a',turn:safetyTurn('safety_pause')});
  if(!await page.locator('#native-review-dialog').isVisible())await page.locator('#review-findings').click();
  await page.locator('#native-review-findings').getByText(fixtureReview.explanation,{exact:true}).waitFor();
  assert.equal(await page.locator('#native-review-ack').isChecked(), false);
  await page.locator('#native-review-ack').check();
  await page.locator('#continue-native-review').click();
  await page.locator('#native-review-dialog').waitFor({state:'hidden'});
  const decisions=writes.filter(row=>row.path.endsWith('/review'));
  assert.equal(decisions.length,1);
  assert.equal(decisions[0].body.acknowledged,true);
  assert.equal(decisions[0].body.revision,fixtureReview.revision);
  assert.equal(decisions[0].body.turnId,'safety_pause');
  assert.equal(decisions[0].body.action,'continue');
  fixtureReview={...fixtureReview,turnId:'second_safety_pause'};
  await emit('turn/completed',{threadId:'a',turn:safetyTurn('second_safety_pause')});
  await page.locator('#native-review-findings').getByText(fixtureReview.explanation,{exact:true}).waitFor();
  assert.equal(await page.locator('#send-review-to-chat').isDisabled(),true);
  await page.locator('#native-review-ack').check();
  await page.locator('#send-review-to-chat').click();
  await page.locator('#native-review-dialog').waitFor({state:'hidden'});
  const verification=writes.filter(row=>row.path.endsWith('/review'));
  assert.equal(verification.length,2);
  assert.equal(verification[1].body.action,'send-to-chat');
  assert.equal(verification[1].body.turnId,'second_safety_pause');
  fixtureReview={...fixtureReview,turnId:'third_safety_pause'};
  await emit('turn/completed',{threadId:'a',turn:safetyTurn('third_safety_pause')});
  await page.locator('#native-review-dialog').waitFor({state:'visible'});
  await emit('turn/completed',{threadId:'a',turn:safetyTurn('third_safety_pause',false)});
  await page.locator('#native-review-dialog').waitFor({state:'hidden'});
  assert.equal(await page.locator('#native-review').isVisible(),false);
  assert.equal(await page.locator('#queue').isEnabled(),true);
  assert.equal(writes.filter(row=>row.path.endsWith('/review')).length,2,'A terminal transition never accepts or resends a review');

  assert.equal(sockets, 1);
  assert.equal(
    writes.some((row) => /send|turn|resume/.test(row.path)),
    false
  );
  console.log(
    'PASS Four running indicators and stable list slots, complete steer/queue/ordinary history with automatic scroll, one-time native draft import and departure persistence.'
  );
  console.log(
    'PASS Distinct native agent titles/output and prompt-created Bridge supervisor teams with no GUI launch controls and two real worker fixtures; both stream through one encrypted socket at phone and desktop viewports.'
  );
} finally {
  await browser.close();
}
