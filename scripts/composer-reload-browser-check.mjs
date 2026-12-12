import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'composer-reload-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const scenario of ['prepare-order', 'queue-reload', 'steer-reload', 'complete-recovery']) {
    const contexts = [],
      mutations = [],
      prepares = [],
      acks = [],
      intents = new Map(),
      drafts = new Map(),
      errors = [];
    const origin = 'http://127.0.0.1:38927',
      threads = [
        { id: 'a', name: 'Synthetic A', cwd: 'fixture' },
        { id: 'b', name: 'Synthetic B', cwd: 'fixture' }
      ];
    let target = 'original-A-turn',
      uploadCount = 0;
    const detail = (id) => ({
      thread: threads.find((x) => x.id === id),
      controlled: true,
      activeTurn: { id: id === 'a' ? target : 'B-turn' },
      items: [],
      turns: [],
      approvals: [],
      queue: { data: [], nextCursor: null },
      goal: null
    });
    async function open(id = 'a') {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        serviceWorkers: 'block'
      });
      contexts.push(context);
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.protocol === 'blob:') return route.continue();
        assert.equal(url.origin, origin);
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
        if (/^\/api\/threads\/[ab]$/.test(url.pathname))
          return route.fulfill({ json: detail(url.pathname.at(-1)) });
        if (url.pathname === '/api/schedules') return route.fulfill({ json: { data: [] } });
        const asset = assets[url.pathname];
        assert.ok(asset, 'Unexpected fixture route ' + url.pathname);
        return route.fulfill({
          contentType: asset[1],
          body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
        });
      });
      await page.routeWebSocket('**/api/live', (socket) => {
        const channel = new SecureChannel('server');
        const send = async (frame) => socket.send(Buffer.from(await channel.seal(frame)));
        socket.onMessage(async (raw) => {
          if (!channel.ready) {
            socket.send(Buffer.from(await channel.handshake(raw)));
            return;
          }
          const f = await channel.open(raw);
          if (f.subscribe !== undefined) {
            if (f.subscribe)
              await send({
                event: {
                  method: 'bridge/threadSnapshot',
                  streamId: 'fixture',
                  revision: 1,
                  params: { threadId: f.subscribe, detail: detail(f.subscribe) }
                }
              });
            return send({ id: f.id, result: { threadId: f.subscribe } });
          }
          const match = /^\/api\/threads\/([ab])\/composer-attempts(\/ack)?$/.exec(f.path || '');
          if (match) {
            const threadId = match[1];
            if (match[2]) {
              acks.push(structuredClone(f.body));
              const entry = intents.get(f.body.intentId);
              assert.ok(
                entry && ['complete', 'rejected'].includes(entry.receipt.state),
                'Only terminal delivery may be acknowledged'
              );
              intents.delete(entry.intentId);
              return send({ id: f.id, result: { status: 'acknowledged' } });
            }
            if (f.body) {
              prepares.push(structuredClone(f.body));
              assert.ok(f.body.requestId && f.body.delivery?.requestId);
              const entry = {
                intentId: 'intent-' + f.body.delivery.requestId,
                threadId,
                body: structuredClone(f.body.delivery),
                receipt: { state: 'prepared' }
              };
              intents.set(entry.intentId, entry);
              return send({ id: f.id, result: entry });
            }
            return send({
              id: f.id,
              result: { intents: [...intents.values()].filter((x) => x.threadId === threadId) }
            });
          }
          if (/^\/api\/threads\/[ab]\/send$/.test(f.path)) {
            mutations.push({
              path: f.path,
              body: structuredClone(f.body),
              prepared: prepares.some((x) => x.delivery.requestId === f.body.requestId)
            });
            const threadId = f.path.split('/')[3],
              entry = [...intents.values()].find((x) => x.body.requestId === f.body.requestId);
            if (entry)
              entry.receipt = {
                state: scenario === 'complete-recovery' ? 'complete' : 'uncertain',
                ...(scenario === 'complete-recovery'
                  ? { result: { status: 'queued', queuedId: 'already-consumed' } }
                  : {})
              };
            if (threadId === 'b' || mutations.filter((x) => x.path === f.path).length > 1) {
              const result = {
                status: f.body.mode === 'steer' ? 'steered' : 'queued',
                queuedId: 'accepted'
              };
              if (entry) entry.receipt = { state: 'complete', result };
              return send({ id: f.id, result });
            }
            return send({
              id: f.id,
              error: 'Synthetic lost delivery acknowledgment',
              status: 503,
              code: 'delivery_unknown'
            });
          }
          if (f.path === '/api/uploads')
            return send({
              id: f.id,
              result: {
                id: '11111111-2222-4333-8444-' + String(++uploadCount).padStart(12, '0'),
                mime: 'image/png'
              }
            });
          if (/\/draft$/.test(f.path)) {
            if (f.body)
              drafts.set(f.path, {
                ...structuredClone(f.body),
                revision: 'saved',
                nativeSync: 'unavailable'
              });
            return send({ id: f.id, result: { draft: drafts.get(f.path) || null } });
          }
          const result = /^\/api\/threads\/[ab]$/.test(f.path)
            ? detail(f.path.at(-1))
            : { data: f.path.startsWith('/api/threads?') ? threads : [] };
          return send({ id: f.id, result });
        });
      });
      await page.goto(origin + '/?chat=' + id);
      await page.locator('#message').waitFor({ state: 'visible' });
      return { page, context };
    }
    async function submit(page, mode) {
      if (mode === 'steer') {
        await page.locator('#composer-more').click();
        await page.locator('#steer').click();
      } else await page.locator('#queue').click();
    }
    try {
      const first = await open();
      await first.page.locator('#message').fill('Original synthetic A');
      await submit(first.page, scenario === 'steer-reload' ? 'steer' : 'queue');
      await first.page
        .locator('#notice')
        .filter({ hasText: 'Synthetic lost delivery acknowledgment' })
        .waitFor();
      assert.equal(mutations.length, 1);
      const original = structuredClone(mutations[0]);
      if (scenario === 'prepare-order') {
        assert.equal(original.prepared, true, 'Protected prepare must acknowledge before dispatch');
        console.log('PASS protected prepare precedes dispatch');
        continue;
      }
      if (scenario === 'complete-recovery' && !intents.size) {
        // Independently seed a terminal protected-server result so this control
        // exercises recovery even before the client implements prepare.
        intents.set('completed-fixture', {
          intentId: 'completed-fixture',
          threadId: 'a',
          body: original.body,
          receipt: { state: 'complete', result: { status: 'queued', queuedId: 'already-consumed' } }
        });
      }
      await first.page.locator('#back').focus();
      await first.page.keyboard.press('Enter');
      await first.page.locator('#threads button[data-id="b"]').waitFor();
      await first.context.close();
      target = 'replacement-A-turn';
      const second = await open(scenario === 'complete-recovery' ? 'a' : 'b');
      if (scenario !== 'complete-recovery') {
        assert.equal(mutations.length, 1, 'Opening another chat must not resend A');
        await second.page.locator('#message').fill('Independent B prompt');
        await submit(second.page, 'queue');
        await second.page.locator('#notice').filter({ hasText: 'Message accepted.' }).waitFor();
        assert.equal(mutations[1].path, '/api/threads/b/send');
        assert.notEqual(mutations[1].body.requestId, original.body.requestId);
        await second.page.locator('#message').fill('Unsent B draft');
        await second.page.locator('#back').focus();
        await second.page.keyboard.press('Enter');
        await second.page.locator('#threads button[data-id="a"]').click();
      }
      // Returning from GET detail and draft proves the fresh app has finished opening A.
      await second.page.waitForFunction(
        () => document.getElementById('message').value === 'Original synthetic A'
      );
      assert.equal(
        mutations.length,
        scenario === 'complete-recovery' ? 1 : 2,
        'Recovery must never automatically execute a delivery'
      );
      if (scenario === 'complete-recovery') {
        assert.equal(
          await second.page
            .getByRole('button', { name: 'Retry original message', exact: true })
            .count(),
          0
        );
        assert.equal(await second.page.locator('[data-queued-id="already-consumed"]').count(), 0);
        assert.ok(!/It will run/i.test(await second.page.locator('#notice').textContent()));
        console.log('PASS completed recovery never executes or manufactures queued work');
        continue;
      }
      await second.page.locator('#message').fill('New editable A draft');
      await second.page.locator('#image-files').setInputFiles({
        name: 'synthetic.png',
        mimeType: 'image/png',
        buffer: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
          'base64'
        )
      });
      await second.page.waitForFunction(
        () =>
          document.getElementById('composer').dataset.imageCount === '1' &&
          document.getElementById('composer').dataset.uploading === 'false'
      );
      const panel = second.page.locator('#unconfirmed-panel');
      assert.equal(await panel.isVisible(), true, 'Reload must recover original unresolved intent');
      if (!(await panel.evaluate((n) => n.open))) await panel.locator(':scope > summary').click();
      const retry = second.page.getByRole('button', {
        name: 'Retry original message',
        exact: true
      });
      assert.equal(
        await retry.count(),
        1,
        'Original request must remain explicitly retryable after reload'
      );
      await retry.click();
      await second.page
        .locator('#notice')
        .filter({ hasText: /accepted|delivered|confirmed/i })
        .waitFor();
      assert.equal(mutations.length, 3);
      assert.deepEqual(
        mutations[2].body,
        original.body,
        'Full original request identity and target survive reload'
      );
      assert.equal(await second.page.locator('#message').inputValue(), 'New editable A draft');
      assert.equal(await second.page.locator('#composer').getAttribute('data-image-count'), '1');
      await second.page.locator('#back').focus();
      await second.page.keyboard.press('Enter');
      await second.page.locator('#threads button[data-id="b"]').click();
      await second.page.waitForFunction(
        () => document.getElementById('message').value === 'Unsent B draft'
      );
      assert.equal(mutations.length, 3, 'Original retry must not replay independent B');
      assert.deepEqual(errors, []);
      console.log(
        'PASS ' +
          scenario +
          ' retains exact original retry, edited draft/photo, no automatic resend'
      );
    } catch (error) {
      failures.push(new Error(scenario + ': ' + error.message, { cause: error }));
      console.error('FAIL ' + scenario + ': ' + error.message.split('\n')[0]);
    } finally {
      for (const context of contexts) await context.close();
    }
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map((x) => x.message).join('\n'));
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('composer-reload-browser-'));
  await fs.rm(resolved, { recursive: true });
}
