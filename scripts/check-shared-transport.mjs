// Run only on a disposable Linux runner, after the pinned stdio check.
// Both clients use the actual app-server. Only the Responses endpoint is a fixture.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { activeQueue, idleQueue } from './shared-queue-fixture.mjs';

const loopback = '127.0.0.1';
const clients = new Set();
const provider = http.createServer();
let phase = 'setup';
let calls = 0;
let proposeEdit = false;
let askQuestion = false;
let sawAnswer = false;
const stopping = Promise.withResolvers();
const finish = Promise.withResolvers();
const waiting = Promise.withResolvers();
const release = Promise.withResolvers();

function check(condition, label) {
  if (!condition) throw Error(label);
}
function report(label) {
  console.log('Shared transport: ' + label);
}
async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}
provider.on('request', async (req, res) => {
  const body = [];
  for await (const chunk of req) body.push(chunk);
  if (phase === 'question' && !askQuestion && Buffer.concat(body).includes('Synthetic choice'))
    sawAnswer = true;
  if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
    res.writeHead(404).end();
    return;
  }
  const n = ++calls;
  const edit = proposeEdit;
  proposeEdit = false;
  const question = askQuestion;
  askQuestion = false;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, fields) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  const id = 'resp_' + n;
  send('response.created', { response: { id, status: 'in_progress' } });
  if (n === 1) {
    waiting.resolve();
    await release.promise;
  }
  if (phase === 'interrupt') {
    stopping.resolve();
    await finish.promise;
  }
  if (res.destroyed) return;
  const item = question
    ? {
        type: 'function_call',
        id: 'fc_2',
        call_id: 'call_2',
        name: 'request_user_input',
        arguments: JSON.stringify({
          questions: [
            {
              id: 'choice',
              header: 'Example',
              question: 'Pick an option',
              options: [
                { label: 'First', description: 'First option' },
                { label: 'Second', description: 'Second option' }
              ]
            }
          ]
        })
      }
    : edit
      ? {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'touch declined.txt' })
        }
      : {
          type: 'message',
          id: 'msg_' + n,
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Synthetic reply', annotations: [] }]
        };
  send('response.output_item.added', {
    output_index: 0,
    item: edit || question ? { ...item, arguments: '' } : { ...item, content: [] }
  });
  if (edit || question)
    send('response.function_call_arguments.delta', {
      output_index: 0,
      item_id: item.id,
      delta: item.arguments
    });
  send('response.output_item.done', { output_index: 0, item });
  send('response.completed', { response: { id, status: 'completed', output: [item] } });
  res.end();
});

