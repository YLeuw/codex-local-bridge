import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isMain } from './check-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// These fields come from Bridge's request producers, not a copied upstream
// schema. Extra optional upstream fields are compatible; new required ones are not.
export const contract = {
  initialize: ['clientInfo', 'capabilities'],
  'account/read': ['refreshToken'],
  'thread/read': ['threadId', 'includeTurns'],
  'thread/loaded/list': ['cursor', 'limit'],
  'thread/queue/add': ['threadId', 'clientUserMessageId', 'input', 'responsesapiClientMetadata'],
  'thread/queue/list': ['threadId', 'cursor', 'limit'],
  'thread/queue/update': ['threadId', 'queuedSubmissionId', 'input'],
  'thread/queue/delete': ['threadId', 'queuedSubmissionId'],
  'thread/queue/reorder': ['threadId', 'queuedSubmissionIds'],
  'thread/queue/start': ['threadId', 'queuedSubmissionId'],
  'turn/start': ['threadId', 'input'],
  'turn/steer': ['threadId', 'expectedTurnId', 'input', 'clientUserMessageId'],
  'turn/interrupt': ['threadId', 'turnId'],
  'thread/goal/get': ['threadId'],
  'thread/goal/set': ['threadId', 'objective', 'status', 'origin', 'tokenBudget']
};
const methods = (schema) =>
  new Map(
    (schema.oneOf || []).map((row) => [
      row.properties?.method?.enum?.[0] ?? row.properties?.method?.const,
      row
    ])
  );
export function verifyContracts(client, server, notifications) {
  const requests = methods(client);
  for (const [method, fields] of Object.entries(contract)) {
    const ref = requests.get(method)?.properties?.params?.$ref;
    const params = ref?.startsWith('#/definitions/') ? client.definitions[ref.slice(14)] : null;
    if (
      !params ||
      fields.some((field) => !Object.hasOwn(params.properties || {}, field)) ||
      (params.required || []).some((field) => !fields.includes(field))
    )
      throw Error('Upstream request contract changed: ' + method);
  }
  for (const method of [
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/tool/requestUserInput',
    'item/permissions/requestApproval'
  ])
    if (!methods(server).has(method)) throw Error('Upstream approval contract missing: ' + method);
  for (const method of [
    'thread/queue/changed',
    'turn/started',
    'turn/completed',
    'item/started',
    'item/completed'
  ])
    if (!methods(notifications).has(method))
      throw Error('Upstream notification contract missing: ' + method);
  return Object.keys(contract);
}

