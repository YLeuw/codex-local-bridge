import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-new-intent-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const scenario of [
    'same-turn-new-intent',
    'held-new-intent',
    'held-new-navigation',
    'held-new-target-change',
    'goal-only-new-intent',
    'held-new-target-independence'
  ]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const origin = 'http://127.0.0.1:38945',
        stops = [],
        receipts = new Map(),
        drafts = new Map(),
        errors = [];
      const threads = [
        { id: 'a', name: 'Synthetic A', cwd: 'fixture' },
        { id: 'b', name: 'Synthetic B', cwd: 'fixture' }
      ];
      const goalOnly = scenario === 'goal-only-new-intent';
      const expectedTarget = goalOnly ? null : 'still-active-A-turn';
      const newActionLabel = goalOnly ? 'Pause current goal' : 'Stop current response';
      let selected = 'a',
        targetA = 'still-active-A-turn',
        send,
        revision = 0,
        effects = 0,
        releaseNew;
      const heldNew = new Promise((resolve) => (releaseNew = resolve));
      const waiters = new Map();
      async function waitStop(count) {
        if (stops.length >= count) return;
        let timer;
        try {
          await Promise.race([
            new Promise((resolve) => waiters.set(count, resolve)),
            new Promise(
              (_, reject) =>
                (timer = setTimeout(() => reject(Error('Expected decrypted Stop ' + count)), 5000))
            )
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const detail = (id = selected) => ({
        thread: threads.find((t) => t.id === id),
        controlled: true,
        activeTurn:
          id === 'a' && goalOnly ? null : { id: id === 'a' ? targetA : 'independent-B-turn' },
        goal: id === 'a' && goalOnly ? { status: 'active', objective: 'Synthetic goal' } : null,
        items: [],
        turns: [],
        approvals: [],
        queue: { data: [], nextCursor: null }
      });
      const push = () =>
        send({
          event: {
            method: 'bridge/threadSnapshot',
            streamId: 'synthetic',
            revision: ++revision,
            params: { threadId: selected, detail: detail() }
          }
        });
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/*', async (route) => {
        const url = new URL(route.request().url());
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
        const asset = assets[url.pathname];
        assert.ok(asset, 'Unexpected fixture route ' + url.pathname);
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
          if (frame.subscribe !== undefined) {
            selected = frame.subscribe;
            if (selected) await push();
            return send({ id: frame.id, result: { threadId: selected } });
          }
          if (frame.path?.endsWith('/stop-attempts'))
            return send({
              id: frame.id,
              result: {
                data: [...receipts.values()]
                  .filter((r) => r.path === frame.path.replace('/stop-attempts', '/stop'))
                  .map((r) => ({ threadId: 'a', body: r.body, receipt: r.receipt }))
              }
            });
          if (frame.path?.endsWith('/stop')) {
            stops.push({ path: frame.path, body: structuredClone(frame.body) });
            waiters.get(stops.length)?.();
            const previous = receipts.get(frame.body.requestId);
            if (previous) {
              assert.deepEqual(
                frame.body,
                previous.body,
                'A receipt retry must retain its complete original body'
              );
              if (previous.receipt.state === 'complete')
                return send({ id: frame.id, result: previous.receipt.result });
              return send({
                id: frame.id,
                error: 'Synthetic original Stop remains uncertain',
                status: 503,
                code: 'delivery_unknown'
              });
            }
            const record = {
              path: frame.path,
              body: structuredClone(frame.body),
              receipt: { state: 'uncertain' }
            };
            receipts.set(frame.body.requestId, record);
            if (receipts.size === 1)
              return send({
                id: frame.id,
                error: 'Synthetic original Stop remains uncertain',
                status: 503,
                code: 'delivery_unknown'
              });
            effects++;
            if (scenario.startsWith('held-new-') && receipts.size === 2) await heldNew;
            const result = {
              threadId: 'a',
              turnId: frame.body.turnId,
              status: goalOnly ? 'goal_paused' : 'stop_requested',
              goalPaused: goalOnly
            };
            record.receipt = { state: 'complete', result };
            await send({ id: frame.id, result });
            if (scenario === 'held-new-navigation') {
              threads[1].name = 'Synthetic B settled';
              await push();
            }
            return;
          }
          if (frame.path?.endsWith('/draft')) {
            if (frame.body)
              drafts.set(frame.path, {
                ...structuredClone(frame.body),
                revision: 'saved-' + drafts.size,
                nativeSync: 'unavailable'
              });
            return send({ id: frame.id, result: { draft: drafts.get(frame.path) || null } });
          }
          if (frame.path?.endsWith('/composer-attempts'))
            return send({ id: frame.id, result: { intents: [] } });
          return send({
            id: frame.id,
            result: /^\/api\/threads\/[ab]$/.test(frame.path)
              ? detail(frame.path.at(-1))
              : { data: frame.path.startsWith('/api/threads?') ? threads : [] }
          });
        });
      });
      await page.goto(origin + '/?chat=a');
      await page.locator('#stop').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
      assert.equal(
        await page.getByRole('button', { name: newActionLabel, exact: true }).count(),
        0,
        'The new-intent option must not be an always-visible alternative'
      );
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
      await page.locator('#stop').click();
      await waitStop(1);
      await page
        .locator('#notice')
        .filter({ hasText: 'Synthetic original Stop remains uncertain' })
        .waitFor();
      const original = structuredClone(stops[0]);
      await page.locator('#stop').click();
      await waitStop(2);
      await page.waitForFunction(() => !document.getElementById('stop').disabled);
      assert.deepEqual(stops[1], original, 'Normal retry must keep old ID and still-active target');
      assert.equal(effects, 0);
      assert.equal(receipts.get(original.body.requestId).receipt.state, 'uncertain');
      console.log(
        'PASS ' + scenario + ' baseline original retry stays uncertain with no new effect'
      );
      await page.locator('#back').focus();
      await page.keyboard.press('Enter');
      await page.locator('#threads button[data-id="b"]').click();
      await page.locator('#message').fill('Independent B draft survives deliberate new Stop');
      await page.locator('#back').focus();
      await page.keyboard.press('Enter');
      await page.locator('#threads button[data-id="a"]').click();
      await page.locator('#stop').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
      const newIntent = page.getByRole('button', { name: newActionLabel, exact: true });
      await newIntent.waitFor();
      await newIntent.click();
      await waitStop(3);
      assert.equal(stops[2].body.turnId, expectedTarget);
      assert.notEqual(stops[2].body.requestId, original.body.requestId);
      assert.equal(stops[2].path, original.path);
      if (scenario === 'held-new-target-independence') {
        targetA = 'replacement-A-turn';
        threads[0].name = 'Synthetic A replacement';
        await push();
        await page.getByRole('heading', { name: 'Synthetic A replacement', exact: true }).waitFor();
        assert.equal(
          stops.length,
          3,
          'A new active target must not automatically issue another Stop'
        );
        assert.equal(
          await page.locator('#stop').isDisabled(),
          false,
          'A pending Stop for the old target must not block an explicit Stop for the replacement response'
        );
        await page.locator('#stop').click();
        await waitStop(4);
        assert.equal(stops[3].body.turnId, 'replacement-A-turn');
        assert.notEqual(stops[3].body.requestId, original.body.requestId);
        assert.notEqual(stops[3].body.requestId, stops[2].body.requestId);
        await page.locator('#notice').filter({ hasText: 'Stop requested.' }).waitFor();
        assert.equal(effects, 2);
        releaseNew();
        await page
          .locator('#notice')
          .filter({ hasText: /earlier response/i })
          .waitFor();
        assert.equal(stops.length, 4, 'The late old ACK must not issue another action');
        assert.equal(receipts.get(original.body.requestId).receipt.state, 'uncertain');
        assert.deepEqual(stops[2].body, {
          requestId: stops[2].body.requestId,
          turnId: 'still-active-A-turn'
        });
        assert.deepEqual(errors, []);
        console.log(
          'PASS held-new-target-independence leaves explicit replacement Stop available without retargeting old requests'
        );
        continue;
      }
      if (scenario === 'held-new-navigation' || scenario === 'held-new-target-change') {
        if (scenario === 'held-new-navigation') {
          await page.locator('#back').focus();
          await page.keyboard.press('Enter');
          await page.locator('#threads button[data-id="b"]').click();
          await page.locator('#message').fill('New B draft typed while A Stop is pending');
        }
        targetA = 'replacement-A-turn';
        await push();
        assert.equal(
          stops.length,
          3,
          'A pending new Stop must not send automatically on navigation or target replacement'
        );
        releaseNew();
        if (scenario === 'held-new-navigation') {
          await page.getByRole('heading', { name: 'Synthetic B settled', exact: true }).waitFor();
          assert.equal(
            await page.locator('#message').inputValue(),
            'New B draft typed while A Stop is pending'
          );
          await page.locator('#back').focus();
          await page.keyboard.press('Enter');
          await page.locator('#threads button[data-id="a"]').click();
        } else {
          await page.locator('#notice').filter({ hasText: 'Stop requested.' }).waitFor();
          await page
            .locator('#notice')
            .filter({ hasText: /earlier response/i })
            .waitFor();
          assert.equal(
            await page.locator('#run-state').textContent(),
            'Running',
            'An earlier response ACK must not imply the replacement stopped'
          );
        }
        assert.equal(effects, 1);
        assert.equal(receipts.size, 2);
        assert.equal(receipts.get(original.body.requestId).receipt.state, 'uncertain');
        const oldCard = page.locator(`article[data-request-id="${original.body.requestId}"]`);
        await oldCard.waitFor({ state: 'attached' });
        const collapsed = page.locator('details:not([open])').filter({ has: oldCard });
        if (await collapsed.count()) await collapsed.locator('summary').click();
        await oldCard.getByRole('button', { name: 'Retry original Stop', exact: true }).click();
        await waitStop(4);
        assert.deepEqual(
          stops[3],
          original,
          'Late completion must not rewrite the old request to a replacement turn'
        );
        assert.equal(effects, 1);
        assert.deepEqual(errors, []);
        console.log(
          'PASS ' +
            scenario +
            ' retains captured target and original receipt across late completion'
        );
        continue;
      }
      if (scenario === 'held-new-intent') {
        assert.equal(
          await page.locator('#stop').isDisabled(),
          true,
          'Original retry must wait while a same-target new Stop is pending'
        );
        if (!(await newIntent.isVisible()))
          await page.getByRole('button', { name: 'More actions', exact: true }).click();
        assert.equal(
          await newIntent.isDisabled(),
          true,
          'Held new Stop must not admit another new intent'
        );
        await newIntent.click({ force: true });
        assert.equal(stops.length, 3);
        await page.getByRole('button', { name: 'More actions', exact: true }).click();
        releaseNew();
      }
      await page.locator('#notice').filter({ hasText: 'Stop requested.' }).waitFor();
      assert.equal(effects, 1);
      assert.equal(receipts.size, 2);
      assert.equal(
        receipts.get(original.body.requestId).receipt.state,
        'uncertain',
        'A new deliberate Stop must not discard the old uncertain receipt'
      );
      const retainedCard = page.locator(`article[data-request-id="${original.body.requestId}"]`);
      await retainedCard.waitFor({ state: 'attached' });
      const retainedPanel = page.locator('details:not([open])').filter({ has: retainedCard });
      if (await retainedPanel.count()) await retainedPanel.locator('summary').click();
      assert.equal(
        await retainedCard.isVisible(),
        true,
        'The earlier uncertain Stop remains visible in its saved panel'
      );
      await page.locator('#stop').click();
      await waitStop(4);
      assert.deepEqual(
        stops[3],
        original,
        'The original uncertain receipt remains explicitly retryable'
      );
      assert.equal(effects, 1);
      await page.locator('#back').focus();
      await page.keyboard.press('Enter');
      await page.locator('#threads button[data-id="b"]').click();
      await page.waitForFunction(
        () =>
          document.getElementById('message').value ===
          'Independent B draft survives deliberate new Stop'
      );
      assert.deepEqual(errors, []);
      console.log(
        'PASS ' +
          scenario +
          ' creates one explicit fresh Stop while retaining original receipt and B draft'
      );
    } catch (error) {
      failures.push(new Error(scenario + ': ' + error.message, { cause: error }));
      console.error('BEFORE ' + scenario + ': ' + error.message.split('\n')[0]);
    } finally {
      await context.close();
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      'New-feature BEFORE characterization: missing deliberate Stop-current action'
    );
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('stop-new-intent-browser-'));
  await fs.rm(resolved, { recursive: true });
}
