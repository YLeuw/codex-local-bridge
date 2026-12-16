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

export async function openRollout(file, previous) {
  const absolute = path.resolve(file);
  const entry = await fs.lstat(absolute);
  if (
    !entry.isFile() ||
    entry.isSymbolicLink() ||
    path.relative(absolute, await fs.realpath(absolute)) !== ''
  )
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
