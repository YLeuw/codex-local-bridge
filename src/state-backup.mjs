import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  canonical,
  ScheduleStore,
  verifyScheduleAudit,
  verifiedPrefixKey
} from './schedule-integrity.mjs';
import { readReceiptFile } from './receipt-store.mjs';
import { logMagic, readProtectedLog } from './protected-logging.mjs';
import { verifyDeviceAudit } from './device-attribution.mjs';
import { readComposerIntents } from './composer-intents.mjs';
import {
  loadStorageCipher,
  isProtected,
  isProtectedJournal,
  readProtectedFile,
  protectedPurpose,
  protectedDraftFiles
} from './protected-storage.mjs';

const stateFiles = new Set([
  'storage-key.dpapi',
  'storage-policy.json',
  'prior-manifest.cbe',
  'config.json',
  'access-token',
  'backend-token',
  'receipts.jsonl',
  'schedules.json',
  'schedule-signing-key.pem',
  'schedules.json.unsigned-backup',
  'devices.json',
  'device-audit.jsonl',
  'local-action-key.pem',
  'local-action-device.json',
  'supervisors.json',
  'phone-access.cbe',
  'upload-lifecycle.cbe',
  'composer-intents.cbe'
]);
const protectedWorkRecord = (name) =>
  /^(?:supervisor-request|upload-guard)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.cbe$/.test(
    name
  );
const allowed = (name) =>
  stateFiles.has(name) ||
  protectedWorkRecord(name) ||
  /^uploads\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name) ||
  /^drafts\/[a-f0-9]{64}\.cbe$/.test(name);
