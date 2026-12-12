import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicJson } from './install-files.mjs';

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = (message) => {
  throw Error(message);
};
const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const safeName = (name) =>
  typeof name === 'string' &&
  name.length < 240 &&
  name
    .split('/')
    .every(
      (part) =>
        /^[a-zA-Z0-9@_.-]+$/.test(part) &&
        !['.', '..'].includes(part) &&
        !/[. ]$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
    );
const identifier = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,100}$/.test(value);

async function ordinary(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    fail('Payload and installation directories must not be links.');
}
async function inventory(root, prefix = '') {
  const result = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (!safeName(name) || entry.isSymbolicLink()) fail('Unsafe payload entry.');
    const stat = await fs.lstat(path.join(root, name));
    if (stat.isSymbolicLink()) fail('Linked payload entries are unsupported.');
    if (stat.isDirectory()) result.push(...(await inventory(root, name + '/')));
    else if (stat.isFile()) result.push(name);
    else fail('Payload contains a non-file entry.');
  }
  return result.sort();
}

// The caller obtains this digest from a separately trusted release manifest.
// A self-consistent unsigned manifest is integrity evidence, not a signature.
export async function verifyPayload(bundle, expectedManifest) {
  if (!hex(expectedManifest)) fail('A pinned payload manifest SHA256 is required.');
  await ordinary(bundle);
  const manifestFile = path.join(bundle, 'payload-manifest.json');
  const manifestInfo = await fs.lstat(manifestFile);
  if (
    !manifestInfo.isFile() ||
    manifestInfo.isSymbolicLink() ||
    manifestInfo.size > 8 * 1024 * 1024
  )
    fail('Unsafe payload manifest.');
  const bytes = await fs.readFile(manifestFile);
  if (bytes.length > 8 * 1024 * 1024 || digest(bytes) !== expectedManifest)
    fail('Payload manifest digest mismatch.');
  let manifest;
  try {
    manifest = JSON.parse(bytes);
  } catch {
    fail('Invalid payload manifest.');
  }
  if (
    manifest?.format !== 1 ||
    !identifier(manifest.version) ||
    manifest.version.length > 80 ||
    !/^[a-f0-9]{40,64}$/.test(manifest.sourceCommit) ||
    !['source-only', 'windows-runtime'].includes(manifest.distribution)
  )
    fail('Unsupported payload manifest.');
  if (!Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 50000)
    fail('Invalid payload file inventory.');
  if (manifest.dataSchema !== 1)
    fail('Unsupported payload data schema; no migration or rollback was attempted.');
  const names = new Set();
  for (const entry of manifest.files) {
    if (
      !safeName(entry.name) ||
      entry.name === 'payload-manifest.json' ||
      /^(?:runtime|data|versions|\.git)(?:\/|$)/i.test(entry.name) ||
      /(?:^|\/)(?:access-token|backend-token|launcher.json|bridge.json)$/i.test(entry.name) ||
      !hex(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0 ||
      names.has(entry.name.toLowerCase())
    )
      fail('Invalid or private payload inventory entry.');
    names.add(entry.name.toLowerCase());
  }
  if (manifest.distribution === 'windows-runtime') {
    if (
      manifest.platform !== 'win32' ||
      manifest.arch !== 'x64' ||
      !/^v(?:22|24|26)\.\d+\.\d+$/.test(manifest.node) ||
      (manifest.node.startsWith('v26.') && manifest.validationOnly !== true) ||
      manifest.signing !== 'unsigned'
    )
      fail('Unsupported Windows runtime payload.');
    for (const name of [
      'bin/node.exe',
      'bin/codex-bridge.exe',
      'bin/codex-owner.exe',
      'bin/bridge-host-tools.exe',
      'bin/bridge-app.exe',
      'companions/owner.vsix',
      'companions/controls.vsix',
      'docs/THIRD-PARTY-NOTICES.md',
      'docs/NODE-LICENSE.txt'
    ])
      if (!names.has(name.toLowerCase())) fail('Windows runtime payload is incomplete.');
  }
  const actual = await inventory(bundle);
  const expected = [...manifest.files.map((entry) => entry.name), 'payload-manifest.json'].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    fail('Payload has missing or unlisted files.');
  for (const entry of manifest.files) {
    const content = await fs.readFile(path.join(bundle, entry.name));
    if (content.length !== entry.bytes || digest(content) !== entry.sha256)
      fail('Payload file integrity mismatch.');
  }
  return manifest;
}

async function writeState(root, value) {
  await atomicJson(path.join(root, 'installation.json'), value);
}

function validRecord(record) {
  return record && identifier(record.id) && hex(record.manifest);
}
export async function readInstallation(root) {
  await ordinary(root);
  const file = path.join(root, 'installation.json');
  const info = await fs.lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) fail('Unsafe installation marker.');
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  if (
    state.format !== 1 ||
    !identifier(state.id) ||
    state.dataSchema !== 1 ||
    (state.staged !== undefined &&
      (!Array.isArray(state.staged) ||
        state.staged.length > 1000 ||
        state.staged.some((record) => !validRecord(record)))) ||
    [state.active, state.previous].some((record) => record !== null && !validRecord(record)) ||
    (state.transaction !== null &&
      (!validRecord(state.transaction?.candidate) ||
        (state.transaction.previous !== null && !validRecord(state.transaction.previous))))
  )
    fail('Unsupported installation state.');
  await ordinary(path.join(root, 'data'));
  await ordinary(path.join(root, 'versions'));
  return state;
}