async function bounded(promise, name) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(name + ' timeout')), 12000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function connect(url, token, name) {
  const ws = new WebSocket(url, {
    headers: { Authorization: 'Bearer ' + token },
    handshakeTimeout: 3000
  });
  clients.add(ws);
  const frames = [];
  let next = Promise.withResolvers();
  let seq = 0;
  ws.on('message', (data) => {
    frames.push(JSON.parse(data.toString()));
    next.resolve();
    next = Promise.withResolvers();
  });
  ws.on('close', () => next.resolve());
  ws.on('error', () => {});
  await once(ws, 'open');
  const send = (frame) => ws.send(JSON.stringify(frame));
  async function take(predicate, label) {
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      const index = frames.findIndex(predicate);
      if (index !== -1) return frames.splice(index, 1)[0];
      check(ws.readyState === WebSocket.OPEN, 'connection closed');
      const remaining = end - Date.now();
      if (remaining <= 0) break;
      let timer;
      try {
        await Promise.race([
          next.promise,
          new Promise((resolve) => {
            timer = setTimeout(resolve, remaining);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    const known = [
      'turn/started',
      'turn/completed',
      'item/fileChange/requestApproval',
      'item/commandExecution/requestApproval',
      'error'
    ];
    report(
      name +
        ' events ' +
        known.filter((method) => frames.some((f) => f.method === method)).join(',')
    );
    throw Error(label + ' timeout');
  }
  async function rpc(method, params) {
    const id = ++seq;
    send({ id, method, params });
    const reply = await take((f) => f.id === id && !f.method, method);
    check(!reply.error, method + ' rejected ' + Number(reply.error?.code));
    return reply.result;
  }
  await rpc('initialize', {
    clientInfo: { name: 'probe_' + name, version: '1' },
    capabilities: { experimentalApi: true }
  });
  send({ method: 'initialized', params: {} });
  return { rpc, take, send, ws };
}

async function probe() {
  check(
    process.env.GITHUB_ACTIONS === 'true' &&
      process.platform === 'linux' &&
      process.env.RUNNER_ENVIRONMENT === 'github-hosted',
    'requires a disposable hosted runner'
  );
  const version = process.argv[2];
  const targets = JSON.parse(
    await fs.readFile(new URL('../docs/compatibility-targets.json', import.meta.url))
  );
  const target = targets.codex.find((t) => t.version === version);
  check(target, 'undeclared version');
  const root = process.env.RUNNER_TEMP;
  const install = path.join(root, 'codex-probe-' + version);
  const lock = JSON.parse(await fs.readFile(path.join(install, 'package-lock.json')));
  check(
    lock.packages['node_modules/@openai/codex'].integrity === target.npmIntegrity,
    'integrity mismatch'
  );
  const binary = path.join(install, 'node_modules/@openai/codex/bin/codex.js');
  const home = await fs.mkdtemp(path.join(root, 'isolated-shared-'));
  const cwd = path.join(home, 'workspace');
  await fs.mkdir(cwd);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: home,
    LANG: 'C.UTF-8',
    RUNNER_TRACKING_ID: process.env.RUNNER_TRACKING_ID
  };
  check(
    execFileSync(process.execPath, [binary, '--version'], { env, cwd, encoding: 'utf8' }).trim() ===
      'codex-cli ' + version,
    'wrong version'
  );
  report(version);
  const port = await listen(provider);
  await fs.writeFile(
    path.join(home, 'config.toml'),
    [
      'model_provider = "fixture"',
      'model = "gpt-5.1-codex"',
      '[model_providers.fixture]',
      'name = "Fixture"',
      'base_url = "http://127.0.0.1:' + port + '/v1"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '[analytics]',
      'enabled = false'
    ].join('\n')
  );
  const reservation = http.createServer();
  const url = 'ws://127.0.0.1:' + (await listen(reservation));
  await new Promise((resolve) => reservation.close(resolve));
  const token = crypto.randomBytes(32).toString('hex');
  const digest = crypto.createHash('sha256').update(token).digest('hex');
  phase = 'authenticated listener';
  const child = spawn(
    process.execPath,
    [
      binary,
      'app-server',
      '--listen',
      url,
      '--ws-auth',
      'capability-token',
      '--ws-token-sha256',
      digest
    ],
    { cwd, env, stdio: 'ignore' }
  );
  child.unref();
  let ready = false;
  for (let n = 0; n < 100; n++) {
    check(child.exitCode === null, 'server exited');
    const status = await new Promise((resolve) => {
      const ws = new WebSocket(url, { handshakeTimeout: 1000 });
      ws.on('unexpected-response', (request, res) => {
        // ws leaves the HTTP connection to the caller when this event is handled.
        request.destroy();
        resolve(res.statusCode);
      });
      ws.on('error', () => resolve(0));
      ws.on('open', () => {
        ws.close();
        resolve(101);
      });
    });
    if (status === 401 || status === 403) {
      ready = true;
      break;
    }
    check(!status, 'unexpected handshake status ' + status);
    await delay(100);
  }
  check(ready, 'listener unavailable');
  const a = await connect(url, token, 'first');
  const b = await connect(url, token, 'second');
  assert.deepEqual((await a.rpc('thread/loaded/list', {})).data, []);
  report('anonymous connection refused, both clients initialized');
  phase = 'shared thread';
  const { thread } = await a.rpc('thread/start', {
    cwd,
    modelProvider: 'fixture',
    sandbox: 'read-only',
    approvalsReviewer: 'user',
    approvalPolicy: 'untrusted'
  });
  const threadId = thread.id;
  const resume = async (client) => {
    const resumed = await client.rpc('thread/resume', { threadId });
    check(resumed.thread.id === threadId, 'thread changed');
  };
  const input = (text) => [{ type: 'text', text, text_elements: [] }];
  phase = 'start';
  const { turn } = await a.rpc('turn/start', { threadId, input: input('Synthetic initial') });
  await bounded(waiting.promise, 'local response');
  // An empty new thread has no persisted rollout to resume. Hold the model
  // response open so client B can join a real, materialized running turn.
  phase = 'join running turn';
  await resume(b);
  phase = 'active queue';
  const join = async (name) => {
    const client = await connect(url, token, name);
    await resume(client);
    return client;
  };
  await activeQueue({ a, b, threadId, turnId: turn.id, cwd, report, join });
  phase = 'concurrent control';
  const [steer, read] = await Promise.all([
    b.rpc('turn/steer', { threadId, expectedTurnId: turn.id, input: input('Synthetic steer') }),
    a.rpc('thread/read', { threadId, includeTurns: true })
  ]);
  check(steer.turnId === turn.id && read.thread.id === threadId, 'concurrent turn mismatch');
  report('second client steered the first client turn during a history read');
  release.resolve();
  const first = await a.take(
    (f) => f.method === 'turn/completed' && f.params.turn.id === turn.id,
    'steered turn'
  );
  check(first.params.turn.status === 'completed', 'steered turn failed');
  phase = 'approval';
  proposeEdit = true;
  const change = await a.rpc('turn/start', { threadId, input: input('Synthetic edit') });
  const approval = await b.take(
    (f) =>
      (f.method === 'item/commandExecution/requestApproval' && f.params.threadId === threadId) ||
      (f.method === 'turn/completed' && f.params.turn.id === change.turn.id),
    'file approval'
  );
  if (approval.method === 'turn/completed') {
    const kinds = new Set(approval.params.turn.items.map((i) => i.type));
    for (const kind of ['fileChange', 'agentMessage', 'userMessage', 'commandExecution'])
      if (kinds.has(kind)) report('completed with ' + kind);
    throw Error('completed before approval');
  }
  check(approval.params.turnId === change.turn.id, 'wrong approval turn');
  b.send({ id: approval.id, result: { decision: 'decline' } });
  const done = await a.take(
    (f) => f.method === 'turn/completed' && f.params.turn.id === change.turn.id,
    'completion'
  );
  check(done.params.turn.status === 'completed', 'turn failed');
  check(!(await fs.readdir(cwd)).includes('declined.txt'), 'declined file was written');
  report('second client declined a file change and the first observed completion');
  phase = 'reconnect';
  b.ws.close();
  await bounded(once(b.ws, 'close'), 'close');
  const c = await connect(url, token, 'replacement');
  await resume(c);
  const history = await c.rpc('thread/read', { threadId, includeTurns: true });
  const saved = history.thread.turns.find((t) => t.id === turn.id);
  check(
    saved && saved.items.some((i) => i.type === 'agentMessage' && i.text === 'Synthetic reply'),
    'missing reply'
  );
  check(
    saved.items.some(
      (i) => i.type === 'userMessage' && i.content.some((x) => x.text === 'Synthetic steer')
    ),
    'missing steer'
  );
  check(
    (await a.rpc('thread/read', { threadId, includeTurns: false })).thread.id === threadId,
    'original disconnected'
  );
  report('reconnected client saw the same turn, steer and reply with first client still connected');
  phase = 'interrupt';
  const last = await a.rpc('turn/start', { threadId, input: input('Synthetic interrupt') });
  await bounded(stopping.promise, 'pending response');
  await c.rpc('turn/interrupt', { threadId, turnId: last.turn.id });
  const stopped = await a.take(
    (f) => f.method === 'turn/completed' && f.params.turn.id === last.turn.id,
    'interrupt confirmation'
  );
  check(stopped.params.turn.status === 'interrupted', 'wrong interrupt status');
  report('reconnected client stopped the exact running turn and the first observed interruption');
  phase = 'idle queue';
  finish.resolve();
  await idleQueue({ a, b: c, threadId, report });
  phase = 'question';
  askQuestion = true;
  const plan = await a.rpc('turn/start', {
    threadId,
    input: input('Synthetic question'),
    collaborationMode: { mode: 'plan', settings: { model: 'gpt-5.1-codex' } }
  });
  const request = await c.take(
    (f) =>
      f.method === 'item/tool/requestUserInput' &&
      f.params.threadId === threadId &&
      f.params.turnId === plan.turn.id,
    'plan question'
  );
  check(request.params.questions[0].id === 'choice', 'wrong question');
  c.send({ id: request.id, result: { answers: { choice: { answers: ['Synthetic choice'] } } } });
  const answered = await a.take(
    (f) => f.method === 'turn/completed' && f.params.turn.id === plan.turn.id,
    'question completion'
  );
  check(answered.params.turn.status === 'completed' && sawAnswer, 'answer not consumed');
  report('the second client answered a Plan question and the provider received the answer');
}
try {
  await probe();
} catch (error) {
  const safe = /^[a-zA-Z0-9 /,+.-]{1,90}$/.test(error.message) ? error.message : 'check failed';
  console.error(
    'Shared transport failed at ' + phase + ': ' + safe + ' (fixture requests ' + calls + ')'
  );
  process.exitCode = 1;
} finally {
  release.resolve();
  finish.resolve();
  for (const client of clients) client.close();
  provider.closeAllConnections();
  provider.close();
}
