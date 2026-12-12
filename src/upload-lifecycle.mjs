import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readProtectedFile, writeProtectedFile } from './protected-storage.mjs';
import { HttpError } from './journal.mjs';
import { readComposerIntents } from './composer-intents.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
function ordinary(file, directory = false) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()))
    throw Error('Upload retention requires ordinary files and directories.');
  return stat;
}

// Only this server's newly created, explicitly cancelled, never-exposed files
// can be reclaimed. Absence from the ledger always means retain, never delete.
export class UploadLifecycle {
  constructor({
    runtime,
    cipher,
    now = Date.now,
    graceMs = 86400000,
    setTimer = setTimeout,
    clearTimer = clearTimeout
  }) {
    Object.assign(this, {
      runtime: path.resolve(runtime),
      cipher,
      now,
      graceMs,
      setTimer,
      clearTimer
    });
    this.closed = true;
    this.paused = false;
    this.pauseGeneration = 0;
    this.retryAt = 0;
    this.nextAt = null;
    this.error = null;
    this.directory = path.join(this.runtime, 'uploads');
    this.file = path.join(this.runtime, 'upload-lifecycle.cbe');
    ordinary(this.runtime, true);
    this.load();
  }
  load() {
    if (!fs.existsSync(this.file)) return { version: 1, records: {} };
    ordinary(this.file);
    const value = JSON.parse(readProtectedFile(this.file, this.cipher));
    if (
      value.version !== 1 ||
      !value.records ||
      typeof value.records !== 'object' ||
      Array.isArray(value.records)
    )
      throw Error('Upload retention state is invalid.');
    for (const [id, row] of Object.entries(value.records))
      if (
        !uuid.test(id) ||
        !row ||
        !/^[a-f0-9]{64}$/.test(row.digest) ||
        !/^[a-f0-9]{64}$/.test(row.owner) ||
        !Number.isFinite(row.createdAt) ||
        (row.releasedAt !== null && !Number.isFinite(row.releasedAt))
      )
        throw Error('Upload retention entry is invalid.');
    return value;
  }
  save(value) {
    if (fs.existsSync(this.file)) ordinary(this.file);
    writeProtectedFile(this.file, Buffer.from(JSON.stringify(value)), this.cipher);
  }
  beginWriter(previous, next) {
    const identity = (value) =>
      hash(
        JSON.stringify(
          value && Number.isInteger(value.pid) && typeof value.startedAt === 'string'
            ? [value.pid, value.startedAt]
            : null
        )
      );
    const state = this.load();
    // A restore, old-version writer, or missing process checkpoint cannot
    // prove that references were tracked. Permanently retain those candidates.
    if (state.writer !== identity(previous)) this.pin(Object.keys(state.records));
    state.writer = identity(next);
    this.save(state);
  }
  guardFile(id) {
    if (!uuid.test(id)) throw Error('Invalid upload identity.');
    return path.join(this.runtime, 'upload-guard-' + id + '.cbe');
  }
  guard(id) {
    const file = this.guardFile(id);
    if (!fs.existsSync(file)) return null;
    ordinary(file);
    const value = JSON.parse(readProtectedFile(file, this.cipher));
    if (value.version !== 1 || value.id !== id || !['pin', 'claim'].includes(value.kind))
      throw Error('Upload reference guard is invalid.');
    return value;
  }
  createGuard(id, fields) {
    try {
      writeProtectedFile(
        this.guardFile(id),
        Buffer.from(JSON.stringify({ version: 1, id, ...fields })),
        this.cipher,
        { exclusive: true }
      );
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return this.guard(id);
  }
  register(id, owner) {
    if (!uuid.test(id) || typeof owner !== 'string' || !owner)
      throw Error('Upload ownership is unavailable.');
    ordinary(this.directory, true);
    const file = path.join(this.directory, id);
    ordinary(file);
    // Authenticating the actual image binds registration to protected bytes.
    readProtectedFile(file, this.cipher);
    const state = this.load();
    if (Object.hasOwn(state.records, id) || this.guard(id))
      throw Error('Upload identity already exists.');
    state.records[id] = {
      owner: hash(owner),
      createdAt: this.now(),
      releasedAt: null,
      digest: hash(fs.readFileSync(file))
    };
    this.save(state);
  }
  pin(ids) {
    for (const id of ids) {
      if (!uuid.test(id)) continue;
      const current = this.guard(id);
      if (current?.kind === 'claim')
        throw new HttpError(409, 'This cancelled image has entered cleanup. Attach it again.');
      if (current?.kind === 'pin') continue;
      if (!fs.existsSync(path.join(this.directory, id))) continue;
      ordinary(this.directory, true);
      ordinary(path.join(this.directory, id));
      // Exclusive, authenticated markers arbitrate with cleanup atomically,
      // including references prepared by another process. A losing writer
      // cannot persist a reference or expose image bytes after deletion starts.
      const guard = this.createGuard(id, { kind: 'pin', at: this.now() });
      if (guard.kind !== 'pin')
        throw new HttpError(409, 'This cancelled image has entered cleanup. Attach it again.');
    }
  }
  pinReferences(value) {
    const matches = new Set();
    let nodes = 0;
    function visit(node, depth = 0) {
      if (++nodes > 100000 || depth > 64)
        throw new HttpError(413, 'Attachment reference input is too large.');
      if (typeof node === 'string') {
        for (const match of node.matchAll(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g))
          matches.add(match[0]);
      } else if (Array.isArray(node)) for (const item of node) visit(item, depth + 1);
      else if (node && typeof node === 'object')
        for (const [key, item] of Object.entries(node)) {
          visit(key, depth + 1);
          visit(item, depth + 1);
        }
    }
    visit(value);
    if (matches.size) this.pin(matches);
  }
  release(id, owner) {
    if (!uuid.test(id) || typeof owner !== 'string' || !owner)
      throw new HttpError(400, 'Invalid cancelled attachment.');
    const state = this.load(),
      row = state.records[id];
    // The browser's claim that an image is unused cannot unpin it or make an
    // old/unknown image eligible. Another device cannot cancel this upload.
    if (!row || this.guard(id)?.kind === 'pin') return { releaseScheduled: false };
    if (row.owner !== hash(owner))
      throw new HttpError(403, 'Only the original uploader can cancel this attachment.');
    if (row.releasedAt === null) {
      row.releasedAt = this.now();
      this.save(state);
    }
    this.arm();
    return { releaseScheduled: true };
  }
  start(onDue) {
    this.onDue = onDue;
    this.closed = false;
    this.paused = false;
    this.arm();
  }
  stop() {
    this.closed = true;
    this.pauseGeneration++;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }
  pause() {
    const snapshot = { paused: this.paused, enabled: !this.closed && Boolean(this.onDue) };
    this.paused = true;
    this.pauseGeneration++;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    return snapshot;
  }
  resume(snapshot) {
    this.paused = snapshot.paused;
    if (snapshot.enabled && !this.closed && !this.paused) this.arm();
  }
  arm() {
    if (this.closed || this.paused || !this.onDue || this.pending) return;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    const dates = Object.entries(this.load().records)
      .filter(([id, row]) => row.releasedAt !== null && this.guard(id)?.kind !== 'pin')
      .map(([, row]) => row.releasedAt + this.graceMs);
    if (!dates.length) {
      this.nextAt = null;
      return;
    }
    this.nextAt = Math.max(this.now(), Math.min(...dates), this.retryAt);
    const generation = this.pauseGeneration;
    this.timer = this.setTimer(
      () => {
        if (this.closed || this.paused || generation !== this.pauseGeneration) return;
        this.timer = null;
        this.pending = Promise.resolve()
          .then(() => {
            if (this.closed || this.paused || generation !== this.pauseGeneration) return;
            return this.onDue();
          })
          .then(() => {
            this.retryAt = 0;
            this.error = null;
          })
          .catch(() => {
            this.retryAt = this.now() + 300000;
            this.error =
              'Cancelled-image cleanup could not finish. All uncertain images were retained.';
          })
          .finally(() => {
            this.pending = null;
            this.arm();
          });
        return this.pending;
      },
      Math.min(2147483647, Math.max(0, this.nextAt - this.now()))
    );
    this.timer?.unref?.();
  }
  protectStoredReferences() {
    const intents = readComposerIntents(path.join(this.runtime, 'composer-intents.cbe'), {
      cipher: this.cipher
    });
    for (const intent of intents) this.pin(intent.delivery.attachments);
    const files = [];
    for (const name of fs.readdirSync(this.runtime))
      if (
        ['schedules.json', 'supervisors.json'].includes(name) ||
        /^supervisor-request-[a-f0-9-]{36}\.cbe$/.test(name)
      )
        files.push(path.join(this.runtime, name));
    const drafts = path.join(this.runtime, 'drafts');
    if (fs.existsSync(drafts)) {
      ordinary(drafts, true);
      for (const name of fs.readdirSync(drafts)) {
        if (!/^[a-f0-9]{64}\.cbe$/.test(name)) throw Error('Draft retention scan is incomplete.');
        files.push(path.join(drafts, name));
      }
    }
    if (files.length > 10000) throw Error('Upload reference inventory is too large.');
    let bytes = 0;
    for (const file of files) {
      bytes += ordinary(file).size;
      if (bytes > 32 * 1024 * 1024) throw Error('Upload reference scan budget exceeded.');
      this.pinReferences(JSON.parse(readProtectedFile(file, this.cipher)));
    }
  }
  collect() {
    this.protectStoredReferences();
    const state = this.load();
    let removed = 0,
      bytes = 0;
    if (!fs.existsSync(this.directory)) {
      if (Object.keys(state.records).length)
        throw Error('Upload inventory is unavailable; cleanup retained its records.');
      return { removed, bytes };
    }
    ordinary(this.directory, true);
    for (const [id, row] of Object.entries(state.records)) {
      const prior = this.guard(id);
      if (prior?.kind === 'pin') {
        delete state.records[id];
        this.save(state);
        continue;
      }
      if (row.releasedAt === null || this.now() - row.releasedAt < this.graceMs) continue;
      const file = path.join(this.directory, id);
      if (!fs.existsSync(file)) {
        delete state.records[id];
        this.save(state);
        continue;
      }
      const stat = ordinary(file);
      if (stat.size > 16 * 1024 * 1024 + 1024 || hash(fs.readFileSync(file)) !== row.digest)
        throw Error('Upload bytes changed; cleanup retained the image.');
      readProtectedFile(file, this.cipher);
      const guard =
        prior ||
        this.createGuard(id, {
          kind: 'claim',
          digest: row.digest,
          owner: row.owner,
          releasedAt: row.releasedAt,
          at: this.now()
        });
      if (
        guard.kind !== 'claim' ||
        guard.digest !== row.digest ||
        guard.owner !== row.owner ||
        guard.releasedAt !== row.releasedAt
      )
        throw Error('Upload cleanup claim differs; the image was retained.');
      // Claim is durable before unlink; no new reference may pass it. A crash
      // can resume this idempotent file cleanup, never an agent operation.
      fs.unlinkSync(file);
      delete state.records[id];
      this.save(state);
      removed++;
      bytes += stat.size;
    }
    return { removed, bytes };
  }
}
