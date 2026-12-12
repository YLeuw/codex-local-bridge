import { collectFingerprint } from './device-fingerprint.js';

const canonical = (value) =>
  value === null || typeof value !== 'object'
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? '[' + value.map(canonical).join(',') + ']'
      : '{' +
        Object.keys(value)
          .sort()
          .filter((key) => value[key] !== undefined)
          .map((key) => JSON.stringify(key) + ':' + canonical(value[key]))
          .join(',') +
        '}';
const hex = (bytes) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const hash = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));
const utf8 = (value) => new TextEncoder().encode(canonical(value));
const bodyValue = (value) => JSON.parse(JSON.stringify(value ?? {}));

function transaction(db, mode, operation) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('keys', mode),
      store = tx.objectStore('keys');
    let value;
    operation(store, (result) => {
      value = result;
    });
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(Error('Browser signing-key storage is unavailable.'));
    tx.onabort = () => reject(Error('Browser signing-key storage was interrupted.'));
  });
}
async function browserKey() {
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB)
    throw Error('Use HTTPS and allow browser storage to pair this browser.');
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('codex-bridge-identity', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('keys');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(Error('Browser signing-key storage is unavailable.'));
  });
  try {
    const saved = await transaction(db, 'readonly', (store, done) => {
      const r = store.get('identity');
      r.onsuccess = () => done(r.result);
    });
    if (saved) return saved;
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
        'sign',
        'verify'
      ]),
      jwk = await crypto.subtle.exportKey('jwk', pair.publicKey),
      candidate = {
        privateKey: pair.privateKey,
        publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }
      };
    // Two tabs may generate simultaneously. Choose the first committed record;
    // no tab overwrites a different browser identity after generating its key.
    return await transaction(db, 'readwrite', (store, done) => {
      const r = store.get('identity');
      r.onsuccess = () => {
        if (r.result) done(r.result);
        else {
          store.add(candidate, 'identity');
          done(candidate);
        }
      };
    });
  } finally {
    db.close();
  }
}

export class DeviceIdentity {
  constructor({
    fetcher = globalThis.fetch.bind(globalThis),
    transport = () => null,
    onChange = () => {},
    checkAccess = () => {},
    onAccessDisabled = () => {}
  } = {}) {
    this.fetcher = fetcher;
    this.transport = transport;
    this.onChange = onChange;
    this.checkAccess = checkAccess;
    this.onAccessDisabled = onAccessDisabled;
    this.enabled = false;
    this.pool = [];
  }
  async raw(path, data) {
    this.checkAccess();
    try {
      const live = this.transport(path, data);
      if (live) {
        const value = await live;
        this.checkAccess();
        return value;
      }
      const response = await this.fetcher(path, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal: AbortSignal.timeout(15000),
          ...(data !== undefined
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
              }
            : {})
        }),
        value = await response.json();
      if (!response.ok)
        throw Object.assign(Error(value.error || 'Device pairing failed.'), {
          status: response.status,
          code: value.code
        });
      this.checkAccess();
      return value;
    } catch (error) {
      if (error.code === 'phone_access_disabled') this.onAccessDisabled(error);
      throw error;
    }
  }
  async signature(payload) {
    const key = this.key || (this.key = await browserKey());
    return hex(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, utf8(payload))
    );
  }
  async ensure({ refresh = false } = {}) {
    if (!this.enabled) return null;
    if (this.current && !refresh) return this.current;
    if (this.enrolling) return this.enrolling;
    this.enrolling = (async () => {
      this.key ??= await browserKey();
      const challenge = await this.raw('/api/devices/challenge'),
        fingerprint = await collectFingerprint(),
        name = /iPhone|iPad/.test(navigator.userAgent)
          ? 'Phone browser'
          : /Linux/.test(navigator.platform)
            ? 'Linux browser'
            : 'Desktop browser',
        publicJwk = this.key.publicJwk;
      const request = { challengeId: challenge.challengeId, publicJwk, name, fingerprint };
      request.signature = await this.signature({
        ...challenge.payload,
        publicJwk,
        name,
        fingerprint
      });
      this.current = await this.raw('/api/devices/enroll', request);
      this.onChange(this.current);
      return this.current;
    })().finally(() => {
      this.enrolling = null;
    });
    return this.enrolling;
  }
  async fill() {
    if (this.filling) return this.filling;
    this.filling = (async () => {
      let device = await this.ensure();
      if (device?.status === 'pending') device = await this.ensure({ refresh: true });
      if (device?.status !== 'approved')
        throw Object.assign(
          Error('Approve this browser in Devices on your PC before using controls.'),
          { code: 'device_pairing_required', status: 403 }
        );
      const result = await this.raw(
        '/api/devices/nonces?deviceId=' + encodeURIComponent(device.id)
      );
      this.pool.push(...result.nonces);
      if (this.pool.length > 64) this.pool.splice(0, this.pool.length - 64);
    })().finally(() => {
      this.filling = null;
    });
    return this.filling;
  }
  async proof(path, body = {}, binary) {
    if (!this.enabled) return undefined;
    this.pool = this.pool.filter(
      (entry) => entry.payloadBase.expiresAt > Date.now() + (this.clockOffset || 0) + 1000
    );
    let challenge;
    while (!challenge) {
      if (!this.pool.length) await this.fill();
      challenge = this.pool.shift();
    }
    const clean = bodyValue(body),
      payload = {
        ...challenge.payloadBase,
        method: 'POST',
        path,
        requestId: clean.requestId ?? null,
        bodyHash: await hash(utf8(clean)),
        attachmentHash: await hash(binary ?? new Uint8Array())
      };
    const signature = await this.signature(payload);
    if (this.pool.length < 8) this.fill().catch(() => {});
    return { deviceId: this.current.id, nonce: challenge.nonce, signature };
  }
  invalidate() {
    this.pool = [];
    this.current = null;
    this.onChange(null);
  }
  async fingerprintResearch() {
    return collectFingerprint({ research: true });
  }
}
