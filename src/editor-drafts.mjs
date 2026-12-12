import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { HttpError } from './journal.mjs';
import { checkId } from './validation.mjs';
import {
  readProtectedFile,
  writeProtectedFile,
  protectedDraftFiles
} from './protected-storage.mjs';

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const contextArrays = [
  'attachmentOrder',
  'imageAttachments',
  'imageCommentDrafts',
  'appshotContexts',
  'fileAttachments',
  'pastedTextAttachments',
  'uploadedFileAttachments',
  'addedFiles',
  'mcpAppModelContextAttachments',
  'responseTextAnnotations',
  'selectedTextAttachments'
];
const attachmentArrays = contextArrays.filter(
  (key) => !['attachmentOrder', 'responseTextAnnotations'].includes(key)
);
const supportedKeys = (value, keys) =>
  record(value) && Object.keys(value).every((key) => keys.includes(key));

// The native reader unwraps {draft: ...}. The supported compatibility subset
// is deliberately narrower: {draft:{prompt,pullRequestChecks?,context arrays?},
// viewState?:{context arrays?}}. Unknown wrapper/draft semantics are rejected.
function decodeDraft(value, retained) {
  let draft = value,
    viewState = {};
  if (record(value) && Object.hasOwn(value, 'draft')) {
    if (!supportedKeys(value, ['draft', 'viewState']) || !record(value.draft)) return null;
    draft = value.draft;
    viewState = Object.hasOwn(value, 'viewState') ? value.viewState : {};
    if (!supportedKeys(viewState, contextArrays)) return null;
  }
  if (
    typeof draft !== 'string' &&
    !supportedKeys(draft, ['prompt', 'pullRequestChecks', ...contextArrays])
  )
    return null;
  if (record(draft) && !Object.hasOwn(draft, 'prompt')) return null;
  if (
    record(draft) &&
    Object.hasOwn(draft, 'pullRequestChecks') &&
    !Array.isArray(draft.pullRequestChecks)
  )
    return null;
  const prompt = typeof draft === 'string' ? draft : draft.prompt;
  let rich = retained != null || Boolean(draft?.pullRequestChecks?.length),
    hasAttachments = false,
    count = 0;
  for (const scope of [draft, viewState])
    if (record(scope))
      for (const key of contextArrays) {
        if (Object.hasOwn(scope, key) && !Array.isArray(scope[key])) return null;
        if (scope[key]?.length) {
          rich = true;
          if (attachmentArrays.includes(key)) hasAttachments = true;
        }
      }
  function text(node, depth = 0) {
    if (++count > 10000 || depth > 32 || !record(node)) throw Error('Unsupported draft structure');
    if (node.marks != null && (!Array.isArray(node.marks) || node.marks.length)) rich = true;
    if (
      node.attrs != null &&
      (!record(node.attrs) || Object.values(node.attrs).some((value) => value != null))
    )
      rich = true;
    if (node.type === 'text') {
      if (typeof node.text !== 'string') throw Error('Unsupported text');
      return node.text;
    }
    if (node.type === 'hardBreak') return '\n';
    if (
      ![
        'doc',
        'paragraph',
        'heading',
        'codeBlock',
        'blockquote',
        'bulletList',
        'orderedList',
        'listItem'
      ].includes(node.type)
    )
      rich = true;
    if (node.content != null && !Array.isArray(node.content))
      throw Error('Unsupported draft content');
    return (node.content || [])
      .map((child) => text(child, depth + 1))
      .join(['doc', 'bulletList', 'orderedList'].includes(node.type) ? '\n' : '');
  }
  let content;
  try {
    if (typeof prompt === 'string') content = prompt;
    else if (
      supportedKeys(prompt, ['document', 'plainTextMode']) &&
      record(prompt.document) &&
      (prompt.plainTextMode == null || typeof prompt.plainTextMode === 'boolean')
    )
      content = text(prompt.document);
    else return null;
  } catch {
    return null;
  }
  if (content.length > 50000) return null;
  return { text: content, hasRichContext: rich, hasAttachments };
}

