import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { verifyPayload } from './installation-payload.mjs';

const refusal = () =>
  Error('Target receipt compatibility could not be verified. Existing data was retained.');

function launchProbe({ executable, args, cwd, timeoutMs, maxOutputBytes }) {
  const env = { ...process.env };
  // Node's coverage/compile-cache settings can write files even for a reader.
  // No parent Node preload, debug, IPC or output configuration belongs here.
  for (const name of Object.keys(env)) if (/^NODE_/i.test(name)) delete env[name];
  // Node propagates coverage to spawned children unless explicitly disabled.
  env.NODE_V8_COVERAGE = '';
  env.NODE_DISABLE_COMPILE_CACHE = '1';
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        cwd,
        env,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: maxOutputBytes,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (error) reject(refusal());
        else resolve({ code: 0, stdout, stderr });
      }
    );
  });
}

// Invoke only a pinned, independently trusted payload's runtime and reader.
// This gate verifies receipt readability, not compatibility of all stored state.
export async function assertReceiptCompatibility({
  payload,
  data,
  expectedManifest,
  launch = launchProbe,
  timeoutMs = 10000,
  maxOutputBytes = 8192
}) {
  let timer;
  try {
    if (
      !path.isAbsolute(payload) ||
      !path.isAbsolute(data) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 30000 ||
      !Number.isSafeInteger(maxOutputBytes) ||
      maxOutputBytes < 1 ||
      maxOutputBytes > 65536
    )
      throw refusal();
    const manifest = await verifyPayload(payload, expectedManifest);
    for (const required of [
      'bin/node.exe',
      'src/protected-storage.mjs',
      'src/receipt-store.mjs',
      'node_modules/@bufbuild/protobuf/package.json'
    ])
      if (!manifest.files.some((entry) => entry.name === required)) throw refusal();
    let intents;
    try {
      intents = await fs.lstat(path.join(data, 'composer-intents.cbe'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (intents) {
      if (!intents.isFile() || intents.isSymbolicLink()) throw refusal();
      // These are the target reader's own local import closure, not host modules.
      for (const required of [
        'src/composer-intents.mjs',
        'src/validation.mjs',
        'src/journal.mjs',
        'src/queue-dispatch.mjs',
        'src/schedule-integrity.mjs'
      ])
        if (!manifest.files.some((entry) => entry.name === required)) throw refusal();
    }
    const result = await Promise.race([
      launch({
        executable: path.join(payload, 'bin/node.exe'),
        args: [
          fileURLToPath(new URL('../scripts/receipt-compatibility-probe.mjs', import.meta.url)),
          payload,
          data
        ],
        cwd: payload,
        timeoutMs,
        maxOutputBytes
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(refusal()), timeoutMs);
      })
    ]);
    if (
      result.code !== 0 ||
      typeof result.stdout !== 'string' ||
      Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr || '') > maxOutputBytes
    )
      throw refusal();
    const verdict = JSON.parse(result.stdout);
    if (
      !verdict ||
      Object.keys(verdict).sort().join(',') !== 'compatible,receiptState' ||
      verdict.compatible !== true ||
      !['empty', 'readable'].includes(verdict.receiptState)
    )
      throw refusal();
    return { compatible: true, receiptState: verdict.receiptState };
  } catch {
    throw refusal();
  } finally {
    clearTimeout(timer);
  }
}
