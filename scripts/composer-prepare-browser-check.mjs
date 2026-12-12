import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'composer-prepare-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const scenario of [
    'held-ack',
    'hard-close-photo',
    'complete-confirmation',
    'inflight-invalidation'
  ]) {
    const contexts = [],
      intents = new Map(),
      sends = [],
      acks = [],
      violations = [],
      errors = [],
      drafts = new Map();
    let releasePrepare,
      observedPrepare,
      ackReleased = scenario === 'complete-confirmation',
      original,
      target = 'old-native-turn',
      preparedEntry,
      sendEvent,
      reads = 0,
      releaseRead,
      observedRead;
    const held = new Promise((resolve) => (releasePrepare = resolve)),
      prepared = new Promise((resolve) => (observedPrepare = resolve));
    const heldRead = new Promise((resolve) => (releaseRead = resolve)),
      readStarted = new Promise((resolve) => (observedRead = resolve));
    const origin = 'http://127.0.0.1:38931',
      imageId = '11111111-2222-4333-8444-555555555555';
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
      'base64'
    );
    const detail = () => ({
      thread: { id: 'a', name: 'Synthetic A', cwd: 'fixture' },
      controlled: true,
      activeTurn: { id: target },
      items: [],
      turns: [],
      approvals: [],
      queue: { data: [], nextCursor: null },
      goal: null
    });
    async function open() {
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
        if (url.pathname === '/api/threads')
          return route.fulfill({ json: { data: [detail().thread] } });
        if (url.pathname === '/api/threads/a') return route.fulfill({ json: detail() });
        if (url.pathname === '/api/schedules') return route.fulfill({ json: { data: [] } });
        if (url.pathname.includes('/media/'))
          return route.fulfill({ contentType: 'image/png', body: png });
        const asset = assets[url.pathname];
        assert.ok(asset, 'Unexpected fixture route ' + url.pathname);
        return route.fulfill({
          contentType: asset[1],
          body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
        });
      });
      await page.routeWebSocket('**/api/live', (socket) => {
        const channel = new SecureChannel('server');
        const send = async (f) => socket.send(Buffer.from(await channel.seal(f)));
        sendEvent = send;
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
                  params: { threadId: 'a', detail: detail() }
                }
              });
            return send({ id: f.id, result: { threadId: f.subscribe } });
          }
          if (f.path === '/api/threads/a/composer-attempts/ack') {
            const entry = intents.get(f.body.intentId);
            assert.ok(entry && entry.receipt.state === 'complete');
            acks.push(structuredClone(f.body));
            intents.delete(entry.intentId);
            return send({ id: f.id, result: { status: 'acknowledged' } });
          }
          if (f.path === '/api/threads/a/composer-attempts') {
            if (f.body) {
              const delivery = structuredClone(f.body.delivery);
              original ??= delivery;
              let entry = intents.get(delivery.requestId);
              if (!entry) {
                entry = {
                  intentId: delivery.requestId,
                  threadId: 'a',
                  body: delivery,
                  receipt: { state: 'prepared' }
                };
                intents.set(entry.intentId, entry);
              }
              preparedEntry = entry;
              observedPrepare();
              if (!ackReleased) await held;
              try {
                return await send({ id: f.id, result: entry });
              } catch {
                return;
              }
            }
            const snapshot = structuredClone([...intents.values()]);
            reads++;
            if (scenario === 'inflight-invalidation' && reads === 1) {
              observedRead();
              await heldRead;
            }
            return send({ id: f.id, result: { intents: snapshot } });
          }
          if (f.path === '/api/threads/a/send') {
            if (!ackReleased) violations.push('delivery before protected ACK');
            sends.push(structuredClone(f.body));
            const entry = intents.get(f.body.requestId);
            assert.ok(entry);
            assert.deepEqual(entry.body, f.body);
            if (scenario === 'complete-confirmation') {
              entry.receipt = {
                state: 'complete',
                result: { status: 'queued', queuedId: 'already-consumed' }
              };
              return send({
                id: f.id,
                error: 'Synthetic lost ACK',
                status: 503,
                code: 'delivery_unknown'
              });
            }
            entry.receipt = { state: 'complete', result: { status: 'steered' } };
            return send({ id: f.id, result: entry.receipt.result });
          }
          if (f.path === '/api/uploads')
            return send({ id: f.id, result: { id: imageId, mime: 'image/png' } });
          if (f.path === '/api/threads/a/draft') {
            if (f.body)
              drafts.set('a', {
                ...structuredClone(f.body),
                revision: 'saved',
                nativeSync: 'unavailable'
              });
            return send({ id: f.id, result: { draft: drafts.get('a') || null } });
          }
          return send({ id: f.id, result: f.path === '/api/threads/a' ? detail() : { data: [] } });
        });
      });
      await page.goto(origin + '/?chat=a');
      await page.locator('#message').waitFor({ state: 'visible' });
      return { page, context };
    }
    async function submit(page) {
      await page.locator('#composer-more').click();
      await page.locator('#steer').click();
    }
    try {
      const first = await open();
      if (scenario === 'inflight-invalidation') {
        await readStarted;
        const body = {
          requestId: 'synthetic_external_intent',
          text: 'External protected original',
          mode: 'steer',
          attachments: [],
          expectedTurnId: 'original_external_turn'
        };
        intents.set(body.requestId, {
          intentId: body.requestId,
          threadId: 'a',
          body,
          receipt: { state: 'prepared' }
        });
        await sendEvent({
          event: {
            method: 'bridge/composerAttemptsChanged',
            streamId: 'fixture',
            revision: 2,
            params: { threadId: 'a' }
          }
        });
        releaseRead();
        const panel = first.page.locator('#unconfirmed-panel');
        await panel.waitFor({ state: 'visible' });
        assert.ok(
          reads >= 2,
          'Invalidation received during a frozen read requires a follow-up read'
        );
        if (!(await panel.evaluate((node) => node.open)))
          await panel.locator(':scope > summary').click();
        assert.equal(
          await panel.getByRole('button', { name: 'Retry original message', exact: true }).count(),
          1
        );
        assert.equal(sends.length, 0, 'Live recovery must never dispatch the new original intent');
        console.log(
          'PASS invalidation during a held old snapshot triggers a follow-up read without execution'
        );
        continue;
      }
      await first.page.locator('#message').fill('Protected synthetic original');
      if (scenario === 'hard-close-photo') {
        await first.page
          .locator('#image-files')
          .setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: png });
        await first.page.waitForFunction(
          () =>
            document.getElementById('composer').dataset.imageCount === '1' &&
            document.getElementById('composer').dataset.uploading === 'false'
        );
      }
      await submit(first.page);
      await prepared;
      assert.equal(sends.length, 0, 'A persisted but unacknowledged prepare must not dispatch');
      if (scenario === 'held-ack') {
        assert.equal(await first.page.locator('#queue').isDisabled(), true);
        assert.equal(preparedEntry.receipt.state, 'prepared');
        ackReleased = true;
        releasePrepare();
        await first.page.locator('#notice').filter({ hasText: 'Steer delivered' }).waitFor();
        assert.deepEqual(sends, [original]);
        assert.deepEqual(violations, []);
        console.log('PASS held protected prepare ACK prevents dispatch until released');
        continue;
      }
      if (scenario === 'complete-confirmation') {
        await first.page.locator('#notice').filter({ hasText: 'Synthetic lost ACK' }).waitFor();
        assert.equal(sends.length, 1);
      }
      // Close directly: no Back/navigation/explicit draft save precedes teardown.
      await first.context.close();
      ackReleased = true;
      releasePrepare();
      releaseRead();
      target = 'replacement-native-turn';
      const second = await open();
      const panel = second.page.locator('#unconfirmed-panel');
      await panel.waitFor({ state: 'visible' });
      if (!(await panel.evaluate((n) => n.open))) await panel.locator(':scope > summary').click();
      if (scenario === 'complete-confirmation') {
        const confirm = panel.getByRole('button', { name: /confirm|dismiss|acknowledge|got it/i });
        assert.equal(
          await confirm.count(),
          1,
          'Completed recovered delivery needs explicit ACK-only confirmation'
        );
        await confirm.click();
        await panel.waitFor({ state: 'hidden' });
        assert.equal(sends.length, 1);
        assert.equal(acks.length, 1);
        console.log('PASS completed recovery confirmation acknowledges without delivery');
        continue;
      }
      assert.equal(sends.length, 0, 'Hard-close recovery must not automatically execute');
      assert.equal(original.mode, 'steer');
      assert.deepEqual(original.attachments, [imageId]);
      const retry = panel.getByRole('button', { name: 'Retry original message', exact: true });
      assert.equal(await retry.count(), 1);
      await retry.click();
      await second.page
        .locator('#notice')
        .filter({ hasText: /delivery confirmed|Steer delivered/i })
        .waitFor();
      assert.deepEqual(
        sends,
        [original],
        'Retry must preserve protected photo ID, request ID, body and old Steer target'
      );
      assert.equal(sends[0].expectedTurnId, 'old-native-turn');
      assert.deepEqual(errors, []);
      console.log('PASS hard-close unacknowledged photo intent recovers exact explicit retry');
    } catch (error) {
      console.error(
        JSON.stringify({
          scenario,
          sends: sends.length,
          notice: await contexts
            .at(-1)
            ?.pages()[0]
            ?.locator('#notice')
            .textContent()
            .catch(() => null),
          errors
        })
      );
      failures.push(new Error(scenario + ': ' + error.message, { cause: error }));
      console.error('FAIL ' + scenario + ': ' + error.message.split('\n')[0]);
    } finally {
      ackReleased = true;
      releasePrepare();
      for (const context of contexts) await context.close();
    }
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map((x) => x.message).join('\n'));
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('composer-prepare-browser-'));
  await fs.rm(resolved, { recursive: true });
}
