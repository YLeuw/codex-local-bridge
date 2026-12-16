import fs from 'node:fs/promises';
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
    const schedules = path.join(data, 'schedules.json');
    const scheduleStat = await fs.lstat(schedules).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (scheduleStat) {
      if (!scheduleStat.isFile() || scheduleStat.isSymbolicLink()) throw refusal();
      const saved = JSON.parse(storage.readProtectedFile(schedules, cipher));
      if (saved.version === 3) {
        const target = await import(
          pathToFileURL(path.join(payload, 'src/schedule-integrity.mjs')).href
        );
        if (target.scheduleStoreVersion(saved.jobs) !== 3) throw refusal();
      }
    }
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
