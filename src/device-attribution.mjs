import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readProtectedFile, writeProtectedFile } from './protected-storage.mjs';
import { appendProtectedLog, readProtectedLog } from './protected-logging.mjs';
import { auditSigners, canonical, verifiedPrefixKey } from './schedule-integrity.mjs';
import { apiUrl } from './input-security.mjs';
import { HttpError } from './journal.mjs';

/**
 * Server-owned browser attribution, separate from the storage-encryption key.
 * All methods are synchronous so verification and nonce consumption cannot race.
 * Sessions are opaque server-authenticated identifiers, never client labels.
 * origin may be one exact configured origin or an array of exact origins.
 *
 * issueEnrollment(session,origin?) -> {challengeId,payload}
 * enroll(session,{challengeId,publicJwk,name?,fingerprint?,signature},origin?) -> device
 * issueNonces(session,deviceId,origin?,count=32) -> {deviceId,nonces:[{nonce,payloadBase}]}
 * verify(session,{proof:{deviceId,nonce,signature},method,path,body?,binary?,origin?}) -> actor
 * approve(actor,id,label?) / revoke(actor,id) require an opaque actor returned
 * by verify for POST /api/devices/<id>/approve|revoke and the exact label body.
 * operatorChallenge(session,{action,deviceId,label?,origin?}) -> {nonce,payload}
 * verifyOperatorAction(session,{nonce,signature}) -> actor, using Ed25519.
 * recordOutcome(actor,{state,resultHash?,code?}) records hashes, never prompts.
 * list() / exportAudit() return detached public data.
 *
 * Enrollment signatures cover canonical({...payload,publicJwk,name,fingerprint})
 * with name defaulting to 'Unnamed browser' and fingerprint to null. Action
 * signatures cover canonical({...payloadBase,method,path,requestId,bodyHash,
 * attachmentHash}); undefined body is {}, and absent binary hashes empty bytes.
 * Browser ECDSA signatures are lowercase hex IEEE-P1363, not DER.
 * Names/fingerprints are untrusted claims, never approval or physical identity.
 * Audit writes stop before 64 MiB or 100000 entries; data is never discarded.
 * maxAuditBytes is a trusted constructor limit (4096..64 MiB), not client input.
 */
export const canonicalDevicePayload = canonical;
const hex64 = /^[a-f0-9]{64}$/,
  uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const format = 'codex-bridge-device-audit-v1',
  ttl = 5 * 60 * 1000;
