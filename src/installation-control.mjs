import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readInstallation, verifyPayload } from './installation-payload.mjs';
import { lifecycleState, setLifecycle, jsonFile, atomicJson } from './install-files.mjs';
import { readCredential } from './config.mjs';
import { assertReceiptCompatibility } from './receipt-compatibility.mjs';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const hostPipe = (id) =>
  process.platform === 'win32'
    ? '\\\\.\\pipe\\CodexBridge.Host.' + id
    : path.join('/tmp', 'codex-bridge-host-' + id + '.sock');
export async function controlHost(root, command, extra = {}, timeout = 60000) {
  const state = await readInstallation(root),
    token = readCredential(path.join(root, 'data/host-token'));
  return new Promise((resolve, reject) => {
    const socket = net.connect(hostPipe(state.id));
    let text = '',
      done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      socket.destroy();
      error ? reject(error) : resolve(value);
    };
    socket.setTimeout(timeout, () => finish(Error('The owned Bridge host did not respond.')));
    socket.once('error', () => finish(Error('The owned Bridge host is unavailable.')));
    socket.once('connect', () =>
      socket.write(JSON.stringify({ token, installationId: state.id, command, ...extra }) + '\n')
    );
    socket.on('data', (bytes) => {
      text += bytes;
      if (text.length > 65536) return finish(Error('Invalid host response.'));
      const end = text.indexOf('\n');
      if (end < 0) return;
      try {
        const result = JSON.parse(text.slice(0, end));
        if (result.installationId !== state.id || !result.ok)
          return finish(
            Error('The owned Bridge host refused ' + command + '. Check health before retrying.')
          );
        finish(null, result);
      } catch {
        finish(Error('Invalid host response.'));
      }
    });
    socket.once('end', () => {
      if (!done) finish(Error('The owned Bridge host closed before confirming the operation.'));
    });
  });
}
export async function ensureHost(root, port) {
  const state = await readInstallation(root);
  const selected = state.active || state.transaction?.candidate;
  if (!selected) throw Error('No verified payload is staged.');
  try {
    return await controlHost(root, 'status', {}, 1000);
  } catch {}
  const payload = path.join(root, 'versions', selected.id);
  await verifyPayload(payload, selected.manifest);
  const node = path.join(payload, 'bin/node.exe'),
    script = path.join(payload, 'src/installation-guardian.mjs');
  const child = port.start(node, script, { root, id: state.id, data: path.join(root, 'data') });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  let creation;
  try {
    creation = await port.creation(child.pid, node, script, state.id);
  } catch {
    // A concurrent starter may own the single pipe. Never replace its record
    // with the identity of a child that already lost that race.
  }
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    try {
      const result = await controlHost(root, 'status', {}, 1000);
      if (result.pid === child.pid && result.role === 'guardian' && creation) {
        await atomicJson(path.join(root, 'data/guardian-owner.json'), {
          pid: child.pid,
          node,
          script,
          creation
        });
        return result;
      }
      const winner = await jsonFile(path.join(root, 'data/guardian-owner.json'), null);
      if (winner?.pid === result.pid && result.role === 'guardian') return result;
    } catch {}
    await pause(150);
  }
  throw Error('The owned Bridge host did not become ready. No unrelated process was stopped.');
}
export class InstallationHost {
  constructor(root, port) {
    Object.assign(this, { root, port });
    this.writerDrains = new AsyncLocalStorage();
  }
  async verifyStoredState(context) {
    const state = await readInstallation(this.root);
    if (
      !context ||
      context.installationId !== state.id ||
      path.resolve(context.dataRoot || '') !== path.join(path.resolve(this.root), 'data') ||
      typeof context.record?.id !== 'string' ||
      !/^[a-zA-Z0-9._-]+$/.test(context.record.id) ||
      ['.', '..'].includes(context.record.id) ||
      path.resolve(context.payloadRoot || '') !==
        path.join(path.resolve(this.root), 'versions', context.record.id)
    )
      throw Error('Invalid installation reader context.');
    return assertReceiptCompatibility({
      payload: context.payloadRoot,
      data: context.dataRoot,
      expectedManifest: context.record.manifest
    });
  }
  async withWriterDrain(callback) {
    if (typeof callback !== 'function') throw Error('A writer drain callback is required.');
    const state = await readInstallation(this.root);
    const record = await jsonFile(path.join(this.root, 'data/web-owner.json'), null);
    if (!record) return callback();
    const identity = { root: this.root, id: state.id };
    const inspection = await this.port.inspect(record, identity);
    if (inspection.alive === false) return callback();
    if (
      inspection.alive !== true ||
      inspection.owned !== true ||
      !Number.isSafeInteger(record.pid) ||
      record.pid < 1 ||
      typeof record.creation !== 'string' ||
      !record.creation ||
      typeof record.payloadId !== 'string' ||
      !record.payloadId
    )
      throw Error('The active writer ownership is uncertain.');
    const same = (a, b) =>
      a &&
      b &&
      a.pid === b.pid &&
      a.creation === b.creation &&
      a.payloadId === b.payloadId &&
      a.node === b.node &&
      a.script === b.script;
    const previous = this.writerDrains.getStore();
    const guardian = await jsonFile(path.join(this.root, 'data/guardian-owner.json'), null);
    if (!guardian) throw Error('The writer guardian identity is unavailable.');
    const owned = await this.port.inspect(guardian, identity);
    if (owned.alive !== true || owned.owned !== true)
      throw Error('The writer guardian ownership is uncertain.');
    const valid = (value) =>
      value?.pid === guardian.pid &&
      value.role === 'guardian' &&
      value.web?.pid === record.pid &&
      value.web.payloadId === record.payloadId &&
      value.web.writerBarrierVersion === 1;
    const status = await controlHost(this.root, 'status');
    if (!valid(status)) throw Error('The active web does not support a verified writer barrier.');
    const barrier = status.web.writerBarrier;
    const uuid = (value) =>
      typeof value === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    if (
      !barrier ||
      !['idle', 'held', 'acquiring', 'failed'].includes(barrier.state) ||
      (barrier.state === 'idle'
        ? barrier.id !== null && barrier.id !== undefined && !uuid(barrier.id)
        : !uuid(barrier.id))
    )
      throw Error('The active writer barrier status is ambiguous.');
    if (previous?.held && same(previous.record, record)) {
      if (
        status.web.writerBarrier?.id !== previous.barrierId ||
        status.web.writerBarrier.state !== 'held'
      )
        throw Error('The inherited writer barrier is no longer held.');
      return callback();
    }
    const fields = {
      barrierId: ['held', 'acquiring'].includes(barrier.state) ? barrier.id : crypto.randomUUID(),
      webPid: record.pid,
      webCreation: record.creation,
      payloadId: record.payloadId
    };
    const frame = { record, held: false, barrierId: fields.barrierId };
    if (barrier.state === 'failed') {
      const released = await controlHost(this.root, 'release-drain', {
        ...fields,
        barrierId: barrier.id
      });
      if (
        !valid(released) ||
        released.released !== true ||
        released.web.writerBarrier?.id !== barrier.id ||
        released.web.writerBarrier.state !== 'idle'
      )
        throw Error('The failed writer barrier release was not confirmed.');
    }
    try {
      const acquired = await controlHost(this.root, 'drain', fields);
      if (
        !valid(acquired) ||
        acquired.drained !== true ||
        acquired.web.writerBarrier?.id !== fields.barrierId ||
        acquired.web.writerBarrier.state !== 'held'
      )
        throw Error('The writer barrier was not confirmed.');
      frame.held = true;
      return await this.writerDrains.run(frame, callback);
    } finally {
      try {
        const remaining = await this.port.inspect(record, identity);
        if (remaining.alive !== false) {
          if (remaining.alive !== true || remaining.owned !== true)
            throw Error('The original writer ownership changed before barrier release.');
          const released = await controlHost(this.root, 'release-drain', fields);
          if (
            !valid(released) ||
            released.released !== true ||
            released.web.writerBarrier?.id !== fields.barrierId ||
            released.web.writerBarrier?.state !== 'idle'
          )
            throw Error('The original writer barrier release was not confirmed.');
        }
      } finally {
        frame.held = false;
      }
    }
  }
  async enterMaintenance() {
    if ((await lifecycleState(this.root)).desired !== 'stopped')
      await setLifecycle(this.root, 'maintenance');
    await ensureHost(this.root, this.port);
    await controlHost(this.root, 'maintenance');
  }
  async start(context) {
    if ((await lifecycleState(this.root)).desired === 'stopped')
      throw Object.assign(Error('Bridge was deliberately stopped; activation was not resumed.'), {
        code: 'installation_stopped'
      });
    let current;
    try {
      current = await controlHost(this.root, 'status', {}, 1000);
    } catch {}
    if (current) {
      const installation = await readInstallation(this.root),
        owner = await jsonFile(path.join(this.root, 'data/guardian-owner.json'), null);
      if (owner && (current.pid !== owner.pid || current.role !== 'guardian'))
        throw Error('The authenticated guardian identity changed.');
      if (!owner)
        throw Error(
          'The previous guardian identity is unavailable. Recover the installation before updating.'
        );
      const inspection = await this.port.inspect(owner, { root: this.root, id: installation.id });
      if (inspection.alive && !inspection.owned)
        throw Error('The previous guardian ownership is uncertain.');
      await controlHost(this.root, 'handoff');
      const deadline = Date.now() + 15000;
      let gone = false;
      while (Date.now() < deadline) {
        const state = await this.port.inspect(owner, { root: this.root, id: installation.id });
        if (!state.alive) {
          gone = true;
          break;
        }
        if (!state.owned) throw Error('The guardian identity changed during handoff.');
        await pause(100);
      }
      if (!gone) throw Error('The previous owned guardian has not exited.');
    }
    await ensureHost(this.root, this.port);
    await controlHost(this.root, 'launch', { payloadId: context.record.id });
  }
  async ready(context, { signal } = {}) {
    while (!signal?.aborted) {
      if ((await lifecycleState(this.root)).desired === 'stopped') return false;
      try {
        const result = await controlHost(this.root, 'status', {}, 1500);
        if (result.web?.ready === true && result.web.payloadId === context.record.id) return true;
      } catch {}
      await pause(150);
    }
    return false;
  }
  async stop(context) {
    await controlHost(this.root, 'retire', { payloadId: context.record.id });
  }
  async shouldRemainStopped() {
    const state = await lifecycleState(this.root);
    return state.desired === 'stopped' || state.priorDesired === 'stopped';
  }
  async leaveMaintenance() {
    const state = await lifecycleState(this.root),
      desired =
        state.desired === 'stopped' || state.priorDesired === 'stopped' ? 'stopped' : 'running';
    await setLifecycle(this.root, desired);
    await controlHost(this.root, desired === 'stopped' ? 'stop' : 'resume');
  }
  async resumeIfDesired() {
    const state = await readInstallation(this.root);
    if (state.transaction || (await lifecycleState(this.root)).desired !== 'running')
      return { started: false };
    await ensureHost(this.root, this.port);
    const result = await controlHost(this.root, 'resume');
    if (
      (await this.ready({ record: state.active }, { signal: AbortSignal.timeout(30000) })) === true
    )
      return { ...result, ready: true };
    if ((await lifecycleState(this.root)).desired !== 'running') return { started: false };
    throw Error(
      'The owned Bridge web process did not confirm readiness. Check health before retrying.'
    );
  }
  async startDeliberately() {
    if ((await readInstallation(this.root)).transaction)
      throw Error('Recover the interrupted update before starting Bridge.');
    await setLifecycle(this.root, 'running');
    return this.resumeIfDesired();
  }
  async stopDeliberately() {
    await setLifecycle(this.root, 'stopped');
    let result;
    try {
      result = await controlHost(this.root, 'stop');
    } catch (error) {
      const state = await readInstallation(this.root),
        record = await jsonFile(path.join(this.root, 'data/web-owner.json'), null);
      if (record && (await this.port.inspect(record, { root: this.root, id: state.id })).alive)
        throw error;
      result = { ok: true, stopped: true };
    }
    const state = await readInstallation(this.root),
      owner = await jsonFile(path.join(this.root, 'data/guardian-owner.json'), null);
    if (
      result.pid !== undefined &&
      (!owner || result.pid !== owner.pid || result.role !== 'guardian')
    )
      throw Error('Guardian identity changed during Stop. No unrelated process was stopped.');
    if (owner) {
      const deadline = Date.now() + 15000;
      while (true) {
        const proof = await this.port.inspect(owner, { root: this.root, id: state.id });
        if (!proof.alive) break;
        if (!proof.owned)
          throw Error('Guardian ownership is uncertain. No unrelated process was stopped.');
        if (Date.now() >= deadline)
          throw Error('The owned guardian has not exited. Stop intent remains saved.');
        await pause(100);
      }
    }
    return result;
  }
}
