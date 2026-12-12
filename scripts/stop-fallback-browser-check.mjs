import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { webkit } from 'playwright';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-fallback-browser-'));
process.env.CODEX_BRIDGE_DATA_DIR = temporary;
process.env.BRIDGE_RUNTIME_DIR = temporary;
let browser, server;
const streams = new Set();
try {
  const { assets, assetContents, buildId } = await import('../src/assets.mjs');
  let connections = 0,
    stopCalls = 0,
    reads = 0,
    missed = false,
    opened,
    read;
  const secondOpened = new Promise((resolve) => (opened = resolve)),
    firstRead = new Promise((resolve) => (read = resolve));
  const original = { requestId: 'synthetic_external_stop_12345', turnId: 'external-A-turn' };
  const detail = () => ({
    thread: {
      id: 'a',
      name: connections > 1 ? 'Synthetic A reconnect' : 'Synthetic A',
      cwd: 'fixture'
    },
    controlled: true,
    activeTurn: { id: 'current-A-turn' },
    goal: null,
    items: [],
    turns: [],
    approvals: [],
    queue: { data: [], nextCursor: null }
  });
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (value) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/api/events') {
      connections++;
      streams.add(res);
      res.on('close', () => streams.delete(res));
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(': connected\n\n');
      res.write(
        'data: ' +
          JSON.stringify({
            method: 'bridge/threadSnapshot',
            streamId: 'synthetic-sse',
            revision: connections,
            params: { threadId: 'a', detail: detail() }
          }) +
          '\n\n'
      );
      if (connections === 2) opened();
      return;
    }
    if (url.pathname === '/api/status')
      return json({
        backendReady: true,
        hostname: 'fixture',
        workspaces: ['fixture'],
        serverNow: new Date(),
        buildId
      });
    if (url.pathname === '/api/threads/a/stop-attempts') {
      reads++;
      json({
        data: missed ? [{ threadId: 'a', body: original, receipt: { state: 'uncertain' } }] : []
      });
      read();
      return;
    }
    if (url.pathname === '/api/threads/a/stop') {
      stopCalls++;
      return json({ status: 'stopped' });
    }
    if (url.pathname === '/api/threads/a') return json(detail());
    if (url.pathname === '/api/threads') return json({ data: [detail().thread] });
    if (url.pathname.endsWith('/composer-attempts')) return json({ intents: [] });
    if (url.pathname.endsWith('/draft')) return json({ draft: null });
    if (url.pathname.startsWith('/api/')) return json({ data: [] });
    const asset = assets[url.pathname];
    if (!asset) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': asset[1] });
    res.end(assetContents[asset[0]].toString().replaceAll('__BRIDGE_BUILD__', buildId));
  });
  server.on('upgrade', (_req, socket) =>
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await webkit.launch();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}/?chat=a`);
  await Promise.race([
    firstRead,
    new Promise((_, reject) =>
      setTimeout(() => reject(Error('Expected initial SSE Stop inventory')), 5000)
    )
  ]);
  await page.getByRole('heading', { name: 'Synthetic A', exact: true }).waitFor();
  assert.ok(reads >= 1);
  const readsBeforeReconnect = reads;
  missed = true;
  for (const response of streams) response.end();
  await Promise.race([
    secondOpened,
    new Promise((_, reject) =>
      setTimeout(() => reject(Error('Expected actual EventSource reconnection')), 5000)
    )
  ]);
  await page.getByRole('heading', { name: 'Synthetic A reconnect', exact: true }).waitFor();
  await page
    .locator('article[data-request-id="synthetic_external_stop_12345"]')
    .waitFor({ state: 'attached' });
  assert.ok(
    reads > readsBeforeReconnect,
    'Fallback reconnect must refresh the passive Stop inventory'
  );
  assert.equal(stopCalls, 0, 'Missed receipt recovery must not send Stop');
  console.log(
    'PASS actual EventSource fallback reconnect recovers missed Stop receipt without mutation'
  );
} finally {
  await browser?.close();
  for (const response of streams) response.end();
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  const resolved = await fs.realpath(temporary);
  assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('stop-fallback-browser-'));
  await fs.rm(resolved, { recursive: true });
}
