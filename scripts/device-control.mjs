import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  loadStorageCipher,
  readProtectedFile,
  writeProtectedFile
} from '../src/protected-storage.mjs';
import {
  canonicalDevicePayload,
  deviceBodyHash,
  deviceAttachmentHash
} from '../src/device-attribution.mjs';
import { apiUrl } from '../src/input-security.mjs';
import { verifyScheduleAudit, verifiedPrefixKey } from '../src/schedule-integrity.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
function context(runtime, { cipher, fetch: fetchImpl = globalThis.fetch } = {}) {
  runtime = fs.realpathSync(runtime);
  const config = JSON.parse(fs.readFileSync(path.join(runtime, 'config.json'), 'utf8')),
    token = fs.readFileSync(path.join(runtime, 'access-token'), 'utf8').trim();
  if (
    !Number.isInteger(config.webPort) ||
    config.webPort < 1024 ||
    config.webPort > 65535 ||
    token.length < 24 ||
    token.length > 512
  )
    throw Error('Invalid local Bridge configuration.');
  const origin = `http://${config.webHost === '::1' ? '[::1]' : '127.0.0.1'}:${config.webPort}`;
  const request = async (target, body, binary, proof) => {
    const url = apiUrl(target, origin);
    if (url.pathname + url.search !== target) throw Error('Invalid local API path.');
    if (
      binary !== undefined &&
      (!(binary instanceof Uint8Array) ||
        target !== '/api/uploads' ||
        !body ||
        Object.keys(body).some((key) => key !== 'mime') ||
        typeof body.mime !== 'string')
    )
      throw Error('Binary actions require upload MIME metadata only.');
    let response;
    try {
      const options = {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          Origin: origin,
          ...(body === undefined
            ? {}
            : { 'Content-Type': binary === undefined ? 'application/json' : body.mime }),
          ...(proof ? { 'X-Bridge-Device-Proof': JSON.stringify(proof) } : {})
        },
        ...(body === undefined
          ? {}
          : { body: binary === undefined ? JSON.stringify(body) : binary }),
        signal: AbortSignal.timeout(120000)
      };
      try {
        response = await fetchImpl(url, options);
      } catch (error) {
        // A pooled loopback socket can expire during a long local stall.
        // Only a fresh enrollment challenge is disposable. Never replay a
        // signed action, enrollment or nonce allocation after a reset.
        if (
          target !== '/api/devices/challenge' ||
          body !== undefined ||
          options.signal.aborted ||
          error?.cause?.code !== 'ECONNRESET'
        )
          throw error;
        response = await fetchImpl(url, options);
      }
    } catch {
      throw Error('Could not reach this Bridge installation.');
    }
    let value;
    try {
      value = await response.json();
    } catch {
      throw Error('Bridge returned an unreadable response.');
    }
    if (!response.ok)
      throw Object.assign(
        Error(
          typeof value.error === 'string'
            ? value.error.slice(0, 2000)
            : 'Bridge device operation failed.'
        ),
        { status: response.status, code: value.code }
      );
    return value;
  };
  return {
    runtime,
    origin,
    request,
    get cipher() {
      return (cipher ??= loadStorageCipher(runtime));
    }
  };
}
function localSigner(ctx) {
  const key = crypto.createPrivateKey(
    readProtectedFile(path.join(ctx.runtime, 'schedule-signing-key.pem'), ctx.cipher)
  );
  if (key.asymmetricKeyType !== 'ed25519')
    throw Error('The local operator signing key is unavailable.');
  return key;
}
function localInstallationId(ctx, key) {
  const current = crypto.createPublicKey(key);
  const id = hash(current.export({ type: 'spki', format: 'der' }));
  const registry = path.join(ctx.runtime, 'devices.json');
  if (!fs.existsSync(registry)) return id;
  const stored = JSON.parse(readProtectedFile(registry, ctx.cipher));
  if (stored.installationId === id) return id;
  // The registry can indicate a rotation, but only the authenticated signer
  // chain can establish the original challenge identity.
  const { audit } = JSON.parse(
    readProtectedFile(path.join(ctx.runtime, 'schedules.json'), ctx.cipher)
  );
  const pem = current.export({ type: 'spki', format: 'pem' }).toString();
  verifyScheduleAudit(audit, pem);
  const initial = crypto.createPublicKey(verifiedPrefixKey(audit.events, 0, pem));
  const original = hash(initial.export({ type: 'spki', format: 'der' }));
  if (stored.installationId !== original)
    throw Error('Device registry and signing history disagree.');
  return original;
}
function checkChallenge(payload, expected, installationId, origin) {
  if (
    !payload ||
    payload.version !== 1 ||
    payload.installationId !== installationId ||
    payload.origin !== origin ||
    typeof payload.expiresAt !== 'number' ||
    payload.expiresAt <= Date.now() ||
    payload.expiresAt > Date.now() + 5 * 60000 + 15000 ||
    !/^[a-f0-9]{64}$/.test(payload.nonce) ||
    !/^[a-f0-9]{64}$/.test(payload.sessionHash) ||
    !/^[a-f0-9]{32}$/.test(payload.bootId) ||
    Object.entries(expected).some(
      ([key, value]) => canonicalDevicePayload(payload[key]) !== canonicalDevicePayload(value)
    )
  )
    throw Error('The Bridge challenge does not match the requested local operation.');
}
async function operatorAction(ctx, action, deviceId, label) {
  if (
    !['approve', 'revoke'].includes(action) ||
    !uuid.test(deviceId) ||
    (label !== undefined &&
      (typeof label !== 'string' ||
        !label.trim() ||
        Buffer.byteLength(label) > 160 ||
        /[\u0000-\u001f\u007f]/.test(label)))
  )
    throw Error('Invalid device operation arguments.');
  const key = localSigner(ctx),
    installationId = localInstallationId(ctx, key),
    challenge = await ctx.request('/api/devices/operator/challenge', {
      action,
      deviceId,
      ...(label !== undefined ? { label } : {})
    });
  checkChallenge(
    challenge.payload,
    { domain: 'codex-bridge.device.operator.v1', action, deviceId, label: label ?? null },
    installationId,
    ctx.origin
  );
  if (
    challenge.nonce !== challenge.payload.nonce ||
    Object.keys(challenge.payload).some(
      (field) =>
        ![
          'domain',
          'version',
          'installationId',
          'origin',
          'bootId',
          'sessionHash',
          'expiresAt',
          'nonce',
          'action',
          'deviceId',
          'label'
        ].includes(field)
    )
  )
    throw Error('Unexpected local operator challenge.');
  const signature = crypto
    .sign(null, Buffer.from(canonicalDevicePayload(challenge.payload)), key)
    .toString('hex');
  return ctx.request('/api/devices/operator/commit', { nonce: challenge.nonce, signature });
}
function localKey(ctx) {
  const file = path.join(ctx.runtime, 'local-action-key.pem'),
    marker = path.join(ctx.runtime, 'local-action-device.json');
  if (!fs.existsSync(file)) {
    if (fs.existsSync(marker))
      throw Error(
        'The original local action key is missing. Recover it; no replacement was generated.'
      );
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    try {
      writeProtectedFile(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), ctx.cipher, {
        exclusive: true
      });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
    throw Error('Invalid local action key file.');
  const privateKey = crypto.createPrivateKey(readProtectedFile(file, ctx.cipher));
  if (
    privateKey.asymmetricKeyType !== 'ec' ||
    privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  )
    throw Error('Invalid local action key.');
  const { kty, crv, x, y } = crypto.createPublicKey(privateKey).export({ format: 'jwk' }),
    publicJwk = { kty, crv, x, y },
    keyId = hash(canonicalDevicePayload(publicJwk));
  if (fs.existsSync(marker)) {
    const stored = JSON.parse(readProtectedFile(marker, ctx.cipher));
    if (stored.version !== 1 || stored.keyId !== keyId || !uuid.test(stored.deviceId))
      throw Error('Local action identity does not match its original key.');
  }
  return { privateKey, publicJwk, keyId, marker };
}
async function enrollKey(ctx, signer) {
  const operator = localSigner(ctx),
    installationId = localInstallationId(ctx, operator),
    challenge = await ctx.request('/api/devices/challenge');
  checkChallenge(
    challenge.payload,
    { domain: 'codex-bridge.device.enrollment.v1' },
    installationId,
    ctx.origin
  );
  if (
    challenge.challengeId !== challenge.payload.nonce ||
    Object.keys(challenge.payload).some(
      (field) =>
        ![
          'domain',
          'version',
          'installationId',
          'origin',
          'bootId',
          'sessionHash',
          'expiresAt',
          'nonce'
        ].includes(field)
    )
  )
    throw Error('Unexpected enrollment challenge.');
  const fields = {
      publicJwk: signer.publicJwk,
      name: 'Local maintenance tool',
      fingerprint: { kind: 'local-maintenance-tool' }
    },
    signature = crypto
      .sign('sha256', Buffer.from(canonicalDevicePayload({ ...challenge.payload, ...fields })), {
        key: signer.privateKey,
        dsaEncoding: 'ieee-p1363'
      })
      .toString('hex'),
    device = await ctx.request('/api/devices/enroll', {
      challengeId: challenge.challengeId,
      ...fields,
      signature
    });
  if (
    !uuid.test(device.id) ||
    device.keyId !== signer.keyId ||
    !['pending', 'approved', 'revoked'].includes(device.status)
  )
    throw Error('Bridge returned a different local action identity.');
  if (fs.existsSync(signer.marker)) {
    const stored = JSON.parse(readProtectedFile(signer.marker, ctx.cipher));
    if (stored.deviceId !== device.id) throw Error('Bridge local action identity changed.');
  } else
    writeProtectedFile(
      signer.marker,
      Buffer.from(JSON.stringify({ version: 1, deviceId: device.id, keyId: signer.keyId })),
      ctx.cipher,
      { exclusive: true }
    );
  return device;
}

/** Local OS operator tool; no loopback/bearer exemption is used for controls. */
export async function localDeviceRequest(runtime, target, body = {}, binary, options = {}) {
  const ctx = context(runtime, options),
    signer = localKey(ctx);
  let device = await enrollKey(ctx, signer);
  if (device.status === 'revoked')
    throw Error('The local maintenance key was revoked. It was not replaced or reactivated.');
  if (device.status === 'pending') {
    try {
      await operatorAction(ctx, 'approve', device.id);
    } catch (error) {
      if (error.code !== 'device_state_conflict') throw error;
    }
    device = await enrollKey(ctx, signer);
    if (device.status !== 'approved') throw Error('The local maintenance key is not approved.');
  }
  const pool = await ctx.request(
      '/api/devices/nonces?deviceId=' + encodeURIComponent(device.id) + '&count=1'
    ),
    nonce = pool.nonces?.[0];
  if (!nonce || nonce.nonce !== nonce.payloadBase?.nonce)
    throw Error('Bridge returned an invalid action nonce.');
  const installationId = localInstallationId(ctx, localSigner(ctx));
  checkChallenge(
    nonce.payloadBase,
    { domain: 'codex-bridge.device.action.v1', deviceId: device.id, keyId: signer.keyId },
    installationId,
    ctx.origin
  );
  const payload = {
      ...nonce.payloadBase,
      method: 'POST',
      path: target,
      requestId: body.requestId ?? null,
      bodyHash: deviceBodyHash(body),
      attachmentHash: deviceAttachmentHash(binary)
    },
    proof = {
      deviceId: device.id,
      nonce: nonce.nonce,
      signature: crypto
        .sign('sha256', Buffer.from(canonicalDevicePayload(payload)), {
          key: signer.privateKey,
          dsaEncoding: 'ieee-p1363'
        })
        .toString('hex')
    };
  return ctx.request(target, body, binary, proof);
}

export async function localDeviceRead(runtime, target, options) {
  return context(runtime, options).request(target);
}

export async function localDeviceOperator(runtime, action, deviceId, label, options) {
  return operatorAction(context(runtime, options), action, deviceId, label);
}

export async function deviceControlMain(args = process.argv.slice(2)) {
  const [action, ...rest] = args,
    options = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (
      !['--runtime', '--device', '--label'].includes(rest[i]) ||
      !rest[i + 1] ||
      rest[i + 1].startsWith('--') ||
      options[rest[i]]
    )
      throw Error('Invalid device-control arguments.');
    options[rest[i]] = rest[i + 1];
  }
  if (
    !['list', 'approve', 'revoke'].includes(action) ||
    !options['--runtime'] ||
    (action === 'list' && Object.keys(options).length !== 1) ||
    (action !== 'list' && !options['--device']) ||
    (action === 'revoke' && options['--label'])
  )
    throw Error(
      'Usage: device-control.mjs list|approve|revoke --runtime <directory> [--device <UUID>] [--label <claimed label>].'
    );
  const ctx = context(options['--runtime']);
  const result =
    action === 'list'
      ? await ctx.request('/api/devices')
      : await operatorAction(ctx, action, options['--device'], options['--label']);
  console.log(JSON.stringify(result, null, 2));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  deviceControlMain().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