export function extractDrafts(state) {
  const atoms = state?.['persisted-atom-state'];
  if (!record(atoms)) return new Map();
  const result = new Map(),
    keys = Object.keys(atoms)
      .filter((key) => /^composer-prompt-drafts-v\d+$/.test(key))
      .sort((a, b) => Number(a.match(/\d+$/)[0]) - Number(b.match(/\d+$/)[0]));
  for (const key of keys.slice(-1)) {
    if (!record(atoms[key])) continue;
    for (const [name, value] of Object.entries(atoms[key])) {
      const match = /^local:([\w-]{1,120})$/.exec(name);
      if (!match) continue;
      const retained = atoms['composer-retained-documents-v1']?.[name],
        draft = decodeDraft(value, retained);
      if (!draft) continue;
      if (draft.text.trim() || draft.hasRichContext)
        result.set(match[1], {
          ...draft,
          source: 'vscode',
          readOnly: true,
          revision: crypto
            .createHash('sha256')
            .update(JSON.stringify([value, retained ?? null]))
            .digest('hex')
        });
    }
  }
  return result;
}

// Read-only compatibility adapter. It never writes VS Code's database or
// injects code into a webview. Unsupported native storage formats yield no draft.
export class EditorDrafts extends EventEmitter {
  constructor({
    userRoot = process.env.APPDATA ? path.join(process.env.APPDATA, 'Code/User') : null,
    files = []
  } = {}) {
    super();
    this.userRoot = userRoot;
    this.files = new Map();
    this.watchers = new Map();
    this.timers = new Map();
    this.readFailures = new Set();
    this.watchFailures = new Set();
    this.discoveryFailures = new Set();
    this.reconciling = 0;
    this.pendingChanges = new Set();
    this.closed = false;
    this.discover(files);
  }
  notifyChanged(id) {
    if (this.reconciling) this.pendingChanges.add(id);
    else this.emit('changed', id);
  }
  notifyDrafts() {
    const ids = new Set();
    for (const state of this.files.values()) for (const id of state.drafts.keys()) ids.add(id);
    for (const id of ids) this.notifyChanged(id);
  }
  markStale(directory) {
    const firstFailure = !this.watchFailures.has(directory);
    this.watchFailures.add(directory);
    if (firstFailure) this.notifyDrafts();
  }
  isStale(file) {
    // Any unknown profile may hold this same chat with additional context.
    // A readable selected caption cannot establish uniqueness on its own.
    return (
      this.closed ||
      this.reconciling > 0 ||
      this.readFailures.size > 0 ||
      this.watchFailures.size > 0 ||
      this.discoveryFailures.size > 0 ||
      !this.watchers.has(path.dirname(file))
    );
  }
  status() {
    return {
      state:
        this.closed ||
        this.reconciling > 0 ||
        this.readFailures.size ||
        this.watchFailures.size ||
        this.discoveryFailures.size ||
        [...this.files.keys()].some((file) => this.isStale(file))
          ? 'stale'
          : 'ready'
    };
  }
  watchDirectory(directory, callback) {
    if (this.watchers.has(directory) || !fs.existsSync(directory)) return;
    try {
      const watcher = fs.watch(directory, { persistent: false }, (_event, name) =>
        callback(String(name))
      );
      watcher.on('error', () => {
        watcher.close();
        this.watchers.delete(directory);
        this.markStale(directory);
      });
      this.watchers.set(directory, watcher);
      if (this.watchFailures.delete(directory)) this.notifyDrafts();
    } catch {
      this.markStale(directory);
    }
  }
  discover(extra = []) {
    this.reconciling++;
    try {
      const files = [...extra];
      if (this.userRoot) {
        files.push(path.join(this.userRoot, 'globalStorage/state.vscdb'));
        const profiles = path.join(this.userRoot, 'profiles');
        try {
          for (const entry of fs.readdirSync(profiles, { withFileTypes: true }))
            if (entry.isDirectory())
              files.push(path.join(profiles, entry.name, 'globalStorage/state.vscdb'));
          if (this.discoveryFailures.delete(profiles)) this.notifyDrafts();
        } catch (error) {
          // A genuinely absent optional profiles directory is an empty list;
          // permission/IO/shape failures leave competing profiles unknown.
          if (error.code === 'ENOENT') {
            if (this.discoveryFailures.delete(profiles)) this.notifyDrafts();
          } else {
            const firstFailure = !this.discoveryFailures.has(profiles);
            this.discoveryFailures.add(profiles);
            if (firstFailure) this.notifyDrafts();
          }
        }
        this.watchDirectory(profiles, () => this.discover());
        this.watchDirectory(this.userRoot, (name) => {
          if (name === 'profiles' || name === 'globalStorage') this.discover();
        });
      }
      for (const file of files) {
        this.watchDirectory(path.dirname(file), (name) => {
          if (!/^state\.vscdb(?:-wal|-shm)?$/.test(name)) return;
          clearTimeout(this.timers.get(file));
          const timer = setTimeout(() => {
            this.timers.delete(file);
            this.load(file);
          }, 40);
          timer.unref();
          this.timers.set(file, timer);
        });
        if (!this.files.has(file)) this.load(file);
      }
    } finally {
      this.reconciling--;
      if (!this.reconciling) {
        const changed = [...this.pendingChanges];
        this.pendingChanges.clear();
        for (const id of changed) this.notifyChanged(id);
      }
    }
  }
  load(file) {
    if (this.closed) return;
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('openai.chatgpt');
      const next = extractDrafts(row ? JSON.parse(String(row.value)) : {}),
        previous = this.files.get(file)?.drafts || new Map();
      const wasStale = this.isStale(file);
      const recovered = this.readFailures.delete(file);
      this.files.set(file, { drafts: next, modified: fs.statSync(file).mtimeMs });
      for (const id of new Set([...previous.keys(), ...next.keys()]))
        if (wasStale || JSON.stringify(previous.get(id)) !== JSON.stringify(next.get(id)))
          this.notifyChanged(id);
      if (recovered) this.notifyDrafts();
    } catch {
      // Retain readable text during replacement/failure, but never present it
      // as a current draft until a later successful native read.
      const firstFailure = !this.readFailures.has(file);
      this.readFailures.add(file);
      if (firstFailure) this.notifyDrafts();
    } finally {
      db?.close();
    }
  }
  read(id) {
    const sources = [...this.files]
      .filter(([, state]) => state.drafts.has(id))
      .sort((a, b) => b[1].modified - a[1].modified);
    if (!sources.length) return null;
    const [file, state] = sources[0],
      draft = state.drafts.get(id);
    return {
      ...draft,
      revision: crypto
        .createHash('sha256')
        .update(
          JSON.stringify([
            process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file),
            id,
            draft.revision
          ])
        )
        .digest('hex'),
      ...(sources.length > 1 ? { hasRichContext: true, ambiguousSource: true } : {}),
      ...(this.isStale(file)
        ? { stale: true, contextUnknown: true, hasRichContext: true, readOnly: true }
        : {})
    };
  }
  close() {
    this.closed = true;
    for (const watcher of this.watchers.values()) watcher.close();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.watchers.clear();
    this.timers.clear();
  }
}

