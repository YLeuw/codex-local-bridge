import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-receipt-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  const { queueControls } = await import('../src/queue-controls.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const { action, scenario } of [
    { action: 'start', scenario: 'unchanged' },
    { action: 'steer', scenario: 'unchanged' },
    { action: 'start', scenario: 'pending' },
    { action: 'start', scenario: 'revision' },
    { action: 'steer', scenario: 'target' },
    { action: 'start', scenario: 'validation' },
    { action: 'start', scenario: 'reopen' },
    { action: 'start', scenario: 'independent-row' },
    { action: 'start', scenario: 'independent-chat' },
    { action: 'start', scenario: 'success' },
    { action: 'start', scenario: 'retry-revision' },
    { action: 'steer', scenario: 'retry-target' },
    { action: 'start', scenario: 'retry-absent-row' },
    { action: 'edit', scenario: 'edit-dialog-success' },
    { action: 'edit', scenario: 'edit-dialog-rejection' }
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
        mutationPaths = [],
        errors = [];
      let secondMutationObserved;
      const secondMutation = new Promise((resolve) => {
        secondMutationObserved = resolve;
      });
      let firstMutationObserved, releaseFirst;
      const firstMutation = new Promise((resolve) => {
        firstMutationObserved = resolve;
      });
      const heldFirst = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      const origin = 'http://127.0.0.1:38919',
        thread = { id: 'fixture', name: 'Synthetic queue receipt', cwd: 'fixture' };
      let nativeRevision = 'a'.repeat(64),
        activeTurn = action === 'steer' ? { id: 'original-native-turn' } : null;
      const rows = [
        {
          id: 'original-native-row',
          source: 'editor',
          nativeControls: true,
          nativeDispatch: true,
          nativeRevision,
          input: [{ type: 'text', text: 'Synthetic queued instruction' }]
        }
      ];
      if (scenario === 'independent-row') rows.push({ ...rows[0], id: 'independent-native-row' });
      const otherThread = { ...thread, id: 'other', name: 'Independent synthetic chat' };
      let selected = 'fixture';
      const savedDrafts = new Map();
      const detail = (threadId = selected) => ({
        thread: threadId === 'other' ? otherThread : thread,
        controlled: true,
        activeTurn,
        goal: null,
        items: [],
        turns: [],
        approvals: [],
        queue: {
          data: queueControls(rows, { nativeControls: true, nativeDispatch: true, nativeRevision }),
          nextCursor: null
        }
      });
      let send,
        revision = 0;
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
        assert.equal(url.origin, origin, 'Fixture must not contact external services');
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
        if (url.pathname === '/api/threads/fixture')
          return route.fulfill({ json: detail('fixture') });
        if (url.pathname === '/api/threads')
          return route.fulfill({ json: { data: [thread, otherThread] } });
        if (url.pathname === '/api/schedules') return route.fulfill({ json: { data: [] } });
        const asset = assets[url.pathname];
        assert.ok(asset, 'Unexpected HTTP route ' + url.pathname);
        return route.fulfill({
          contentType: asset[1],
          body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
        });
      });
      await page.routeWebSocket('**/api/live', (socket) => {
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
            selected = frame.subscribe;
            if (frame.subscribe) await push();
            return send({ id: frame.id, result: { threadId: frame.subscribe } });
          }
          if (/^\/api\/threads\/(fixture|other)\/queue$/.test(frame.path) && frame.body) {
            mutations.push(structuredClone(frame.body));
            mutationPaths.push(frame.path);
            if (mutations.length === 1) {
              firstMutationObserved();
              if (scenario === 'pending' || scenario.startsWith('edit-dialog-')) await heldFirst;
            }
            if (mutations.length === 2) secondMutationObserved();
            if (scenario.startsWith('edit-dialog-')) {
              if (scenario === 'edit-dialog-success')
                await send({ id: frame.id, result: { status: 'edited' } });
              else
                await send({
                  id: frame.id,
                  error: 'Synthetic original-chat edit rejection',
                  code: 'queue_action_rejected',
                  status: 400
                });
              rows[0].input = [{ type: 'text', text: 'Synthetic response barrier' }];
              await push();
              return;
            }
            if (
              scenario === 'success' ||
              (scenario === 'validation' && mutations.length === 2) ||
              ((scenario === 'independent-row' || scenario === 'independent-chat') &&
                mutations.length === 2)
            )
              return send({ id: frame.id, result: { status: 'sent' } });
            if (scenario === 'validation')
              return send({
                id: frame.id,
                error: 'Synthetic known validation refusal',
                code: 'queue_action_rejected',
                status: 400
              });
            return send({
              id: frame.id,
              error: 'Synthetic delivery uncertain. Check the original receipt.',
              code: 'delivery_unknown',
              status: 503
            });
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
          const result = /\/draft$/.test(frame.path)
            ? { draft: null }
            : /^\/api\/threads\/(fixture|other)$/.test(frame.path)
              ? detail(frame.path.split('/').at(-1))
              : { data: frame.path.startsWith('/api/threads?') ? [thread, otherThread] : [] };
          return send({ id: frame.id, result });
        });
      });
      await page.goto(origin + '/?chat=fixture');
      await page.locator('#queued-panel > summary').click();
      if (scenario.startsWith('edit-dialog-')) {
        const cardA = page.locator('[data-queued-id="original-native-row"]');
        await cardA.locator('.queued-more summary').click();
        await cardA.getByRole('button', { name: 'Edit message', exact: true }).click();
        await page.locator('#queue-edit-text').fill('Synthetic A edit');
        await page
          .locator('#queue-edit-form')
          .getByRole('button', { name: 'Save', exact: true })
          .click();
        await firstMutation;
        await page.locator('#cancel-queue-edit').click();
        await page.locator('#back').click();
        await page.locator('#threads button[data-id="other"]').click();
        await page.locator('#queued-panel > summary').click();
        const cardB = page.locator('[data-queued-id="original-native-row"]');
        await cardB.locator('.queued-more summary').click();
        await cardB.getByRole('button', { name: 'Edit message', exact: true }).click();
        await page.locator('#queue-edit-text').fill('Keep B typed edit');
        releaseFirst();
        // This later snapshot traverses the same encrypted receive queue as A's
        // reply, providing a real completion barrier rather than a short sleep.
        await cardB.getByText('Synthetic response barrier', { exact: true }).waitFor();
        assert.equal(
          await page.locator('#queue-edit').evaluate((dialog) => dialog.open),
          true,
          'Late A completion must not close B edit dialog'
        );
        assert.equal(await page.locator('#queue-edit-text').inputValue(), 'Keep B typed edit');
        assert.equal(
          await page.locator('#queue-edit-error').textContent(),
          '',
          'Late A rejection must not inject an error into B dialog'
        );
        assert.equal(mutations.length, 1, 'Typing B must not submit or retry either edit');
        assert.deepEqual(errors, []);
        console.log(`PASS Queue ${scenario}: late A outcome leaves B dialog and text untouched.`);
        continue;
      }
      const card = page.locator('[data-queued-id="original-native-row"]');
      const button = card.getByRole('button', {
        name: action === 'start' ? 'Send now' : 'Steer',
        exact: true
      });
      await button.waitFor();
      await page.locator('#message').fill('Keep this unrelated typed draft');
      await button.click();
      if (scenario === 'pending') {
        await firstMutation;
        if (await button.isEnabled()) await button.click();
        await page.clock.runFor(250);
        assert.equal(
          mutations.length,
          1,
          'An outstanding first request must block concurrent dispatch'
        );
        releaseFirst();
      }
      if (scenario === 'success')
        await page.locator('#notice').filter({ hasText: 'Response started.' }).waitFor();
      else if (scenario === 'validation')
        await page
          .locator('#notice')
          .filter({ hasText: 'Synthetic known validation refusal' })
          .waitFor();
      else
        await page.locator('#notice').filter({ hasText: 'Synthetic delivery uncertain' }).waitFor();
      assert.equal(mutations.length, 1);
      assert.equal(mutations[0].action, action);
      assert.equal(mutations[0].queuedId, 'original-native-row');
      assert.equal(mutations[0].queueRevision, nativeRevision);
      if (action === 'steer') assert.equal(mutations[0].expectedTurnId, activeTurn.id);
      await page.clock.runFor(2000);
      assert.equal(mutations.length, 1, 'No automatic resend after an uncertain result');
      if (scenario !== 'success')
        assert.doesNotMatch(
          await page.locator('#notice').textContent(),
          /Response started|Steer delivered/
        );
      if (scenario === 'pending') {
        assert.equal(
          await page.locator('#message').inputValue(),
          'Keep this unrelated typed draft'
        );
        console.log('PASS Pending first queue mutation blocks a concurrent second action.');
        continue;
      }
      if (scenario === 'revision' || scenario === 'validation' || scenario === 'retry-revision') {
        nativeRevision = 'b'.repeat(64);
        rows[0].input = [{ type: 'text', text: 'Revised synthetic instruction' }];
      }
      if (scenario === 'target' || scenario === 'retry-target')
        activeTurn = { id: 'replacement-native-turn' };
      if (scenario === 'retry-absent-row') rows.splice(0, rows.length);
      if (scenario === 'reopen' || scenario === 'independent-chat') {
        await page.locator('#back').click();
        await page
          .locator(
            '#threads button[data-id="' + (scenario === 'reopen' ? 'fixture' : 'other') + '"]'
          )
          .click();
        await page.locator('#queued-panel > summary').click();
      }
      await push(); // An unchanged native snapshot is not reconciliation.
      await page.clock.runFor(100);
      const retryButton = scenario.startsWith('retry-')
        ? page.getByRole('button', { name: 'Retry original action', exact: true })
        : scenario === 'independent-row'
          ? page
              .locator('[data-queued-id="independent-native-row"]')
              .getByRole('button', { name: 'Send now', exact: true })
          : button;
      if (scenario.startsWith('retry-')) {
        assert.equal(
          await retryButton.count(),
          1,
          'Uncertain work needs an explicit Retry original action control even when its native context changed or row disappeared'
        );
        assert.equal(
          await retryButton.isEnabled(),
          true,
          'Original receipt reconciliation must remain actionable'
        );
        assert.equal(mutations.length, 1, 'Showing reconciliation must not automatically resend');
      }
      if (await retryButton.isEnabled()) {
        await retryButton.click();
        let deadline;
        try {
          await Promise.race([
            secondMutation,
            new Promise((_, reject) => {
              deadline = setTimeout(
                () =>
                  reject(new Error('Enabled retry did not produce an observable receipt request')),
                5000
              );
            })
          ]);
        } finally {
          clearTimeout(deadline);
        }
        assert.equal(
          mutations.length,
          2,
          'An enabled retry must actually complete request preparation'
        );
      }
      if (scenario !== 'independent-chat')
        assert.equal(
          await page.locator('#message').inputValue(),
          'Keep this unrelated typed draft'
        );
      assert.deepEqual(errors, []);
      assert.ok(mutations.length <= 2);
      if (['validation', 'independent-row', 'independent-chat', 'success'].includes(scenario)) {
        assert.equal(
          mutations.length,
          2,
          'A genuinely independent/corrected action must remain usable'
        );
        assert.notEqual(mutations[1].requestId, mutations[0].requestId);
        if (scenario === 'validation') assert.equal(mutations[1].queueRevision, nativeRevision);
        if (scenario === 'independent-row')
          assert.equal(mutations[1].queuedId, 'independent-native-row');
        if (scenario === 'independent-chat')
          assert.deepEqual(mutationPaths, [
            '/api/threads/fixture/queue',
            '/api/threads/other/queue'
          ]);
      } else if (mutations.length === 2)
        assert.deepEqual(
          mutations[1],
          mutations[0],
          'A stale-card retry must preserve the exact original request identity, revision and target'
        );
      console.log(
        `PASS Queue ${action}/${scenario}: receipt identity and independent-action outcome preserved.`
      );
    } catch (error) {
      failures.push(new Error(`${action}/${scenario}: ${error.message}`, { cause: error }));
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
  assert.ok(path.basename(resolved).startsWith('queue-receipt-browser-'));
  await fs.rm(resolved, { recursive: true });
}
