import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { assertReceiptCompatibility } from '../src/receipt-compatibility.mjs';
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'receipt-probe-lifecycle-')),
    payload = path.join(base, 'payload'),
    data = path.join(base, 'data');
  t.after(async () => {
    const real = await fs.realpath(base);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('receipt-probe-lifecycle-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  await fs.mkdir(data);
  const files = [];
  for (const name of [
    'bin/node.exe',
    'src/protected-storage.mjs',
    'src/receipt-store.mjs',
    'node_modules/@bufbuild/protobuf/package.json'
  ]) {
    const file = path.join(payload, name),
      bytes = Buffer.from('synthetic owned launcher sentinel');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
    files.push({ name, bytes: bytes.length, sha256: hash(bytes) });
  }
  const manifest = Buffer.from(
    JSON.stringify({
      format: 1,
      version: '1.0.2',
      sourceCommit: 'a'.repeat(40),
      distribution: 'source-only',
      dataSchema: 1,
      files
    })
  );
  await fs.writeFile(path.join(payload, 'payload-manifest.json'), manifest);
  return { payload, data, expectedManifest: hash(manifest) };
}
function ownedLauncher(t, { timeout = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  let closeCount = 0,
    kills = 0,
    started;
  const ready = new Promise((resolve) => (started = resolve));
  let finish;
  child.kill = () => {
    kills++;
    child.killed = true;
    child.signalCode = 'SIGTERM';
    child.emit('exit', null, 'SIGTERM');
    return true;
  };
  t.mock.method(childProcess, 'execFile', (executable, args, options, callback) => {
    assert.ok(path.isAbsolute(executable));
    assert.ok(args.every((arg) => path.isAbsolute(arg)));
    assert.equal(options.windowsHide, true);
    assert.equal(options.env.NODE_V8_COVERAGE, '');
    const timer = timeout ? setTimeout(() => child.kill(), options.timeout) : null;
    child.once('close', () => {
      if (timer) clearTimeout(timer);
      closeCount++;
      const error = child.killed
        ? Object.assign(Error('Synthetic owned probe timeout'), { killed: true, signal: 'SIGTERM' })
        : null;
      callback(error, '{"compatible":true,"receiptState":"empty"}\n', '');
    });
    finish = () => {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', child.killed ? null : 0, child.killed ? 'SIGTERM' : null);
    };
    started();
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return {
    ready,
    get kills() {
      return kills;
    },
    get closed() {
      return closeCount;
    },
    close() {
      if (!closeCount) finish?.();
    }
  };
}
const drain = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve();
};

test('default facade cannot settle timeout before its owned launcher close has drained', async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const launcher = ownedLauncher(t, { timeout: true });
  let outcome = 'pending';
  const checking = assertReceiptCompatibility({ ...f, timeoutMs: 20 }).then(
    (value) => {
      outcome = 'compatible';
      return value;
    },
    (error) => {
      outcome = 'refused';
      throw error;
    }
  );
  const refusal = assert.rejects(checking, /receipt compatibility/i);
  try {
    await launcher.ready;
    t.mock.timers.tick(20);
    await drain();
    assert.equal(launcher.kills, 1, 'Timeout addresses the exact owned launcher once');
    assert.equal(launcher.closed, 0, 'Fixture intentionally holds the owned close boundary');
    assert.equal(
      outcome,
      'pending',
      'Compatibility must not hand control back to cleanup while its owned child is still closing'
    );
  } finally {
    launcher.close();
    await refusal;
  }
  assert.equal(launcher.closed, 1);
  assert.equal(outcome, 'refused');
});

test('ordinary verified verdict is returned only after owned launcher closes', async (t) => {
  const f = await fixture(t),
    launcher = ownedLauncher(t);
  let settled = false;
  const checking = assertReceiptCompatibility(f).then((value) => {
    settled = true;
    return value;
  });
  try {
    await launcher.ready;
    await drain();
    assert.equal(settled, false);
    assert.equal(launcher.closed, 0);
    launcher.close();
    assert.deepEqual(await checking, { compatible: true, receiptState: 'empty' });
    assert.equal(launcher.closed, 1);
    assert.equal(launcher.kills, 0);
  } finally {
    launcher.close();
    await checking;
  }
});

test('error callback cannot release cleanup before the owned child closes', async (t) => {
  const f = await fixture(t),
    child = new EventEmitter();
  let callback, started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  t.mock.method(childProcess, 'execFile', (executable, args, options, done) => {
    callback = done;
    started();
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  let outcome = 'pending';
  const checking = assertReceiptCompatibility(f).then(
    (value) => {
      outcome = 'compatible';
      return value;
    },
    (error) => {
      outcome = 'refused';
      throw error;
    }
  );
  const rejected = assert.rejects(checking, /receipt compatibility/i);
  try {
    await ready;
    callback(Error('synthetic spawn error before stdio closure'), '', 'private sentinel');
    await drain();
    assert.equal(outcome, 'pending', 'An error callback does not prove child closure');
  } finally {
    child.emit('close', -1, null);
    await rejected;
  }
  assert.equal(outcome, 'refused');
});
