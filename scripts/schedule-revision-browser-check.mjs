import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'schedule-revision-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = process.env.BRIDGE_RUNTIME_DIR = temporary;
const origin = 'http://127.0.0.1:38919';
const threads = ['first'].map((id) => ({ id, name: 'Synthetic ' + id, cwd: 'fixture' }));
const prompt = 'Synthetic scheduled message';
const failures = [];
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  for (const scenario of ['update', 'cancel', 'conflict']) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
      timezoneId: 'UTC'
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors = [],
        writes = [];
      const dueAt = new Date(Date.now() + 3600000).toISOString();
      const original = {
        id: 'fixture-job',
        threadId: 'first',
        threadTitle: 'Synthetic first',
        revision: 'ab'.repeat(32),
        status: 'scheduled',
        text: prompt,
        mode: 'queue',
        dueAt,
        dueLocal: dueAt.slice(0, 16),
        timeZone: 'UTC'
      };
      let visible = original;
      const operation = scenario === 'cancel' ? 'cancel' : 'update';
      const conflict = 'The scheduled message changed. Reopen it and try again.';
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
        if (url.pathname === '/api/schedules') return route.fulfill({ json: { data: [visible] } });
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
          if (route.startsWith('/api/schedules/') && body) {
            writes.push({ route, body });
            if (scenario === 'conflict') {
              visible = {
                ...original,
                revision: 'cd'.repeat(32),
                text: 'Another device edited this'
              };
              return send({ id, status: 409, code: 'schedule_revision_conflict', error: conflict });
            }
            // Drop the reply. A lagging list still shows the original card on reconnect.
            if (writes.length === 1) return socket.close();
            visible = {
              ...original,
              ...writes[0].body,
              revision: 'cd'.repeat(32),
              status: operation === 'cancel' ? 'cancelled' : 'scheduled'
            };
            return reply({ scheduleId: original.id, status: visible.status });
          }
          if (route.startsWith('/api/schedules')) return reply({ data: [visible] });
          if (route.endsWith('/draft')) return reply({ draft: null });
          if (route.endsWith('/composer-attempts')) return reply({ intents: [] });
          if (/^\/api\/threads\/first$/.test(route)) return reply(detail(route.split('/').at(-1)));
          return reply({ data: route.startsWith('/api/threads?') ? threads : [] });
        });
      });
      await page.goto(origin + '/?chat=first');
      await page.locator('#chat-title').filter({ hasText: 'Synthetic first' }).waitFor();
      const card = page.locator('#scheduled-messages [data-schedule-id="fixture-job"]');
      await card.waitFor({ state: 'attached' });
      await page.locator('#scheduled-panel summary').click();
      const cancel = card.getByRole('button', { name: 'Cancel', exact: true });
      const save = page.locator('#save-schedule');
      const message = page.locator('#schedule-message');
      const time = page.locator('#schedule-time');
      const mode = page.locator('#schedule-mode');
      const edited = 'Keep my local edit';
      const changedTime = new Date(Date.now() + 7200000).toISOString().slice(0, 16);
      if (operation === 'update') {
        await card.getByRole('button', { name: 'Edit' }).click();
        assert.equal(await message.inputValue(), prompt);
        await message.fill(edited);
        await time.fill(changedTime);
        await mode.selectOption('steer');
      }
      const submit = operation === 'cancel' ? cancel : save;
      await submit.click();
      if (scenario === 'conflict') {
        await page.locator('#schedule-error').filter({ hasText: conflict }).waitFor();
        assert.ok(await page.locator('#schedule-dialog').isVisible());
        assert.equal(await message.inputValue(), edited);
        assert.equal(await time.inputValue(), changedTime);
        assert.equal(await mode.inputValue(), 'steer');
        assert.equal(writes.length, 1);
      } else {
        await page.locator('#chat-title').filter({ hasText: 'Reconnected first' }).waitFor();
        assert.equal(writes.length, 1, 'Reconnect must not replay a mutation');
        await submit.click();
        if (operation === 'cancel') await card.waitFor({ state: 'detached' });
        else {
          await page.locator('#schedule-dialog').waitFor({ state: 'hidden' });
          await card.filter({ hasText: edited }).waitFor();
        }
        assert.equal(writes.length, 2);
        assert.deepEqual(writes[1], writes[0], 'Explicit retry changed the original request');
      }
      assert.equal(writes[0].route, '/api/schedules/' + original.id + '/' + operation);
      assert.ok(writes[0].body.requestId);
      assert.equal(
        writes[0].body.expectedRevision,
        original.revision,
        'Must send the displayed schedule revision'
      );
      assert.deepEqual(errors, []);
      console.log('PASS schedule revision ' + scenario);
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
  assert.ok(path.basename(resolved).startsWith('schedule-revision-browser-'));
  await fs.rm(resolved, { recursive: true });
}