// Explicit new, empty destination only. This never adopts a legacy installation.
export async function createInstallation(root) {
  await fs.mkdir(root);
  await fs.mkdir(path.join(root, 'data'), { mode: 0o700 });
  await fs.mkdir(path.join(root, 'versions'));
  await writeState(root, {
    format: 1,
    id: crypto.randomUUID(),
    dataSchema: 1,
    active: null,
    previous: null,
    transaction: null
  });
}
async function locked(root, action) {
  await readInstallation(root);
  const lock = path.join(root, 'maintenance.lock');
  let handle;
  try {
    handle = await fs.open(lock, 'wx', 0o600);
  } catch {
    fail('Installation maintenance is locked. Reconcile interrupted maintenance before retrying.');
  }
  try {
    await handle.writeFile(
      JSON.stringify({
        format: 1,
        pid: process.pid,
        nonce: crypto.randomUUID(),
        startedAt: new Date().toISOString()
      })
    );
    await handle.sync();
    return await action();
  } finally {
    await handle.close();
    await fs.unlink(lock);
  }
}
async function verifiedRecord(root, record) {
  if (!validRecord(record)) fail('Invalid candidate identity.');
  return verifyPayload(path.join(root, 'versions', record.id), record.manifest);
}

export async function stagePayload(root, bundle, expectedManifest) {
  // Complete verification and copying happen before any host maintenance hook.
  const manifest = await verifyPayload(bundle, expectedManifest);
  return locked(root, async () => {
    const state = await readInstallation(root);
    if (state.transaction)
      fail('Recover the interrupted activation before staging another version.');
    const record = {
      id: manifest.version + '-' + expectedManifest.slice(0, 12),
      manifest: expectedManifest
    };
    const temporary = path.join(root, 'versions', '.stage-' + crypto.randomUUID());
    await fs.mkdir(temporary);
    try {
      for (const name of [...manifest.files.map((entry) => entry.name), 'payload-manifest.json']) {
        const target = path.join(temporary, name);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.copyFile(path.join(bundle, name), target, fs.constants.COPYFILE_EXCL);
      }
      await verifyPayload(temporary, expectedManifest);
      await fs.rename(temporary, path.join(root, 'versions', record.id));
      await writeState(root, {
        ...state,
        staged: [...(state.staged || []).filter((item) => item.id !== record.id), record]
      });
      return record;
    } finally {
      // Only this invocation's checked child path is disposable. Never remove a version.
      if (path.dirname(temporary) !== path.join(root, 'versions')) fail('Unexpected staging path.');
      await fs.rm(temporary, { recursive: true, force: true });
    }
  });
}

