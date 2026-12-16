import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonical, auditHash } from './schedule-integrity.mjs';
import { verifyStateBackup } from './state-backup.mjs';
import { loadStorageCipher, readProtectedFile, writeProtectedFile } from './protected-storage.mjs';
import { appendProtectedLog } from './protected-logging.mjs';

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const sign = (key, bytes) => crypto.sign(null, bytes, key).toString('hex');
async function write(file, bytes) {
  await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
}

async function retainedSource(source, trustedKey, cipher, manifestHash) {
  if (typeof manifestHash !== 'string' || !/^[a-f0-9]{64}$/.test(manifestHash))
    throw Error('Supply the retained manifest SHA-256.');
  const manifest = await verifyStateBackup(source, trustedKey, { cipher });
  if (
    !manifest.protection ||
    manifest.encryptedFrom ||
    manifest.files.some((e) => e.name === 'prior-manifest.cbe')
  )
    throw Error('Create a fresh protected operational backup before changing the signer.');
  cipher ??= loadStorageCipher(source);
  const original = await fs.readFile(path.join(source, 'manifest.json'));
  if (digest(original) !== manifestHash || canonical(JSON.parse(original)) !== canonical(manifest))
    throw Error('Backup differs from the retained manifest.');
  return { manifest, cipher };
}

const domain = 'codex-bridge.rotation-publication.v1';
const invalid = () =>
  Error('Published rotation does not match the retained source and signed result.');
async function readEvidence(file, limit) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > limit) throw invalid();
  return fs.readFile(file);
}

// Anchor the new key in the old signer's exact publication. A second valid
// rotation of the same source must not permit mixing files between results.
export async function verifyRotation(
  source,
  destination,
  trustedKey,
  { cipher, manifestHash } = {}
) {
  source = await fs.realpath(source);
  const retained = await retainedSource(source, trustedKey, cipher, manifestHash);
  const snapshot = path.join(destination, 'snapshot');
  if (!(await fs.lstat(destination)).isDirectory() || !(await fs.lstat(snapshot)).isDirectory())
    throw invalid();
  const { signature, ...body } = JSON.parse(
    await readEvidence(path.join(destination, 'rotation.json'), 4096)
  );
  if (
    body.domain !== domain ||
    body.source !== manifestHash ||
    typeof signature !== 'string' ||
    !/^[0-9a-f]{128}$/.test(signature) ||
    !crypto.verify(
      null,
      Buffer.from(canonical(body)),
      retained.manifest.publicKey,
      Buffer.from(signature, 'hex')
    )
  )
    throw invalid();
  const pin = await readEvidence(path.join(destination, 'public-key.pem'), 256);
  const bytes = await readEvidence(path.join(snapshot, 'manifest.json'), 16 * 1024 * 1024);
  if (!pin.equals(Buffer.from(body.publicKey)) || digest(bytes) !== body.manifestHash)
    throw invalid();
  const verified = await verifyStateBackup(snapshot, body.publicKey, {
    cipher: retained.cipher,
    checkpointBackup: source
  });
  if (
    canonical(verified) !== canonical(JSON.parse(bytes)) ||
    verified.backupId !== body.backupId ||
    digest(await fs.readFile(path.join(source, 'manifest.json'))) !== manifestHash
  )
    throw invalid();
  return {
    backupId: verified.backupId,
    publicKey: verified.publicKey,
    manifestHash: body.manifestHash
  };
}