async function transport(executable, args, home) {
  const child = spawn(executable, [...args, 'app-server', '--listen', 'stdio://'], {
    cwd: home,
    env: { ...process.env, CODEX_HOME: home },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  const lines = createInterface({ input: child.stdout }),
    pending = new Map();
  let sequence = 0;
  child.stderr.resume();
  const fail = () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Error('Isolated upstream transport closed.'));
    }
    pending.clear();
  };
  child.on('error', fail);
  child.on('exit', fail);
  lines.on('line', (line) => {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    const entry = pending.get(frame.id);
    if (!entry) return;
    pending.delete(frame.id);
    clearTimeout(entry.timer);
    frame.error
      ? entry.reject(Error('Isolated upstream request failed: ' + entry.method))
      : entry.resolve(frame.result);
  });
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence,
        timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('Isolated upstream timeout: ' + method));
        }, 15000);
      pending.set(id, { method, resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  try {
    const initialized = await rpc('initialize', {
      clientInfo: { name: 'bridge_contract_check', version: '1' },
      capabilities: { experimentalApi: true }
    });
    if (!initialized || typeof initialized !== 'object')
      throw Error('Invalid initialize response.');
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
    const loaded = await rpc('thread/loaded/list', {});
    if (!Array.isArray(loaded.data) || loaded.data.length)
      throw Error('The isolated upstream unexpectedly contains loaded chats.');
    // Never queue a prompt: an idle app-server may consume it immediately.
    return ['initialize', 'thread/loaded/list'];
  } finally {
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill();
    fail();
    if (child.exitCode === null && child.signalCode === null)
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
  }
}

export function targetVersions(targets) {
  const rows = targets?.codex;
  if (targets?.format !== 1 || !Array.isArray(rows) || !rows.length || rows.length > 4)
    throw Error('Expected one to four upstream targets.');
  const versions = new Set();
  for (const row of rows) {
    if (
      typeof row?.version !== 'string' ||
      row.version.length > 80 ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(row.version) ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(row.npmIntegrity) ||
      versions.has(row.version)
    )
      throw Error('Invalid, duplicate or unpinned upstream target.');
    versions.add(row.version);
  }
  return [...versions];
}

async function loadTargets() {
  return JSON.parse(await fs.readFile(path.join(root, 'docs/compatibility-targets.json'), 'utf8'));
}

export async function checkUpstream(codex, { lock, output } = {}) {
  codex = await fs.realpath(codex);
  const executable = codex.endsWith('.js') ? process.execPath : codex,
    args = codex.endsWith('.js') ? [codex] : [];
  const version = execFileSync(executable, [...args, '--version'], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true
  })
    .trim()
    .replace(/^codex-cli /, '');
  const targets = await loadTargets();
  targetVersions(targets);
  const target = targets.codex.find((row) => row.version === version);
  if (!target) throw Error('Codex version is not a declared compatibility target.');
  if (lock) {
    const installed = JSON.parse(await fs.readFile(lock, 'utf8'));
    if (installed.packages?.['node_modules/@openai/codex']?.integrity !== target.npmIntegrity)
      throw Error('Upstream npm integrity differs from the declared target.');
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-upstream-'));
  try {
    const schemas = path.join(temporary, 'schemas'),
      home = path.join(temporary, 'home');
    await fs.mkdir(home);
    execFileSync(
      executable,
      [...args, 'app-server', 'generate-json-schema', '--experimental', '--out', schemas],
      {
        env: { ...process.env, CODEX_HOME: home },
        timeout: 60000,
        windowsHide: true,
        stdio: 'pipe'
      }
    );
    const names = ['ClientRequest', 'ServerRequest', 'ServerNotification'],
      data = await Promise.all(
        names.map(async (name) =>
          JSON.parse(await fs.readFile(path.join(schemas, name + '.json'), 'utf8'))
        )
      );
    const checkedMethods = verifyContracts(...data),
      readOnlyTransport = await transport(executable, args, home);
    const report = {
      format: 1,
      codexVersion: version,
      platform: process.platform,
      architecture: process.arch,
      checkedMethods,
      readOnlyTransport,
      schemaSha256: crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex'),
      scope:
        'Protocol shape and isolated read-only stdio; no model, account, GUI or native inspector compatibility claim.'
    };
    if (output) await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
    return report;
  } finally {
    const actual = await fs.realpath(temporary);
    if (
      path.dirname(actual) !== (await fs.realpath(os.tmpdir())) ||
      !path.basename(actual).startsWith('bridge-upstream-')
    )
      throw Error('Unexpected upstream fixture path.');
    await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
if (isMain(import.meta.url)) {
  try {
    const args = process.argv.slice(2),
      options = {};
    if (args.length === 1 && args[0] === '--targets') {
      console.log(targetVersions(await loadTargets()).join('\n'));
    } else {
      for (let i = 0; i < args.length; i += 2) {
        if (
          !['--codex', '--lock', '--output'].includes(args[i]) ||
          !args[i + 1] ||
          options[args[i]]
        )
          throw Error(
            'Use --codex <executable-or-wrapper.js> [--lock <npm-lock>] [--output <report.json>].'
          );
        options[args[i]] = args[i + 1];
      }
      if (!options['--codex']) throw Error('An explicit upstream executable is required.');
      console.log(
        JSON.stringify(
          await checkUpstream(options['--codex'], {
            lock: options['--lock'],
            output: options['--output']
          })
        )
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
