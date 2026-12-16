import fs from 'node:fs/promises';
import path from 'node:path';
import { verifyScheduleAudit } from './schedule-integrity.mjs';
import { verifyDeviceAudit } from './device-attribution.mjs';

const fileName = (index) => String(index + 1).padStart(8, '0') + '.json';
const field = (kind) => (kind === 'schedule' ? 'events' : 'entries');
function verify(kind, audit, key) {
  if (kind === 'schedule') return verifyScheduleAudit(audit, key);
  if (kind === 'device') return verifyDeviceAudit(audit, key);
  throw Error('Unknown archive type.');
}

// Keep the tip outside the archive. Valid signatures on an older prefix
// cannot establish whether a newer revocation or schedule edit existed.
export async function readArchive(dir, kind, key, tip) {
  return (await inspectArchive(dir, kind, key, tip)).audit;
}

async function inspectArchive(dir, kind, key, tip) {
  const parsed = await parseUnverifiedArchive(dir, kind, tip);
  verify(kind, parsed.audit, key);
  return parsed;
}

// Equivalent to parsing a full JSON checkpoint. The retained tip checks
// segment assembly only. Backup verification authenticates every signature
// against the signer at this prefix of the verified candidate history.
export async function parseUnverifiedArchive(dir, kind, tip) {
  if (
    !['schedule', 'device'].includes(kind) ||
    typeof tip !== 'string' ||
    !/^[a-f0-9]{64}$/.test(tip) ||
    !(await fs.lstat(dir)).isDirectory()
  )
    throw Error('Supply the independently retained archive head and directory.');
  const names = (await fs.readdir(dir)).sort();
  const records = [];
  let header;
  let latestKey;
  for (const [index, name] of names.entries()) {
    const file = path.join(dir, name);
    if (name !== fileName(index) || !(await fs.lstat(file)).isFile())
      throw Error('Missing or unexpected archive segment.');
    let segment;
    try {
      segment = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
      throw Error('Cannot read archive segment ' + fileName(index) + '.');
    }
    if (!index) header = segment.header;
    if (
      segment?.version !== 1 ||
      segment.kind !== kind ||
      segment.index !== index ||
      (index && Object.hasOwn(segment, 'header')) ||
      !Array.isArray(segment.records) ||
      !segment.records.length
    )
      throw Error('Invalid or reordered archive segment.');
    for (const record of segment.records) {
      if (record?.handover) {
        if (index && record.handover.from !== latestKey)
          throw Error('Archive signer changed without a matching handover.');
        latestKey = record.handover.to;
      }
      records.push(record);
    }
    if (!index) {
      if (latestKey && latestKey !== header?.publicKey)
        throw Error('Archive header does not match its signer.');
      latestKey = header?.publicKey;
    }
  }
  if (!header || records.at(-1)?.hash !== tip)
    throw Error('Archive does not match the retained head.');
  const audit = {
    ...header,
    publicKey: latestKey,
    [field(kind)]: records,
    head: { sequence: records.length, hash: tip }
  };
  return { audit, count: names.length };
}

export async function appendAudit(dir, kind, audit, key, tip) {
  const { head, publicKey, installationId } = verify(kind, audit, key);
  const records = audit[field(kind)];
  let offset = 0,
    index = 0;
  if (tip !== undefined) {
    // The verified incoming history authenticates the signer at the old tip.
    // Never use a key supplied by the archive itself as a trust anchor.
    const position = records.findIndex((record) => record.hash === tip);
    if (position < 0) throw Error('Audit diverges from retained archive.');
    const next = records.slice(position + 1).find((record) => record.handover);
    const { audit: retained, count } = await inspectArchive(
      dir,
      kind,
      next?.handover.from ?? key,
      tip
    );
    offset = retained.head.sequence;
    if (records[offset - 1]?.hash !== tip) throw Error('Audit diverges from retained archive.');
    if (offset === records.length) return { head: tip, appended: 0 };
    index = count;
  } else {
    if (!records.length) throw Error('Cannot archive an empty history.');
    await fs.mkdir(dir, { mode: 0o700 });
  }
  const segment = { version: 1, kind, index, records: records.slice(offset) };
  if (!index) segment.header = { format: audit.format, publicKey, installationId };
  await fs.writeFile(path.join(dir, fileName(index)), JSON.stringify(segment), {
    flag: 'wx',
    mode: 0o600,
    flush: true
  });
  await readArchive(dir, kind, key, head.hash);
  return { head: head.hash, appended: records.length - offset };
}
