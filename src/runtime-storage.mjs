import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { diagnosticBudgets } from './protected-logging.mjs';
import { isBackupFile } from './state-backup.mjs';

export const runtimeBudgets = Object.freeze({
  uploads: 512 * 1024 ** 2,
  backups: 2 * 1024 ** 3,
  diagnostics: 16 * 1024 ** 2,
  state: 256 * 1024 ** 2,
  other: 256 * 1024 ** 2
});
const stateNames = new Set([
  'receipts.jsonl',
  'schedules.json',
  'devices.json',
  'device-audit.jsonl',
  'supervisors.json',
  'drafts.json',
  'upload-lifecycle.cbe',
  'composer-intents.cbe'
]);

// Metadata only, bounded traversal; reports never contain private paths or names.
// Budgets warn rather than deleting delivery identities or referenced media.
export async function runtimeStorageUsage(
  runtime,
  { maxEntries = 20000, maxDepth = 8, maxDurationMs = 1000, now = () => performance.now() } = {}
) {
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > 100000 ||
    !Number.isSafeInteger(maxDepth) ||
    maxDepth < 0 ||
    maxDepth > 16 ||
    !Number.isSafeInteger(maxDurationMs) ||
    maxDurationMs < 1 ||
    maxDurationMs > 10000
  )
    throw Error('Invalid storage inspection limits.');
  const categories = Object.fromEntries(
    Object.entries(runtimeBudgets).map(([name, budgetBytes]) => [
      name,
      { bytes: 0, files: 0, budgetBytes, overBudget: false }
    ])
  );
  let sourceBytes = 0,
    backupVolume;
  let entries = 0,
    incomplete = false,
    skipped = 0;
  const deadline = now() + maxDurationMs;
  let root;
  try {
    root = await fs.realpath(runtime);
  } catch {
    throw Error('Storage inspection is unavailable. Check the installation data directory.');
  }
  async function walk(directory, relative = '', depth = 0) {
    let handle;
    try {
      handle = await fs.opendir(directory);
    } catch {
      incomplete = true;
      return;
    }
    try {
      for await (const entry of handle) {
        if (++entries > maxEntries || now() >= deadline) {
          incomplete = true;
          break;
        }
        const file = path.join(directory, entry.name),
          rel = relative ? relative + '/' + entry.name : entry.name;
        let stat;
        try {
          stat = await fs.lstat(file);
        } catch {
          incomplete = true;
          continue;
        }
        if (stat.isSymbolicLink()) {
          skipped++;
          continue;
        }
        if (stat.isDirectory()) {
          if (rel === 'backups') backupVolume = file;
          if (depth >= maxDepth) {
            incomplete = true;
            continue;
          }
          await walk(file, rel, depth + 1);
          if (entries > maxEntries || now() >= deadline) {
            incomplete = true;
            break;
          }
          continue;
        }
        if (!stat.isFile()) {
          skipped++;
          continue;
        }
        if (isBackupFile(rel)) sourceBytes += stat.size;
        const group = rel.startsWith('uploads/')
          ? 'uploads'
          : rel.startsWith('backups/')
            ? 'backups'
            : Object.hasOwn(diagnosticBudgets, rel) ||
                /^(?:web|bridge|guardian|supervisor|backend)\.log(?:\.|$)/.test(rel)
              ? 'diagnostics'
              : stateNames.has(rel) ||
                  rel.startsWith('drafts/') ||
                  /^(?:supervisor-request|upload-guard)-[a-f0-9-]{36}\.cbe$/.test(rel)
                ? 'state'
                : 'other';
        categories[group].bytes += stat.size;
        categories[group].files++;
      }
    } catch {
      incomplete = true;
    }
  }
  await walk(root);
  const backupForecast = { sourceBytes: null, space: 'unknown' };
  if (!incomplete && !skipped && Number.isSafeInteger(sourceBytes) && sourceBytes > 0) {
    backupForecast.sourceBytes = sourceBytes;
    try {
      const { bavail, bsize } = await fs.statfs(backupVolume ?? root, { bigint: true });
      if (bsize > 0n && bavail >= 0n) {
        const free = bavail * bsize,
          estimate = BigInt(sourceBytes);
        backupForecast.space =
          free < estimate ? 'insufficient' : free < 2n * estimate ? 'low' : 'room';
      }
    } catch {
      // Some network volumes report file sizes but no space information.
    }
  }
  for (const category of Object.values(categories))
    category.overBudget = category.bytes > category.budgetBytes;
  return {
    categories,
    backupForecast,
    totalBytes: Object.values(categories).reduce((sum, value) => sum + value.bytes, 0),
    incomplete,
    skipped,
    inspectedAt: new Date().toISOString()
  };
}
