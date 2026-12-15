import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'create-receipt-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = process.env.BRIDGE_RUNTIME_DIR = temporary;
const origin = 'http://127.0.0.1:38961';
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const scenario of [
    'normal',
    'lost-ack',
    'reopen-retry',
    'changed-title',
    'uncertain',
    'late-success',
    'dismissed-retry',
    'late-partial',
    'late-error',
    'reopened',
    'edited',
    'independent-composer'
  ]) {
    const context = await browser.newContext({
      isMobile: true,
      hasTouch: true,
      viewport: { width: 390, height: 844 },
      serviceWorkers: 'block'
    });
    try {
      const page = await context.newPage();
      // Use Playwright's actionability budget for UI setup. The encrypted
      // request and reconnect observations have their own bounded deadlines.
      const errors = [],
        requests = [],
        receipts = new Map();
      const threads = [{ id: 'b', name: 'Independent B', cwd: 'fixture' }];
      let revision = 0,
        connections = 0;
      const held = Promise.withResolvers();
      const status = () => ({
        backendReady: true,
        hostname: 'fixture',
        workspaces: ['fixture', 'other'],
        serverNow: new Date(),
        buildId
      });
      const detail = (id) => ({
        thread: threads.find((t) => t.id === id),
        controlled: true,
        activeTurn: null,
        goal: null,
        items: [],
        turns: [],
        approvals: [],
        queue: { data: [], nextCursor: null }
      });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, origin);
        assert.equal(route.request().method(), 'GET', 'Unexpected HTTP mutation');
        if (url.pathname === '/api/status') return route.fulfill({ json: status() });
        if (url.pathname === '/api/threads') return route.fulfill({ json: { data: threads } });
        const asset = assets[url.pathname];
        assert.ok(asset, 'Unexpected route ' + url.pathname);
        return route.fulfill({
          contentType: asset[1],
          body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
        });
      });
      await page.routeWebSocket('**/api/live', (socket) => {
        const channel = new SecureChannel('server');
        const send = async (frame) => socket.send(Buffer.from(await channel.seal(frame)));
        const connection = ++connections;
        socket.onMessage(async (raw) => {
          if (!channel.ready) return socket.send(Buffer.from(await channel.handshake(raw)));
          const { id, path: url, body, subscribe } = await channel.open(raw);
          const reply = (result) => send({ id, result });
          if (subscribe !== undefined) {
            if (subscribe)
              await send({
                event: {
                  method: 'bridge/threadSnapshot',
                  streamId: 'fixture',
                  revision: ++revision,
                  params: { threadId: subscribe, detail: detail(subscribe) }
                }
              });
            return reply({ threadId: subscribe });
          }
          if (url === '/api/threads' && body) {
            requests.push(structuredClone(body));
            const previous = receipts.get(body.requestId);
            if (previous) assert.deepEqual(body, previous.body, 'Receipt fingerprint changed');
            const threadId = previous?.threadId || 'created' + (receipts.size + 1);
            if (!previous) {
              receipts.set(body.requestId, { body, threadId });
              threads.push({ id: threadId, name: body.title, cwd: body.workspace });
            }
            if (scenario === 'uncertain')
              return send({
                id,
                status: 503,
                code: 'delivery_unknown',
                error: 'Original outcome unknown'
              });
            if (
              requests.length === 1 &&
              ['lost-ack', 'reopen-retry', 'changed-title'].includes(scenario)
            )
              return socket.close({ code: 1011, reason: 'Receipt saved before connection loss' });
            if (
              requests.length === 1 &&
              !['normal', 'lost-ack', 'changed-title'].includes(scenario)
            ) {
              held.resolve(async () => {
                if (['late-partial', 'late-error'].includes(scenario))
                  await send({
                    id,
                    status: 503,
                    code: 'delivery_unknown',
                    error: 'Late failure',
                    ...(scenario === 'late-partial' ? { threadId } : {})
                  });
                else await reply({ threadId });
                // A later encrypted frame proves the browser consumed the held response.
                await send({ event: { method: 'bridge/connected', params: {} } });
              });
              return;
            }
            return reply({ threadId });
          }
          if (url === '/api/status')
            return reply({
              ...status(),
              hostname: 'settled',
              ...(scenario === 'dismissed-retry' && requests.length === 1
                ? { buildId: 'updated-build' }
                : {})
            });
          if (url.startsWith('/api/threads?'))
            return reply({
              data: threads.map((t) => (t.id === 'b' ? { ...t, name: 'List ' + connection } : t))
            });
          if (url.endsWith('/draft'))
            return reply({ draft: body ? { ...body, revision: 'saved' } : null });
          if (url.endsWith('/composer-attempts')) return reply({ intents: [] });
          if (/^\/api\/threads\/\w+$/.test(url)) return reply(detail(url.split('/').at(-1)));
          if (url === '/api/models')
            return reply({
              data: [
                {
                  model: 'synthetic',
                  displayName: 'Synthetic',
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: [{ reasoningEffort: 'medium' }]
                }
              ]
            });
          return reply({ data: [] });
        });
      });
      await page.goto(origin, { timeout: 30000 });
      const field = (id) => page.locator('#' + id);
      const list = page.locator('#threads button[data-id="b"]');
      await list.filter({ hasText: 'List 1' }).waitFor();
      await field('new-chat').click();
      await field('workspace').selectOption('other');
      await field('new-model-select').selectOption('synthetic');
      await field('title').fill('First');
      await field('first-message').fill('Synthetic instruction');
      await field('new-plan-mode').check();
      await field('create').click();
      if (scenario === 'normal') {
        await page.waitForURL('**/?chat=created1');
        assert.equal(await field('first-message').inputValue(), '');
        assert.equal(await field('new-plan-mode').isChecked(), false);
      } else if (['lost-ack', 'reopen-retry', 'changed-title', 'uncertain'].includes(scenario)) {
        if (scenario !== 'uncertain') {
          // Allow the 1.2 s reconnect delay and the full 8 s secure handshake.
          // Require the second connection's actual list before retrying.
          await list.filter({ hasText: 'List 2' }).waitFor({ state: 'attached', timeout: 12000 });
        }
        await page.waitForFunction(() => !document.querySelector('#create').disabled);
        assert.equal(requests.length, 1, 'No automatic replay');
        assert.equal(await field('first-message').inputValue(), 'Synthetic instruction');
        if (scenario === 'reopen-retry') {
          await field('cancel-new').click();
          await field('new-chat').click();
          assert.equal(await field('new-model-select').inputValue(), 'synthetic');
          assert.equal(await field('new-effort-select').inputValue(), 'medium');
        }
        if (scenario === 'changed-title') await field('title').fill('Second');
        await field('create').click();
        await page.waitForFunction(() => !document.querySelector('#create').disabled);
        assert.equal(requests.length, 2);
        if (scenario === 'changed-title') {
          assert.notEqual(requests[0].requestId, requests[1].requestId);
          assert.equal(receipts.size, 2);
          await page.waitForURL('**/?chat=created2');
        } else {
          assert.equal(receipts.size, 1, 'Explicit retry created a second chat');
          assert.deepEqual(requests[1], requests[0]);
          if (scenario !== 'uncertain') await page.waitForURL('**/?chat=created1');
          else assert.equal(await field('first-message').inputValue(), 'Synthetic instruction');
        }
      } else {
        const settle = await waitForCreate(held.promise);
        if (scenario !== 'edited') await field('cancel-new').click();
        if (scenario === 'dismissed-retry') {
          await settle();
          await field('host-label').filter({ hasText: 'settled' }).waitFor({ state: 'attached' });
          await field('new-chat').click();
          assert.equal(await field('first-message').inputValue(), 'Synthetic instruction');
          await field('create').click();
          await page.waitForURL('**/?chat=created1');
          assert.equal(
            receipts.size,
            1,
            'Reopening a dismissed form duplicated its confirmed result'
          );
          assert.deepEqual(requests[1], requests[0]);
          assert.deepEqual(errors, []);
          console.log('PASS ' + scenario);
          continue;
        }
        if (scenario === 'reopened') {
          await field('new-dialog').waitFor({ state: 'hidden' });
          await field('new-chat').click();
        }
        if (['reopened', 'edited'].includes(scenario)) {
          await field('first-message').fill('Newer instruction');
          await field('title').fill('Newer title');
        } else {
          await list.click();
          await field('chat-title').filter({ hasText: 'Independent B' }).waitFor();
          await field('message').fill('Independent draft');
          if (scenario === 'independent-composer')
            await field('queue').and(page.locator(':enabled')).waitFor();
        }
        await settle();
        await field('host-label').filter({ hasText: 'settled' }).waitFor({ state: 'attached' });
        await page.waitForFunction(() => !document.querySelector('#create').disabled);
        if (['reopened', 'edited'].includes(scenario)) {
          assert.equal(await field('first-message').inputValue(), 'Newer instruction');
          assert.equal(await field('title').inputValue(), 'Newer title');
          assert.ok(await field('new-dialog').isVisible());
        } else {
          assert.equal(new URL(page.url()).search, '?chat=b', 'Stale create stole navigation');
          assert.equal(await field('message').inputValue(), 'Independent draft');
          assert.doesNotMatch(
            await field('notice').textContent(),
            /Late failure|Started on your PC/
          );
        }
      }
      assert.ok(requests[0].requestId);
      assert.deepEqual(requests[0], {
        requestId: requests[0].requestId,
        workspace: 'other',
        title: 'First',
        text: 'Synthetic instruction',
        planMode: true,
        model: 'synthetic',
        effort: 'medium'
      });
      assert.deepEqual(errors, []);
      console.log('PASS ' + scenario);
    } catch (error) {
      failures.push(new Error(scenario + ': ' + error.message, { cause: error }));
      console.error('FAIL ' + scenario + ': ' + error.message);
    } finally {
      await context.close();
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Create chat receipt checks failed');
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('create-receipt-browser-'));
  await fs.rm(resolved, { recursive: true });
}

async function waitForCreate(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Expected encrypted create request')), 5000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
