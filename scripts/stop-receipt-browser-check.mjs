import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-receipt-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const scenario of [
    'same-turn-retry',
    'navigation-retry',
    'changed-target-retained',
    'pending-control',
    'new-stop-control',
    'reload-pending',
    'reload-uncertain',
    'reload-complete',
    'reload-late-snapshot',
    'reload-inventory-pending',
    'reopen-stale-inventory',
    'reopen-stale-inventory-error'
  ]) {
    let context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    });
    try {
      let page = await context.newPage();
      page.setDefaultTimeout(5000);
      const stops = [],
        receipts = new Map(),
        drafts = new Map(),
        errors = [];
      let selected = 'a',
        target = 'original-A-turn',
        send,
        revision = 0,
        effects = 0,
        firstObserved,
        releaseFirst;
      const observed = new Promise((r) => (firstObserved = r)),
        held = new Promise((r) => (releaseFirst = r));
      let recoveryState = scenario === 'reload-uncertain' ? 'uncertain' : 'pending',
        holdRecovery = false,
        releaseRecovery,
        recoveryObserved;
      const stopWaiters = new Map();
      async function waitStop(count) {
        if (stops.length >= count) return;
        let timer;
        try {
          await Promise.race([
            new Promise((resolve) => stopWaiters.set(count, resolve)),
            new Promise(
              (_, reject) =>
                (timer = setTimeout(
                  () => reject(Error('Expected decrypted Stop mutation ' + count)),
                  5000
                ))
            )
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      async function revealOriginalStop() {
        const retry = page.getByRole('button', {
          name: /retry original stop/i,
          includeHidden: true
        });
        await retry.waitFor({ state: 'attached' });
        const collapsed = page.locator('details:not([open])').filter({ has: retry });
        if (await collapsed.count()) await collapsed.locator('summary').click();
      }
      const origin = 'http://127.0.0.1:38941',
        threads = [
          { id: 'a', name: 'Synthetic A', cwd: 'fixture' },
          { id: 'b', name: 'Synthetic B', cwd: 'fixture' }
        ];
      const detail = (id = selected) => ({
        thread: threads.find((x) => x.id === id),
        controlled: true,
        activeTurn: { id: id === 'a' ? target : 'independent-B-turn' },
        goal: null,
        items: [],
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
      async function installPage() {
        page.on('pageerror', (e) => errors.push(e.message));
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
          if (/^\/api\/threads\/[ab]$/.test(url.pathname))
            return route.fulfill({ json: detail(url.pathname.at(-1)) });
          if (url.pathname === '/api/schedules') return route.fulfill({ json: { data: [] } });
          const asset = assets[url.pathname];
          assert.ok(asset, 'Unexpected synthetic route ' + url.pathname);
          return route.fulfill({
            contentType: asset[1],
            body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
          });
        });
        await page.routeWebSocket('**/api/live', (socket) => {
          const channel = new SecureChannel('server');
          send = async (f) => socket.send(Buffer.from(await channel.seal(f)));
          socket.onMessage(async (raw) => {
            if (!channel.ready) {
              socket.send(Buffer.from(await channel.handshake(raw)));
              return;
            }
            const f = await channel.open(raw);
            if (f.subscribe !== undefined) {
              selected = f.subscribe;
              if (selected) await push();
              return send({ id: f.id, result: { threadId: selected } });
            }
            if (/^\/api\/threads\/[ab]\/stop$/.test(f.path)) {
              stops.push({ path: f.path, body: structuredClone(f.body) });
              stopWaiters.get(stops.length)?.();
              const prior = receipts.get(f.body.requestId);
              if (prior) {
                recoveryState = 'complete';
                assert.deepEqual(prior.request, stops.at(-1));
                return send({ id: f.id, result: prior.result });
              }
              effects++;
              const result = { status: 'stopped', turnId: f.body.turnId };
              receipts.set(f.body.requestId, { request: structuredClone(stops.at(-1)), result });
              firstObserved();
              if (scenario === 'pending-control') await held;
              if (scenario.endsWith('control')) return send({ id: f.id, result });
              return send({
                id: f.id,
                error: 'Synthetic Stop delivery unknown',
                status: 503,
                code: 'delivery_unknown'
              });
            }
            if (f.path?.endsWith('/stop-attempts')) {
              const state = recoveryState;
              const result = {
                data: [...receipts.values()]
                  .filter(
                    (value) => value.request.path === f.path.replace('/stop-attempts', '/stop')
                  )
                  .map((value) => ({
                    threadId: 'a',
                    body: value.request.body,
                    receipt: { state, ...(state === 'complete' ? { result: value.result } : {}) }
                  }))
              };
              if (holdRecovery) {
                holdRecovery = false;
                recoveryObserved?.();
                await new Promise((resolve) => (releaseRecovery = resolve));
                if (scenario === 'reopen-stale-inventory-error')
                  return send({
                    id: f.id,
                    error: 'Synthetic retired inventory read failed',
                    status: 503,
                    code: 'request_failed'
                  });
              }
              await send({ id: f.id, result });
              if (
                scenario === 'reload-late-snapshot' &&
                state === 'pending' &&
                recoveryState === 'complete'
              ) {
                threads[0].name = 'Synthetic A settled';
                await push();
              }
              return;
            }
            if (f.path?.endsWith('/composer-attempts'))
              return send({ id: f.id, result: { intents: [] } });
            if (f.path?.endsWith('/draft')) {
              if (f.body)
                drafts.set(f.path, {
                  ...structuredClone(f.body),
                  revision: 'saved-' + drafts.size,
                  nativeSync: 'unavailable'
                });
              return send({ id: f.id, result: { draft: drafts.get(f.path) || null } });
            }
            return send({
              id: f.id,
              result: /^\/api\/threads\/[ab]$/.test(f.path)
                ? detail(f.path.at(-1))
                : { data: f.path.startsWith('/api/threads?') ? threads : [] }
            });
          });
        });
      }
      await installPage();
      await page.goto(origin + '/?chat=a');
      await page.locator('#stop').waitFor({ state: 'visible' });
      await page.locator('#stop').click();
      await observed;
      if (scenario === 'pending-control') {
        assert.equal(await page.locator('#stop').isDisabled(), true);
        assert.equal(stops.length, 1);
        releaseFirst();
        await page.locator('#notice').filter({ hasText: 'Stop requested.' }).waitFor();
        assert.equal(effects, 1);
        console.log('PASS pending Stop blocks a duplicate while original response is held');
        continue;
      }
      await page
        .locator('#notice')
        .filter({
          hasText:
            scenario === 'new-stop-control' ? 'Stop requested.' : 'Synthetic Stop delivery unknown'
        })
        .waitFor();
      assert.equal(stops.length, 1, 'Unknown Stop never auto-resends');
      assert.equal(stops[0].body.turnId, 'original-A-turn');
      if (scenario.startsWith('reopen-stale-inventory')) {
        holdRecovery = true;
        const captured = new Promise((resolve) => (recoveryObserved = resolve));
        await send({ event: { method: 'bridge/stopAttemptsChanged', params: { threadId: 'a' } } });
        await Promise.race([
          captured,
          new Promise((_, reject) =>
            setTimeout(() => reject(Error('Expected held old A inventory')), 5000)
          )
        ]);
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="b"]').click();
        await page.locator('#message').fill('Independent B draft while A inventory waits');
        const externalBody = {
          requestId: 'synthetic_external_stop_12345',
          turnId: 'external-A-turn'
        };
        receipts.set(externalBody.requestId, {
          request: { path: '/api/threads/a/stop', body: externalBody },
          result: { status: 'stopped', turnId: externalBody.turnId }
        });
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="a"]').click();
        await page.locator('#stop').waitFor({ state: 'visible' });
        releaseRecovery();
        const externalCard = page.locator(
          'article[data-request-id="synthetic_external_stop_12345"]'
        );
        await externalCard.waitFor({ state: 'attached' });
        assert.equal(
          stops.length,
          1,
          'Returning A inventory refresh must never automatically Stop'
        );
        assert.equal(receipts.size, 2, 'A fresh read must retain old and external Stop records');
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="b"]').click();
        await page.waitForFunction(
          () =>
            document.getElementById('message').value ===
            'Independent B draft while A inventory waits'
        );
        console.log(
          'PASS reopen-stale-inventory rereads after a stale held response and retains external Stop'
        );
        continue;
      }
      if (scenario.startsWith('reload-')) {
        const original = structuredClone(stops[0]);
        await context.close();
        target = 'replacement-A-turn';
        context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
          serviceWorkers: 'block'
        });
        page = await context.newPage();
        page.setDefaultTimeout(5000);
        await installPage();
        if (scenario === 'reload-inventory-pending') {
          target = 'original-A-turn';
          holdRecovery = true;
          const captured = new Promise((resolve) => (recoveryObserved = resolve));
          await page.goto(origin + '/?chat=a');
          await Promise.race([
            captured,
            new Promise((_, reject) =>
              setTimeout(() => reject(Error('Expected held initial Stop inventory')), 5000)
            )
          ]);
          await page.locator('#stop').waitFor({ state: 'visible' });
          await page.locator('#stop').click({ force: true });
          await page.locator('#stop').click({ force: true });
          await page.evaluate(
            () =>
              new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          );
          assert.equal(stops.length, 1, 'Click during inventory recovery must not send a new Stop');
          releaseRecovery();
          await waitStop(2);
          assert.deepEqual(
            stops[1],
            original,
            'After inventory recovery the explicit retry must reuse original ID/body'
          );
          assert.equal(effects, 1);
          console.log(
            'PASS reload-inventory-pending gates fresh Stop until original inventory is current'
          );
          continue;
        }
        await page.goto(origin + '/?chat=b');
        await page.locator('#message').fill('Independent fresh-context B draft');
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="a"]').click();
        await page.locator('#stop').waitFor({ state: 'visible' });
        const retry = page.getByRole('button', { name: /retry original stop/i });
        await revealOriginalStop();
        await retry.waitFor();
        assert.equal(stops.length, 1, 'Reload must not automatically send an unresolved Stop');
        if (scenario === 'reload-complete') {
          recoveryState = 'complete';
          await send({
            event: { method: 'bridge/stopAttemptsChanged', params: { threadId: 'a' } }
          });
          await retry.waitFor({ state: 'hidden' });
          assert.equal(stops.length, 1, 'Completed Stop recovery must not issue another Stop');
        } else {
          if (scenario === 'reload-late-snapshot') {
            holdRecovery = true;
            const observedRecovery = new Promise((resolve) => (recoveryObserved = resolve));
            await send({
              event: { method: 'bridge/stopAttemptsChanged', params: { threadId: 'a' } }
            });
            await Promise.race([
              observedRecovery,
              new Promise((_, reject) =>
                setTimeout(() => reject(Error('Expected encrypted recovery read')), 5000)
              )
            ]);
          }
          await retry.click();
          await waitStop(2);
          assert.deepEqual(
            stops[1],
            original,
            'Reload retry must retain originalID+target, not currentturn'
          );
          assert.equal(effects, 1);
          if (scenario === 'reload-late-snapshot') {
            await retry.waitFor({ state: 'hidden' });
            releaseRecovery();
            await page.getByRole('heading', { name: 'Synthetic A settled', exact: true }).waitFor();
            assert.equal(
              await retry.count(),
              0,
              'Late pending snapshot cannot resurrect completed Stop'
            );
          }
        }
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="b"]').click();
        await page.waitForFunction(
          () => document.getElementById('message').value === 'Independent fresh-context B draft'
        );
        assert.deepEqual(errors, []);
        console.log(
          'PASS ' +
            scenario +
            ' restores originalStop with no automatic mutation and preserves B draft'
        );
        continue;
      }
      if (scenario === 'navigation-retry') {
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="b"]').click();
        await page.locator('#message').fill('Independent unsent B draft');
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="a"]').click();
        await page.locator('#stop').waitFor({ state: 'visible' });
      }
      if (scenario === 'changed-target-retained' || scenario === 'new-stop-control') {
        target = 'replacement-A-turn';
        threads[0].name = 'Synthetic A replacement';
        await push();
        await page.getByRole('heading', { name: 'Synthetic A replacement', exact: true }).waitFor();
      }
      if (scenario === 'changed-target-retained') {
        const retry = page.getByRole('button', { name: /retry original stop/i });
        await revealOriginalStop();
        assert.equal(
          await retry.count(),
          1,
          'Changed native turn needs an explicit original Stop retry distinct from new Stop'
        );
        await retry.click();
      } else await page.locator('#stop').click();
      await page
        .locator('#notice')
        .filter({
          hasText:
            scenario === 'new-stop-control'
              ? 'Stop requested.'
              : /Stop requested|Synthetic Stop delivery unknown/
        })
        .waitFor();
      // The enabled action must produce a decrypted mutation; a silent no-op cannot pass.
      await waitStop(2);
      await page.waitForFunction(() => !document.getElementById('stop').disabled);
      assert.equal(stops.length, 2);
      if (scenario === 'new-stop-control') {
        assert.equal(stops[1].body.turnId, 'replacement-A-turn');
        assert.notEqual(stops[1].body.requestId, stops[0].body.requestId);
        assert.equal(effects, 2);
        console.log(
          'PASS confirmed old Stop and explicit new-turn Stop have independent identities'
        );
        continue;
      }
      assert.deepEqual(
        stops[1],
        stops[0],
        'Explicit original Stop retry must preserve full original request ID and turn target'
      );
      assert.equal(effects, 1, 'Cached retry cannot create a second backend Stop effect');
      if (scenario === 'navigation-retry') {
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="b"]').click();
        await page.waitForFunction(
          () => document.getElementById('message').value === 'Independent unsent B draft'
        );
      }
      assert.deepEqual(errors, []);
      console.log(
        'PASS ' +
          scenario +
          ' retains exact original Stop identity without draft loss or retargeting'
      );
    } catch (error) {
      failures.push(new Error(scenario + ': ' + error.message, { cause: error }));
      console.error('FAIL ' + scenario + ': ' + error.message.split('\n')[0]);
    } finally {
      await context.close();
    }
  }
  if (failures.length)
    throw new AggregateError(failures, failures.map((x) => x.message).join('\n'));
} finally {
  await browser?.close();
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('stop-receipt-browser-'));
  await fs.rm(resolved, { recursive: true });
}
