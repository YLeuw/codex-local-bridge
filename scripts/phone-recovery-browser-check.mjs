import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

// Asset publication must never read or maintain the live installation's cache.
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'phone-recovery-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const origin = 'http://127.0.0.1:38919';
  for (const scenario of ['restore-pair','restore','restore-error','incompatible','upgrade','disabled','transient']) {
    const disabled = scenario === 'disabled';
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 3,
      isMobile: true, hasTouch: true, serviceWorkers: 'block'
    });
    try {
      const page = await context.newPage(), requests = [], frames = [], errors = [];
      let statuses = 0, sockets = 0, activeSocket;
      page.on('pageerror', error => errors.push(error.message));
      await page.clock.install();
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, origin, 'No external traffic is permitted');
        if (url.pathname.startsWith('/api/')) {
          requests.push({ path: url.pathname, method: route.request().method() });
          if (scenario==='restore-pair') {
            assert.equal(url.pathname,'/api/login');
            assert.equal(route.request().method(),'POST');
            return route.fulfill({status:503,json:{code:'restore_review_required',error:'Review required'}});
          }
          assert.equal(url.pathname, '/api/status', 'Only status may use HTTP in this fixture');
          assert.equal(route.request().method(), 'GET', 'No mutations permitted');
          statuses++;
          if (scenario === 'restore') return route.fulfill({ json: {
            backendReady:false, restoreReviewRequired:true, workspaces:[], buildId
          } });
          if (scenario === 'restore-error') return route.fulfill({ status:503, json:{
            code:'restore_review_required', error:'Review required'
          } });
          if (scenario === 'upgrade') return route.fulfill({status:426,body:'Upgrade required'});
          if (scenario === 'incompatible' || statuses === 6)
            return route.fulfill({json:{liveProtocol:'future-version',workspaces:[],buildId}});
          if (disabled || statuses === 1 || statuses === 3 || statuses === 4) return route.fulfill({ status: 503, json: {
            code: disabled ? 'phone_access_disabled' : 'backend_reconnecting',
            error: disabled ? 'Phone access is disabled.' : 'Synthetic temporary outage'
          } });
          return route.fulfill({ json: {
            backendReady: true, hostname: 'synthetic-PC', workspaces: ['fixture'],
            serverNow: new Date().toISOString(), buildId,
            deviceAttribution: { required: false }
          } });
        }
        const asset = assets[url.pathname];
        assert.ok(asset, `Unexpected asset ${url.pathname}`);
        return route.fulfill({ contentType: asset[1],
          body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId) });
      });
      await page.routeWebSocket('**/api/live', socket => {
        activeSocket = socket;
        sockets++;
        const channel = new SecureChannel('server');
        let receiving = Promise.resolve();
        socket.onMessage(raw => {
          receiving = receiving.then(async () => {
            if (!channel.ready) { socket.send(Buffer.from(await channel.handshake(raw))); return; }
            const frame = await channel.open(raw);
            frames.push(frame);
            assert.equal(frame.body, undefined, 'No synthetic or real mutation permitted');
            let result = { data: [], nextCursor: null };
            if (frame.subscribe !== undefined) result = { threadId: frame.subscribe };
            else {
              const pathname = new URL(frame.path, origin).pathname;
              assert.ok(['/api/threads', '/api/schedules', '/api/attention'].includes(pathname),
                `Unexpected encrypted read ${pathname}`);
              if (pathname === '/api/threads') result = { data: [{
                id: 'synthetic-chat', name: sockets === 1 ? 'Synthetic recovered conversation' : 'Recovered after network change',
                cwd: 'fixture', status: { type: 'idle' }
              }], nextCursor: null };
            }
            socket.send(Buffer.from(await channel.seal({ id: frame.id, result })));
          }).catch(error => errors.push(error.message));
        });
      });
      await page.goto(scenario==='restore-pair' ? origin+'/#token=synthetic-fixture' : origin);
      if (scenario.startsWith('restore')) {
        await page.getByRole('heading', { name:'Review restored messages on your PC' }).waitFor({ timeout:3000 });
        assert.equal(await page.locator('#app').isVisible(), false);
        assert.equal(await page.locator('#login').isVisible(), false);
        assert.equal(await page.getByRole('button', { name:'Reload' }).isVisible(), true);
        await page.evaluate(()=>window.dispatchEvent(new Event('online')));
        await page.clock.fastForward(60000);
        assert.equal(requests.length,1);
        assert.equal(new URL(page.url()).hash,'');
        assert.equal(sockets,0);
        console.log('PASS '+scenario+' explains the PC review and stops recovery traffic');
      } else if (scenario === 'incompatible' || scenario === 'upgrade') {
        await page.locator('#phone-incompatible').waitFor({state:'visible', timeout:3000});
        assert.equal(await page.locator('#login').isVisible(), false);
        assert.equal(await page.locator('#phone-disabled').isVisible(), false);
        assert.equal(await page.locator('#protocol-reload').isVisible(), true);
        assert.equal(await page.locator('#protocol-draft').isVisible(), false);
        await page.evaluate(()=>window.dispatchEvent(new Event('online')));
        await page.clock.fastForward(60000);
        assert.equal(statuses,1);
        assert.equal(sockets,0);
        console.log('PASS Explicit '+scenario+' stops automatic recovery and offers a reload');
      } else if (disabled) {
        await page.locator('#phone-disabled').waitFor({ state: 'visible' });
        assert.match(await page.locator('#phone-disabled').innerText(), /On your PC/);
        assert.match(await page.locator('#phone-disabled').innerText(), /Pair again with new access/);
        await page.clock.fastForward(60000);
        await page.evaluate(() => {
          window.dispatchEvent(new Event('online'));
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.clock.fastForward(60000);
        assert.deepEqual(requests, [{ path: '/api/status', method: 'GET' }]);
        assert.equal(sockets, 0);
        assert.equal(await page.locator('#app').isVisible(), false);
        assert.equal(await page.locator('#reconnecting').isVisible(), false);
        const screenshot = process.argv.indexOf('--screenshot');
        if (screenshot !== -1) await page.screenshot({ path: process.argv[screenshot + 1] });
        console.log('PASS Permanent disable displays PC re-pair guidance; one status GET, zero sockets, no recovery traffic');
      } else {
        await page.locator('#reconnecting').waitFor({ state: 'visible' });
        await page.clock.fastForward(1500);
        await page.locator('#app').waitFor({ state: 'visible' });
        await page.getByText('Synthetic recovered conversation', { exact: true }).waitFor({ state: 'visible' });
        assert.equal(statuses, 2);
        assert.equal(sockets, 1);
        assert.ok(frames.some(frame => frame.path?.startsWith('/api/threads')));
        assert.equal(await page.locator('#phone-disabled').isVisible(), false);
        console.log('PASS Transient 503 recovers to normal app and synthetic chat through one encrypted WebSocket');
        await activeSocket.close();
        await page.getByText('Recovered after network change', {exact:true}).waitFor({timeout:15000});
        assert.equal(statuses, 5, 'Two temporary gateway errors after socket loss must not end recovery');
        assert.equal(sockets, 2, 'Only one new socket is opened');
        assert.equal(await page.locator('#login').isVisible(), false);
        console.log('PASS Warm WebKit reconnect survives repeated 503s, opens one replacement socket and renders a fresh chat list');
        await page.locator('#message').evaluate(node=>{node.value='Unsent synthetic draft';});
        await activeSocket.close();
        await page.locator('#phone-incompatible').waitFor({state:'visible',timeout:4500});
        assert.equal(await page.locator('#protocol-draft').inputValue(),'Unsent synthetic draft');
        assert.equal(await page.locator('#message').inputValue(),'Unsent synthetic draft');
        await page.clock.fastForward(60000);
        assert.equal(statuses,6);
        assert.equal(sockets,2);
        console.log('PASS Protocol change preserves the draft and leaves a copyable recovery field');
      }
      assert.deepEqual(errors, [], 'Production page must load without browser or encrypted-fixture errors');
    } finally { await context.close(); }
  }
} finally {
  await browser?.close();
  const actual = await fs.realpath(temporary), parent = await fs.realpath(os.tmpdir());
  if (path.dirname(actual) !== parent || !path.basename(actual).startsWith('phone-recovery-browser-'))
    throw new Error('Unexpected temporary cleanup target');
  await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
