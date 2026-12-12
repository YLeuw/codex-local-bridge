import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium, webkit } from 'playwright';
import { SecureChannel } from '../public/channel-crypto.js';
import { assets, assetContents, buildId } from '../src/assets.mjs';
import { BridgeService } from '../src/service.mjs';
import { ThreadStreams } from '../src/thread-streams.mjs';
import { ChildStreams } from '../src/child-streams.mjs';

// Real temporary rollout appends drive production readers/watchers. HTTP and
// encrypted WebSocket traffic are synthetic; no account or native action runs.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-child-browser-'));
const file = path.join(root, 'synthetic-child.jsonl'),
  record = (message, phase = 'commentary') =>
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message, phase } }) +
    '\n';
fs.writeFileSync(file, record('Initial synthetic child output'));
const browser = process.argv.includes('--webkit')
  ? await webkit.launch()
  : await chromium.launch({ channel: 'chrome', headless: true });
let streams, off;
try {
  const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block'
    }),
    page = await context.newPage(),
    origin = 'http://127.0.0.1:38928',
    errors = [],
    wire = [],
    writes = [],
    calls = [];
  let revision = 0,
    transcriptReads = 0,
    sockets = 0;
  const next = () => ++revision;
  const rpc = new EventEmitter();
  rpc.request = async (method, body) => {
    calls.push(method);
    if (method === 'thread/read')
      return {
        thread: {
          id: body.threadId,
          name: 'Synthetic saved child',
          path: file,
          status: { type: 'notLoaded' }
        }
      };
    if (method === 'thread/items/list') return { data: [], nextCursor: null };
    throw Error('Unexpected child operation ' + method);
  };
  const service = new BridgeService(rpc, { workspaces: [] });
  const detail = () => ({
    thread: { id: 'parent', name: 'Synthetic parent', cwd: 'fixture' },
    controlled: true,
    items: [
      {
        item: {
          id: 'native_spawn',
          type: 'collabAgentToolCall',
          tool: 'spawnAgent',
          status: 'completed',
          receiverThreadIds: ['native_child']
        }
      }
    ],
    turns: [],
    queue: { data: [] },
    approvals: [],
    historyView: 'full',
    nextCursor: null
  });
  streams = new ChildStreams({
    parents: new ThreadStreams({ read: async () => detail(), revision: next }),
    service: () => service,
    related: (id) => (id === 'parent' ? [{ kind: 'native', threadId: 'native_child' }] : []),
    revision: next,
    interval: 10
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route(origin + '/**', async (route) => {
    const p = new URL(route.request().url()).pathname;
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
    const asset = assets[p];
    assert.ok(asset, 'Unexpected HTTP route ' + p);
    return route.fulfill({
      contentType: asset[1],
      body: assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId)
    });
  });
  await page.routeWebSocket('**/api/live', (socket) => {
    off?.();
    off = null;
    const streamId = 'synthetic_stream_' + ++sockets,
      channel = new SecureChannel('server');
    const send = async (frame) => socket.send(Buffer.from(await channel.seal(frame)));
    socket.onMessage(async (raw) => {
      if (!channel.ready) {
        socket.send(Buffer.from(await channel.handshake(raw)));
        return;
      }
      const frame = await channel.open(raw);
      if (typeof frame.path === 'string' && frame.path.endsWith('/composer-attempts') && !frame.body) return send({id:frame.id,result:{intents:[]}});
      if (frame.subscribe !== undefined) {
        off?.();
        off = null;
        if (frame.subscribe)
          off = streams.subscribe(frame.subscribe, (event) => {
            wire.push(event);
            void send({ event: { ...event, streamId } });
          });
        return send({ id: frame.id, result: { threadId: frame.subscribe } });
      }
      const url = new URL(frame.path, origin),
        p = url.pathname;
      let result = { data: [] };
      if (frame.body) writes.push(frame.path);
      if (p === '/api/threads')
        result = {
          data: [
            { id: 'parent', name: 'Synthetic parent', cwd: 'fixture', status: { type: 'idle' } }
          ],
          nextCursor: null
        };
      else if (p === '/api/threads/parent') result = detail();
      else if (p.endsWith('/draft'))
        result = { draft: null, nativeDraft: null, nativeWritable: false };
      else if (p.endsWith('/transcript')) {
        transcriptReads++;
        result = { ...(await service.transcript('native_child')), revision: next(), streamId };
      } else if (p === '/api/supervisors') result = { data: [], memory: { sufficient: true } };
      await send({ id: frame.id, result });
    });
  });
  await page.goto(origin + '/');
  await page.locator('#threads button').first().click();
  await page.locator('.child-chat summary').first().waitFor();
  assert.equal(await page.locator('.child-chat details').first().evaluate(node=>node.open),false);
  await page.locator('.child-chat summary').first().click();
  await page.getByText('Initial synthetic child output', { exact: true }).waitFor();
  await page.getByText('Watching saved output', { exact: true }).waitFor();
  await page.waitForTimeout(70);
  const readsBefore = transcriptReads,
    callsBefore = calls.length;
  fs.appendFileSync(
    file,
    record('PRIVATE_REASONING', 'analysis') +
      record('Actual filesystem append reaches the open embed')
  );
  await page
    .getByText('Actual filesystem append reaches the open embed', { exact: true })
    .waitFor();
  assert.equal(transcriptReads, readsBefore);
  assert.equal(calls.length, callsBefore);
  assert.equal(sockets, 1);
  fs.unlinkSync(file);
  await page.getByText('Saved output stale · reconnecting', { exact: true }).waitFor();
  await page.waitForTimeout(100);
  assert.equal(calls.length, callsBefore);
  fs.writeFileSync(
    file,
    record('Initial synthetic child output') +
      record('PRIVATE_REASONING', 'analysis') +
      record('Actual filesystem append reaches the open embed') +
      record('Recovered after file error')
  );
  await page.getByText('Recovered after file error', { exact: true }).waitFor();
  await page.getByText('Watching saved output', { exact: true }).waitFor();
  off?.();
  off = null;
  assert.equal(streams.children.watches.size, 0);
  fs.appendFileSync(file, record('Missed during reconnect'));
  await page.goto(origin + '/');
  await page.locator('#threads button').first().click();
  await page.locator('.child-chat summary').first().waitFor();
  assert.equal(await page.locator('.child-chat details').first().evaluate(node=>node.open),false);
  await page.locator('.child-chat summary').first().click();
  await page.getByText('Missed during reconnect', { exact: true }).waitFor();
  assert.ok(sockets >= 2);
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
  assert.ok(calls.every((method) => ['thread/read', 'thread/items/list'].includes(method)));
  assert.doesNotMatch(
    JSON.stringify(wire.filter((event) => event.method.startsWith('bridge/child'))),
    /PRIVATE|jsonl|savedVersion|historyView|metadataUnavailable/
  );
  off?.();
  off = null;
  assert.equal(streams.children.watches.size, 0);
  service.dispose();
  console.log(
    'PASS Actual synthetic child rollout appends update an already-open embed over its parent encrypted socket without reopening, polling, attach or resume.'
  );
  console.log(
    'PASS Saved-child stale/error recovery, reconnect catch-up, private-state filtering and watcher teardown at the synthetic phone viewport.'
  );
} finally {
  off?.();
  streams?.stop();
  await browser.close();
  const actual = fs.realpathSync(root);
  assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(actual).startsWith('bridge-child-browser-'));
  fs.rmSync(actual, { recursive: true, force: true });
}