const clone = (value) => JSON.parse(JSON.stringify(value));
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const deny = (
  message = 'Device proof could not be verified.',
  code = 'device_proof_invalid',
  status = 403
) => {
  throw new HttpError(status, message, code);
};
const strict = (value, allowed) => {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    deny('Invalid device request.', 'invalid_device_request', 400);
};
function safeJson(value, maxBytes) {
  let nodes = 0;
  const visit = (v, depth) => {
    if (++nodes > 20000 || depth > 16)
      deny('Device payload is too complex.', 'invalid_device_request', 400);
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
    if (typeof v === 'number' && Number.isFinite(v)) return;
    if (Array.isArray(v)) {
      for (const child of v) visit(child, depth + 1);
      return;
    }
    if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
      for (const [key, child] of Object.entries(v)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) deny();
        visit(child, depth + 1);
      }
      return;
    }
    deny('Invalid device payload.', 'invalid_device_request', 400);
  };
  visit(value, 0);
  const bytes = Buffer.from(canonical(value));
  if (bytes.length > maxBytes) deny('Device payload is too large.', 'invalid_device_request', 413);
  return bytes;
}
export const deviceBodyHash = (body = {}) => sha(safeJson(body, 220000));
export function deviceAttachmentHash(binary) {
  if (binary !== undefined && (!(binary instanceof Uint8Array) || binary.length > 16 * 1024 * 1024))
    deny('Invalid device attachment.', 'invalid_device_request', 413);
  return sha(binary ?? Buffer.alloc(0));
}
function label(value = 'Unnamed browser') {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    Buffer.byteLength(value) > 160 ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    deny('Choose a short device label.', 'invalid_device_request', 400);
  return value;
}
function fingerprint(value = null) {
  safeJson(value, 4096);
  return clone(value);
}
function publicJwk(value) {
  strict(value, ['kty', 'crv', 'x', 'y']);
  if (
    Object.keys(value).length !== 4 ||
    value.kty !== 'EC' ||
    value.crv !== 'P-256' ||
    !['x', 'y'].every(
      (k) =>
        typeof value[k] === 'string' &&
        /^[A-Za-z0-9_-]{43}$/.test(value[k]) &&
        Buffer.from(value[k], 'base64url').length === 32 &&
        Buffer.from(value[k], 'base64url').toString('base64url') === value[k]
    )
  )
    deny('Use a public P-256 device key.', 'invalid_device_key', 400);
  const jwk = { kty: 'EC', crv: 'P-256', x: value.x, y: value.y };
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw Error();
  } catch {
    deny('Use a public P-256 device key.', 'invalid_device_key', 400);
  }
  return jwk;
}
const keyId = (jwk) => sha(canonical(publicJwk(jwk)));
function verifyClient(jwk, payload, signature) {
  try {
    return (
      typeof signature === 'string' &&
      /^[a-f0-9]{128}$/.test(signature) &&
      crypto.verify(
        'sha256',
        safeJson(payload, 230000),
        {
          key: crypto.createPublicKey({ key: publicJwk(jwk), format: 'jwk' }),
          dsaEncoding: 'ieee-p1363'
        },
        Buffer.from(signature, 'hex')
      )
    );
  } catch {
    return false;
  }
}
function verifyOperator(publicKey, payload, signature) {
  try {
    return (
      typeof signature === 'string' &&
      /^[a-f0-9]{128}$/.test(signature) &&
      crypto.verify(null, Buffer.from(canonical(payload)), publicKey, Buffer.from(signature, 'hex'))
    );
  } catch {
    return false;
  }
}
function validateOrigin(value) {
  if (typeof value !== 'string') deny();
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.origin !== value ||
    url.username ||
    url.password
  )
    deny();
  return value;
}
function sessionHash(session) {
  if (typeof session !== 'string' || session.length < 16 || Buffer.byteLength(session) > 4096)
    deny('A server-authenticated session is required.', 'device_session_invalid');
  return sha(session);
}
const publicDevice = (device) => clone(device);
const auditFailure = () =>
  Error(
    'Device attribution history is damaged. Controls remain disabled; preserve the registry and audit.'
  );

