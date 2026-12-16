import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { WebSocketServer } from 'ws';
import { SetupOperations } from '../src/setup-operations.mjs';
import { WindowsInstallPort } from '../src/windows-install-port.mjs';
import {
  readInstallation,
  verifyPayload,
  createInstallation,
  stagePayload,
  activatePayload
} from '../src/installation-payload.mjs';
import { atomicJson, jsonFile, lifecycleState, setLifecycle } from '../src/install-files.mjs';
import { loadStorageCipher, writeProtectedFile } from '../src/protected-storage.mjs';
import { Journal } from '../src/journal.mjs';
import { readReceiptFile } from '../src/receipt-store.mjs';
import { ScheduleStore } from '../src/schedule-integrity.mjs';
import { MessageScheduler } from '../src/scheduler.mjs';
import { planOwnedRemoval } from '../src/owned-removal.mjs';
const execute = promisify(execFile),
  hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const requireValue = (condition, message) => {
  if (!condition) throw Error(message);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const { values } = parseArgs({ options: { bundle: { type: 'string' } } });
if (process.platform !== 'win32') throw Error('This artifact lifecycle check requires Windows.');
if (!path.isAbsolute(values.bundle || ''))
  throw Error('Pass --bundle with the built payload directory.');
const bundle = values.bundle,
  manifestBytes = await fs.readFile(path.join(bundle, 'payload-manifest.json')),
  digest = hash(manifestBytes),
  manifest = await verifyPayload(bundle, digest);
const base = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-artifact-lifecycle-')),
  root = path.join(base, 'Synthetic installation é'),
  workspace = path.join(base, 'Synthetic workspace é'),
  home = path.join(base, 'synthetic-home'),
  appdata = path.join(base, 'synthetic-appdata'),
  children = new Set(),
  methods = [],
  resourceActions = [];
let backend,
  operations,
  unrelated,
  nativeAdapter,
  phase = 'initialize';
const childErrors = [],
  childEvents = [];
try {
  for (const folder of [workspace, home, appdata]) await fs.mkdir(folder, { recursive: true });
  backend = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(backend, 'listening');
  backend.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      methods.push(message.method);
      if (message.id === undefined) return;
      const result =
        message.method === 'initialize'
          ? { userAgent: 'synthetic-fixture' }
          : message.method === 'thread/loaded/list'
            ? { data: [] }
            : { data: [], nextCursor: null };
      socket.send(JSON.stringify({ id: message.id, result }));
    })
  );
  const nativeSentinel = path.join(base, 'synthetic-unrelated.mjs');
  await fs.writeFile(nativeSentinel, 'process.stdin.resume();');
  unrelated = spawn(path.join(bundle, 'bin/node.exe'), [nativeSentinel], {
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true
  });
  await once(unrelated, 'spawn');
  const isolatedSpawn = (file, args, options) => {
    const child = spawn(file, args, {
      ...options,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...options.env,
        APPDATA: appdata,
        CODEX_HOME: home,
        USERPROFILE: home,
        PATH: path.join(bundle, 'bin')
      }
    });
    child.stderr?.on('data', (bytes) => {
      for (const match of bytes
        .toString('utf8')
        .matchAll(/(?:Error|ERR_[A-Z_]+):? ([^\r\n]{1,180})/g)) {
        childErrors.push({
          role: path.basename(args[0] || file),
          message: match[1].replaceAll(base, '<fixture>').replaceAll(bundle, '<payload>')
        });
        if (childErrors.length > 10) childErrors.shift();
      }
    });
    const event = { role: path.basename(args[0] || file), pid: child.pid, exited: false };
    childEvents.push(event);
    child.once('exit', (code, signal) => {
      event.exited = true;
      event.code = code;
      event.signal = signal;
    });
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
  };
  class FixturePort extends WindowsInstallPort {
    constructor() {
      super({ scripts: path.join(bundle, 'scripts'), spawnFile: isolatedSpawn });
    }
    async allocatePorts() {
      const server = net.createServer();
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const webPort = server.address().port;
      await new Promise((resolve) => server.close(resolve));
      return { backendPort: backend.address().port, webPort };
    }
    async startup(_root, _id, enabled) {
      resourceActions.push({ kind: 'startup', enabled });
    }
    async shortcut(_root, _id, remove = false) {
      resourceActions.push({ kind: 'shortcut', remove });
      return { synthetic: true };
    }
    async installCompanions() {
      throw Error('The artifact check must not install editor extensions.');
    }
    async removeCompanions() {
      resourceActions.push({ kind: 'companions', remove: true });
    }
    async tailscalePath() {
      return null;
    }
    async deferCleanup() {
      return { deferred: false, reason: 'explicit_fixture_cleanup' };
    }
  }
  const port = new FixturePort();
  const sentinelScript = nativeSentinel,
    sentinelNode = path.join(bundle, 'bin/node.exe');
  const sentinelCreation = await port.creation(
    unrelated.pid,
    sentinelNode,
    sentinelScript,
    'synthetic'
  );
  const originalProof = await port.inspect(
    { pid: unrelated.pid, node: sentinelNode, script: sentinelScript, creation: sentinelCreation },
    { id: 'synthetic' }
  );
  const earlierCreation = new Date(Date.parse(sentinelCreation) - 1000)
    .toISOString()
    .replace(/(\.\d{3})Z$/, '$10000Z');
  const reusedProof = await port.inspect(
    { pid: unrelated.pid, node: sentinelNode, script: sentinelScript, creation: earlierCreation },
    { id: 'synthetic' }
  );
  requireValue(
    originalProof.alive &&
      originalProof.owned &&
      !reusedProof.alive &&
      reusedProof.pidAlive &&
      reusedProof.recordEnded,
    'Recorded-process identity was confused with a reused PID'
  );
  requireValue(unrelated.exitCode === null, 'PID identity inspection ended a fixture');
  const phonePolicy = {
    enabled: true,
    available() {
      return this.enabled;
    },
    disable() {
      this.enabled = false;
      return { disabled: true };
    }
  };
  const discovery = {
    editors: [
      { id: 'synthetic-editor', path: path.join(bundle, 'bin/node.exe'), label: 'Synthetic editor' }
    ],
    extensions: [
      {
        id: 'synthetic-codex',
        path: path.join(bundle, 'bin/node.exe'),
        extensionPath: path.join(base, 'synthetic-extension'),
        label: 'Synthetic CLI'
      }
    ]
  };
  const selection = {
    editorId: 'synthetic-editor',
    extensionId: 'synthetic-codex',
    workspace,
    timeZone: 'UTC',
    keepAwake: 'never',
    startup: false,
    companions: false,
    httpsPort: 8443
  };
  operations = new SetupOperations({ root, bundle, manifestSha256: digest, port, phonePolicy });
  phase = 'first-install';
  await operations.install(selection, discovery);
  const installed = await readInstallation(root),
    firstOwner = await jsonFile(path.join(root, 'data/web-owner.json'));
  nativeAdapter = spawn(
    path.join(root, 'versions', installed.active.id, 'bin/node.exe'),
    [nativeSentinel],
    { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }
  );
  await once(nativeAdapter, 'spawn');
  phase = 'explicit-start';
  await Promise.all([
    operations.start(),
    operations.start(),
    execute(path.join(root, 'Bridge.exe'), ['--background'], { windowsHide: true, timeout: 15000 }),
    execute(path.join(root, 'Bridge.exe'), ['--background'], { windowsHide: true, timeout: 15000 })
  ]);
  await sleep(500);
  requireValue(
    (await jsonFile(path.join(root, 'data/web-owner.json'))).pid === firstOwner.pid,
    'Start created a duplicate web process'
  );
  phase = 'stop';
  await operations.stop();
  requireValue((await lifecycleState(root)).desired === 'stopped', 'Stop intent was not durable');
  requireValue(
    !(await port.inspect(firstOwner, { id: installed.id })).alive,
    'Owned web did not stop'
  );
  await execute(path.join(root, 'Bridge.exe'), ['--background'], {
    windowsHide: true,
    timeout: 15000
  });
  await sleep(300);
  requireValue(
    !(await port.inspect(firstOwner, { id: installed.id })).alive,
    'Sign-in entrypoint ignored durable Stop'
  );
  const data = path.join(root, 'data'),
    config = await jsonFile(path.join(data, 'config.json'));
  await atomicJson(path.join(data, 'config.json'), {
    ...config,
    automaticBackups: false,
    supervisorPort: 4994,
    futureSetting: { retain: ['synthetic'] }
  });
  const tokens = {
    'access-token': 'AB'.repeat(32) + '\r\n',
    'backend-token': crypto.randomBytes(32).toString('base64') + '\n'
  };
  for (const [name, value] of Object.entries(tokens))
    await fs.writeFile(path.join(data, name), value);
  const cipher = loadStorageCipher(data),
    journal = new Journal(path.join(data, 'receipts.jsonl'), {
      cipher,
      autoCompact: false,
      checkpoint: (await fs.readdir(data)).includes('storage-policy.json')
    });
  await journal.run('synthetic_completed_request', 'fixture', {}, async () => ({ ok: true }));
  journal.run('synthetic_pending_request', 'fixture', {}, async () => new Promise(() => {}));
  for (let i = 0; i < 50 && !journal.entries.has('synthetic_pending_request'); i++) await sleep(10);
  await journal.writing;
  const receiptsBefore = readReceiptFile(path.join(data, 'receipts.jsonl'), { cipher }).entries;
  const store = new ScheduleStore(
    path.join(data, 'schedules.json'),
    path.join(data, 'schedule-signing-key.pem'),
    { cipher }
  );
  const scheduler = new MessageScheduler({
    file: path.join(data, 'schedules.json'),
    storage: store,
    deliver: async () => {
      throw Error('No prompt may be sent');
    }
  });
  scheduler.create({
    threadId: 'synthetic-thread',
    threadTitle: 'Synthetic',
    text: 'Synthetic pending schedule; never submitted',
    mode: 'queue',
    timeZone: 'UTC',
    dueLocal: new Date(Date.now() + 3600000).toISOString().slice(0, 19)
  });
  const schedulesBefore = await fs.readFile(path.join(data, 'schedules.json'));
  await fs.mkdir(path.join(data, 'uploads'), { recursive: true });
  const imageId = crypto.randomUUID(),
    image = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
      'base64'
    );
  writeProtectedFile(path.join(data, 'uploads', imageId), image, cipher);
  const imageBefore = await fs.readFile(path.join(data, 'uploads', imageId));
  const candidate = path.join(base, 'candidate update');
  await fs.cp(bundle, candidate, { recursive: true });
  const packageFile = path.join(candidate, 'package.json'),
    pkg = JSON.parse(await fs.readFile(packageFile, 'utf8'));
  pkg.version = '0.0.0-dev.2';
  const pkgBytes = Buffer.from(JSON.stringify(pkg, null, 2) + '\n');
  await fs.writeFile(packageFile, pkgBytes);
  const next = {
      ...manifest,
      version: pkg.version,
      validationOnly: true,
      sourceState: 'synthetic-artifact-check',
      files: manifest.files.map((entry) =>
        entry.name === 'package.json'
          ? { ...entry, bytes: pkgBytes.length, sha256: hash(pkgBytes) }
          : entry
      )
    },
    nextBytes = Buffer.from(JSON.stringify(next, null, 2) + '\n');
  await fs.writeFile(path.join(candidate, 'payload-manifest.json'), nextBytes);
  operations = new SetupOperations({
    root,
    bundle: candidate,
    manifestSha256: hash(nextBytes),
    port,
    phonePolicy
  });
  phase = 'stopped-update';
  const staged = await operations.install({ ...selection, timeZone: 'Europe/London' }, discovery);
  requireValue(staged.requiresStart === true, 'Update did not preserve the stopped state');
  requireValue(
    (await readInstallation(root)).active.id === installed.active.id,
    'Stopped update activated automatically'
  );
  await operations.start();
  const updated = await readInstallation(root);
  requireValue(
    updated.active.id !== installed.active.id,
    'Explicit start did not activate the staged update'
  );
  requireValue(
    updated.previous.id === installed.active.id,
    'Previous code version was not retained'
  );
  for (const [name, value] of Object.entries(tokens))
    requireValue(
      (await fs.readFile(path.join(data, name), 'utf8')) === value,
      'Credential bytes changed during upgrade'
    );
  const activeConfig = await jsonFile(path.join(data, 'config.json'));
  requireValue(
    activeConfig.supervisorPort === 4994 && activeConfig.futureSetting.retain[0] === 'synthetic',
    'Upgrade lost active configuration'
  );
  requireValue(activeConfig.timeZone === 'Europe/London', 'Selected time zone was not saved');
  const receiptsAfter = readReceiptFile(path.join(data, 'receipts.jsonl'), { cipher }).entries;
  for (const id of ['synthetic_completed_request', 'synthetic_pending_request'])
    requireValue(
      receiptsAfter.get(id)?.fingerprint === receiptsBefore.get(id)?.fingerprint,
      'Upgrade lost a delivery identity'
    );
  requireValue(
    (await fs.readFile(path.join(data, 'schedules.json'))).equals(schedulesBefore),
    'Signed schedules changed during upgrade'
  );
  requireValue(
    (await fs.readFile(path.join(data, 'uploads', imageId))).equals(imageBefore),
    'Protected photo bytes changed during upgrade'
  );
  requireValue(unrelated.exitCode === null, 'An unrelated fixture process was stopped');
  requireValue(
    !methods.some((method) => /^(?:turn\/start|thread\/start|thread\/queue\/add)$/.test(method)),
    'Artifact check attempted a prompt submission'
  );
  requireValue(
    nativeAdapter.exitCode === null,
    'A native adapter fixture was restarted during update'
  );
  phase = 'interrupted-update-recovery';
  await operations.stop();
  const beforeCrash = await readInstallation(root);
  await atomicJson(path.join(root, 'installation.json'), {
    ...beforeCrash,
    active: beforeCrash.previous,
    transaction: { candidate: beforeCrash.previous, previous: beforeCrash.active }
  });
  await setLifecycle(root, 'maintenance');
  const departed = spawn(path.join(bundle, 'bin/node.exe'), ['-e', 'process.exit(0)'], {
    windowsHide: true,
    stdio: 'ignore'
  });
  await once(departed, 'spawn');
  const departedPid = departed.pid;
  await once(departed, 'exit');
  await fs.writeFile(
    path.join(root, 'maintenance.lock'),
    JSON.stringify({ format: 1, pid: departedPid, nonce: crypto.randomUUID() }),
    { flag: 'wx' }
  );
  await operations.recover();
  let recovered = await readInstallation(root);
  requireValue(
    recovered.active.id === updated.active.id && !recovered.transaction,
    'Interrupted code selection did not restore the verified previous payload'
  );
  requireValue((await lifecycleState(root)).desired === 'stopped', 'Recovery overrode Stop');
  requireValue(
    !(await port.inspect(await jsonFile(path.join(data, 'web-owner.json')), { id: updated.id }))
      .alive,
    'Stopped recovery started a web process'
  );
  phase = 'executable-repair';
  const replacement = path.join(base, 'Synthetic replacement CLI é.exe');
  await fs.copyFile(path.join(bundle, 'bin/node.exe'), replacement);
  await operations.repair(
    { extensionId: 'synthetic-replacement' },
    { extensions: [{ id: 'synthetic-replacement', path: replacement }] }
  );
  requireValue(
    (await jsonFile(path.join(data, 'config.json'))).codexPath === replacement,
    'Executable repair did not update active config'
  );
  await operations.start();
  phase = 'failed-candidate-rollback';
  const broken = path.join(base, 'synthetic failed candidate');
  await fs.cp(candidate, broken, { recursive: true });
  const brokenPackage = Buffer.from(
    JSON.stringify({ ...pkg, version: '0.0.0-dev.3' }, null, 2) + '\n'
  );
  const brokenServer = Buffer.from("throw Error('Synthetic candidate is unavailable');\n");
  await fs.writeFile(path.join(broken, 'package.json'), brokenPackage);
  await fs.writeFile(path.join(broken, 'src/server.mjs'), brokenServer);
  const changedFiles = new Map([
    ['package.json', brokenPackage],
    ['src/server.mjs', brokenServer]
  ]);
  const brokenManifest = {
    ...next,
    version: '0.0.0-dev.3',
    files: next.files.map((entry) =>
      changedFiles.has(entry.name)
        ? {
            name: entry.name,
            bytes: changedFiles.get(entry.name).length,
            sha256: hash(changedFiles.get(entry.name))
          }
        : entry
    )
  };
  const brokenBytes = Buffer.from(JSON.stringify(brokenManifest, null, 2) + '\n');
  await fs.writeFile(path.join(broken, 'payload-manifest.json'), brokenBytes);
  const brokenRecord = await stagePayload(root, broken, hash(brokenBytes));
  let rejected = false;
  try {
    await activatePayload(root, brokenRecord, operations.host, { readinessTimeout: 8000 });
  } catch (error) {
    rejected = true;
    if (error.code === 'activation_rollback_failed') throw error;
  }
  requireValue(rejected, 'The failed candidate was incorrectly accepted');
  recovered = await readInstallation(root);
  requireValue(
    recovered.active.id === updated.active.id && !recovered.transaction,
    'Failed candidate did not restore previous code'
  );
  const rollbackStatus = await operations.host.ready(
    { record: updated.active },
    { signal: AbortSignal.timeout(8000) }
  );
  requireValue(rollbackStatus === true, 'Restored code did not become ready');
  for (const [name, value] of Object.entries(tokens))
    requireValue(
      (await fs.readFile(path.join(data, name), 'utf8')) === value,
      'Recovery or rollback changed a credential'
    );
  requireValue(
    (await fs.readFile(path.join(data, 'uploads', imageId))).equals(imageBefore),
    'Recovery or rollback changed the protected photo'
  );
  requireValue(
    (await fs.readFile(path.join(data, 'schedules.json'))).equals(schedulesBefore),
    'Recovery or rollback changed signed schedules'
  );
  for (const id of ['synthetic_completed_request', 'synthetic_pending_request'])
    requireValue(
      readReceiptFile(path.join(data, 'receipts.jsonl'), { cipher }).entries.get(id)
        ?.fingerprint === receiptsBefore.get(id)?.fingerprint,
      'Recovery or rollback changed a delivery identity'
    );
  requireValue(
    nativeAdapter.exitCode === null && unrelated.exitCode === null,
    'Recovery or rollback ended a synthetic native/unrelated process'
  );
  phase = 'uninstall';
  await operations.uninstall({ deleteData: false });
  await sleep(500);
  requireValue((await lifecycleState(root)).desired === 'stopped', 'Uninstall lost Stop intent');
  const resources = await jsonFile(path.join(data, 'owned-resources.json'));
  await planOwnedRemoval(root, resources, { deleteData: false, parents: [] });
  const helper = path.join(base, 'cleanup.exe');
  await fs.copyFile(port.tools, helper);
  for (const socket of backend.clients) socket.terminate();
  await new Promise((resolve) => backend.close(resolve));
  backend = null;
  const busy = await execute(helper, ['cleanup', root, updated.id], {
    windowsHide: true,
    timeout: 60000
  }).then(
    (value) => ({ code: 0, ...value }),
    (error) => ({ code: error.code, stdout: error.stdout })
  );
  requireValue(
    busy.code === 2 && JSON.parse(busy.stdout).retained === true,
    'Busy native runtime was not retained'
  );
  requireValue(nativeAdapter.exitCode === null, 'Uninstall stopped the native adapter fixture');
  await fs.access(path.join(root, 'versions', installed.active.id, 'src/owner-proxy.mjs'));
  nativeAdapter.stdin.end();
  await once(nativeAdapter, 'exit');
  const extra = path.join(root, 'versions', installed.active.id, 'synthetic-extra.txt');
  const changed = path.join(root, 'versions', installed.active.id, 'docs/THIRD-PARTY-NOTICES.md');
  await fs.writeFile(extra, 'synthetic extra file retained');
  await fs.writeFile(changed, 'synthetic changed file retained');
  await execute(helper, ['cleanup', root, updated.id], { windowsHide: true, timeout: 60000 });
  requireValue(
    (await fs.readFile(extra, 'utf8')) === 'synthetic extra file retained',
    'Uninstall removed an unlisted file'
  );
  requireValue(
    (await fs.readFile(changed, 'utf8')) === 'synthetic changed file retained',
    'Uninstall removed a changed file'
  );
  requireValue(
    (await fs.readFile(path.join(data, 'access-token'), 'utf8')) === tokens['access-token'],
    'Retained-data uninstall removed credentials'
  );
  requireValue(
    await fs.stat(path.join(data, 'uploads', imageId)),
    'Retained-data uninstall removed a photo'
  );
  requireValue(
    resourceActions.every((action) => action.kind !== 'startup' || action.enabled === false),
    'Fixture attempted startup registration'
  );
  phase = 'explicit-data-removal';
  const disposableRoot = path.join(base, 'Synthetic disposable installation'),
    disposableBundle = path.join(base, 'Synthetic disposable payload');
  await createInstallation(disposableRoot);
  const disposableState = await readInstallation(disposableRoot);
  await port.protect(disposableRoot, disposableState.id);
  await fs.mkdir(disposableBundle);
  const appBytes = Buffer.from('synthetic app; never executed');
  await fs.writeFile(path.join(disposableBundle, 'app.mjs'), appBytes);
  const disposableManifest = Buffer.from(
    JSON.stringify({
      format: 1,
      version: '0.0.0-dev.1',
      sourceCommit: 'a'.repeat(40),
      distribution: 'source-only',
      dataSchema: 1,
      files: [{ name: 'app.mjs', bytes: appBytes.length, sha256: hash(appBytes) }]
    })
  );
  await fs.writeFile(path.join(disposableBundle, 'payload-manifest.json'), disposableManifest);
  await stagePayload(disposableRoot, disposableBundle, hash(disposableManifest));
  const free = net.createServer();
  await new Promise((resolve) => free.listen(0, '127.0.0.1', resolve));
  const freePort = free.address().port;
  await new Promise((resolve) => free.close(resolve));
  await atomicJson(path.join(disposableRoot, 'data/config.json'), {
    backendHost: '127.0.0.1',
    backendPort: freePort
  });
  await setLifecycle(disposableRoot, 'stopped');
  const disposableCipher = loadStorageCipher(path.join(disposableRoot, 'data'), { create: true });
  writeProtectedFile(
    path.join(disposableRoot, 'data/synthetic-private.cbe'),
    Buffer.from('synthetic protected data'),
    disposableCipher
  );
  let longPrivateDirectory = path.join(disposableRoot, 'data', 'long-path-fixture');
  while (path.join(longPrivateDirectory, 'synthetic-private.cbe').length <= 300)
    longPrivateDirectory = path.join(longPrivateDirectory, 'nested-owned-data-' + 'x'.repeat(30));
  await fs.mkdir(longPrivateDirectory, { recursive: true });
  writeProtectedFile(
    path.join(longPrivateDirectory, 'synthetic-private.cbe'),
    Buffer.from('synthetic protected long-path data'),
    disposableCipher
  );
  await planOwnedRemoval(disposableRoot, {}, { deleteData: true, parents: [] });
  await execute(helper, ['cleanup', disposableRoot, disposableState.id], {
    windowsHide: true,
    timeout: 60000
  });
  await fs.access(disposableRoot).then(
    () => {
      throw Error('Explicit disposable-data removal did not finish');
    },
    (error) => {
      if (error.code !== 'ENOENT') throw error;
    }
  );
  requireValue(unrelated.exitCode === null, 'Removal stopped an unrelated fixture');
  requireValue(
    !methods.some((method) => /^(?:turn\/start|thread\/start|thread\/queue\/add)$/.test(method)),
    'Recovery or rollback attempted a prompt submission'
  );
  console.log(
    JSON.stringify({
      format: 1,
      synthetic: true,
      platform: process.platform,
      node: process.version,
      artifactVersion: manifest.version,
      checks: [
        'packaged_runtime',
        'ended_record_identity_does_not_control_reused_pid',
        'owned_start_singleton',
        'compiled_background_entrypoint_respects_stop',
        'durable_stop',
        'stopped_update_requires_start',
        'active_config_and_exact_credentials',
        'signed_pending_schedule_and_protected_photo',
        'delivery_identities_no_replay',
        'unrelated_fixture_process_retained',
        'native_fixture_survives_update_and_busy_uninstall',
        'changed_and_unlisted_files_retained',
        'owned_retained_data_uninstall',
        'interrupted_activation_recovery_preserves_stop',
        'active_executable_repair',
        'failed_candidate_verified_rollback',
        'explicit_disposable_protected_data_removal',
        'long_private_path_removal_without_global_policy_changes'
      ],
      interactiveWindowsAcceptance: false,
      physicalPhoneAcceptance: false,
      osStartupRegistrationTested: false
    })
  );
} catch (error) {
  console.error(
    JSON.stringify({
      phase,
      childErrors,
      childEvents,
      failure: error.message,
      stack: error.stack,
      causes: error.errors?.map((item) => ({
        message: item.message,
        record: item.record,
        code: item.cause?.code,
        stack: item.stack,
        stderr: item.stderr
      }))
    })
  );
  throw error;
} finally {
  try {
    await Promise.race([operations?.stop(), sleep(2000)]);
  } catch {}
  // Only test-created records beneath this fresh fixture may be force-cleaned.
  for (const name of ['web-owner.json', 'guardian-owner.json']) {
    const record = await jsonFile(path.join(root, 'data', name), null).catch(() => null);
    if (!record || !path.resolve(record.node).startsWith(path.resolve(root) + path.sep)) continue;
    try {
      const port = new WindowsInstallPort({ scripts: path.join(bundle, 'scripts') });
      const state = await port.inspect(record, { id: (await readInstallation(root)).id });
      if (state.alive && state.owned) process.kill(record.pid);
    } catch {}
  }
  for (const child of children) {
    if (child.exitCode === null) child.kill();
  }
  for (const child of children)
    try {
      await Promise.race([once(child, 'exit'), sleep(3000)]);
    } catch {}
  if (nativeAdapter && nativeAdapter.exitCode === null) {
    nativeAdapter.stdin.end();
    await Promise.race([once(nativeAdapter, 'exit'), sleep(2000)]);
  }
  if (unrelated && unrelated.exitCode === null) {
    unrelated.stdin.end();
    try {
      await once(unrelated, 'exit');
    } catch {}
  }
  if (backend) {
    for (const socket of backend.clients) socket.terminate();
    await Promise.race([new Promise((resolve) => backend.close(resolve)), sleep(2000)]);
  }
  const real = await fs.realpath(base),
    parent = await fs.realpath(os.tmpdir());
  if (
    path.dirname(real) !== parent ||
    !path.basename(real).startsWith('bridge-artifact-lifecycle-')
  )
    throw Error('Unexpected artifact fixture directory');
  await fs.rm(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {
    console.error(JSON.stringify({ cleanup: 'fixture_directory_retained' }));
  });
}
