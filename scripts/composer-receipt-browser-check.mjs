import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'composer-receipt-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const { mode, navigate = false, scenario = 'baseline' } of [
    ...['queue', 'steer'].flatMap((mode) => [false, true].map((navigate) => ({ mode, navigate }))),
    { mode: 'start', scenario: 'idle-transition' },
    { mode: 'queue', scenario: 'new-steer' },
    { mode: 'queue', scenario: 'changed-text' },
    { mode: 'queue', scenario: 'changed-photo' },
    { mode: 'queue', scenario: 'uncertain-image-retention' },
    { mode: 'queue', scenario: 'cached-consumed-queue' },
    ...['success', 'error'].flatMap((outcome) =>
      [false, true].map((reopen) => ({
        mode: 'queue',
        scenario: `late-${outcome}-${reopen ? 'reopen' : 'other'}`
      }))
    )
  ]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    });
    try {
      const page = await context.newPage(),
        mutations = [],
        releases = [],
        errors = [],
        savedDrafts = new Map(),
        protectedIntents = new Map(),
        deliveryFrames = new Map();
      const origin = 'http://127.0.0.1:38919',
        threads = [
          { id: 'a', name: 'Synthetic chat A', cwd: 'fixture' },
          { id: 'b', name: 'Synthetic chat B', cwd: 'fixture' }
        ];
      let selected = 'a',
        targetA = 'original-A-turn',
        send,
        revision = 0,
        observeRetry;
      if (scenario === 'idle-transition') targetA = null;
      let releaseOriginal,
        firstObserved,
        barrier = false,
        uploadCount = 0,
        cachedBackendEffects = 0;
      const heldOriginal = new Promise((resolve) => {
        releaseOriginal = resolve;
      });
      const firstRequest = new Promise((resolve) => {
        firstObserved = resolve;
      });
      const mutationWaiters = new Map();
      const waitMutation = async (count) => {
        if (mutations.length >= count) return;
        let deadline;
        try {
          await Promise.race([
            new Promise((resolve) => mutationWaiters.set(count, resolve)),
            new Promise((_, reject) => {
              deadline = setTimeout(
                () => reject(new Error('Expected actual composer mutation ' + count)),
                5000
              );
            })
          ]);
        } finally {
          clearTimeout(deadline);
        }
      };
      const retried = new Promise((resolve) => {
        observeRetry = resolve;
      });
      const detail = (id = selected) => ({
        thread: threads.find((thread) => thread.id === id),
        controlled: true,
        activeTurn:
          id === 'a' && !targetA ? null : { id: id === 'a' ? targetA : 'independent-B-turn' },
        goal: null,
        items: barrier
          ? [{ item: { id: 'barrier', type: 'agentMessage', text: 'Late A result processed' } }]
          : [],
        turns: [],
        approvals: [],
        queue: { data: [], nextCursor: null }
      });
      const push = () =>
        send({
          event: {
            method: 'bridge/threadSnapshot',
            streamId: 'fixture',
            revision: ++revision,
            params: { threadId: selected, detail: detail() }
          }
        });
      page.on('pageerror', (error) => errors.push(error.message));
      await page.clock.install();
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        assert.equal(url.origin, origin);
        if (url.protocol === 'blob:') return route.continue();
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
        if (/^\/api\/threads\/[ab]$/.test(url.pathname))
          return route.fulfill({ json: detail(url.pathname.at(-1)) });
        if (url.pathname === '/api/threads') return route.fulfill({ json: { data: threads } });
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
        send = async (frame) => {
          const entry = deliveryFrames.get(frame.id);
          if (entry)
            entry.receipt = frame.result
              ? { state: 'complete', result: structuredClone(frame.result) }
              : { state: 'uncertain' };
          return socket.send(Buffer.from(await channel.seal(frame)));
        };
        socket.onMessage(async (raw) => {
          if (!channel.ready) {
            socket.send(Buffer.from(await channel.handshake(raw)));
            return;
          }
          const frame = await channel.open(raw);
          if (frame.subscribe !== undefined) {
            selected = frame.subscribe;
            if (selected) await push();
            return send({ id: frame.id, result: { threadId: selected } });
          }
          const intentRoute = /^\/api\/threads\/([ab])\/composer-attempts(\/ack)?$/.exec(
            frame.path || ''
          );
          if (intentRoute) {
            const threadId = intentRoute[1];
            if (intentRoute[2]) {
              const entry = protectedIntents.get(frame.body.intentId);
              assert.ok(
                entry && entry.threadId === threadId && entry.receipt.state === 'complete',
                'Only matching terminal delivery may be acknowledged'
              );
              protectedIntents.delete(entry.intentId);
              return send({ id: frame.id, result: { status: 'acknowledged' } });
            }
            if (frame.body) {
              const body = structuredClone(frame.body.delivery);
              let entry = protectedIntents.get(body.requestId);
              if (entry) assert.deepEqual(entry.body, body);
              else {
                entry = {
                  intentId: body.requestId,
                  threadId,
                  body,
                  receipt: { state: 'prepared' }
                };
                protectedIntents.set(entry.intentId, entry);
              }
              return send({ id: frame.id, result: entry });
            }
            return send({
              id: frame.id,
              result: {
                intents: [...protectedIntents.values()].filter((x) => x.threadId === threadId)
              }
            });
          }
          if (/^\/api\/threads\/[ab]\/send$/.test(frame.path)) {
            const entry = protectedIntents.get(frame.body.requestId);
            assert.ok(entry, 'Dispatch requires an acknowledged protected prepare');
            assert.deepEqual(entry.body, frame.body);
            entry.receipt = { state: 'pending' };
            deliveryFrames.set(frame.id, entry);
            mutations.push({ path: frame.path, body: structuredClone(frame.body) });
            mutationWaiters.get(mutations.length)?.();
            if (mutations.length === 1) {
              firstObserved();
              if (scenario.startsWith('late-')) await heldOriginal;
            }
            if (frame.path === '/api/threads/a/send') {
              if (scenario === 'cached-consumed-queue' && mutations.length === 1)
                cachedBackendEffects++;
              if (mutations.filter((row) => row.path === frame.path).length === 2) observeRetry();
              if (scenario === 'cached-consumed-queue' && mutations.length === 2)
                return send({
                  id: frame.id,
                  result: { status: 'queued', queuedId: 'already-consumed' }
                });
              if (scenario.startsWith('late-')) {
                if (scenario.startsWith('late-success'))
                  await send({
                    id: frame.id,
                    result: { status: 'queued', queuedId: 'late-A-accepted' }
                  });
                else
                  await send({
                    id: frame.id,
                    error: 'Synthetic late A rejection',
                    status: 503,
                    code: 'delivery_unknown'
                  });
                barrier = true;
                await push();
                return;
              }
              if (
                (scenario === 'new-steer' ||
                  scenario === 'changed-text' ||
                  scenario === 'changed-photo' ||
                  scenario === 'uncertain-image-retention') &&
                mutations.length > 1
              ) {
                await send({
                  id: frame.id,
                  result: {
                    status: frame.body.mode === 'steer' ? 'steered' : 'queued',
                    queuedId: 'accepted-' + mutations.length
                  }
                });
                if (mutations.length === 3 || scenario === 'uncertain-image-retention') {
                  barrier = true;
                  await push();
                }
                return;
              }
              return send({
                id: frame.id,
                error: 'Synthetic A delivery uncertain',
                status: 503,
                code: 'delivery_unknown'
              });
            }
            return send({
              id: frame.id,
              result: { status: 'queued', queuedId: 'independent-B-accepted' }
            });
          }
          if (frame.path === '/api/uploads')
            return send({
              id: frame.id,
              result: {
                id: '11111111-2222-4333-8444-' + String(++uploadCount).padStart(12, '0'),
                mime: 'image/png'
              }
            });
          if (/^\/api\/uploads\//.test(frame.path)) {
            releases.push(frame.path);
            return send({ id: frame.id, result: { status: 'released' } });
          }
          if (/\/draft$/.test(frame.path)) {
            if (frame.body)
              savedDrafts.set(frame.path, {
                ...frame.body,
                revision: 'saved',
                nativeSync: 'unavailable'
              });
            return send({ id: frame.id, result: { draft: savedDrafts.get(frame.path) || null } });
          }
          const result = /^\/api\/threads\/[ab]$/.test(frame.path)
            ? detail(frame.path.at(-1))
            : { data: frame.path.startsWith('/api/threads?') ? threads : [] };
          return send({ id: frame.id, result });
        });
      });
      const submit = async (chosen) => {
        if (chosen === 'steer') {
          await page.locator('#composer-more').click();
          await page.locator('#steer').click();
        } else await page.locator('#queue').click();
      };
      const expandUnconfirmed = async () => {
        const panel = page.locator('#unconfirmed-panel');
        if (
          (await panel.count()) &&
          (await panel.isVisible()) &&
          !(await panel.evaluate((node) => node.open))
        )
          await panel.locator(':scope > summary').click();
      };
      const photo = async () => {
        await page.locator('#image-files').setInputFiles({
          name: 'synthetic.png',
          mimeType: 'image/png',
          buffer: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
            'base64'
          )
        });
        await page.waitForFunction(
          () =>
            document.getElementById('composer').dataset.imageCount === '1' &&
            document.getElementById('composer').dataset.uploading === 'false'
        );
      };
      await page.goto(origin + '/?chat=a');
      await page.locator('#message').fill('Keep original A instruction');
      if (scenario === 'uncertain-image-retention') await photo();
      await submit(mode);
      if (scenario.startsWith('late-')) {
        await firstRequest;
        await page.locator('#back').click();
        await page.locator('#threads button[data-id="b"]').click();
        await page.locator('#message').fill('Independent B instruction');
        // Opening B now includes an authenticated protected-intent read. Wait
        // for its real readiness before asserting independent submission.
        await page.waitForFunction(() => !document.getElementById('queue').disabled);
        assert.equal(
          await page.locator('#queue').isEnabled(),
          true,
          'Pending A must not block independent B submission'
        );
        await submit('queue');
        await waitMutation(2);
        await page.locator('#notice').filter({ hasText: 'Message accepted.' }).waitFor();
        assert.equal(mutations[1].path, '/api/threads/b/send');
        if (scenario.endsWith('reopen')) {
          await page.locator('#back').click();
          await page.locator('#threads button[data-id="a"]').click();
        }
        await page.locator('#message').fill('Keep freshly edited current draft');
        await photo();
        releaseOriginal();
        await page.getByText('Late A result processed', { exact: true }).waitFor();
        assert.equal(
          await page.locator('#message').inputValue(),
          'Keep freshly edited current draft'
        );
        assert.equal(
          await page.locator('#image-drafts img').count(),
          1,
          'Late A result must not remove current photos'
        );
        assert.equal(mutations.length, 2);
        assert.deepEqual(errors, []);
        console.log(
          `PASS Composer ${scenario}: independent submission and late result preserve current draft/photo.`
        );
        continue;
      }
      await page.locator('#notice').filter({ hasText: 'Synthetic A delivery uncertain' }).waitFor();
      assert.equal(mutations.length, 1);
      assert.equal(mutations[0].body.mode, mode);
      if (mode === 'steer') assert.equal(mutations[0].body.expectedTurnId, 'original-A-turn');
      assert.equal(await page.locator('#message').inputValue(), 'Keep original A instruction');
      await page.clock.runFor(2000);
      assert.equal(mutations.length, 1, 'Uncertainty must not auto-resend');
      assert.doesNotMatch(
        await page.locator('#notice').textContent(),
        /Message accepted|Steer delivered|Response started/
      );
      targetA = 'replacement-A-turn';
      if (scenario === 'cached-consumed-queue') {
        // The native queue is already empty and its original user message is
        // outside this loaded window. The receipt is historical acceptance,
        // not an authoritative current queue snapshot.
        await expandUnconfirmed();
        const retry = page.getByRole('button', { name: 'Retry original message', exact: true });
        assert.equal(await retry.count(), 1);
        await retry.click();
        await waitMutation(2);
        assert.deepEqual(mutations[1], mutations[0]);
        // Deliberately send no new snapshot after the cached result. Hiding the
        // unconfirmed panel proves the actual completion handler ran.
        await page.locator('#unconfirmed-panel').waitFor({ state: 'hidden' });
        assert.equal(
          await page.locator('[data-queued-id="already-consumed"]').count(),
          0,
          'A cached queued receipt must not invent a current queue row'
        );
        assert.doesNotMatch(
          await page.locator('#notice').textContent(),
          /It will run|when the chat is ready/i
        );
        assert.equal(
          mutations.length,
          2,
          'Exact receipt retry is the only explicit request; no extra send effect is created'
        );
        assert.equal(cachedBackendEffects, 1);
        assert.deepEqual(errors, []);
        console.log(
          'PASS Cached original Queue receipt reconciles without manufacturing consumed work or promising future execution.'
        );
        continue;
      }
      if (scenario === 'uncertain-image-retention') {
        assert.equal(mutations[0].body.attachments.length, 1);
        await page.locator('#image-drafts button').click();
        await page.locator('#message').fill('Keep new draft after removing photo');
        await expandUnconfirmed();
        const retry = page.getByRole('button', { name: 'Retry original message', exact: true });
        assert.equal(await retry.count(), 1);
        await retry.click();
        await waitMutation(2);
        assert.deepEqual(
          mutations[1],
          mutations[0],
          'Original image receipt retry must retain its exact original attachment IDs'
        );
        await page.getByText('Late A result processed', { exact: true }).waitFor();
        assert.deepEqual(
          releases,
          [],
          'Removing a preview must not release an image still referenced by an uncertain original action'
        );
        assert.equal(await page.locator('#image-drafts img').count(), 0);
        assert.equal(
          await page.locator('#message').inputValue(),
          'Keep new draft after removing photo'
        );
        assert.deepEqual(errors, []);
        console.log(
          'PASS Uncertain original photo stays pinned after preview removal and exact retry preserves the new draft.'
        );
        continue;
      }
      if (scenario === 'new-steer' || scenario === 'changed-text' || scenario === 'changed-photo') {
        if (scenario === 'changed-text')
          await page.locator('#message').fill('Changed A instruction');
        if (scenario === 'changed-photo') await photo();
        await submit(scenario === 'new-steer' ? 'steer' : 'queue');
        await waitMutation(2);
        if (scenario === 'new-steer')
          assert.equal(
            mutations[1].body.mode,
            'steer',
            'Explicit Steer must not silently replay an unresolved Queue'
          );
        await page
          .locator('#notice')
          .filter({ hasText: scenario === 'new-steer' ? 'Steer delivered' : 'Message accepted.' })
          .waitFor();
        assert.notEqual(
          mutations[1].body.requestId,
          mutations[0].body.requestId,
          'Changed intent needs its own identity'
        );
        if (scenario === 'new-steer') assert.equal(mutations[1].body.mode, 'steer');
        if (scenario === 'changed-text')
          assert.equal(mutations[1].body.text, 'Changed A instruction');
        if (scenario === 'changed-photo') assert.equal(mutations[1].body.attachments.length, 1);
        await page.locator('#message').fill('Keep edited draft while retrying original');
        if (scenario === 'changed-photo') await photo();
        await expandUnconfirmed();
        const retry = page.getByRole('button', { name: 'Retry original message', exact: true });
        assert.equal(
          await retry.count(),
          1,
          'Original unknown intent must remain explicitly retryable'
        );
        await retry.click();
        await waitMutation(3);
        assert.deepEqual(mutations[2], mutations[0]);
        await page.getByText('Late A result processed', { exact: true }).waitFor();
        assert.equal(
          await page.locator('#message').inputValue(),
          'Keep edited draft while retrying original'
        );
        if (scenario === 'changed-photo')
          assert.equal(await page.locator('#image-drafts img').count(), 1);
        assert.deepEqual(errors, []);
        console.log(
          `PASS Composer ${scenario}: distinct action preserves original retry and current draft.`
        );
        continue;
      }
      if (navigate) {
        await page.locator('#back').click();
        await page.locator('#threads button[data-id="b"]').click();
        await page.locator('#message').fill('Independent B instruction');
        await submit('queue');
        await page.locator('#notice').filter({ hasText: 'Message accepted.' }).waitFor();
        assert.equal(mutations.length, 2);
        assert.equal(mutations[1].path, '/api/threads/b/send');
        assert.equal(mutations[1].body.text, 'Independent B instruction');
        assert.notEqual(mutations[1].body.requestId, mutations[0].body.requestId);
        await page.locator('#back').click();
        await page.locator('#threads button[data-id="a"]').click();
        await page.waitForFunction(
          () => document.getElementById('message').value === 'Keep original A instruction'
        );
      } else await push();
      await expandUnconfirmed();
      const explicitRetry = page.getByRole('button', {
        name: 'Retry original message',
        exact: true
      });
      if (scenario !== 'baseline')
        assert.equal(
          await explicitRetry.count(),
          1,
          'Original uncertain message needs explicit reconciliation'
        );
      if (await explicitRetry.count()) await explicitRetry.click();
      else await submit(mode);
      let deadline;
      try {
        await Promise.race([
          retried,
          new Promise((_, reject) => {
            deadline = setTimeout(
              () => reject(new Error('Explicit A retry never produced an observed request')),
              5000
            );
          })
        ]);
      } finally {
        clearTimeout(deadline);
      }
      const attemptsA = mutations.filter((row) => row.path === '/api/threads/a/send');
      assert.equal(attemptsA.length, 2);
      assert.deepEqual(
        attemptsA[1],
        attemptsA[0],
        'A retry must retain its original full body/ID and old Steer target after independent B activity'
      );
      assert.equal(await page.locator('#message').inputValue(), 'Keep original A instruction');
      assert.deepEqual(errors, []);
      console.log(
        `PASS Composer ${scenario}/${mode}/${navigate ? 'cross-chat' : 'single-chat'} original receipt retained without replay or draft loss.`
      );
    } catch (error) {
      console.error(
        `FAIL ${scenario}/${mode}/${navigate ? 'cross-chat' : 'single-chat'}: ${error.message.split('\n')[0]}`
      );
      failures.push(
        new Error(
          `${scenario}/${mode}/${navigate ? 'cross-chat' : 'single-chat'}: ${error.message}`,
          {
            cause: error
          }
        )
      );
    } finally {
      await context.close();
    }
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map((error) => error.message).join('\n'));
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('composer-receipt-browser-'));
  await fs.rm(resolved, { recursive: true });
}