/** Verify exported signatures and state changes without access to storage keys. */
export function verifyDeviceAudit(audit, trustedPublicKey) {
  try {
    const key =
        trustedPublicKey?.type === 'public'
          ? trustedPublicKey
          : crypto.createPublicKey(trustedPublicKey),
      publicKey = key.export({ type: 'spki', format: 'pem' }).toString();
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      audit.format !== format ||
      audit.publicKey !== publicKey ||
      !Array.isArray(audit.entries) ||
      audit.entries.length > 100000
    )
      throw auditFailure();
    const signers = auditSigners(audit.entries, key, 'device');
    let signer = signers.initial;
    const installationId = sha(signer.export({ type: 'spki', format: 'der' }));
    if (audit.installationId !== installationId) throw auditFailure();
    const devices = new Map(),
      references = new Map();
    let previous = null;
    for (const [index, entry] of audit.entries.entries()) {
      signer = signers.changes.get(index) ?? signer;
      const { hash, signature, ...body } = entry;
      if (
        entry.sequence !== index + 1 ||
        entry.previous !== previous ||
        !hex64.test(hash) ||
        sha(canonical(body)) !== hash ||
        !verifyOperator(signer, { hash }, signature)
      )
        throw auditFailure();
      const proof = entry.proof;
      if (entry.kind === 'key-rotation') {
        if (!signers.changes.has(index)) throw auditFailure();
      } else if (entry.kind === 'enrollment') {
        const device = entry.device;
        if (
          !device ||
          !uuid.test(device.id) ||
          device.status !== 'pending' ||
          device.keyId !== keyId(device.publicJwk) ||
          devices.has(device.id) ||
          [...devices.values()].some((d) => d.keyId === device.keyId) ||
          proof?.kind !== 'enrollment' ||
          !verifyClient(device.publicJwk, proof.payload, proof.signature) ||
          proof.payload.domain !== 'codex-bridge.device.enrollment.v1' ||
          proof.payload.installationId !== installationId ||
          canonical(proof.payload.publicJwk) !== canonical(device.publicJwk) ||
          proof.payload.name !== device.name ||
          canonical(proof.payload.fingerprint) !== canonical(device.fingerprint)
        )
          throw auditFailure();
        devices.set(device.id, clone(device));
      } else if (entry.kind === 'action') {
        const device = devices.get(entry.actor?.id);
        if (
          !device ||
          device.status !== 'approved' ||
          entry.actor.keyId !== device.keyId ||
          proof?.kind !== 'action' ||
          proof.payload.domain !== 'codex-bridge.device.action.v1' ||
          proof.payload.installationId !== installationId ||
          proof.payload.deviceId !== device.id ||
          proof.payload.keyId !== device.keyId ||
          !verifyClient(device.publicJwk, proof.payload, proof.signature)
        )
          throw auditFailure();
        references.set(hash, { kind: 'device', deviceId: device.id, payload: proof.payload });
      } else if (entry.kind === 'operator-intent') {
        if (
          proof?.kind !== 'local_operator' ||
          proof.payload.domain !== 'codex-bridge.device.operator.v1' ||
          proof.payload.installationId !== installationId ||
          !verifyOperator(signer, proof.payload, proof.signature)
        )
          throw auditFailure();
        references.set(hash, { kind: 'local_operator', payload: proof.payload });
      } else if (['approved', 'revoked'].includes(entry.kind)) {
        const device = devices.get(entry.deviceId),
          reference = references.get(entry.authorization),
          action = entry.kind === 'approved' ? 'approve' : 'revoke';
        if (!device || !reference) throw auditFailure();
        if (reference.kind === 'local_operator') {
          if (reference.payload.action !== action || reference.payload.deviceId !== device.id)
            throw auditFailure();
        } else if (
          reference.payload.method !== 'POST' ||
          reference.payload.path !== `/api/devices/${device.id}/${action}`
        )
          throw auditFailure();
        if (action === 'approve' && device.status !== 'pending') throw auditFailure();
        if (action === 'revoke' && device.status === 'revoked') throw auditFailure();
        device.status = entry.kind === 'approved' ? 'approved' : 'revoked';
        device[entry.kind === 'approved' ? 'approvedAt' : 'revokedAt'] = entry.at;
        if (entry.label !== undefined) device.name = entry.label;
      } else if (entry.kind === 'outcome') {
        if (
          !references.has(entry.authorization) ||
          !['complete', 'rejected', 'uncertain'].includes(entry.state)
        )
          throw auditFailure();
      } else throw auditFailure();
      previous = hash;
    }
    if (audit.head?.sequence !== audit.entries.length || audit.head?.hash !== previous)
      throw auditFailure();
    return { devices, head: clone(audit.head), publicKey, installationId };
  } catch {
    throw auditFailure();
  }
}

// Individually valid chains can describe different signing generations.
// Compare the entire sequence before any registry recovery or enrollment.
export function requireMatchingHandovers(scheduleEvents, deviceEntries) {
  const transitions = (records) => records.filter((row) => row.handover).map((row) => row.handover);
  if (canonical(transitions(scheduleEvents)) !== canonical(transitions(deviceEntries)))
    throw Error('Device and schedule signing key handovers differ.');
}

