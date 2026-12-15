import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-receipt-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = process.env.BRIDGE_RUNTIME_DIR = temporary;
const origin = 'http://127.0.0.1:38919';
const threads = ['first', 'second'].map((id) => ({ id, name: 'Synthetic ' + id, cwd: 'fixture' }));
const prompt = 'Synthetic scheduled message';
const failures = [];
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  for (const scenario of ['success', 'lost-ack', 'navigate-retry', 'late-success', 'late-error']) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
      timezoneId: 'UTC'
    });
    try {
      const page = await context.newPage();
      const errors = [],
        creates = [],
        jobs = new Map(),
        drafts = new Map();
      const held = Promise.withResolvers();
      let revision = 0,
        connections = 0;
      const detail = (id, name) => ({
        thread: { ...threads.find((t) => t.id === id), ...(name ? { name } : {}) },
        controlled: true,
        activeTurn: null,
        goal: null,
        items: [],
        turns: [],
        approvals: [],
        queue: { data: [], nextCursor: null }
      });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, origin);
        assert.equal(route.request().method(), 'GET');
        if (url.pathname === '/api/status')
          return route.fulfill({
            json: {
              backendReady: true,
              hostname: 'fixture',
              workspaces: ['fixture'],
              serverNow: new Date(),
              buildId
            }
          });
        if (url.pathname === '/api/threads') return route.fulfill({ json: { data: threads } });
        if (url.pathname === '/api/schedules')
          return route.fulfill({ json: { data: [...jobs.values()] } });
        const asset = assets[url.pathname];
        assert.ok(asset, 'Unexpected HTTP route ' + url.pathname);
        return route.fulfill({
          contentType: asset[1],
          body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
        });
      });
      await page.routeWebSocket('**/api/live', (socket) => {
        const channel = new SecureChannel('server');
        const connection = ++connections;
        const send = async (frame) => socket.send(Buffer.from(await channel.seal(frame)));
        const push = (threadId, name) =>
          send({
            event: {
              method: 'bridge/threadSnapshot',
              streamId: 'fixture',
              revision: ++revision,
              params: { threadId, detail: detail(threadId, name) }
            }
          });
        socket.onMessage(async (raw) => {
          if (!channel.ready) return socket.send(Buffer.from(await channel.handshake(raw)));
          const { id, path: route, body, subscribe } = await channel.open(raw);
          const reply = (result) => send({ id, result });
          if (subscribe !== undefined) {
            if (subscribe)
              await push(subscribe, connection > 1 ? 'Reconnected ' + subscribe : null);
            return reply({ threadId: subscribe });
          }
          if (route === '/api/schedules' && body) {
            creates.push(body);
            assert.ok(body.requestId);
            // Model the create journal. The commit survives a dropped connection.
            if (!jobs.has(body.requestId))
              jobs.set(body.requestId, {
                ...body,
                id: 'job-' + creates.length,
                status: 'scheduled',
                dueAt: new Date(Date.now() + 300000).toISOString()
              });
            const job = jobs.get(body.requestId);
            if (creates.length === 1 && ['lost-ack', 'navigate-retry'].includes(scenario))
              return socket.close();
            const late = creates.length === 1 && scenario.startsWith('late-');
            if (late) await held.promise;
            if (scenario === 'late-error' && late)
              await send({
                id,
                error: 'Original chat outcome unknown',
                code: 'delivery_unknown',
                status: 503
              });
            else
              await reply({
                scheduleId: job.id,
                threadId: job.threadId,
                status: job.status,
                mode: job.mode,
                dueAt: job.dueAt
              });
            // This later snapshot crosses the same encrypted receive queue as the reply.
            if (late) await push('second', 'Reply received');
            return;
          }
          if (route.startsWith('/api/schedules')) return reply({ data: [...jobs.values()] });
          if (route.endsWith('/draft')) {
            if (body) drafts.set(route, { ...body, revision: 'saved', nativeSync: 'unavailable' });
            return reply({ draft: drafts.get(route) || null });
          }
          if (route.endsWith('/composer-attempts')) return reply({ intents: [] });
          if (/^\/api\/threads\/(first|second)$/.test(route))
            return reply(detail(route.split('/').at(-1)));
          return reply({ data: route.startsWith('/api/threads?') ? threads : [] });
        });
      });
      const open = async (text) => {
        await page.locator('#composer-more').click();
        await page.locator('#schedule').click();
        await page.locator('#schedule-message').fill(text);
      };
      const navigate = async (id) => {
        await page.locator('#back').click();
        await page.locator('#threads button[data-id="' + id + '"]').click();
        await page
          .locator('#chat-title')
          .filter({ hasText: new RegExp('^(Synthetic|Reconnected) ' + id + '$') })
          .waitFor();
      };
      const save = page.locator('#save-schedule'),
        dialog = page.locator('#schedule-dialog');
      await page.goto(origin + '/?chat=first');
      await page.locator('#chat-title').filter({ hasText: 'Synthetic first' }).waitFor();
      await open(prompt);
      await save.click();
      await page.waitForFunction(
        () =>
          document.querySelector('#save-schedule').disabled ||
          !document.querySelector('#schedule-dialog').open ||
          !document.querySelector('#schedule-error').hidden
      );
      if (scenario.startsWith('late-')) {
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
        await navigate('second');
        await open('Keep this second dialog');
        held.resolve();
        await page.locator('#chat-title').filter({ hasText: 'Reply received' }).waitFor();
        assert.equal(await dialog.isVisible(), true, 'First reply closed the second dialog');
        assert.equal(
          await page.locator('#schedule-error').isVisible(),
          false,
          'First error leaked into the second dialog'
        );
        assert.equal(
          await page.locator('#schedule-message').inputValue(),
          'Keep this second dialog'
        );
        assert.equal(await save.isEnabled(), true);
        assert.equal(creates.length, 1);
      } else {
        if (scenario !== 'success') {
          await page.locator('#schedule-error').waitFor();
          await page.locator('#chat-title').filter({ hasText: 'Reconnected first' }).waitFor();
          if (scenario === 'navigate-retry') {
            await page.locator('#cancel-schedule-dialog').click();
            await navigate('second');
            await navigate('first');
            await open(prompt);
            await page.locator('#schedule-time').fill(creates[0].dueLocal);
          }
          assert.equal(creates.length, 1, 'Reconnect and navigation must be passive');
          await save.click();
        }
        await dialog.waitFor({ state: 'hidden' });
        await page.locator('#scheduled-messages .schedule-card').first().waitFor();
        assert.equal(creates[0].threadId, 'first');
        assert.equal(creates[0].text, prompt);
        assert.equal(creates.length, scenario === 'success' ? 1 : 2);
        if (creates.length === 2)
          assert.deepEqual(
            { ...creates[1], requestId: creates[0].requestId },
            creates[0],
            'Retry inputs changed'
          );
        assert.equal(jobs.size, 1, 'Explicit retry after lost ACK created a duplicate schedule');
        if (creates.length === 2)
          assert.deepEqual(
            creates[1],
            creates[0],
            'Retry must preserve the entire original request'
          );
      }
      assert.deepEqual(errors, []);
      console.log('PASS schedule ' + scenario);
    } catch (error) {
      failures.push(scenario + ' ' + error.message);
    } finally {
      await context.close();
    }
  }
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('schedule-receipt-browser-'));
  await fs.rm(resolved, { recursive: true });
}
