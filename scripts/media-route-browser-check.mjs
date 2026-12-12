import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'media-route-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [], origin = 'http://127.0.0.1:38927';
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOuoAAAAASUVORK5CYII=', 'base64');
  const photo = '11111111-2222-4333-8444-555555555555';
  const cases = [
    { name: 'valid image and tool media plus saved draft', thread: 'thread_1-A' },
    ...['<synthetic>', 'parent/child', 'scheme:synthetic'].map(thread => ({ name: `invalid query thread ${thread}`, thread, invalidThread: true })),
    ...['<synthetic>', 'parent/child', 'scheme:synthetic'].map(item => ({ name: `invalid image item ${item}`, thread: 'thread_1-A', item })),
    { name: 'malformed saved draft attachment cannot discard a valid preview or disrupt typing', thread: 'thread_1-A', malformedDraft: true }
  ];
  for (const scenario of cases) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    try {
      const page = await context.newPage(), requests = [], reads = [], subscriptions = [], pageErrors = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      const selectedItem = scenario.item ?? 'image_1-A';
      const detail = id => ({ thread: { id, name: 'Synthetic media chat', cwd: 'fixture' }, controlled: true, activeTurn: null, turns: [], approvals: [], goal: null, queue: { data: [] }, items: [
        { item: { id: selectedItem, type: 'imageView' } },
        { item: { id: scenario.item ? 'tool-' + scenario.item : 'tool_1-A', type: 'savedToolCall', tool: 'synthetic', imageCount: 1, commandPreview: 'Synthetic tool', outputPreview: 'Synthetic output' } },
        { item: { id: 'media-barrier', type: 'agentMessage', text: 'Synthetic media snapshot rendered' } }
      ] });
      const result = target => {
        if (target === '/api/status') return { backendReady: true, hostname: 'fixture', workspaces: ['fixture'], buildId, serverNow: new Date().toISOString() };
        if (target.startsWith('/api/threads') && !target.includes('/draft') && target !== '/api/threads' && !target.startsWith('/api/threads?')) {
          const id = decodeURIComponent(target.slice('/api/threads/'.length)); reads.push(id); return detail(id);
        }
        if (target.endsWith('/draft')) return { draft: { text: '', attachments: scenario.malformedDraft ? [{ toString: null }, photo] : [photo], revision: 'synthetic-draft' } };
        return { data: target.startsWith('/api/threads') ? [{ id: 'thread_1-A', name: 'Synthetic media chat', cwd: 'fixture' }] : [] };
      };
      await page.route('**/*', async route => {
        const url = new URL(route.request().url()); requests.push(url.href);
        assert.equal(url.origin, origin, 'all requests must stay in the synthetic fixture');
        if (url.pathname.includes('/media/')) return route.fulfill({ contentType: 'image/png', body: image });
        if (url.pathname.startsWith('/api/')) return route.fulfill({ json: result(url.pathname + url.search) });
        const asset = assets[url.pathname]; assert.ok(asset, 'Unexpected asset ' + url.pathname);
        return route.fulfill({ contentType: asset[1], body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId) });
      });
      await page.routeWebSocket('**/api/live', socket => {
        const channel = new SecureChannel('server'); let receiving = Promise.resolve();
        const send = async frame => socket.send(Buffer.from(await channel.seal(frame)));
        socket.onMessage(raw => { receiving = receiving.then(async () => {
          if (!channel.ready) { socket.send(Buffer.from(await channel.handshake(raw))); return; }
          const frame = await channel.open(raw);
      if (typeof frame.path === 'string' && frame.path.endsWith('/composer-attempts') && !frame.body) return send({id:frame.id,result:{intents:[]}});
          if (frame.subscribe !== undefined) {
            subscriptions.push(frame.subscribe);
            if (frame.subscribe) await send({ event: { method: 'bridge/threadSnapshot', streamId: 'fixture', revision: 1, params: { threadId: frame.subscribe, detail: detail(frame.subscribe) } } });
            return send({ id: frame.id, result: { threadId: frame.subscribe } });
          }
          return send({ id: frame.id, result: result(frame.path) });
        }).catch(() => socket.close()); });
      });
      await page.goto(origin + '/?chat=' + encodeURIComponent(scenario.thread));
      await page.locator('#app').waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForFunction(() => document.getElementById('chat-title').textContent !== 'Opening chat…', null, { timeout: 5000 });
      if (!scenario.invalidThread) await page.getByText('Synthetic media snapshot rendered', { exact: true }).waitFor({ timeout: 5000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const mediaRequests = requests.filter(url => new URL(url).pathname.includes('/media/'));
      if (scenario.invalidThread) {
        assert.ok(!reads.includes(scenario.thread), 'invalid query must not read the selected thread');
        assert.ok(!subscriptions.includes(scenario.thread), 'invalid query must not subscribe to the selected thread');
        assert.equal(await page.locator('#message-items img').count(), 0);
        assert.deepEqual(mediaRequests, []);
      } else if (scenario.item) {
        assert.equal(await page.locator('#message-items img').count(), 0, 'invalid image IDs must not create image DOM');
        assert.ok(mediaRequests.every(url => new URL(url).pathname.includes('/media/draft-')), 'invalid tool/image IDs must not request media');
      } else {
        assert.equal(await page.locator('#message-items img').count(), 2);
        assert.equal(await page.locator('#image-drafts img').count(), 1);
        const expected = ['image_1-A', 'tool_1-A', 'draft-' + photo].map(id => `${origin}/api/threads/thread_1-A/media/${id}/0`);
        for (const url of expected) assert.ok(mediaRequests.includes(url), 'Valid media route missing: ' + url);
      }
      if (scenario.malformedDraft) {
        assert.deepEqual(pageErrors, [], 'Malformed decoded attachment must not throw in the production page');
        assert.equal(await page.locator('#image-drafts img').count(), 1, 'Valid saved photo must survive malformed sibling');
        assert.ok(mediaRequests.every(url => /\/media\/(?:image_1-A|tool_1-A|draft-11111111-2222-4333-8444-555555555555)\/0$/.test(new URL(url).pathname)), 'Malformed attachment must not create a request');
        await page.locator('#message').fill('Synthetic typing remains available');
        assert.equal(await page.locator('#message').inputValue(), 'Synthetic typing remains available');
      }
      console.log('PASS ' + scenario.name);
    } catch (error) { failures.push(scenario.name + ': ' + error.message); }
    finally { await context.close(); }
  }
  assert.deepEqual(failures, [], failures.join('\n'));
} finally {
  await browser?.close();
  const actual = await fs.realpath(temporary);
  assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(actual).startsWith('media-route-browser-'));
  await fs.rm(actual, { recursive: true, force: true });
}
