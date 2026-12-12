import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'composer-draft-retirement-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const scenario of [
    'departure-original',
    'departure-newer',
    'current-reload',
    'manual-decline',
    'lost-ack',
    'lost-ack-recovery'
  ]) {
    const contexts = [],
      mutations = [],
      prepares = [],
      acks = [],
      intents = new Map(),
      drafts = new Map(),
      ackReceipts = new Map(),
      errors = [];
    const origin = 'http://127.0.0.1:38927',
      threads = [
        { id: 'a', name: 'Synthetic A', cwd: 'fixture' },
        { id: 'b', name: 'Synthetic B', cwd: 'fixture' }
      ];
    let target = 'original-A-turn',
      uploadCount = 0,
      draftVersion = 0;
    let releaseDelivery, observedDelivery, observedAck;
    let holdRecovery = false,
      releaseRecovery,
      observedRecovery,
      observedRetryAck;
    const recoveryHeld = new Promise((resolve) => (releaseRecovery = resolve)),
      recoveryObserved = new Promise((resolve) => (observedRecovery = resolve)),
      retryAckObserved = new Promise((resolve) => (observedRetryAck = resolve));
    const heldDelivery = new Promise((r) => (releaseDelivery = r)),
      deliveryObserved = new Promise((r) => (observedDelivery = r)),
      ackObserved = new Promise((r) => (observedAck = r));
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
        if (url.pathname.includes('/media/'))
          return route.fulfill({
            contentType: 'image/png',
            body: Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
              'base64'
            )
          });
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
              if (acks.length === 2) observedRetryAck();
              const cached = ackReceipts.get(f.body.requestId);
              if (cached) {
                assert.deepEqual(
                  cached.body,
                  f.body,
                  'ACK retry preserves exact request identity/body'
                );
                observedAck();
                return send({ id: f.id, result: cached.result });
              }
              const entry = intents.get(f.body.intentId);
              if (!entry)
                return send({
                  id: f.id,
                  error: 'Synthetic original intent already acknowledged',
                  status: 409,
                  code: 'intent_missing'
                });
              assert.ok(
                entry && ['complete', 'rejected'].includes(entry.receipt.state),
                'Only terminal delivery may be acknowledged'
              );
              const draftPath = '/api/threads/' + threadId + '/draft',
                current = drafts.get(draftPath) ?? null;
              const matching =
                current &&
                current.text === entry.body.text &&
                JSON.stringify(current.attachments) === JSON.stringify(entry.body.attachments);
              let result;
              if (matching && current.revision !== f.body.expectedDraftRevision)
                result = { status: 'draft_changed', draft: current };
              else {
                result = { status: 'acknowledged', draft: current };
                if (matching || !current) {
                  const empty = {
                    text: '',
                    attachments: [],
                    revision: 'retired-' + ++draftVersion,
                    nativeSync: 'unavailable'
                  };
                  drafts.set(draftPath, empty);
                  result.draft = empty;
                  result.draftRetirement = { baseRevision: f.body.expectedDraftRevision };
                }
                intents.delete(entry.intentId);
              }
              ackReceipts.set(f.body.requestId, {
                body: structuredClone(f.body),
                result: structuredClone(result)
              });
              observedAck();
              if (scenario.startsWith('lost-ack') && acks.length === 1)
                return send({
                  id: f.id,
                  error: 'Synthetic ACK response lost',
                  status: 503,
                  code: 'delivery_unknown'
                });
              return send({ id: f.id, result });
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
            const snapshot = structuredClone(
              [...intents.values()].filter((x) => x.threadId === threadId)
            );
            if (holdRecovery) {
              holdRecovery = false;
              observedRecovery();
              await recoveryHeld;
            }
            return send({
              id: f.id,
              result: { intents: snapshot }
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
            assert.ok(entry, 'Dispatch requires durable original intent');
            assert.deepEqual(entry.body, f.body);
            entry.receipt = { state: 'pending' };
            observedDelivery();
            await heldDelivery;
            const result = { status: 'queued', queuedId: 'delivered-original' };
            entry.receipt = { state: 'complete', result };
            if (scenario === 'lost-ack-recovery') {
              holdRecovery = true;
              await send({
                event: {
                  method: 'bridge/composerAttemptsChanged',
                  streamId: 'fixture',
                  revision: 2,
                  params: { threadId: 'a' }
                }
              });
              await recoveryObserved;
            }
            return send({ id: f.id, result });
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
                revision: 'saved-' + ++draftVersion,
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
    async function back(page) {
      await page.locator('#back').focus();
      await page.keyboard.press('Enter');
      await page.locator('#threads button[data-id="a"]').waitFor();
    }
    async function select(page, id) {
      await page.locator('#threads button[data-id="' + id + '"]').click();
      await page.waitForFunction(
        () => document.getElementById('chat-title').textContent !== 'Opening chat…'
      );
    }
    async function waitBarrier(promise, label) {
      let timer;
      try {
        await Promise.race([
          promise,
          new Promise((_, reject) => (timer = setTimeout(() => reject(Error(label)), 5000)))
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      const first = await open();
      await first.page.waitForFunction(() => !document.getElementById('schedule').disabled);
      await first.page.locator('#message').fill('Delivered synthetic original');
      // Establish a real persisted draft through the same departure route.
      await back(first.page);
      await select(first.page, 'a');
      await first.page.waitForFunction(
        () => document.getElementById('message').value === 'Delivered synthetic original'
      );
      await first.page.waitForFunction(() => !document.getElementById('queue').disabled);
      await submit(first.page, 'queue');
      await waitBarrier(deliveryObserved, 'Original delivery never reached server');
      if (scenario.startsWith('departure')) {
        await back(first.page);
        await select(first.page, 'b');
        await first.page.locator('#message').fill('Independent B draft');
        if (scenario === 'departure-newer') {
          await back(first.page);
          await select(first.page, 'a');
          await first.page.locator('#message').fill('Newer A draft');
          await first.page.locator('#image-files').setInputFiles({
            name: 'synthetic.png',
            mimeType: 'image/png',
            buffer: Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
              'base64'
            )
          });
          await first.page.waitForFunction(
            () =>
              document.getElementById('composer').dataset.imageCount === '1' &&
              document.getElementById('composer').dataset.uploading === 'false'
          );
          await back(first.page);
          await select(first.page, 'b');
          await first.page.waitForFunction(
            () => document.getElementById('message').value === 'Independent B draft'
          );
        }
      }
      if (scenario === 'manual-decline') {
        const key = '/api/threads/a/draft';
        drafts.set(key, { ...drafts.get(key), revision: 'external-same-body-revision' });
      }
      releaseDelivery();
      await waitBarrier(ackObserved, 'Successful delivery was not acknowledged');
      assert.equal(
        mutations.length,
        1,
        'Late success must not resend original or independent input'
      );
      if (scenario === 'lost-ack-recovery') {
        await first.page
          .locator('#notice')
          .filter({ hasText: /cleanup could not be confirmed/i })
          .waitFor();
        await first.page.locator('#message').fill('Newer draft during recovery');
        await first.page
          .locator('#image-files')
          .setInputFiles({
            name: 'synthetic.png',
            mimeType: 'image/png',
            buffer: Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
              'base64'
            )
          });
        await first.page.waitForFunction(
          () =>
            document.getElementById('composer').dataset.imageCount === '1' &&
            document.getElementById('composer').dataset.uploading === 'false'
        );
        releaseRecovery();
        await first.page.waitForFunction(() => !document.getElementById('schedule').disabled);
        const panel = first.page.locator('#unconfirmed-panel');
        await panel.waitFor({ state: 'visible' });
        if (!(await panel.evaluate((node) => node.open)))
          await panel.locator(':scope > summary').click();
        await panel.getByRole('button', { name: 'Confirm delivery', exact: true }).click();
        await waitBarrier(
          retryAckObserved,
          'Explicit confirmation did not produce an observed ACK'
        );
        assert.deepEqual(
          acks[1],
          acks[0],
          'Recovery must retain exact lost ACK request ID/body and original CAS proof'
        );
        await panel.waitFor({ state: 'hidden' });
        assert.equal(mutations.length, 1);
        assert.equal(
          await first.page.locator('#message').inputValue(),
          'Newer draft during recovery'
        );
        assert.equal(await first.page.locator('#composer').getAttribute('data-image-count'), '1');
        console.log(
          'PASS held recovery snapshot preserves lost ACK identity/proof and newer draft/photo'
        );
        continue;
      }
      if (scenario === 'manual-decline' || scenario === 'lost-ack') {
        await first.page
          .locator('#notice')
          .filter({
            hasText:
              scenario === 'manual-decline'
                ? /newer saved draft was kept/i
                : /cleanup could not be confirmed/i
          })
          .waitFor();
        const panel = first.page.locator('#unconfirmed-panel');
        await panel.waitFor({ state: 'visible' });
        if (!(await panel.evaluate((node) => node.open)))
          await panel.locator(':scope > summary').click();
        const confirm = panel.getByRole('button', { name: 'Confirm delivery', exact: true });
        assert.equal(await confirm.count(), 1);
        assert.equal(
          await panel.getByRole('button', { name: 'Retry original message', exact: true }).count(),
          0,
          'Confirmed backend delivery must not offer resend'
        );
        await confirm.click();
        await panel.waitFor({ state: 'hidden' });
        assert.equal(
          mutations.length,
          1,
          'Manual reconciliation only acknowledges the original receipt'
        );
        assert.equal(acks.length, 2);
        if (scenario === 'lost-ack')
          assert.deepEqual(acks[1], acks[0], 'Lost ACK retry keeps complete original ID/body');
        else {
          assert.notEqual(acks[1].requestId, acks[0].requestId);
          assert.equal(acks[1].expectedDraftRevision, 'external-same-body-revision');
        }
        assert.deepEqual(drafts.get('/api/threads/a/draft').text, '');
        console.log(
          'PASS ' +
            scenario +
            ' retains confirmed original and explicitly reconciles without resend'
        );
        continue;
      }
      if (scenario === 'current-reload') {
        await first.page
          .locator('#notice')
          .filter({ hasText: /accepted|confirmed/i })
          .waitFor();
        await first.context.close();
        const reloaded = await open();
        await reloaded.page.waitForFunction(() => !document.getElementById('schedule').disabled);
        await reloaded.page.waitForFunction(
          () => document.getElementById('chat-title').textContent !== 'Opening chat…'
        );
        const value = await reloaded.page.locator('#message').inputValue(),
          confirmed = await reloaded.page.locator('#unconfirmed-panel').isVisible();
        assert.ok(
          value !== 'Delivered synthetic original' || confirmed,
          'Reload must not restore delivered original as a brand-new send'
        );
      } else {
        assert.equal(
          await first.page.locator('#message').inputValue(),
          'Independent B draft',
          'Late A confirmation preserves current B'
        );
        await back(first.page);
        await select(first.page, 'a');
        if (scenario === 'departure-newer') {
          await first.page.waitForFunction(
            () => document.getElementById('message').value === 'Newer A draft'
          );
          assert.equal(
            await first.page.locator('#composer').getAttribute('data-image-count'),
            '1',
            'Newer A photo/version survives retirement of original'
          );
        } else {
          const value = await first.page.locator('#message').inputValue(),
            confirmed = await first.page.locator('#unconfirmed-panel').isVisible();
          assert.ok(
            value !== 'Delivered synthetic original' || confirmed,
            'Delivered departure draft must not become a fresh-send prompt'
          );
        }
      }
      assert.deepEqual(errors, []);
      console.log(
        'PASS ' +
          scenario +
          ' retires only delivered original while preserving independent/newer drafts'
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          scenario,
          acks,
          draft: drafts.get('/api/threads/a/draft'),
          notice: await contexts
            .at(-1)
            ?.pages()[0]
            ?.locator('#notice')
            .textContent()
            .catch(() => null)
        })
      );
      failures.push(new Error(scenario + ': ' + error.message, { cause: error }));
      console.error('FAIL ' + scenario + ': ' + error.message.split('\n')[0]);
    } finally {
      releaseDelivery();
      releaseRecovery();
      for (const context of contexts) await context.close();
    }
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map((x) => x.message).join('\n'));
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('composer-draft-retirement-browser-'));
  await fs.rm(resolved, { recursive: true });
}
