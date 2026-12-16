import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const refusal = () =>
  Error('Target receipt compatibility could not be verified. Existing data was retained.');

async function protectedState(directory, depth = 0, budget = { count: 0 }) {
  if (depth > 4) throw refusal();
  let protectedFound = false;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (++budget.count > 10000 || entry.isSymbolicLink()) throw refusal();
    if (['storage-policy.json', 'storage-key.dpapi'].includes(entry.name)) protectedFound = true;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory())
      protectedFound = (await protectedState(file, depth + 1, budget)) || protectedFound;
    else if (entry.isFile()) {
      const handle = await fs.open(file, 'r');
      try {
        const head = Buffer.alloc(8);
        await handle.read(head, 0, 8, 0);
        if (['CBSTORE1', 'CBJRNL01', 'CBLOG001'].includes(head.toString())) protectedFound = true;
      } finally {
        await handle.close();
      }
    } else throw refusal();
  }
  return protectedFound;
}

// Only use the target's passive verifiers. Opening a live registry or a
// legacy ScheduleStore can repair or migrate the state under examination.
async function checkHandovers(payload, data, storage, cipher) {
  const file = (name) => path.join(data, name);
  const target = (name) => import(pathToFileURL(path.join(payload, 'src', name)).href);
  const regular = async (name) => {
    const stat = await fs.lstat(file(name));
    if (!stat.isFile() || stat.isSymbolicLink()) throw refusal();
  };
  try {
    await regular('schedules.json');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const names = await fs.readdir(data);
    if (
      ['schedule-signing-key.pem', 'devices.json', 'device-audit.jsonl'].some((name) =>
        names.includes(name)
      )
    )
      throw refusal();
    return;
  }
  const saved = JSON.parse(storage.readProtectedFile(file('schedules.json'), cipher));
  if (!saved.audit?.events?.some((record) => record.handover)) return;
  for (const name of ['schedule-signing-key.pem', 'devices.json', 'device-audit.jsonl'])
    await regular(name);
  const key = crypto.createPublicKey(
    crypto.createPrivateKey(storage.readProtectedFile(file('schedule-signing-key.pem'), cipher))
  );
  const publicKey = key.export({ type: 'spki', format: 'pem' }).toString();
  const schedule = await target('schedule-integrity.mjs');
  const verified = schedule.verifyScheduleAudit(saved.audit, publicKey);
  if (
    saved.version !== 2 ||
    !Array.isArray(saved.jobs) ||
    schedule.canonical(saved.jobs.map((job) => job.id)) !==
      schedule.canonical(saved.audit.events.at(-1).order) ||
    saved.jobs.some((job) => schedule.auditHash(job) !== verified.hashes[job.id])
  )
    throw refusal();
  const registry = JSON.parse(storage.readProtectedFile(file('devices.json'), cipher));
  const log = await target('protected-logging.mjs');
  const entries = log
    .readProtectedLog(file('device-audit.jsonl'), cipher)
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  const device = await target('device-attribution.mjs');
  const result = device.verifyDeviceAudit(
    {
      format: 'codex-bridge-device-audit-v1',
      installationId: registry.installationId,
      head: registry.head,
      publicKey,
      entries
    },
    key
  );
  const transitions = (records) =>
    schedule.canonical(records.filter((row) => row.handover).map((row) => row.handover));
  if (
    registry.version !== 1 ||
    schedule.canonical([...result.devices.values()]) !== schedule.canonical(registry.devices) ||
    transitions(entries) !== transitions(saved.audit.events)
  )
    throw refusal();
}

// protect is an in-process fixture seam only. The CLI accepts paths, never
// keys or protector code. Production uses the target module's normal unwrap.
export async function inspectTargetReceipts({ payload, data, protect }) {
  try {
    if (!path.isAbsolute(payload) || !path.isAbsolute(data)) throw refusal();
    for (const directory of [payload, data]) {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw refusal();
    }
    const storage = await import(
      pathToFileURL(path.join(payload, 'src/protected-storage.mjs')).href
    );
    const reader = await import(pathToFileURL(path.join(payload, 'src/receipt-store.mjs')).href);
    const file = path.join(data, 'receipts.jsonl');
    const intentsFile = path.join(data, 'composer-intents.cbe');
    let intents;
    try {
      intents = await fs.lstat(intentsFile);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (intents && (!intents.isFile() || intents.isSymbolicLink())) throw refusal();
    let receipt;
    try {
      receipt = await fs.lstat(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!receipt && !intents && !(await protectedState(data)))
      return { compatible: true, receiptState: 'empty' };
    if (receipt && (!receipt.isFile() || receipt.isSymbolicLink())) throw refusal();
    const cipher = storage.loadStorageCipher(data, {
      create: false,
      ...(protect ? { protect } : {})
    });
    await checkHandovers(payload, data, storage, cipher);
    // A readable legacy envelope is not delivery-ready without migration.
    // This probe must never perform that migration on the target's behalf.
    if (receipt && reader.readReceiptFile(file, { cipher }).needsRewrite) throw refusal();
    if (intents) {
      const target = await import(
        pathToFileURL(path.join(payload, 'src/composer-intents.mjs')).href
      );
      if (typeof target.readComposerIntents !== 'function') throw refusal();
      const records = await target.readComposerIntents(intentsFile, { cipher });
      if (!Array.isArray(records) || records.needsRewrite) throw refusal();
    }
    return { compatible: true, receiptState: receipt ? 'readable' : 'empty' };
  } catch {
    throw refusal();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw refusal();
    const result = await inspectTargetReceipts({ payload: process.argv[2], data: process.argv[3] });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stderr.write('Target receipt compatibility refused.\n');
    process.exitCode = 1;
  }
}
