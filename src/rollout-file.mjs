import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const unavailable = () => Error('Saved transcript changed or is unavailable.');
const identity = (stat) => [stat.dev, stat.ino, stat.birthtimeMs].join(':');

// A file can be truncated and grow past the last offset between notifications.
// Keep a small digest at the append boundary, never the underlying prompt bytes.
async function boundary(handle, end) {
  const size = Math.min(end, 512);
  const buffer = Buffer.alloc(size);
  if (size && (await handle.read(buffer, 0, size, end - size)).bytesRead !== size)
    throw unavailable();
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function sameLocation(absolute) {
  const resolved = await fs.realpath(absolute);
  if (path.relative(absolute, resolved) === '') return true;
  if (process.platform !== 'win32') return false;

  // Windows can supply an 8.3 alias for a long directory name. Check the
  // differing entries themselves: a junction can have the same final file.
  let given = absolute;
  let canonical = resolved;
  while (path.relative(given, canonical) !== '') {
    if (path.dirname(given) === given || path.dirname(canonical) === canonical) return false;
    if (path.basename(given).toLowerCase() !== path.basename(canonical).toLowerCase()) {
      const [a, b] = await Promise.all([
        fs.lstat(given, { bigint: true }),
        fs.lstat(canonical, { bigint: true })
      ]);
      if (a.isSymbolicLink() || b.isSymbolicLink() || !a.ino || a.ino !== b.ino || a.dev !== b.dev)
        return false;
    }
    given = path.dirname(given);
    canonical = path.dirname(canonical);
  }
  return true;
}

export async function openRollout(file, previous) {
  const absolute = path.resolve(file);
  const entry = await fs.lstat(absolute);
  if (!entry.isFile() || entry.isSymbolicLink() || !(await sameLocation(absolute)))
    throw unavailable();
  const handle = await fs.open(absolute, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || identity(stat) !== identity(entry)) throw unavailable();
    const id = identity(stat);
    const stamp = [stat.mtimeMs, stat.ctimeMs].join(':');
    let reset =
      !previous ||
      previous.file !== absolute ||
      previous.id !== id ||
      stat.size < previous.size ||
      (stat.size === previous.size && stamp !== previous.stamp);
    if (
      !reset &&
      stat.size > previous.size &&
      previous.digest !== (await boundary(handle, previous.size))
    )
      reset = true;
    const digest =
      !reset && stat.size === previous.size ? previous.digest : await boundary(handle, stat.size);
    return {
      handle,
      stat,
      reset,
      checkpoint: { file: absolute, id, size: stat.size, stamp, digest }
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