function requireHost(host) {
  for (const method of [
    'verifyStoredState',
    'withWriterDrain',
    'enterMaintenance',
    'start',
    'ready',
    'stop',
    'leaveMaintenance'
  ])
    if (typeof host?.[method] !== 'function')
      fail(
        'Activation requires an owned Bridge host adapter; source staging does not start processes.'
      );
}
function context(root, state, record) {
  return {
    installationId: state.id,
    payloadRoot: path.join(root, 'versions', record.id),
    dataRoot: path.join(root, 'data'),
    record
  };
}
async function ready(host, target, timeout) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      host.ready(target, { signal: controller.signal }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Error('Bridge readiness timed out.'));
          controller.abort();
        }, timeout);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function readable(root, state, record, host) {
  if (!record) return;
  await verifiedRecord(root, record);
  await host.verifyStoredState(context(root, state, record));
}
async function restorePrevious(root, state, host, timeout, recovering = false) {
  const transaction = state.transaction;
  // Candidate startup may have written a format the previous reader cannot read.
  // Check before stopping it, then again with actual writers held.
  await readable(root, state, transaction.previous, host);
  return host.withWriterDrain(async () => {
    await readable(root, state, transaction.previous, host);
    if (recovering) await host.enterMaintenance();
    await host.stop(context(root, state, transaction.candidate));
    const restored = { ...state, active: transaction.previous };
    await writeState(root, restored);
    if (restored.active && !(await host.shouldRemainStopped?.())) {
      const previous = context(root, restored, restored.active);
      await host.start(previous);
      if ((await ready(host, previous, timeout)) !== true)
        fail('Previous Bridge version is not ready; maintenance remains active.');
    }
    await writeState(root, { ...restored, transaction: null });
    await host.leaveMaintenance();
  });
}

// Host hooks are mandatory. The Windows guardian only quiesces its authenticated
// web role; native editors and engines remain outside this lifecycle.
export async function activatePayload(root, candidate, host, { readinessTimeout = 30000 } = {}) {
  if (!Number.isInteger(readinessTimeout) || readinessTimeout < 1 || readinessTimeout > 60000)
    fail('Readiness timeout must be between 1 and 60000 milliseconds.');
  requireHost(host);
  return locked(root, async () => {
    const state = await readInstallation(root);
    if (state.transaction) fail('Recover the interrupted activation first.');
    await verifiedRecord(root, candidate);
    if (state.active) await verifiedRecord(root, state.active);
    if (state.active?.id === candidate.id) fail('Candidate is already active.');
    const initiallyStopped = Boolean(await host.shouldRemainStopped?.());
    await readable(root, state, candidate, host);
    return host.withWriterDrain(async () => {
      await readable(root, state, candidate, host);
      if (!initiallyStopped && (await host.shouldRemainStopped?.()))
        throw Object.assign(Error('Bridge was deliberately stopped during update verification.'), {
          code: 'installation_stopped'
        });
      const pending = { ...state, transaction: { candidate, previous: state.active } };
      await writeState(root, pending);
      try {
        await host.enterMaintenance();
        await writeState(root, { ...pending, active: candidate });
        if (!(await host.shouldRemainStopped?.())) {
          const next = context(root, state, candidate);
          await host.start(next);
          if ((await ready(host, next, readinessTimeout)) !== true)
            fail('Candidate readiness was not confirmed.');
        }
        await writeState(root, {
          ...pending,
          active: candidate,
          previous: state.active,
          transaction: null
        });
      } catch (error) {
        try {
          await restorePrevious(root, pending, host, readinessTimeout);
        } catch (rollbackError) {
          throw Object.assign(
            new AggregateError(
              [error, rollbackError],
              'Activation and rollback require reconciliation.',
              { cause: error }
            ),
            { code: 'activation_rollback_failed' }
          );
        }
        throw error;
      }
      await host.leaveMaintenance();
      return readInstallation(root);
    });
  });
}
export async function recoverActivation(root, host) {
  requireHost(host);
  return locked(root, async () => {
    const state = await readInstallation(root);
    if (!state.transaction) fail('No interrupted activation exists.');
    await restorePrevious(root, state, host, 30000, true);
    return readInstallation(root);
  });
}
export async function rollbackPayload(root, host) {
  const state = await readInstallation(root);
  if (!state.previous) fail('No compatible previous payload is retained.');
  return activatePayload(root, state.previous, host);
}
