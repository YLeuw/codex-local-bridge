import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { SecureChannel, encryptedProtocol } from '../public/channel-crypto.js';
import { installLiveSocket } from '../src/live-socket.mjs';
import { isMain } from './check-files.mjs';

const origin = 'https://fixture.example';
const payload = 'x'.repeat(16 * 1024);

// Only the action handler is synthetic. Measure presentation on the local
// encrypted socket separately from editor dispatch and mobile network latency.
export async function exercise({ batches = 50, burst = 40, invalidations = false } = {}) {
  const clients = new Set(),
    server = http.createServer();
  const elapsed = { queue: [], stop: [] },
    ahead = { queue: [], stop: [] };
  const dispatchOrder = [];
  const refreshes = [];
  let active,
    peak = process.memoryUsage.rss(),
    total = 0;
  installLiveSocket(server, {
    validate(req) {
      assert.equal(req.headers.origin, origin);
    },
    authorized: (req) => req.headers.authorization === 'Bearer synthetic-only',
    clients,
    threadStreams: {},
    streamId: 'fixture',
    async dispatch(req, method, url, read) {
      const body = read();
      assert.equal(method, 'POST');
      const action = url.pathname.endsWith('/stop') ? 'stop' : 'queue';
      dispatchOrder.push(body.requestId);
      if (action === 'queue') {
        const [client] = clients;
        if (invalidations) {
          const refresh = (params) => client.send({ method: 'bridge/threadsChanged', params });
          for (let index = 0; index < 10; index++) refresh({});
          refresh({ statusUnavailableFor: 'fixture' });
          refresh({});
        }
        for (let index = 0; index < burst; index++) {
          client.send({
            method: 'item/commandExecution/outputDelta',
            params: { threadId: 'fixture', itemId: body.requestId, index, delta: payload }
          });
        }
        peak = Math.max(peak, process.memoryUsage.rss());
      }
      return { action, requestId: body.requestId };
    }
  });
  const startRSS = peak;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ws = new WebSocket(
    'ws://127.0.0.1:' + server.address().port + '/api/live',
    encryptedProtocol,
    { origin, headers: { Authorization: 'Bearer synthetic-only' }, handshakeTimeout: 5000 }
  );
  try {
    await once(ws, 'open');
    const channel = new SecureChannel('client');
    const hello = once(ws, 'message');
    ws.send(await channel.offer());
    await channel.handshake((await hello)[0]);
    let reading = Promise.resolve();
    ws.on('error', (error) => active?.reject(error));
    ws.on('close', () => active?.reject(Error('Stream closed before all records arrived')));
    ws.on('message', (raw) => {
      reading = reading
        .then(async () => {
          const frame = await channel.open(raw);
          if (frame.event) {
            const { method, params } = frame.event;
            if (method === 'bridge/threadsChanged') {
              refreshes.push(params);
              return;
            }
            assert.equal(method, 'item/commandExecution/outputDelta');
            assert.equal(params.itemId, active.queue);
            assert.equal(params.index, active.events++);
            assert.equal(params.delta, payload);
            total++;
          } else {
            const { action, requestId } = frame.result;
            assert.equal(requestId, active[action]);
            assert.equal(frame.id, active.ids[action]);
            assert.ok(!active.replies.has(action));
            active.replies.add(action);
            elapsed[action].push(performance.now() - active.start);
            ahead[action].push(active.events);
          }
          if (active.events === burst && active.replies.size === 2) active.resolve();
        })
        .catch((error) => active.reject(error));
    });
    for (let i = 0; i < batches; i++) {
      const queue = 'synthetic_queue_' + i,
        stop = 'synthetic_stop_' + i;
      const ids = { queue: 2 * i + 1, stop: 2 * i + 2 };
      const done = new Promise((resolve, reject) => {
        active = {
          queue,
          stop,
          ids,
          resolve,
          reject,
          events: 0,
          replies: new Set(),
          start: performance.now()
        };
      });
      const timeout = setTimeout(
        () => active.reject(Error('Missing reply or transcript event')),
        10000
      );
      try {
        const frames = await Promise.all([
          channel.seal({
            id: ids.queue,
            path: '/api/threads/fixture/send',
            body: { mode: 'queue', text: 'fixture', requestId: queue }
          }),
          channel.seal({
            id: ids.stop,
            path: '/api/threads/fixture/stop',
            body: { turnId: 'fixture', requestId: stop }
          })
        ]);
        for (const bytes of frames) ws.send(bytes);
        await done;
        assert.deepEqual(dispatchOrder.splice(0), [queue, stop]);
        peak = Math.max(peak, process.memoryUsage.rss());
      } finally {
        clearTimeout(timeout);
      }
    }
    assert.equal(total, batches * burst);
    return { elapsed, ahead, total, startRSS, peak, refreshes };
  } finally {
    ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
}

function percentiles(values) {
  const ordered = values.toSorted((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => [
      'p' + p,
      Number(ordered[Math.ceil((p * ordered.length) / 100) - 1].toFixed(2))
    ])
  );
}
if (isMain(import.meta.url)) {
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await exercise());
  const stats = (key) =>
    Object.fromEntries(
      ['queue', 'stop'].map((action) => [action, percentiles(runs.flatMap((r) => r[key][action]))])
    );
  console.log(
    JSON.stringify({
      samplesPerAction: 200,
      events: runs.reduce((n, r) => n + r.total, 0),
      replyMs: stats('elapsed'),
      eventsBeforeReply: stats('ahead'),
      startRSS: runs[0].startRSS,
      peakSampledRSS: Math.max(...runs.map((r) => r.peak))
    })
  );
}