export class DeviceAttribution {
  #actors = new WeakMap();
  constructor({
    runtime,
    cipher,
    signingKey,
    scheduleEvents,
    origin,
    now = Date.now,
    maxAuditBytes = 64 * 1024 * 1024
  }) {
    if (!cipher) throw Error('Device attribution requires protected server storage.');
    if (
      !Number.isSafeInteger(maxAuditBytes) ||
      maxAuditBytes < 4096 ||
      maxAuditBytes > 64 * 1024 * 1024
    )
      throw Error('Device audit capacity must be between 4096 bytes and 64 MiB.');
    this.maxAuditBytes = maxAuditBytes;
    this.runtime = fs.realpathSync(runtime);
    this.cipher = cipher;
    this.now = now;
    this.origins = new Set((Array.isArray(origin) ? origin : [origin]).map(validateOrigin));
    this.origin = this.origins.values().next().value;
    this.signingKey =
      signingKey?.type === 'private' ? signingKey : crypto.createPrivateKey(signingKey);
    if (this.signingKey.asymmetricKeyType !== 'ed25519')
      throw Error('Device evidence requires the installation Ed25519 signing key.');
    this.publicKey = crypto.createPublicKey(this.signingKey);
    this.publicPem = this.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    this.installationId = sha(this.publicKey.export({ type: 'spki', format: 'der' }));
    this.bootId = crypto.randomBytes(16).toString('hex');
    this.registryFile = path.join(this.runtime, 'devices.json');
    this.auditFile = path.join(this.runtime, 'device-audit.jsonl');
    this.challenges = new Map();
    this.actionNonces = new Map();
    this.operatorNonces = new Map();
    this.entries = [];
    this.devices = new Map();
    this.auditBytes = 0;
    for (const file of [this.registryFile, this.auditFile])
      if (fs.existsSync(file)) {
        const stat = fs.lstatSync(file);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size > (file === this.auditFile ? maxAuditBytes : 64 * 1024 * 1024)
        )
          throw auditFailure();
        if (file === this.auditFile) this.auditBytes = stat.size;
      }
    const registry = fs.existsSync(this.registryFile)
      ? JSON.parse(readProtectedFile(this.registryFile, cipher))
      : null;
    if (fs.existsSync(this.auditFile)) {
      const text = readProtectedLog(this.auditFile, cipher).toString('utf8');
      this.entries = text.trim()
        ? text
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [];
    } else if (registry) throw auditFailure();
    if (this.entries.some((entry) => entry.handover)) {
      const { initial } = auditSigners(this.entries, this.publicKey, 'device');
      this.installationId = sha(initial.export({ type: 'spki', format: 'der' }));
    }
    const verified = verifyDeviceAudit(this.exportAudit(), this.publicKey);
    if (scheduleEvents !== undefined) requireMatchingHandovers(scheduleEvents, this.entries);
    this.devices = verified.devices;
    if (registry) {
      if (
        registry.version !== 1 ||
        registry.installationId !== this.installationId ||
        !Number.isSafeInteger(registry.head?.sequence) ||
        registry.head.sequence > this.entries.length ||
        registry.head.hash !== (this.entries[registry.head.sequence - 1]?.hash ?? null)
      )
        throw auditFailure();
      const prefix = {
          ...this.exportAudit(),
          publicKey: verifiedPrefixKey(this.entries, registry.head.sequence, this.publicPem),
          entries: this.entries.slice(0, registry.head.sequence),
          head: registry.head
        },
        prior = verifyDeviceAudit(prefix, prefix.publicKey);
      if (canonical(registry.devices) !== canonical([...prior.devices.values()]))
        throw auditFailure();
    }
    if (this.entries.length && !registry) this.saveRegistry();
    else if (registry && registry.head.sequence !== this.entries.length) this.saveRegistry();
  }
  assertReady() {
    if (this.failed) throw auditFailure();
  }
  scopedOrigin(value = this.origin) {
    if (!this.origins.has(value))
      deny('This origin is not configured for device proofs.', 'device_origin_invalid');
    return value;
  }
  base(domain, session, origin) {
    return {
      domain,
      version: 1,
      installationId: this.installationId,
      origin: this.scopedOrigin(origin),
      bootId: this.bootId,
      sessionHash: sessionHash(session),
      expiresAt: this.now() + ttl
    };
  }
  prune() {
    for (const pool of [this.challenges, this.actionNonces, this.operatorNonces])
      for (const [nonce, value] of pool) if (value.expiresAt <= this.now()) pool.delete(nonce);
  }
  nonceEntry(pool, session, nonce) {
    this.assertReady();
    this.prune();
    const value = pool.get(nonce);
    if (!value || value.sessionHash !== sessionHash(session) || value.bootId !== this.bootId)
      deny('Device nonce expired or was already used.', 'device_nonce_invalid', 409);
    return value;
  }
  issueEnrollment(session, origin = this.origin) {
    this.assertReady();
    this.prune();
    const base = this.base('codex-bridge.device.enrollment.v1', session, origin);
    if (
      this.challenges.size >= 1024 ||
      [...this.challenges.values()].filter((v) => v.sessionHash === base.sessionHash).length >= 16
    )
      deny('Too many enrollment challenges.', 'device_rate_limit', 429);
    const challengeId = crypto.randomBytes(32).toString('hex'),
      payload = { ...base, nonce: challengeId };
    this.challenges.set(challengeId, payload);
    return { challengeId, payload: clone(payload) };
  }
  enroll(session, input, origin = this.origin) {
    this.assertReady();
    strict(input, ['challengeId', 'publicJwk', 'name', 'fingerprint', 'signature']);
    const base = this.nonceEntry(this.challenges, session, input.challengeId),
      jwk = publicJwk(input.publicJwk),
      name = label(input.name),
      claim = fingerprint(input.fingerprint),
      payload = { ...base, publicJwk: jwk, name, fingerprint: claim };
    if (base.origin !== this.scopedOrigin(origin))
      deny('Enrollment proof targets another origin.', 'device_origin_invalid');
    if (!verifyClient(jwk, payload, input.signature)) deny();
    this.challenges.delete(input.challengeId);
    const thumbprint = keyId(jwk),
      existing = [...this.devices.values()].find((device) => device.keyId === thumbprint);
    if (existing) return publicDevice(existing);
    if (
      this.devices.size >= 256 ||
      [...this.devices.values()].filter((device) => device.status === 'pending').length >= 64
    )
      deny('The device registry is full.', 'device_registry_full', 409);
    const device = {
      id: crypto.randomUUID(),
      keyId: thumbprint,
      publicJwk: jwk,
      name,
      fingerprint: claim,
      status: 'pending',
      createdAt: new Date(this.now()).toISOString()
    };
    this.commit(
      {
        kind: 'enrollment',
        device,
        proof: { kind: 'enrollment', payload, signature: input.signature }
      },
      () => this.devices.set(device.id, device)
    );
    return publicDevice(device);
  }
  issueNonces(session, deviceId, origin = this.origin, count = 32) {
    this.assertReady();
    if (!Number.isInteger(count) || count < 1 || count > 32)
      deny('Choose one to 32 device nonces.', 'invalid_device_request', 400);
    this.prune();
    const device = this.devices.get(deviceId);
    if (!device || device.status === 'revoked')
      deny('This device is unknown or has been revoked.', 'device_not_approved');
    const base = this.base('codex-bridge.device.action.v1', session, origin),
      existing = [...this.actionNonces.values()].filter(
        (value) => value.deviceId === deviceId && value.sessionHash === base.sessionHash
      ).length;
    if (this.actionNonces.size > 4096 - count || existing + count > 64)
      deny('Too many outstanding device nonces.', 'device_rate_limit', 429);
    const nonces = [];
    for (let i = 0; i < count; i++) {
      const nonce = crypto.randomBytes(32).toString('hex'),
        payloadBase = { ...base, deviceId, keyId: device.keyId, nonce };
      this.actionNonces.set(nonce, payloadBase);
      nonces.push({ nonce, payloadBase: clone(payloadBase) });
    }
    return { deviceId, nonces };
  }
  verify(session, input) {
    this.assertReady();
    strict(input, ['proof', 'method', 'path', 'body', 'binary', 'origin']);
    strict(input.proof, ['deviceId', 'nonce', 'signature']);
    const { deviceId, nonce, signature } = input.proof,
      device = this.devices.get(deviceId);
    if (!device || device.status !== 'approved')
      deny('This device is waiting for approval or has been revoked.', 'device_not_approved');
    const base = this.nonceEntry(this.actionNonces, session, nonce);
    if (
      base.deviceId !== deviceId ||
      base.origin !== this.scopedOrigin(input.origin ?? this.origin)
    )
      deny();
    const body = input.body ?? {};
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !['POST', 'PUT', 'PATCH', 'DELETE'].includes(input.method)
    )
      deny();
    const url = apiUrl(input.path, base.origin),
      target = url.pathname + url.search;
    if (target !== input.path) deny();
    const requestId = body.requestId ?? null;
    if (
      requestId !== null &&
      (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId))
    )
      deny();
    const payload = {
      ...base,
      method: input.method,
      path: target,
      requestId,
      bodyHash: deviceBodyHash(body),
      attachmentHash: deviceAttachmentHash(input.binary)
    };
    if (!verifyClient(device.publicJwk, payload, signature)) deny();
    this.actionNonces.delete(nonce);
    const actor = Object.freeze({
      kind: 'device',
      deviceId: device.id,
      keyId: device.keyId,
      name: device.name,
      claimsUntrusted: true,
      proof: Object.freeze({ kind: 'action', payload: Object.freeze(clone(payload)), signature })
    });
    const entry = this.commit({
      kind: 'action',
      actor: { id: device.id, keyId: device.keyId },
      proof: clone(actor.proof)
    });
    this.#actors.set(actor, {
      kind: 'device',
      payload,
      body: clone(body),
      authorization: entry.hash,
      used: false,
      outcome: false
    });
    return actor;
  }
  operatorChallenge(session, input) {
    this.assertReady();
    strict(input, ['action', 'deviceId', 'label', 'origin']);
    this.prune();
    if (!['approve', 'revoke'].includes(input.action) || !this.devices.has(input.deviceId))
      deny('Unknown device operation.', 'invalid_device_request', 400);
    if (this.operatorNonces.size >= 64)
      deny('Too many operator challenges.', 'device_rate_limit', 429);
    const nonce = crypto.randomBytes(32).toString('hex'),
      payload = {
        ...this.base('codex-bridge.device.operator.v1', session, input.origin ?? this.origin),
        nonce,
        action: input.action,
        deviceId: input.deviceId,
        label: input.label === undefined ? null : label(input.label)
      };
    this.operatorNonces.set(nonce, payload);
    return { nonce, payload: clone(payload) };
  }
  verifyOperatorAction(session, input) {
    this.assertReady();
    strict(input, ['nonce', 'signature']);
    const payload = this.nonceEntry(this.operatorNonces, session, input.nonce);
    if (!verifyOperator(this.publicKey, payload, input.signature))
      deny('Local operator proof could not be verified.', 'operator_proof_invalid');
    this.operatorNonces.delete(input.nonce);
    const actor = Object.freeze({
        kind: 'local_operator',
        keyId: this.installationId,
        proof: Object.freeze({
          kind: 'local_operator',
          payload: Object.freeze(clone(payload)),
          signature: input.signature
        })
      }),
      entry = this.commit({ kind: 'operator-intent', proof: clone(actor.proof) });
    this.#actors.set(actor, {
      kind: 'local_operator',
      payload,
      authorization: entry.hash,
      used: false,
      outcome: false
    });
    return actor;
  }
  authority(actor, action, id, chosenLabel) {
    this.assertReady();
    const context = actor && this.#actors.get(actor);
    if (!context || context.used)
      deny(
        'A fresh verified device or local operator action is required.',
        'device_authority_invalid'
      );
    if (context.kind === 'local_operator') {
      if (
        context.payload.action !== action ||
        context.payload.deviceId !== id ||
        context.payload.label !== (chosenLabel ?? null)
      )
        deny('Operator proof targets another action.', 'device_authority_invalid');
    } else {
      const current = this.devices.get(actor.deviceId);
      if (
        current?.status !== 'approved' ||
        context.payload.method !== 'POST' ||
        context.payload.path !== `/api/devices/${id}/${action}`
      )
        deny('Device proof targets another action.', 'device_authority_invalid');
      strict(context.body, ['requestId', 'label']);
      if ((context.body.label ?? null) !== (chosenLabel ?? null))
        deny('Device proof targets another label.', 'device_authority_invalid');
    }
    return context;
  }
  approve(actor, id, chosenLabel) {
    const nextLabel = chosenLabel === undefined ? undefined : label(chosenLabel),
      authority = this.authority(actor, 'approve', id, nextLabel),
      device = this.devices.get(id);
    if (!device || device.status !== 'pending')
      deny('Only a pending device can be approved.', 'device_state_conflict', 409);
    authority.used = true;
    this.commit(
      {
        kind: 'approved',
        deviceId: id,
        authorization: authority.authorization,
        ...(nextLabel !== undefined ? { label: nextLabel } : {})
      },
      (entry) => {
        device.status = 'approved';
        device.approvedAt = entry.at;
        if (nextLabel !== undefined) device.name = nextLabel;
      }
    );
    return publicDevice(device);
  }
  revoke(actor, id) {
    const authority = this.authority(actor, 'revoke', id),
      device = this.devices.get(id);
    if (!device || device.status === 'revoked')
      deny('This device is unknown or already revoked.', 'device_state_conflict', 409);
    authority.used = true;
    this.commit(
      { kind: 'revoked', deviceId: id, authorization: authority.authorization },
      (entry) => {
        device.status = 'revoked';
        device.revokedAt = entry.at;
        for (const [nonce, value] of this.actionNonces)
          if (value.deviceId === id) this.actionNonces.delete(nonce);
      }
    );
    return publicDevice(device);
  }
  recordOutcome(actor, input) {
    this.assertReady();
    strict(input, ['state', 'resultHash', 'code']);
    const context = actor && this.#actors.get(actor);
    if (
      !context ||
      context.outcome ||
      !['complete', 'rejected', 'uncertain'].includes(input.state) ||
      (input.resultHash !== undefined && !hex64.test(input.resultHash)) ||
      (input.code !== undefined &&
        (typeof input.code !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.code)))
    )
      deny('Invalid action outcome.', 'invalid_device_request', 400);
    context.outcome = true;
    this.commit({ kind: 'outcome', authorization: context.authorization, ...clone(input) });
  }
  list() {
    this.assertReady();
    return [...this.devices.values()].map(publicDevice);
  }
  get capacity() {
    return {
      usedBytes: this.auditBytes,
      maxBytes: this.maxAuditBytes,
      remainingBytes: Math.max(0, this.maxAuditBytes - this.auditBytes),
      entries: this.entries.length,
      maxEntries: 100000,
      warning: this.auditBytes >= this.maxAuditBytes * 0.8 || this.entries.length >= 80000,
      full:
        this.capacityBlocked === true ||
        this.auditBytes >= this.maxAuditBytes ||
        this.entries.length >= 100000
    };
  }
  exportAudit() {
    return {
      format,
      installationId: this.installationId,
      publicKey: this.publicPem,
      entries: clone(this.entries),
      head: { sequence: this.entries.length, hash: this.entries.at(-1)?.hash ?? null }
    };
  }
  saveRegistry() {
    writeProtectedFile(
      this.registryFile,
      Buffer.from(
        JSON.stringify({
          version: 1,
          installationId: this.installationId,
          head: { sequence: this.entries.length, hash: this.entries.at(-1)?.hash ?? null },
          devices: [...this.devices.values()]
        })
      ),
      this.cipher
    );
  }
  commit(value, apply = () => {}) {
    this.assertReady();
    const body = {
        sequence: this.entries.length + 1,
        previous: this.entries.at(-1)?.hash ?? null,
        at: new Date(this.now()).toISOString(),
        ...clone(value)
      },
      hash = sha(canonical(body)),
      entry = {
        ...body,
        hash,
        signature: crypto
          .sign(null, Buffer.from(canonical({ hash })), this.signingKey)
          .toString('hex')
      };
    const line = JSON.stringify(entry) + '\n';
    // GCM nonces differ, but the envelope's byte length is deterministic for
    // this plaintext and purpose. Count its framing before touching the log.
    const recordBytes = this.cipher.seal(
        Buffer.from(line),
        'log:' + path.basename(this.auditFile)
      ).length,
      addedBytes = 4 + recordBytes + (this.auditBytes === 0 ? 8 : 0);
    if (this.entries.length >= 100000 || this.auditBytes + addedBytes > this.maxAuditBytes) {
      this.capacityBlocked = true;
      deny(
        'Device audit capacity is full. Preserve and export its evidence; signed controls are paused until supported maintenance is available.',
        'device_audit_full',
        503
      );
    }
    try {
      const current = fs.existsSync(this.auditFile) ? fs.lstatSync(this.auditFile) : null;
      if (
        (current &&
          (!current.isFile() || current.isSymbolicLink() || current.size !== this.auditBytes)) ||
        (!current && this.auditBytes !== 0)
      )
        throw auditFailure();
      appendProtectedLog(this.auditFile, line, this.cipher);
      this.auditBytes += addedBytes;
      this.entries.push(entry);
      apply(entry);
      this.saveRegistry();
      return entry;
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }
}