export { allowed as isBackupFile };
async function digest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function regular(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw Error('Backup requires regular files, without symbolic links.');
  return stat;
}
async function inventory(root) {
  const files = [];
  for (const name of await fs.readdir(root))
    if (protectedWorkRecord(name)) {
      await regular(path.join(root, name));
      files.push(name);
    }
  for (const name of stateFiles) {
    try {
      await regular(path.join(root, name));
      files.push(name);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  try {
    const uploads = path.join(root, 'uploads'),
      stat = await fs.lstat(uploads);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Invalid upload directory.');
    for (const entry of await fs.readdir(uploads)) {
      const name = 'uploads/' + entry;
      if (!allowed(name)) throw Error('Unsupported file in upload storage.');
      await regular(path.join(root, name));
      files.push(name);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const file of protectedDraftFiles(root)) files.push('drafts/' + path.basename(file));
  return files.sort();
}
async function exclusiveWrite(file, value) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(value);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Caller must quiesce Bridge writers. Backups exclude process identities,
// native Codex/VS Code databases and application binaries deliberately.
export async function createStateBackup(
  runtime,
  {
    version,
    purpose = 'manual',
    cipher,
    destinationRoot,
    backupId = crypto.randomUUID(),
    keySource,
    priorManifest,
    encryptedFrom,
    createdAt = new Date().toISOString()
  }
) {
  if (!['manual', 'automatic'].includes(purpose)) throw Error('Invalid backup purpose.');
  runtime = await fs.realpath(runtime);
  if (
    JSON.parse(readProtectedFile(path.join(runtime, 'config.json'), cipher, { legacy: true }))
      .restoreReviewRequired === true
  )
    throw Error('Restored state requires reconciliation before backup.');

  try {
    await fs.access(path.join(runtime, 'restore-review.json'));
    throw Error('Restored state requires reconciliation before creating a new operational backup.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const files = await inventory(runtime);
  if (
    files.some(
      (name) =>
        name === 'composer-intents.cbe' || name.startsWith('drafts/') || protectedWorkRecord(name)
    ) &&
    !cipher
  )
    throw Error('Prompt backups require protected storage access.');
  if (files.includes('composer-intents.cbe'))
    readComposerIntents(path.join(runtime, 'composer-intents.cbe'), { cipher });
  for (const name of files.filter(protectedWorkRecord))
    readProtectedFile(path.join(runtime, name), cipher);
  for (const required of [
    'config.json',
    'access-token',
    'backend-token',
    'receipts.jsonl',
    'schedules.json',
    'schedule-signing-key.pem'
  ])
    if (!files.includes(required)) throw Error('Required Bridge state is unavailable for backup.');
  const root = destinationRoot ? path.resolve(destinationRoot) : path.join(runtime, 'backups');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if ((await fs.lstat(root)).isSymbolicLink())
    throw Error('Backup storage cannot be a symbolic link.');
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(backupId))
    throw Error('Invalid backup identity.');
  const stage = path.join(root, backupId + '.partial'),
    target = path.join(root, backupId);
  await fs.mkdir(stage, { mode: 0o700 });
  const entries = [];
  for (const name of files) {
    const source = path.join(runtime, name),
      destination = path.join(stage, name),
      before = await digest(source);
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const sourceBytes = await fs.readFile(source),
      sealed =
        cipher &&
        !['storage-key.dpapi', 'storage-policy.json'].includes(name) &&
        !isProtected(sourceBytes) &&
        !isProtectedJournal(sourceBytes) &&
        !(name === 'device-audit.jsonl' && sourceBytes.subarray(0, 8).equals(logMagic))
          ? cipher.seal(sourceBytes, protectedPurpose(source))
          : sourceBytes;
    await exclusiveWrite(destination, sealed);
    await fs.chmod(destination, 0o600);
    const handle = await fs.open(destination, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const after = await digest(source),
      copied = await digest(destination);
    if (before !== after || copied !== crypto.createHash('sha256').update(sealed).digest('hex'))
      throw Error(
        'Bridge state changed while creating the backup. The partial backup was not activated.'
      );
    entries.push({ name, sha256: copied, bytes: (await regular(destination)).size });
  }
  if (JSON.stringify(files) !== JSON.stringify(await inventory(runtime)))
    throw Error('Bridge state inventory changed during backup.');
  if (cipher && keySource && !files.includes('storage-key.dpapi')) {
    const bytes = await fs.readFile(keySource);
    await exclusiveWrite(path.join(stage, 'storage-key.dpapi'), bytes);
    entries.push({
      name: 'storage-key.dpapi',
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length
    });
  }
  if (priorManifest) {
    const bytes = cipher.seal(priorManifest, 'file:prior-manifest.cbe');
    await exclusiveWrite(path.join(stage, 'prior-manifest.cbe'), bytes);
    entries.push({
      name: 'prior-manifest.cbe',
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length
    });
  }
  const privateKey = crypto.createPrivateKey(
      readProtectedFile(path.join(runtime, 'schedule-signing-key.pem'), cipher, {
        legacy: Boolean(encryptedFrom)
      })
    ),
    publicKey = crypto
      .createPublicKey(privateKey)
      .export({ format: 'pem', type: 'spki' })
      .toString();
  const body = {
    format: 'codex-bridge-state-backup-v1',
    backupId,
    createdAt,
    version,
    purpose,
    publicKey,
    files: entries,
    ...(cipher ? { protection: { version: 1, keyId: cipher.keyId.toString('hex') } } : {}),
    ...(encryptedFrom ? { encryptedFrom } : {})
  };
  const manifest = {
    ...body,
    signature: crypto.sign(null, Buffer.from(canonical(body)), privateKey).toString('hex')
  };
  await exclusiveWrite(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2));
  await verifyStateBackup(stage, publicKey, { cipher });
  await fs.rename(stage, target);
  return { backupId, fileCount: entries.length, createdAt: body.createdAt, publicKey };
}

// Only verified, explicitly automatic generations are eligible for retention.
// Manual snapshots, damaged directories and partial work are never removed.
export async function automaticBackups(runtime, trustedPublicKey, { cipher } = {}) {
  const root = path.join(await fs.realpath(runtime), 'backups');
  let names;
  try {
    if ((await fs.lstat(root)).isSymbolicLink()) throw Error('Invalid backup storage.');
    names = await fs.readdir(root);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const snapshots = [];
  for (const id of names) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) continue;
    try {
      const directory = path.join(root, id),
        stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const manifest = await verifyStateBackup(directory, trustedPublicKey, { cipher });
      if (
        manifest.backupId === id &&
        manifest.purpose === 'automatic' &&
        Number.isFinite(Date.parse(manifest.createdAt))
      )
        snapshots.push({ directory, ...manifest });
    } catch {
      /* Unknown or damaged data is preserved, never treated as disposable. */
    }
  }
  return snapshots.sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.backupId.localeCompare(a.backupId)
  );
}

export async function pruneAutomaticBackups(runtime, trustedPublicKey, keep = 3, { cipher } = {}) {
  if (!Number.isInteger(keep) || keep < 1) throw Error('Keep at least one verified backup.');
  const snapshots = await automaticBackups(runtime, trustedPublicKey, { cipher });
  if (snapshots.length <= keep) return 0;
  const root = await fs.realpath(path.join(runtime, 'backups'));
  let removed = 0;
  for (const old of snapshots.slice(keep)) {
    const actual = await fs.realpath(old.directory);
    if (
      path.dirname(actual) !== root ||
      path.basename(actual) !== old.backupId ||
      (await fs.lstat(old.directory)).isSymbolicLink()
    )
      throw Error('Unexpected backup retention path.');
    const confirmed = await verifyStateBackup(actual, trustedPublicKey, { cipher });
    if (confirmed.purpose !== 'automatic' || confirmed.backupId !== old.backupId)
      throw Error('Backup changed during retention.');
    await fs.rm(actual, { recursive: true });
    removed++;
  }
  return removed;
}

export async function verifyStateBackup(
  backup,
  trustedPublicKey,
  { cipher, scheduleCheckpoint, deviceCheckpoint, checkpointBackup } = {}
) {
  if (checkpointBackup !== undefined) {
    if (
      typeof checkpointBackup !== 'string' ||
      !checkpointBackup.trim() ||
      (await fs.realpath(checkpointBackup)) === (await fs.realpath(backup))
    )
      throw Error('Use an independently retained checkpoint backup.');
  }
  const { manifest } = await verifySnapshot(backup, trustedPublicKey, {
    cipher,
    scheduleCheckpoint,
    deviceCheckpoint,
    checkpointBackup
  });
  return manifest;
}

function requireReceiptPrefix(previous, current) {
  // Compaction replaces encrypted frames, but preserves the first-seen
  // identity order and the latest decision for each request.
  const rows = current.values();
  for (const prior of previous.values()) {
    const next = rows.next().value;
    if (
      next?.id === prior.id &&
      next.fingerprint === prior.fingerprint &&
      next.operation === prior.operation
    ) {
      if (canonical(next) === canonical(prior)) continue;
      if (
        prior.state === 'pending' &&
        prior.requestedAt &&
        next.requestedAt === prior.requestedAt &&
        canonical(prior.client) === canonical(next.client) &&
        ['complete', 'uncertain'].includes(next.state)
      )
        continue;
      // A definitive pre-dispatch refusal can later be retried under the
      // same intent. Its reconciliation record must survive that retry.
      if (
        prior.state === 'rejected' &&
        prior.reconciliation &&
        canonical(prior.reconciliation) === canonical(next.reconciliation)
      )
        continue;
    }
    throw Error(
      'Backup conflicts with the retained receipt checkpoint. Reconcile delivery before restoring.'
    );
  }
}

async function verifySnapshot(
  backup,
  trustedPublicKey,
  { cipher, scheduleCheckpoint, deviceCheckpoint, checkpointBackup, priorPins }
) {
  backup = await fs.realpath(backup);
  if ((await regular(path.join(backup, 'manifest.json'))).size > 16 * 1024 * 1024)
    throw Error('Backup manifest is too large.');
  const manifest = JSON.parse(await fs.readFile(path.join(backup, 'manifest.json'), 'utf8')),
    { signature, ...body } = manifest;
  // Only an independently verified candidate may delegate trust backwards
  // to a retained snapshot. Never let a candidate choose its own signer.
  const key = crypto.createPublicKey(
      priorPins?.has(manifest.publicKey) ? manifest.publicKey : trustedPublicKey
    ),
    publicKey = key.export({ format: 'pem', type: 'spki' }).toString();
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    manifest.format !== 'codex-bridge-state-backup-v1' ||
    manifest.publicKey !== publicKey ||
    typeof signature !== 'string' ||
    !/^[a-f0-9]{128}$/.test(signature) ||
    !crypto.verify(null, Buffer.from(canonical(body)), key, Buffer.from(signature, 'hex'))
  )
    throw Error('Backup signature does not match the trusted key.');
  if (
    !Array.isArray(manifest.files) ||
    new Set(manifest.files.map((entry) => entry.name)).size !== manifest.files.length
  )
    throw Error('Invalid backup manifest.');
  for (const name of [
    'config.json',
    'access-token',
    'backend-token',
    'receipts.jsonl',
    'schedules.json',
    'schedule-signing-key.pem'
  ])
    if (!manifest.files.some((entry) => entry.name === name))
      throw Error('Required state is missing from the backup.');
  for (const name of await fs.readdir(backup))
    if (!allowed(name) && !['manifest.json', 'uploads', 'drafts'].includes(name))
      throw Error('Unexpected file in backup storage.');
  for (const entry of manifest.files) {
    if (
      typeof entry.name !== 'string' ||
      !allowed(entry.name) ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0
    )
      throw Error('Invalid backup file entry.');
    if (entry.name.startsWith('uploads/') || entry.name.startsWith('drafts/')) {
      const stat = await fs.lstat(path.join(backup, entry.name.split('/')[0]));
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw Error('Invalid backup state directory.');
    }
    const file = path.join(backup, entry.name),
      stat = await regular(file);
    if (stat.size !== entry.bytes || (await digest(file)) !== entry.sha256)
      throw Error('Backup file integrity verification failed.');
  }
  const expected = manifest.files.map((entry) => entry.name).sort();
  if (JSON.stringify(expected) !== JSON.stringify(await inventory(backup)))
    throw Error('Backup inventory does not match its signed manifest.');
  if (
    manifest.files.some(
      (entry) =>
        entry.name === 'composer-intents.cbe' ||
        entry.name.startsWith('drafts/') ||
        protectedWorkRecord(entry.name)
    ) &&
    !manifest.protection
  )
    throw Error('Prompt backups require a protected manifest.');
  if (manifest.protection) {
    cipher ||= loadStorageCipher(backup);
    if (
      manifest.protection.version !== 1 ||
      manifest.protection.keyId !== cipher.keyId.toString('hex')
    )
      throw Error('Backup protection key does not match.');
    for (const entry of manifest.files)
      if (!['storage-key.dpapi', 'storage-policy.json'].includes(entry.name)) {
        const head = await fs.readFile(path.join(backup, entry.name));
        if (
          !isProtected(head) &&
          !(entry.name === 'receipts.jsonl' && isProtectedJournal(head)) &&
          !(entry.name === 'device-audit.jsonl' && head.subarray(0, 8).equals(logMagic))
        )
          throw Error('Protected backup contains a plaintext downgrade.');
      }
  }
  const { entries: receipts } = readReceiptFile(path.join(backup, 'receipts.jsonl'), {
    cipher: manifest.protection ? cipher : undefined
  });
  if (manifest.files.some((entry) => entry.name === 'composer-intents.cbe'))
    readComposerIntents(path.join(backup, 'composer-intents.cbe'), { cipher });
  const schedules = new ScheduleStore(
    path.join(backup, 'schedules.json'),
    path.join(backup, 'schedule-signing-key.pem'),
    { cipher: manifest.protection ? cipher : undefined }
  );
  schedules.read();
  if (schedules.publicKey !== publicKey)
    throw Error('Backup schedule signatures do not match its trusted identity.');
  const { sequence, hash } = schedules.events.at(-1);
  const scheduleHead = { sequence, hash };
  let retained;
  if (checkpointBackup !== undefined) {
    const pins = new Set(
      schedules.events.filter((event) => event.handover).map((event) => event.handover.from)
    );
    retained = await verifySnapshot(checkpointBackup, publicKey, { cipher, priorPins: pins });
    if (retained.manifest.protection && !manifest.protection)
      throw Error('Backup predates the protected checkpoint. Refusing a storage downgrade.');
    requireReceiptPrefix(retained.receipts, receipts);
  }
  if (
    retained &&
    (schedules.events[retained.scheduleHead.sequence - 1]?.hash !== retained.scheduleHead.hash ||
      verifiedPrefixKey(schedules.events, retained.scheduleHead.sequence, publicKey) !==
        retained.manifest.publicKey)
  )
    throw Error('Backup does not contain the retained schedule checkpoint.');
  // Both histories are signed. Require the externally retained head to be
  // an ancestor, since a valid older backup can omit later actions.
  if (scheduleCheckpoint !== undefined) {
    if (scheduleCheckpoint?.head?.sequence > schedules.events.length)
      throw Error('Backup does not contain the retained schedule checkpoint.');
    const pin = verifiedPrefixKey(schedules.events, scheduleCheckpoint?.head?.sequence, publicKey);
    const { head } = verifyScheduleAudit(scheduleCheckpoint, pin);
    if (schedules.events[head.sequence - 1]?.hash !== head.hash)
      throw Error('Backup does not contain the retained schedule checkpoint.');
  }
  const deviceFiles = ['devices.json', 'device-audit.jsonl'],
    hasDeviceState = deviceFiles.some((name) =>
      manifest.files.some((entry) => entry.name === name)
    );
  let deviceRegistry;
  const transitions = (records) =>
    records.filter((record) => record.handover).map((record) => record.handover);
  const scheduleTransitions = transitions(schedules.events);
  if (!hasDeviceState && scheduleTransitions.length)
    throw Error('Missing device handover history.');
  if (!hasDeviceState && (deviceCheckpoint !== undefined || retained?.deviceHead))
    throw Error('Backup lacks the device history required by the retained checkpoint.');
  if (hasDeviceState) {
    if (
      !manifest.protection ||
      !deviceFiles.every((name) => manifest.files.some((entry) => entry.name === name))
    )
      throw Error('Incomplete protected device attribution state.');
    const registry = JSON.parse(readProtectedFile(path.join(backup, 'devices.json'), cipher)),
      text = readProtectedLog(path.join(backup, 'device-audit.jsonl'), cipher).toString('utf8'),
      entries = text.trim()
        ? text
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
      audit = {
        format: 'codex-bridge-device-audit-v1',
        installationId: registry.installationId,
        publicKey,
        entries,
        head: { sequence: entries.length, hash: entries.at(-1)?.hash ?? null }
      },
      verified = verifyDeviceAudit(audit, key);
    if (canonical(scheduleTransitions) !== canonical(transitions(entries)))
      throw Error('Device and schedule signing key handovers differ.');
    if (
      retained?.deviceHead?.sequence > 0 &&
      entries[retained.deviceHead.sequence - 1]?.hash !== retained.deviceHead.hash
    )
      throw Error(
        'Backup does not contain the retained device checkpoint. Check later revocations.'
      );
    if (deviceCheckpoint !== undefined) {
      if (deviceCheckpoint?.head?.sequence > entries.length)
        throw Error(
          'Backup does not contain the retained device checkpoint. Check later revocations.'
        );
      const pin = verifiedPrefixKey(entries, deviceCheckpoint?.head?.sequence, publicKey);
      const { head } = verifyDeviceAudit(deviceCheckpoint, pin);
      if (head.sequence > 0 && entries[head.sequence - 1]?.hash !== head.hash)
        throw Error(
          'Backup does not contain the retained device checkpoint. Check later revocations.'
        );
    }
    if (
      registry.version !== 1 ||
      registry.installationId !== verified.installationId ||
      canonical(registry.head) !== canonical(verified.head) ||
      canonical(registry.devices) !== canonical([...verified.devices.values()])
    )
      throw Error('Backup device registry does not match its signed history.');
    deviceRegistry = registry;
  }
  const localKey = manifest.files.some((entry) => entry.name === 'local-action-key.pem'),
    localMarker = manifest.files.some((entry) => entry.name === 'local-action-device.json');
  if (localKey || localMarker) {
    if (!manifest.protection) throw Error('Local action keys require protected backup storage.');
    let thumbprint;
    if (localKey) {
      const privateKey = crypto.createPrivateKey(
        readProtectedFile(path.join(backup, 'local-action-key.pem'), cipher)
      );
      if (
        privateKey.asymmetricKeyType !== 'ec' ||
        privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      )
        throw Error('Invalid local action key.');
      const { kty, crv, x, y } = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
      thumbprint = crypto.createHash('sha256').update(canonical({ kty, crv, x, y })).digest('hex');
    }
    if (localMarker) {
      const marker = JSON.parse(
        readProtectedFile(path.join(backup, 'local-action-device.json'), cipher)
      );
      if (
        !localKey ||
        marker.version !== 1 ||
        marker.keyId !== thumbprint ||
        typeof marker.deviceId !== 'string' ||
        !deviceRegistry?.devices.some(
          (device) => device.id === marker.deviceId && device.keyId === marker.keyId
        )
      )
        throw Error('Local action key identity is incomplete or inconsistent.');
    }
  }
  if (manifest.encryptedFrom) {
    if (!cipher) throw Error('Backup origin requires protected storage.');
    const bytes = readProtectedFile(path.join(backup, 'prior-manifest.cbe'), cipher);
    if (
      crypto.createHash('sha256').update(bytes).digest('hex') !==
      manifest.encryptedFrom.manifestSha256
    )
      throw Error('Backup origin differs.');
    const old = JSON.parse(bytes),
      { signature, ...body } = old;
    if (
      old.backupId !== manifest.backupId ||
      old.publicKey !== publicKey ||
      !crypto.verify(null, Buffer.from(canonical(body)), key, Buffer.from(signature, 'hex'))
    )
      throw Error('Original backup signature differs.');
    for (const entry of old.files) {
      if (!allowed(entry.name)) throw Error('Invalid original backup entry.');
      const raw = await fs.readFile(path.join(backup, entry.name));
      const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
      if (
        hash(raw) !== entry.sha256 &&
        (!isProtected(raw) || hash(cipher.open(raw, protectedPurpose(entry.name))) !== entry.sha256)
      )
        throw Error('Original backup data differs.');
    }
  }
  return { manifest, receipts, scheduleHead, deviceHead: deviceRegistry?.head };
}

// Restores into a new, empty destination only. The guard is written first and
// remains even after success: an old backup must never silently resume work.
export async function restoreStateBackup(
  backup,
  destination,
  trustedPublicKey,
  { cipher, scheduleCheckpoint, deviceCheckpoint, checkpointBackup } = {}
) {
  const manifest = await verifyStateBackup(backup, trustedPublicKey, {
    cipher,
    scheduleCheckpoint,
    deviceCheckpoint,
    checkpointBackup
  });
  if (manifest.protection) cipher ||= loadStorageCipher(backup);
  destination = path.resolve(destination);
  // Resolve the existing parent once so a junction cannot turn a new
  // restore directory into an extra entry inside either signed source.
  const parent = await fs.realpath(path.dirname(destination));
  destination = path.join(parent, path.basename(destination));
  for (const source of [backup, checkpointBackup]) {
    if (source === undefined) continue;
    const relative = path.relative(await fs.realpath(source), destination);
    if (
      !relative ||
      (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
    )
      throw Error('Restore destination cannot be inside the backup or its retained checkpoint.');
  }
  // These files are copied verbatim. Exclude the rewritten configuration.
  // A preflight cannot reserve space or predict concurrent writers.
  const required = manifest.files.reduce(
    (sum, file) => (file.name === 'config.json' ? sum : sum + BigInt(file.bytes)),
    0n
  );
  const { bavail, bsize } = await fs.statfs(parent, { bigint: true });
  if (bsize > 0n && bavail >= 0n && bavail * bsize < required)
    throw Object.assign(
      Error('Not enough free space to restore the saved files. Choose a larger destination.'),
      { code: 'ENOSPC' }
    );
  await fs.mkdir(destination, { mode: 0o700 });
  await exclusiveWrite(
    path.join(destination, 'restore-review.json'),
    JSON.stringify({
      version: 1,
      backupId: manifest.backupId,
      createdAt: new Date().toISOString(),
      reason:
        'Reconcile native delivery history and retained checkpoints before enabling this restored state.'
    })
  );
  for (const entry of manifest.files) {
    if (entry.name === 'config.json') continue;
    const target = path.join(destination, entry.name);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const original = await fs.readFile(path.join(backup, entry.name));
    if (crypto.createHash('sha256').update(original).digest('hex') !== entry.sha256)
      throw Error('Backup changed during restore.');
    const output =
      cipher && ['access-token', 'backend-token'].includes(entry.name)
        ? cipher.open(original, protectedPurpose(entry.name))
        : original;
    await exclusiveWrite(target, output);
    await fs.chmod(target, 0o600);
    const handle = await fs.open(target, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (
      !['access-token', 'backend-token'].includes(entry.name) &&
      (await digest(target)) !== entry.sha256
    )
      throw Error('Restored file integrity verification failed. Delivery remains disabled.');
  }
  const configBytes = await fs.readFile(path.join(backup, 'config.json'));
  if (
    crypto.createHash('sha256').update(configBytes).digest('hex') !==
    manifest.files.find((entry) => entry.name === 'config.json').sha256
  )
    throw Error('Backup configuration changed during restore. Delivery remains disabled.');
  const config = JSON.parse(
    (cipher ? cipher.open(configBytes, 'file:config.json') : configBytes).toString('utf8')
  );
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw Error('Restored configuration is invalid. Delivery remains disabled.');
  await exclusiveWrite(
    path.join(destination, 'config.json'),
    JSON.stringify({ ...config, restoreReviewRequired: true }, null, 2)
  );
  await exclusiveWrite(
    path.join(destination, 'restored-manifest.json'),
    JSON.stringify(manifest, null, 2)
  );
  return {
    backupId: manifest.backupId,
    restoredFiles: manifest.files.length,
    reviewRequired: true
  };
}