// Bridge owns only this encrypted copy. Native persistence requires an adapter
// with an atomic revision check; the SQLite observer above is never a writer.
const validOwnerKey = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const nativeEpoch = (value) =>
  typeof value === 'string' ? /^([a-f0-9-]{36}):[1-9][0-9]{0,14}$/.exec(value)?.[1] : undefined;
function plainLiveOwner(value) {
  return (
    value.nativeWritable === true &&
    value.nativePreservesContext === true &&
    value.nativeDraft?.canWriteText === true &&
    value.nativeDraft.readOnly === false &&
    value.nativeDraft.hasRichContext === false &&
    value.nativeDraft.hasAttachments !== true &&
    value.nativeDraft.contextUnknown !== true &&
    validOwnerKey(value.nativeOwnerKey)
  );
}
function rebaseAcknowledgedEpoch(value) {
  const saved = value.draft,
    live = value.nativeDraft;
  if (
    saved?.nativeSync !== 'synced' ||
    !plainLiveOwner(value) ||
    !Array.isArray(saved.attachments) ||
    saved.attachments.length ||
    !validOwnerKey(saved.nativeOwnerKey) ||
    saved.nativeOwnerKey !== value.nativeOwnerKey ||
    saved.text !== live.text ||
    !nativeEpoch(saved.nativeRevision) ||
    !nativeEpoch(live.revision) ||
    nativeEpoch(saved.nativeRevision) === nativeEpoch(live.revision)
  )
    return value;
  // This is read-time metadata only. The encrypted Bridge revision, contents,
  // receipts and native composer remain untouched until the next explicit save.
  return { ...value, draft: { ...saved, nativeRevision: live.revision } };
}
export class BridgeDrafts {
  constructor({ runtime, cipher, native, pendingWrites = new Set(), isMaintenance = () => false }) {
    this.runtime = runtime;
    this.directory = path.join(runtime, 'drafts');
    this.cipher = cipher;
    this.native = native;
    this.operations = new Map();
    this.pendingWrites = pendingWrites;
    this.isMaintenance = isMaintenance;
  }
  file(id) {
    checkId(id);
    return path.join(this.directory, crypto.createHash('sha256').update(id).digest('hex') + '.cbe');
  }
  read(id) {
    const file = this.file(id);
    protectedDraftFiles(this.runtime);
    let draft = null;
    if (fs.existsSync(file)) draft = JSON.parse(readProtectedFile(file, this.cipher));
    return {
      draft,
      nativeDraft: this.native?.read(id) || null,
      nativeWritable:
        typeof this.native?.snapshot !== 'function' &&
        typeof this.native?.compareAndSet === 'function',
      nativeWriteReason:
        typeof this.native?.compareAndSet === 'function'
          ? null
          : 'live_composer_revision_unavailable'
    };
  }
  async snapshot(id) {
    const stored = this.read(id);
    if (typeof this.native?.snapshot === 'function')
      return rebaseAcknowledgedEpoch({ ...stored, ...(await this.native.snapshot(id)) });
    return stored;
  }
  retireDelivered(id, body) {
    checkId(id);
    if (this.isMaintenance())
      throw new HttpError(
        503,
        'Bridge state maintenance is running. Delivered draft retirement is deferred.'
      );
    if (!this.cipher) throw new HttpError(503, 'Protected draft storage is unavailable.');
    const validBody = (value) =>
      record(value) &&
      typeof value.text === 'string' &&
      value.text.length <= 50000 &&
      Array.isArray(value.attachments) &&
      value.attachments.length <= 4 &&
      value.attachments.every(
        (item) =>
          typeof item === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item)
      );
    if (
      !validBody(body) ||
      !(
        body.expectedRevision === null ||
        (typeof body.expectedRevision === 'string' &&
          /^[a-zA-Z0-9_-]{1,120}$/.test(body.expectedRevision))
      )
    )
      throw new HttpError(400, 'Invalid delivered draft.');
    // Capture before waiting behind a native-sensitive save. This operation owns
    // only the protected Bridge copy, never the live native composer.
    const original = {
      text: body.text,
      attachments: [...body.attachments],
      expectedRevision: body.expectedRevision
    };
    const operation = (this.operations.get(id) || Promise.resolve())
      .catch(() => {})
      .then(() => {
        if (this.isMaintenance())
          throw new HttpError(
            503,
            'Bridge state maintenance is running. Delivered draft retirement is deferred.'
          );
        const file = this.file(id);
        const present = protectedDraftFiles(this.runtime).includes(file);
        const current = present ? JSON.parse(readProtectedFile(file, this.cipher)) : null;
        if (
          present &&
          (!validBody(current) ||
            typeof current.revision !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,120}$/.test(current.revision))
        )
          throw new HttpError(503, 'Protected draft storage could not be verified.');
        if (current) {
          if (!current.text && !current.attachments.length)
            return { retired: true, draft: current };
          const same =
            current.text === original.text &&
            current.attachments.length === original.attachments.length &&
            current.attachments.every((item, index) => item === original.attachments[index]);
          if (!same) return { retired: true, draft: current };
          if (current.revision !== original.expectedRevision)
            return { retired: false, draft: current };
        }
        const draft = {
          text: '',
          attachments: [],
          revision: crypto.randomUUID(),
          nativeSync: 'unavailable',
          nativeRevision: null
        };
        fs.mkdirSync(this.directory, { recursive: true });
        writeProtectedFile(file, Buffer.from(JSON.stringify(draft)), this.cipher);
        return { retired: true, draft, clearedFrom: original.expectedRevision };
      });
    return this.trackOperation(id, operation);
  }
  trackOperation(id, operation) {
    this.operations.set(id, operation);
    this.pendingWrites.add(operation);
    operation.then(
      () => this.pendingWrites.delete(operation),
      () => this.pendingWrites.delete(operation)
    );
    operation
      .finally(() => {
        if (this.operations.get(id) === operation) this.operations.delete(id);
      })
      .catch(() => {});
    return operation;
  }
  save(id, body) {
    checkId(id);
    if (this.isMaintenance())
      throw new HttpError(
        503,
        'Bridge state maintenance is running. Your draft is kept in this browser.'
      );
    if (!this.cipher) throw new HttpError(503, 'Protected draft storage is unavailable.');
    const operation = (this.operations.get(id) || Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (body.intent !== undefined && body.intent !== 'adopt-native')
          throw new HttpError(400, 'Invalid draft intent.');
        if (
          typeof body.text !== 'string' ||
          body.text.length > 50000 ||
          !Array.isArray(body.attachments) ||
          body.attachments.length > 4 ||
          body.attachments.some(
            (value) =>
              typeof value !== 'string' ||
              !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
          )
        )
          throw new HttpError(400, 'Invalid draft.');
        const current = await this.snapshot(id);
        if ((body.expectedRevision ?? null) !== (current.draft?.revision ?? null))
          throw new HttpError(
            409,
            'This draft changed on another browser. Your input is kept.',
            'draft_conflict'
          );
        const draft = {
          text: body.text,
          attachments: [...body.attachments],
          revision: crypto.randomUUID(),
          nativeSync: current.draft?.nativeSync === 'uncertain' ? 'uncertain' : 'unavailable',
          nativeRevision: body.nativeRevision ?? null
        };
        fs.mkdirSync(this.directory, { recursive: true });
        const persist = () =>
          writeProtectedFile(this.file(id), Buffer.from(JSON.stringify(draft)), this.cipher);
        // Save locally before attempting a native operation, including intentional
        // empty drafts. A missing/initializing browser never calls this method.
        if (body.intent === 'adopt-native') {
          if (
            !current.nativeWritable ||
            current.nativeDraft?.hasRichContext ||
            body.attachments.length ||
            body.text !== current.nativeDraft?.text ||
            (body.nativeRevision ?? null) !== (current.nativeDraft?.revision ?? null)
          )
            throw new HttpError(
              409,
              'The native draft changed or includes context. Read it again before copying.',
              'draft_conflict'
            );
          // Explicit adoption writes only the encrypted Bridge copy. Fresh live
          // equality clears uncertainty without repeating any native operation.
          draft.nativeSync = 'synced';
          draft.nativeRevision = current.nativeDraft.revision;
          if (plainLiveOwner(current)) draft.nativeOwnerKey = current.nativeOwnerKey;
          persist();
          return this.snapshot(id);
        }
        persist();
        let confirmedSnapshot = null;
        if (current.nativeWritable) {
          if (current.draft?.nativeSync === 'uncertain') draft.nativeSync = 'uncertain';
          else if (
            (current.nativeDraft?.hasRichContext && !current.nativePreservesContext) ||
            body.attachments.length
          )
            draft.nativeSync = 'unsupported_context';
          else if ((body.nativeRevision ?? null) !== (current.nativeDraft?.revision ?? null))
            draft.nativeSync = 'conflict';
          else {
            draft.nativeSync = 'uncertain';
            persist();
            try {
              const reply = await this.native.compareAndSet(id, {
                expectedRevision: body.nativeRevision ?? null,
                text: body.text
              });
              draft.nativeSync =
                reply?.applied === true && typeof reply.revision === 'string'
                  ? 'synced'
                  : reply?.conflict === true
                    ? 'conflict'
                    : 'uncertain';
              if (draft.nativeSync === 'synced') draft.nativeRevision = reply.revision;
            } catch {
              draft.nativeSync = 'uncertain';
            }
            if (draft.nativeSync === 'synced' && typeof this.native?.snapshot === 'function')
              try {
                confirmedSnapshot = await this.native.snapshot(id);
                if (
                  plainLiveOwner(confirmedSnapshot) &&
                  confirmedSnapshot.nativeOwnerKey === current.nativeOwnerKey &&
                  confirmedSnapshot.nativeDraft.revision === draft.nativeRevision &&
                  confirmedSnapshot.nativeDraft.text === draft.text
                )
                  draft.nativeOwnerKey = confirmedSnapshot.nativeOwnerKey;
              } catch {}
          }
          persist();
        }
        return confirmedSnapshot ? { ...this.read(id), ...confirmedSnapshot } : this.snapshot(id);
      });
    return this.trackOperation(id, operation);
  }
}
