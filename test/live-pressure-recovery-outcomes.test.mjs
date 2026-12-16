import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { LiveSocket } from '../public/live-socket.js';
import { installLiveSocket } from '../src/live-socket.mjs';
import { Journal } from '../src/journal.mjs';
import { StorageCipher, isProtectedJournal } from '../src/protected-storage.mjs';

const MiB = 1024 * 1024;
const microtasks = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
};

test(
  'accepted mutation survives pressure-lost ACK and explicit reconnect reconciles without execution replay',
  { timeout: 20000 },
  async (t) => {
    const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'live-pressure-recovery-'));
    const file = path.join(runtime, 'receipts.jsonl');
    const cipher = new StorageCipher(Buffer.alloc(32, 63));
    const reopen = () => new Journal(file, { cipher, autoCompact: false });
    let journal = reopen(),
      executions = 0,
      mutationRequests = 0,
      connections = 0;
    let accepted;
    const acceptance = new Promise((resolve) => {
      accepted = resolve;
    });
    const originalBody = {
      requestId: 'original_pressure_action_12345',
      text: 'synthetic input kept'
    };
    const originalCopy = structuredClone(originalBody);
    const server = http.createServer(),
      clients = new Set(),
      serverSockets = new Set(),
      browserSockets = [];
    let release;
    installLiveSocket(server, {
      validate(req) {
        assert.equal(req.headers.origin, 'https://bridge.example');
      },
      authorized: (req) => req.headers.authorization === 'Bearer synthetic-recovery-only',
      clients,
      threadStreams: {},
      streamId: 'recovery-fixture',
      dispatch: async (req, method, url, readBody) => {
        if (method === 'POST' && url.pathname === '/api/fixture/mutate') {
          mutationRequests++;
          const body = await readBody();
          const result = await journal.run(body.requestId, 'fixture:mutate', body, async () => {
            executions++;
            return { accepted: true, value: executions };
          });
          accepted();
          return result;
        }
        assert.equal(method, 'GET');
        if (url.pathname === '/api/fixture/snapshot') return { value: executions };
        assert.equal(url.pathname, '/api/fixture/receipt');
        assert.equal(url.searchParams.get('requestId'), originalBody.requestId);
        const receipt = journal.entries.get(originalBody.requestId);
        return { requestId: receipt.id, state: receipt.state, result: receipt.result };
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const originalSend = WebSocket.prototype.send;
    t.mock.method(WebSocket.prototype, 'send', function (...args) {
      if (this._socket?.localPort === port) serverSockets.add(this);
      return originalSend.apply(this, args);
    });

    const descriptors = new Map(
      ['WebSocket', 'location'].map((name) => [
        name,
        Object.getOwnPropertyDescriptor(globalThis, name)
      ])
    );
    class FixtureBrowserSocket extends WebSocket {
      constructor(url, protocol) {
        super(url, protocol, {
          headers: {
            origin: 'https://bridge.example',
            authorization: 'Bearer synthetic-recovery-only'
          }
        });
        connections++;
        browserSockets.push({ socket: this, closed: once(this, 'close') });
      }
    }
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: FixtureBrowserSocket
    });
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { href: `http://127.0.0.1:${port}/` }
    });
    t.after(async () => {
      release?.();
      for (const { socket } of browserSockets) socket.close();
      for (const socket of serverSockets) socket.close();
      await Promise.all(browserSockets.map(({ closed }) => closed));
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
      const actual = await fs.realpath(runtime);
      assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(actual).startsWith('live-pressure-recovery-'));
      await fs.rm(actual, { recursive: true, force: true });
    });
    const connect = async () => {
      let live, ready;
      const opening = new Promise((resolve) => {
        ready = resolve;
      });
      live = new LiveSocket(
        () => {},
        () => ready(),
        () => {}
      );
      await opening;
      assert.equal(live.ready, true);
      return live;
    };
    const first = await connect();
    const firstServerSocket = [...serverSockets][0];
    assert.ok(firstServerSocket);
    let bufferedBytes = 0;
    Object.defineProperty(firstServerSocket, 'bufferedAmount', {
      configurable: true,
      get: () => bufferedBytes
    });
    t.mock.method(firstServerSocket, 'send', function (data, ...args) {
      bufferedBytes += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      return originalSend.call(this, data, ...args);
    });
    const originalEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let encryptionCalls = 0;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    t.mock.method(crypto.subtle, 'encrypt', async (...args) => {
      if (++encryptionCalls === 1) await gate;
      return originalEncrypt(...args);
    });
    for (let index = 0; index < 4; index++) {
      [...clients][0].send({
        method: 'fixture/status',
        params: { index, text: 'x'.repeat(2 * MiB) }
      });
    }
    await microtasks();
    assert.equal(encryptionCalls, 1);
    assert.equal(bufferedBytes, 0);
    let deliveryOutcome = 'pending';
    const sending = first.request({ path: '/api/fixture/mutate', body: originalBody }).then(
      (value) => {
        deliveryOutcome = 'confirmed';
        return value;
      },
      (error) => {
        deliveryOutcome = 'unknown';
        throw error;
      }
    );
    const unknown = assert.rejects(
      sending,
      (error) => error.network === true && /check the chat/i.test(error.message)
    );
    await acceptance;
    assert.equal(executions, 1);
    assert.equal(deliveryOutcome, 'pending', 'Accepted effect has not received its queued ACK');
    const durableBytes = await fs.readFile(file);
    assert.equal(isProtectedJournal(durableBytes), true);
    journal = reopen();
    assert.equal(journal.entries.get(originalBody.requestId).state, 'complete');
    // The reply can pass waiting events. Model a stalled writer at its
    // threshold before releasing the already active event, so that even a
    // prioritized ACK must encounter pressure at the final write check.
    bufferedBytes = 4 * MiB;
    release();
    const [code] = await browserSockets[0].closed;
    await unknown;
    assert.equal(code, 1013, 'Pressure loss is explicit rather than an invisible dropped ACK');
    assert.equal(deliveryOutcome, 'unknown');
    assert.deepEqual(originalBody, originalCopy);
    assert.equal(mutationRequests, 1);
    assert.equal(
      connections,
      1,
      'The actual LiveSocket class did not automatically reconnect/replay'
    );

    // Reconnect is explicit. These fixture GET routes expose actual journal
    // state, not a fictional HTTP backup or a claimed full application API.
    const second = await connect();
    assert.deepEqual(await second.request({ path: '/api/fixture/snapshot' }), { value: 1 });
    assert.deepEqual(
      await second.request({ path: `/api/fixture/receipt?requestId=${originalBody.requestId}` }),
      {
        requestId: originalBody.requestId,
        state: 'complete',
        result: { accepted: true, value: 1 }
      }
    );
    assert.equal(mutationRequests, 1, 'Observation recovery did not retransmit the mutation');
    assert.equal(executions, 1);
    // An explicit retry is a second transport request with the SAME original
    // durable ID/body. Journal returns its cached result, not a second effect.
    assert.deepEqual(await second.request({ path: '/api/fixture/mutate', body: originalBody }), {
      accepted: true,
      value: 1
    });
    assert.equal(mutationRequests, 2);
    assert.equal(executions, 1);
    assert.deepEqual(await fs.readFile(file), durableBytes);
    assert.deepEqual(originalBody, originalCopy);
  }
);
