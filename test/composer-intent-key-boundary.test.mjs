import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  StorageCipher,
  loadStorageCipher,
  installRecoveredKey,
  writeProtectedFile
} from '../src/protected-storage.mjs';

async function fixture(t) {
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'composer-key-boundary-'));
  t.after(async () => {
    const actual = await fs.realpath(runtime);
    assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('composer-key-boundary-'));
    await fs.rm(actual, { recursive: true, force: true });
  });
  return { runtime, file: path.join(runtime, 'composer-intents.cbe') };
}

for (const [label, bytes] of [
  ['zero bytes', Buffer.alloc(0)],
  ['plaintext', Buffer.from('{"format":1,"records":[]}')],
  ['damaged magic', Buffer.from('XBSTORE1synthetic')]
]) {
  test(`missing original key refuses ${label} composer artifact before protecting a replacement`, async (t) => {
    const f = await fixture(t);
    await fs.writeFile(f.file, bytes);
    let protectedCalls = 0;
    assert.throws(() =>
      loadStorageCipher(f.runtime, {
        create: true,
        protect: (value) => {
          protectedCalls++;
          return Buffer.from(value);
        }
      })
    );
    assert.equal(protectedCalls, 0);
    assert.deepEqual(await fs.readFile(f.file), bytes);
    assert.deepEqual(await fs.readdir(f.runtime), ['composer-intents.cbe']);
  });
}

for (const kind of ['directory', 'link']) {
  test(`missing original key refuses composer ${kind} without creating key or policy`, async (t) => {
    const f = await fixture(t);
    if (kind === 'directory') await fs.mkdir(f.file);
    else {
      const target = path.join(f.runtime, 'synthetic-target');
      await fs.mkdir(target);
      await fs.symlink(target, f.file, process.platform === 'win32' ? 'junction' : 'dir');
    }
    const before = (await fs.readdir(f.runtime)).sort();
    let protectedCalls = 0;
    assert.throws(() =>
      loadStorageCipher(f.runtime, {
        create: true,
        protect: (value) => {
          protectedCalls++;
          return Buffer.from(value);
        }
      })
    );
    assert.equal(protectedCalls, 0);
    assert.deepEqual((await fs.readdir(f.runtime)).sort(), before);
    assert.equal((await fs.lstat(f.file)).isSymbolicLink(), kind === 'link');
  });
}

test('key recovery cannot ignore malformed composer state even if other data authenticates', async (t) => {
  const f = await fixture(t),
    cipher = new StorageCipher(Buffer.alloc(32, 24));
  const policy = Buffer.from(JSON.stringify({ keyId: cipher.keyId.toString('hex') }));
  await fs.writeFile(path.join(f.runtime, 'storage-policy.json'), policy);
  const malformed = Buffer.from('{"format":1,"records":[]}');
  await fs.writeFile(f.file, malformed);
  const originalKey = Buffer.from('synthetic-existing-wrapped-key');
  await fs.writeFile(path.join(f.runtime, 'storage-key.dpapi'), originalKey);
  let protectedCalls = 0;
  assert.throws(() =>
    installRecoveredKey(f.runtime, cipher, {
      protect: (value) => {
        protectedCalls++;
        return Buffer.from(value);
      }
    })
  );
  assert.equal(protectedCalls, 0);
  assert.deepEqual(await fs.readFile(f.file), malformed);
  assert.deepEqual(await fs.readFile(path.join(f.runtime, 'storage-key.dpapi')), originalKey);
  assert.deepEqual(await fs.readFile(path.join(f.runtime, 'storage-policy.json')), policy);
});

test('recovered key authenticates protected composer envelope before replacing wrapped key', async (t) => {
  const f = await fixture(t),
    cipher = new StorageCipher(Buffer.alloc(32, 24));
  writeProtectedFile(f.file, Buffer.from(JSON.stringify({ format: 1, records: [] })), cipher);
  const before = await fs.readFile(f.file);
  let protectedCalls = 0;
  installRecoveredKey(f.runtime, cipher, {
    protect: (value) => {
      protectedCalls++;
      return Buffer.from(value);
    }
  });
  assert.equal(protectedCalls, 1);
  assert.deepEqual(
    loadStorageCipher(f.runtime, { protect: (value) => Buffer.from(value) }).keyId,
    cipher.keyId
  );
  assert.deepEqual(await fs.readFile(f.file), before);
});

for (const kind of ['wrong-key', 'tampered']) {
  test(`recovery refuses ${kind} composer envelope before any key protector call`, async (t) => {
    const f = await fixture(t),
      original = new StorageCipher(Buffer.alloc(32, 24));
    writeProtectedFile(f.file, Buffer.from(JSON.stringify({ format: 1, records: [] })), original);
    if (kind === 'tampered') {
      const damaged = await fs.readFile(f.file);
      damaged[damaged.length - 1] ^= 1;
      await fs.writeFile(f.file, damaged);
    }
    const before = await fs.readFile(f.file);
    let protectedCalls = 0;
    assert.throws(() =>
      installRecoveredKey(
        f.runtime,
        kind === 'wrong-key' ? new StorageCipher(Buffer.alloc(32, 25)) : original,
        {
          protect: (value) => {
            protectedCalls++;
            return Buffer.from(value);
          }
        }
      )
    );
    assert.equal(protectedCalls, 0);
    assert.deepEqual(await fs.readFile(f.file), before);
    assert.deepEqual(await fs.readdir(f.runtime), ['composer-intents.cbe']);
  });
}
