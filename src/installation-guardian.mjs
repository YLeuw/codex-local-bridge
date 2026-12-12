import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WindowsInstallPort } from './windows-install-port.mjs';
import { readInstallation, verifyPayload } from './installation-payload.mjs';
import { lifecycleState, setLifecycle, jsonFile, atomicJson } from './install-files.mjs';
import { readCredential, webUrl } from './config.mjs';
import { hostPipe } from './installation-control.mjs';
const equal = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  a.length === b.length &&
  crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
export class OwnedGuardian {
  constructor({ root, port, fetchImpl = fetch, now = Date.now }) {
    Object.assign(this, { root, port, fetchImpl, now });
    this.data = path.join(root, 'data');
    this.web = { ready: false };
    this.closed = false;
    this.busy = false;
  }
  async readState() {
    this.installation = await readInstallation(this.root);
    this.intent = await lifecycleState(this.root);
    this.config = await jsonFile(path.join(this.data, 'config.json'));
    return this.installation;
  }
  async webControl(action, body) {
    const response = await this.fetchImpl(webUrl(this.config) + '/api/local-install/' + action, {
      method: action === 'health' ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + this.token,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(action === 'health' ? 2500 : 30000)
    });
    if (!response.ok) throw Error('Owned web control is unavailable.');
    const value = await response.json();
    const owner = await jsonFile(path.join(this.data, 'web-owner.json'), null);
    if (
      !owner ||
      value.pid !== owner.pid ||
      value.role !== 'web' ||
      value.payloadId !== owner.payloadId
    )
      throw Error('The authenticated web identity changed.');
    if (value.installationId !== this.installation.id)
      throw Error('The web port belongs to another installation.');
    return value;
  }
  async inspectWeb() {
    const record = await jsonFile(path.join(this.data, 'web-owner.json'), null);
    if (!record) return { alive: false, owned: false };
    return {
      ...(await this.port.inspect(record, { root: this.root, id: this.installation.id })),
      record
    };
  }
  async startWeb(payloadId) {
    await this.readState();
    const active = this.installation.active;
    if (this.intent.desired === 'stopped') throw Error('Bridge is deliberately stopped.');
    if (!active || active.id !== payloadId) throw Error('Payload selection changed.');
    const current = await this.inspectWeb();
    if (current.alive) {
      if (!current.owned) throw Error('An existing process cannot be identified safely.');
      if (current.record.payloadId !== payloadId)
        throw Error('The previous Bridge web process is still active.');
      try {
        const health = await this.webControl('health');
        this.web = { ...health, ready: !health.quiescing && !health.restoreReviewRequired };
      } catch {
        // Identity is retained while an already-created web child binds its port.
        // No process or delivery is replaced; the caller must confirm readiness.
        this.web = { payloadId, ready: false, state: 'starting' };
      }
      return;
    }
    const payload = path.join(this.root, 'versions', active.id);
    await verifyPayload(payload, active.manifest);
    // Probe the chosen loopback port before creating a web process. A listening
    // foreign service is a conflict, never evidence of another owned instance.
    const occupied = await new Promise((resolve) => {
      const s = net.connect(this.config.webPort, this.config.webHost);
      s.setTimeout(500);
      const finish = (x) => {
        s.destroy();
        resolve(x);
      };
      s.once('connect', () => finish(true));
      s.once('error', () => finish(false));
      s.once('timeout', () => finish(true));
    });
    if (occupied) throw Error('The configured web port is already in use.');
    const node = path.join(payload, 'bin/node.exe'),
      script = path.join(payload, 'src/server.mjs'),
      child = this.port.start(node, script, {
        root: this.root,
        id: this.installation.id,
        data: this.data
      });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    const creation = await this.port.creation(child.pid, node, script, this.installation.id);
    await atomicJson(path.join(this.data, 'web-owner.json'), {
      pid: child.pid,
      node,
      script,
      creation,
      payloadId
    });
    this.web = { ready: false, payloadId, state: 'starting' };
  }
  async stopWeb() {
    await this.readState();
    const current = await this.inspectWeb();
    if (!current.alive) {
      this.web = { ready: false, state: 'stopped' };
      return;
    }
    if (!current.owned) throw Error('Process ownership is uncertain. No process was stopped.');
    await this.webControl('quiesce');
    const until = this.now() + 15000;
    while (this.now() < until) {
      const state = await this.port.inspect(current.record, {
        root: this.root,
        id: this.installation.id
      });
      if (!state.alive) {
        this.web = { ready: false, state: 'stopped' };
        return;
      }
      if (!state.owned) throw Error('Process identity changed during shutdown.');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw Error(
      'The owned web process did not finish shutting down. Native engines were retained.'
    );
  }
  updatePower() {
    const mode = this.intent.desired === 'running' ? this.config.keepAwake || 'never' : 'never';
    if (this.powerMode !== mode) {
      this.power?.stdin?.end();
      this.power = mode === 'never' ? null : this.port.power(mode);
      this.powerMode = mode;
    }
  }
  async tick() {
    if (this.closed || this.busy) return;
    this.busy = true;
    try {
      await this.readState();
      this.updatePower();
      if (this.intent.desired === 'stopped' && !this.installation.transaction) {
        await this.stopWeb();
        clearInterval(this.timer);
        this.timer = null;
        return;
      }
      if (this.intent.desired !== 'running' || this.installation.transaction) {
        this.web = { ...this.web, state: this.intent.desired };
        return;
      }
      try {
        this.web = { ...(await this.webControl('health')), ready: true };
      } catch {
        await this.startWeb(this.installation.active?.id);
      }
    } catch {
      this.web = { ...this.web, ready: false, state: 'failed' };
    } finally {
      this.busy = false;
    }
  }
  async command(message) {
    if (
      message.installationId !== this.installation.id ||
      !equal(message.token, this.token) ||
      ![
        'status',
        'maintenance',
        'launch',
        'resume',
        'stop',
        'handoff',
        'retire',
        'drain',
        'release-drain'
      ].includes(message.command)
    )
      throw Error('Invalid host request.');
    if (message.command === 'status') {
      try {
        const health = await this.webControl('health');
        this.web = { ...health, ready: !health.quiescing && !health.restoreReviewRequired };
      } catch {
        this.web = { ...this.web, ready: false };
      }
      return {
        pid: process.pid,
        role: 'guardian',
        guardianPayloadId: path.basename(
          path.dirname(path.dirname(fileURLToPath(import.meta.url)))
        ),
        web: this.web,
        intent: (await lifecycleState(this.root)).desired
      };
    }
    const deadline = this.now() + 15000;
    while (this.busy && this.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    if (this.busy) throw Error('Host maintenance is already running.');
    this.busy = true;
    try {
      if (message.command === 'drain' || message.command === 'release-drain') {
        if (
          typeof message.barrierId !== 'string' ||
          message.barrierId.length !== 36 ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(message.barrierId)
        )
          throw Error('A writer barrier identity is required.');
        const current = await this.inspectWeb();
        if (
          !current.alive ||
          !current.owned ||
          current.record.pid !== message.webPid ||
          current.record.creation !== message.webCreation ||
          current.record.payloadId !== message.payloadId
        )
          throw Error('The owned web identity changed before writer control.');
        const acquiring = message.command === 'drain';
        const web = await this.webControl(acquiring ? 'drain/acquire' : 'drain/release', {
          barrierId: message.barrierId
        });
        if (
          web.writerBarrierVersion !== 1 ||
          web.writerBarrier?.id !== message.barrierId ||
          web.writerBarrier?.state !== (acquiring ? 'held' : 'idle')
        )
          throw Error('The owned web did not confirm its writer barrier.');
        return acquiring ? { drained: true, web } : { released: true, web };
      }
      if (message.command === 'retire') {
        if (
          typeof message.payloadId !== 'string' ||
          !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,100}$/.test(message.payloadId)
        )
          throw Error('An exact payload retirement target is required.');
        const current = await this.inspectWeb();
        if (current.alive && current.record.payloadId !== message.payloadId)
          throw Error('The requested payload is not the current web process.');
        await this.stopWeb();
        return { retired: true };
      }
      if (message.command === 'handoff') {
        await this.readState();
        if (this.intent.desired !== 'maintenance') throw Error('Handoff requires maintenance.');
        await this.stopWeb();
        return { handoff: true };
      }
      if (['maintenance', 'stop'].includes(message.command)) {
        if (message.command === 'stop' || (await lifecycleState(this.root)).desired !== 'stopped')
          await setLifecycle(this.root, message.command === 'stop' ? 'stopped' : 'maintenance');
        await this.stopWeb();
        return { stopped: true };
      }
      if (message.command === 'launch') {
        await this.readState();
        if (this.intent.desired === 'stopped') throw Error('Bridge is deliberately stopped.');
        if (message.payloadId !== this.installation.active?.id)
          throw Error('Invalid selected payload.');
        await this.startWeb(message.payloadId);
        return { started: true };
      }
      await this.readState();
      if (this.intent.desired === 'running' && !this.installation.transaction) {
        await this.startWeb(this.installation.active?.id);
        if (!this.timer && this.server && !this.closed)
          this.timer = setInterval(() => this.tick(), 2000);
      }
      return { resumed: true };
    } finally {
      this.busy = false;
    }
  }
  async listen() {
    await this.readState();
    this.token = readCredential(path.join(this.data, 'host-token'));
    this.server = net.createServer((socket) => {
      let text = '',
        handled = false;
      socket.setTimeout(35000, () => socket.destroy());
      socket.on('error', () => {});
      socket.on('data', (bytes) => {
        text += bytes;
        if (text.length > 8192) return socket.destroy();
        if (handled || !text.includes('\n')) return;
        handled = true;
        let request;
        try {
          request = JSON.parse(text.slice(0, text.indexOf('\n')));
        } catch {
          return socket.destroy();
        }
        this.command(request).then(
          (result) =>
            socket.end(
              JSON.stringify({
                ok: true,
                installationId: this.installation.id,
                pid: process.pid,
                role: 'guardian',
                ...result
              }) + '\n',
              () => {
                if (result.handoff || (request.command === 'stop' && result.stopped))
                  this.close().catch(() => {});
              }
            ),
          () =>
            socket.end(
              JSON.stringify({
                ok: false,
                installationId: this.installation.id,
                code: 'host_operation_refused'
              }) + '\n'
            )
        );
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(hostPipe(this.installation.id), resolve);
    });
    this.timer = setInterval(() => this.tick(), 2000);
    await this.tick();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.power?.stdin?.end();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
if (
  process.argv[1] &&
  syncFs.realpathSync(process.argv[1]).toLowerCase() ===
    syncFs.realpathSync(fileURLToPath(import.meta.url)).toLowerCase()
) {
  const root = process.env.CODEX_BRIDGE_INSTALLATION_ROOT,
    id = process.env.CODEX_BRIDGE_INSTALLATION_ID;
  if (!root || process.argv[2] !== '--installation-id' || process.argv[3] !== id)
    throw Error('An explicit owned installation identity is required.');
  const guardian = new OwnedGuardian({
    root,
    port: new WindowsInstallPort({
      scripts: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts')
    })
  });
  try {
    await guardian.listen();
  } catch (error) {
    if (error.code !== 'EADDRINUSE') {
      console.error(
        JSON.stringify({ code: 'guardian_start_failed', kind: error.code || error.name })
      );
      process.exitCode = 1;
    }
  }
}
