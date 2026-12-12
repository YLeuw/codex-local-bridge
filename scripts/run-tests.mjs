import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { constants } from 'node:os';

export function testArguments(root, platform = process.platform) {
  const files = fs
    .readdirSync(path.join(root, 'test'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => path.join('test', entry.name))
    .sort();
  if (!files.length) throw Error('No test/*.test.mjs files found.');
  // PowerShell and its child tools run in fixtures on both CI platforms.
  // Use the same resource budget; individual assertions and deadlines remain real.
  return ['--test', '--test-concurrency=2', ...files];
}

export function runTests(root) {
  const child = spawn(process.execPath, testArguments(root), {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const forward = () => child.kill(signal);
    process.on(signal, forward);
    child.once('close', () => process.removeListener(signal, forward));
  }
  child.once('error', (error) => {
    process.stderr.write(`Unable to start Node test runner (${error.code || 'unknown error'}).\n`);
    process.exitCode = 1;
  });
  child.once('close', (code, signal) => {
    process.exitCode = code ?? (signal ? 128 + (constants.signals[signal] || 1) : 1);
  });
  return child;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runTests(fileURLToPath(new URL('../', import.meta.url)));
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
