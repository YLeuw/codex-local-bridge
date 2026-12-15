import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-receipt-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const failures = [];
  for (const scenario of [
    'edit-retry',
    'edit-replaced',
    'pause-navigation-retry',
    'resume-retry',
    'delete-retry',
    'edit-changed-budget',
    'edit-confirmed-new-intent',
    'edit-pending',
    'edit-stale-success',
    'edit-stale-error',
    'resume-stale-success',
    'resume-stale-error'
  ]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    });
    try {
      const page = await context.newPage();
      // Browser setup is separate from the five-second request observation.

      const [action] = scenario.split('-');
      const attempts = [],
        receipts = new Map(),
        errors = [];
      let selected = 'a',
        send,
        revision = 0,
        marker = '';
      const first = Promise.withResolvers(),
        second = Promise.withResolvers();
      const stale = scenario.includes('-stale-');
      const held = stale || scenario.endsWith('-pending');
      const lost = 'Synthetic goal delivery unknown';
      const observe = async (promise) => {
        let timer;
        try {
          await Promise.race([
            promise,
            new Promise(
              (_, reject) => (timer = setTimeout(() => reject(Error('Missing goal request')), 5000))
            )
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      const origin = 'http://127.0.0.1:38947',
        threads = [
          { id: 'a', name: 'Synthetic A', cwd: 'fixture' },
          { id: 'b', name: 'Synthetic B', cwd: 'fixture' }
        ];
      const detail = (id = selected) => ({
        thread: threads.find((x) => x.id === id),
        controlled: true,

        activeTurn: null,
        goalRevision: 'version-' + id + marker,
        goal: {
          objective: 'Original ' + id + marker,
          status: action === 'resume' ? 'paused' : 'active',
          tokenBudget: 100
        },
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

            if (/^\/api\/threads\/[ab]\/(goal|resume-goal)$/.test(f.path)) {
              const request = { path: f.path, body: f.body };
              attempts.push(request);
              if (!receipts.has(f.body.requestId)) receipts.set(f.body.requestId, request);
              if (attempts.length === 1) {
                first.resolve(f.id);
                if (scenario === 'edit-replaced')
                  return send({ id: f.id, status: 409, code: 'goal_revision_conflict', error: 'Goal changed' });
                if (held) return;
                if (scenario === 'edit-confirmed-new-intent')
                  return send({ id: f.id, result: { threadId: 'a', status: 'edit' } });
                return send({ id: f.id, error: lost, status: 503, code: 'delivery_unknown' });
              }
              await send({
                id: f.id,
                result: { threadId: 'a', status: action === 'resume' ? 'goal_resumed' : action }
              });
              second.resolve();
              return;
            }
            if (f.path?.endsWith('-attempts')) return send({ id: f.id, result: { intents: [] } });
            if (f.path?.endsWith('/draft')) return send({ id: f.id, result: { draft: null } });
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

      const edit = async () => {
        const panel = page.locator('#goal-panel');
        if (!(await panel.evaluate((el) => el.open))) await panel.locator('summary').click();
        if (action === 'edit') {
          await page.locator('#edit-goal').click();
          await page.locator('#goal-text').fill('Edited ' + selected);
          await page.locator('#goal-budget').fill('250');
        }
      };
      const navigate = async (id) => {
        await page.locator('#back').focus();
        await page.keyboard.press('Enter');
        await page.locator('#threads button[data-id="' + id + '"]').click();
        await page
          .locator('#goal-summary')
          .filter({ hasText: 'Original ' + id })
          .waitFor();
      };
      const button =
        action === 'edit'
          ? page.getByRole('button', { name: 'Save', exact: true })
          : page.locator('#' + action + '-goal');
      await page.locator('#goal-summary').filter({ hasText: 'Original a' }).waitFor();
      await edit();
      if (scenario === 'edit-replaced') {
        marker = ' replaced';
        await push();
        await page.locator('#goal-summary').filter({ hasText: 'Original a replaced' }).waitFor({ state: 'attached' });
      }
      await button.click();
      await observe(first.promise);
      const id = await first.promise;
      assert.equal(
        attempts[0].path,
        '/api/threads/a/' + (action === 'resume' ? 'resume-goal' : 'goal')
      );
      assert.ok(attempts[0].body.requestId);
      assert.equal(attempts[0].body.expectedRevision, 'version-a');
      if (action !== 'resume') assert.equal(attempts[0].body.action, action);
      if (scenario === 'edit-replaced') {
        await page.locator('#goal-error').filter({ hasText: 'Goal changed' }).waitFor();
        assert.equal(await page.locator('#goal-text').inputValue(), 'Edited a');
        assert.equal(attempts.length, 1);
      } else if (scenario === 'edit-confirmed-new-intent') {
        await page.locator('#goal-dialog').waitFor({ state: 'hidden' });
        await edit();
        await button.click();
        await observe(second.promise);
        assert.equal(receipts.size, 2, 'Confirmed edit retained a retired request ID');
      } else if (scenario === 'edit-pending') {
        assert.equal(await button.isDisabled(), true, 'Save enabled during outstanding edit');
      } else if (stale) {
        if (action === 'edit') await page.locator('#cancel-goal').click();
        await navigate('b');
        await edit();
        await send(
          scenario.endsWith('error')
            ? { id, error: lost, status: 503, code: 'delivery_unknown' }
            : {
                id,
                result: { threadId: 'a', status: action === 'resume' ? 'goal_resumed' : action }
              }
        );
        // A later encrypted event establishes that the previous response has been processed.
        marker = ' settled';
        await push();
        await page.locator('#goal-summary').filter({ hasText: 'Original b settled' }).waitFor();
        if (action === 'edit') {
          assert.ok(
            await page.locator('#goal-dialog').isVisible(),
            'Late A result closed the B editor'
          );
          assert.equal(await page.locator('#goal-text').inputValue(), 'Edited b');
          assert.equal(
            await page.locator('#goal-error').textContent(),
            '',
            'Late A error entered the B editor'
          );
        }
        assert.doesNotMatch(
          await page.locator('#notice').textContent(),
          /Synthetic goal delivery unknown|Goal resumed on your PC/,
          'Late A notice appeared in B'
        );
        assert.equal(attempts.length, 1);
      } else {
        await page
          .locator(action === 'edit' ? '#goal-error' : '#notice')
          .filter({ hasText: lost })
          .waitFor();
        if (scenario.includes('navigation')) {
          await navigate('b');
          await navigate('a');
          await edit();
        }
        const changed = scenario.endsWith('changed-budget');
        if (changed) await page.locator('#goal-budget').fill('251');
        assert.equal(attempts.length, 1, 'Unknown goal action auto-replayed');
        // The temporary error notice covers the Resume button on a narrow phone.
        await button.press('Enter');
        await observe(second.promise);
        assert.equal(attempts.length, 2);
        if (changed) {
          assert.equal(attempts[1].body.tokenBudget, 251);
          assert.equal(receipts.size, 2, 'Changed goal budget reused the old receipt');
        } else {
          assert.equal(receipts.size, 1, 'Explicit retry duplicated the goal mutation');
          assert.deepEqual(attempts[1], attempts[0]);
        }
      }
      assert.deepEqual(errors, []);
      console.log('PASS ' + scenario);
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
  assert.ok(path.basename(resolved).startsWith('goal-receipt-browser-'));
  await fs.rm(resolved, { recursive: true });
}