// Only transform a verified, private copy. The staged key and both histories
// reach the final path in one directory rename. Never modify a running writer.
export async function rotateBackup(source, destination, trustedKey, { cipher, manifestHash } = {}) {
  source = await fs.realpath(source);
  destination = path.join(
    await fs.realpath(path.dirname(path.resolve(destination))),
    path.basename(path.resolve(destination))
  );
  const relative = path.relative(source, destination);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    throw Error('Choose a new directory outside the source backup.');
  const retained = await retainedSource(source, trustedKey, cipher, manifestHash);
  const { manifest } = retained;
  cipher = retained.cipher;
  await fs.mkdir(destination, { mode: 0o700 });
  const stage = path.join(destination, 'snapshot.partial');
  await fs.mkdir(stage, { mode: 0o700 });
  const file = (name) => path.join(stage, name);
  for (const entry of manifest.files) {
    const bytes = await fs.readFile(path.join(source, entry.name));
    if (digest(bytes) !== entry.sha256) throw Error('Source changed during signing preparation.');
    await fs.mkdir(path.dirname(file(entry.name)), { recursive: true, mode: 0o700 });
    await write(file(entry.name), bytes);
  }
  const read = (name) => readProtectedFile(file(name), cipher);
  const save = (name, value) =>
    writeProtectedFile(file(name), Buffer.from(JSON.stringify(value)), cipher);
  const previous = crypto.createPrivateKey(read('schedule-signing-key.pem'));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pin = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const saved = JSON.parse(read('schedules.json'));
  const registry = manifest.files.some((e) => e.name === 'devices.json')
    ? JSON.parse(read('devices.json'))
    : {
        version: 1,
        devices: [],
        head: { sequence: 0, hash: null },
        installationId: digest(
          crypto.createPublicKey(previous).export({ format: 'der', type: 'spki' })
        )
      };
  const proposal = {
    domain: 'codex-bridge.audit-handover.v1',
    from: manifest.publicKey,
    to: pin,
    schedule: saved.audit.head,
    device: registry.head,
    manifestHash
  };
  const handover = { ...proposal, signature: sign(previous, Buffer.from(canonical(proposal))) };
  const at = new Date().toISOString();
  function extend(holder, fields, device = false) {
    const body = {
      sequence: holder.head.sequence + 1,
      previous: holder.head.hash,
      at,
      handover,
      ...fields
    };
    const hash = auditHash(body);
    holder.head = { sequence: body.sequence, hash };
    return {
      ...body,
      hash,
      signature: sign(
        privateKey,
        device ? Buffer.from(canonical({ hash })) : Buffer.from(hash, 'hex')
      )
    };
  }
  const { order, stateHash } = saved.audit.events.at(-1);
  saved.audit.events.push(
    extend(saved.audit, {
      order,
      stateHash,
      changes: [],
      context: { kind: 'key-rotation', source: 'offline' }
    })
  );
  saved.audit.publicKey = pin;
  save('schedules.json', saved);
  const entry = extend(registry, { kind: 'key-rotation' }, true);
  appendProtectedLog(file('device-audit.jsonl'), JSON.stringify(entry) + '\n', cipher);
  if ((await fs.stat(file('device-audit.jsonl'))).size > 64 * 1024 * 1024)
    throw Error('Device audit exceeds supported startup capacity.');
  save('devices.json', registry);
  writeProtectedFile(
    file('schedule-signing-key.pem'),
    privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cipher
  );

  const changed = new Set([
    'schedules.json',
    'devices.json',
    'device-audit.jsonl',
    'schedule-signing-key.pem'
  ]);
  const files = manifest.files.filter((e) => !changed.has(e.name));
  for (const name of changed) {
    const bytes = await fs.readFile(file(name));
    files.push({ name, bytes: bytes.length, sha256: digest(bytes) });
  }
  const body = {
    format: manifest.format,
    backupId: crypto.randomUUID(),
    createdAt: at,
    version: manifest.version,
    purpose: 'manual',
    publicKey: pin,
    files,
    protection: manifest.protection
  };
  const bytes = Buffer.from(
    JSON.stringify({ ...body, signature: sign(privateKey, Buffer.from(canonical(body))) }, null, 2)
  );
  await write(file('manifest.json'), bytes);
  await verifyStateBackup(stage, pin, { cipher, checkpointBackup: source });
  if (digest(await fs.readFile(path.join(source, 'manifest.json'))) !== manifestHash)
    throw Error('Source manifest changed during preparation.');
  await write(path.join(destination, 'public-key.pem'), pin);
  const result = { backupId: body.backupId, publicKey: pin, manifestHash: digest(bytes) };
  const publication = { domain, source: manifestHash, ...result };
  await write(
    path.join(destination, 'rotation.json'),
    JSON.stringify({
      ...publication,
      signature: sign(previous, Buffer.from(canonical(publication)))
    })
  );
  await fs.rename(stage, path.join(destination, 'snapshot'));
  return result;
}
