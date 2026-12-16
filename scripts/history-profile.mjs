import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';

// Targets are for the fixture, independent of the measured baseline. Desktop
// WebKit cannot establish physical iPhone performance or VoiceOver behavior.
const budgets = { maxFrameMs: 250, scrollP95Ms: 50, deltaMs: 150, anchorPx: 4, elements: 50000 };
const origin = 'http://127.0.0.1:38919';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'history-profile-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
const thread = { id: 'fixture', name: 'Synthetic history', cwd: 'fixture' };
function item(i) {
  const id = 'row-' + i;
  if (i === 0)
    return {
      id,
      type: 'userMessage',
      content: [{ type: 'text', text: 'Inspect the sample history' }]
    };
  if (i === 1) return { id, type: 'imageView' };
  if (i === 2 || i % 3 === 0)
    return { id, type: 'agentMessage', text: 'Observation ' + i + ' about a synthetic build.' };
  return {
    id,
    type: 'commandExecution',
    command: 'echo sample-' + i,
    status: 'completed',
    exitCode: 0,
    aggregatedOutput: i % 50 === 1 ? 'sample output line\n'.repeat(800) : 'completed ' + i
  };
}
function rows(end) {
  return Array.from({ length: 100 }, (_, j) => ({ item: item(end - 1 - j) }));
}
const detail = () => ({
  thread,
  controlled: true,
  activeTurn: { id: 'running' },
  items: rows(10000),
  approvals: [],
  turns: [],
  queue: { data: [] },
  nextCursor: '9900',
  historyView: 'full'
});
const imageGate = Promise.withResolvers();
let browser;
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  browser = await webkit.launch();
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block'
  });
  page.setDefaultTimeout(90000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  let send,
    pages = 0,
    sockets = 0;
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url()),
      p = url.pathname;
    if (url.origin !== origin) {
      errors.push('External request');
      return route.abort();
    }
    if (p === '/api/threads/fixture/media/row-1/0') {
      await imageGate.promise;
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="green"/></svg>'
      });
    }
    if (p === '/api/status')
      return route.fulfill({
        json: {
          backendReady: true,
          hostname: 'fixture',
          workspaces: ['fixture'],
          serverNow: new Date(),
          buildId
        }
      });
    if (p === '/api/threads/fixture') return route.fulfill({ json: detail() });
    if (p.startsWith('/api/'))
      return route.fulfill({ json: { data: p === '/api/threads' ? [thread] : [] } });
    const asset = assets[p];
    if (!asset) {
      errors.push('Missing fixture asset ' + p);
      return route.abort();
    }
    return route.fulfill({
      contentType: asset[1],
      body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
    });
  });
  await page.routeWebSocket('**/api/live', (socket) => {
    sockets++;
    const channel = new SecureChannel('server');
    send = async (frame) => socket.send(Buffer.from(await channel.seal(frame)));
    socket.onMessage(async (raw) => {
      try {
        if (!channel.ready) {
          socket.send(Buffer.from(await channel.handshake(raw)));
          return;
        }
        const frame = await channel.open(raw);
        if (frame.subscribe !== undefined) {
          await send({ id: frame.id, result: { threadId: frame.subscribe } });
          if (frame.subscribe)
            await send({
              event: {
                method: 'bridge/threadSnapshot',
                streamId: 'fixture',
                revision: 1,
                params: { threadId: 'fixture', detail: detail() }
              }
            });
          return;
        }
        const url = new URL(frame.path, origin);
        let result = { data: url.pathname === '/api/threads' ? [thread] : [] };
        if (url.pathname.endsWith('/history')) {
          const end = Number(url.searchParams.get('cursor'));
          assert.equal(end, 9900 - 100 * pages++);
          result = {
            items: rows(end),
            nextCursor: end === 100 ? null : String(end - 100),
            historyView: 'full',
            streamId: 'fixture',
            revision: 1
          };
        } else if (url.pathname.endsWith('/composer-attempts')) result = { intents: [] };
        else if (url.pathname === '/api/threads/fixture') result = detail();
        await send({ id: frame.id, result });
      } catch (error) {
        errors.push(error.message);
      }
    });
  });
  await page.goto(origin + '/?chat=fixture');
  await page.locator('[data-item="row-9999"]').waitFor();
  await page.evaluate(() => {
    let last = performance.now();
    window.framesMs = [];
    function sample(now) {
      window.framesMs.push(now - last);
      last = now;
      if (window.framesMs.length < 20000) requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
    window.started = performance.now();
    document.getElementById('older').click();
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-item="row-0"]') &&
      document.getElementById('older').hidden &&
      !document.getElementById('older').disabled
  );
  const info = await page.evaluate(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    await frame();
    const list = document.getElementById('message-items'),
      panel = document.getElementById('messages');
    const y = (id) =>
      document.querySelector('[data-item="row-' + id + '"]').getBoundingClientRect().top -
      panel.getBoundingClientRect().top;
    const result = {
      loadMs: performance.now() - window.started,
      maxFrameMs: Math.max(...window.framesMs),
      promptTop: y(0),
      rows: list.children.length,
      elements: list.querySelectorAll('*').length
    };
    panel.scrollTop += y(2) - 20;
    await frame();
    result.before = y(2);
    return result;
  });
  imageGate.resolve();
  await page.waitForFunction(
    () => document.querySelector('[data-item="row-1"] img')?.naturalWidth > 0
  );
  const scroll = await page.evaluate(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    await frame();
    const panel = document.getElementById('messages');
    const after =
      document.querySelector('[data-item="row-2"]').getBoundingClientRect().top -
      panel.getBoundingClientRect().top;
    const times = [];
    let last = await frame();
    for (let i = 0; i < 60; i++) {
      panel.scrollTop += 240;
      const now = await frame();
      times.push(now - last);
      last = now;
    }
    const input = document.getElementById('message');
    input.focus();
    input.value = 'Synthetic draft';
    input.setSelectionRange(2, 7);
    window.deltaStart = performance.now();
    return { after, scrollP95Ms: times.sort((a, b) => a - b)[56] };
  });
  await send({
    event: {
      method: 'item/agentMessage/delta',
      streamId: 'fixture',
      revision: 2,
      params: { threadId: 'fixture', itemId: 'row-9999', delta: ' updated' }
    }
  });
  await page.waitForFunction(() =>
    document.querySelector('[data-item="row-9999"] .body')?.textContent.endsWith(' updated')
  );
  const deltaMs = await page.evaluate(() => {
    const input = document.getElementById('message');
    if (document.activeElement !== input || input.selectionStart !== 2 || input.selectionEnd !== 7)
      throw Error('Composer selection changed');
    return performance.now() - window.deltaStart;
  });
  assert.equal(info.rows, 10000);
  const measurements = {
    ...info,
    ...scroll,
    deltaMs,
    anchorPx: Math.abs(info.before - scroll.after)
  };
  const exceeded = Object.keys(budgets).filter((key) => measurements[key] > budgets[key]);
  console.log(JSON.stringify({ measurements, budgets, exceeded, pages, sockets }));
  assert.ok(info.elements <= budgets.elements, 'Bound the number of retained elements');
  assert.ok(
    Math.abs(info.before - scroll.after) <= budgets.anchorPx,
    'Delayed image moved the reading anchor'
  );
  const found = await page.evaluate(() => {
    const selection = getSelection();
    selection.removeAllRanges();
    const match = window.find('echo sample-7801', true, false, true);
    return match && selection.toString() === 'echo sample-7801';
  });
  assert.ok(found, 'Browser search should select offscreen shell preview text');
  const tool = page.locator('[data-item="row-101"]');
  const button = tool.getByRole('button', { name: 'Show Shell details' });
  await button.focus();
  await page.keyboard.press('Enter');
  await tool
    .locator('details[open] .tool-full-output')
    .waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await tool.locator('.tool-full-output').textContent(), item(101).aggregatedOutput);
  assert.ok(
    await tool.locator('summary').evaluate((node) => document.activeElement === node),
    'Keyboard focus follows expansion'
  );
  await page.keyboard.press('Enter');
  await tool.locator('details:not([open])').waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(pages, 99);
  assert.equal(sockets, 1);
  assert.deepEqual(errors, []);
  assert.ok(Math.abs(info.promptTop) < 5, 'Earlier prompt should be aligned to the top');
} finally {
  imageGate.resolve();
  await browser?.close();
  const actual = await fs.realpath(temporary);
  if (
    path.dirname(actual) !== (await fs.realpath(os.tmpdir())) ||
    !path.basename(actual).startsWith('history-profile-')
  )
    throw Error('Unexpected temporary path');
  await fs.rm(actual, { recursive: true, force: true, maxRetries: 5 });
}
