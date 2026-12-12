import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BinaryReader, BinaryWriter } from '@bufbuild/protobuf/wire';

export const storageMagic = Buffer.from('CBSTORE1');
export const journalMagic = Buffer.from('CBJRNL01');
const recoveryMagic = Buffer.from('CBKEY001');
export const isProtected = (bytes) => Buffer.from(bytes).subarray(0, 8).equals(storageMagic);
export const isProtectedJournal = (bytes) => Buffer.from(bytes).subarray(0, 8).equals(journalMagic);
export const maxProtectedBytes = 64 * 1024 * 1024;
const invalid = () =>
  Error(
    'Protected storage authentication failed. Delivery is disabled; preserve the data and recover its original key.'
  );
const validPurpose = (purpose) =>
  typeof purpose === 'string' && purpose.length > 0 && Buffer.byteLength(purpose) <= 512;

// Encrypt plaintext first. Protobuf contains only authenticated metadata and
// binary ciphertext, never a base64 or plaintext copy of the value.
export class StorageCipher {
  #key;
  constructor(key) {
    if (!(key instanceof Uint8Array) || key.length !== 32)
      throw Error('A 256-bit storage key is required.');
    this.#key = Buffer.from(key);
    this.keyId = crypto.createHash('sha256').update(key).digest().subarray(0, 16);
  }
  seal(plaintext, purpose) {
    if (
      !validPurpose(purpose) ||
      !(plaintext instanceof Uint8Array) ||
      plaintext.length > maxProtectedBytes
    )
      throw Error('Invalid protected storage value.');
    const nonce = crypto.randomBytes(12),
      cipher = crypto.createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(
      Buffer.from('codex-bridge.storage.v1\0' + this.keyId.toString('hex') + '\0' + purpose)
    );
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]),
      tag = cipher.getAuthTag(),
      writer = new BinaryWriter();
    writer
      .uint32(8)
      .uint32(1)
      .uint32(18)
      .bytes(this.keyId)
      .uint32(26)
      .string(purpose)
      .uint32(34)
      .bytes(nonce)
      .uint32(42)
      .bytes(ciphertext)
      .uint32(50)
      .bytes(tag);
    return Buffer.concat([storageMagic, writer.finish()]);
  }
  open(record, purpose) {
    try {
      const bytes = Buffer.from(record);
      if (!validPurpose(purpose) || !isProtected(bytes) || bytes.length > maxProtectedBytes + 1024)
        throw invalid();
      const reader = new BinaryReader(bytes.subarray(8)),
        fields = new Map();
      while (reader.pos < reader.len) {
        const [field, type] = reader.tag();
        if (fields.has(field) || field < 1 || field > 6 || type !== (field === 1 ? 0 : 2))
          throw invalid();
        fields.set(
          field,
          field === 1
            ? reader.uint32()
            : field === 3
              ? reader.string()
              : Buffer.from(reader.bytes())
        );
      }
      if (
        fields.size !== 6 ||
        fields.get(1) !== 1 ||
        !fields.get(2).equals(this.keyId) ||
        fields.get(3) !== purpose ||
        fields.get(4).length !== 12 ||
        fields.get(6).length !== 16
      )
        throw invalid();
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.#key, fields.get(4));
      decipher.setAAD(
        Buffer.from('codex-bridge.storage.v1\0' + this.keyId.toString('hex') + '\0' + purpose)
      );
      decipher.setAuthTag(fields.get(6));
      return Buffer.concat([decipher.update(fields.get(5)), decipher.final()]);
    } catch {
      throw invalid();
    }
  }
  wrapKey(protect = windowsProtect) {
    return protect(this.#key);
  }
  recovery(passphrase) {
    checkPassphrase(passphrase);
    const salt = crypto.randomBytes(16),
      derived = crypto.scryptSync(passphrase, salt, 32, {
        N: 131072,
        r: 8,
        p: 1,
        maxmem: 256 * 1024 * 1024
      });
    try {
      const encrypted = new StorageCipher(derived).seal(
          this.#key,
          'key-recovery:' + this.keyId.toString('hex')
        ),
        writer = new BinaryWriter();
      writer
        .uint32(8)
        .uint32(1)
        .uint32(18)
        .bytes(this.keyId)
        .uint32(26)
        .bytes(salt)
        .uint32(34)
        .bytes(encrypted);
      return Buffer.concat([recoveryMagic, writer.finish()]);
    } finally {
      derived.fill(0);
    }
  }
}
function checkPassphrase(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) < 16 || Buffer.byteLength(value) > 1024)
    throw Error('Use a recovery passphrase of 16–1024 UTF-8 bytes.');
}
export function recoverStorageCipher(bytes, passphrase) {
  checkPassphrase(passphrase);
  try {
    bytes = Buffer.from(bytes);
    if (bytes.length > 4096 || !bytes.subarray(0, 8).equals(recoveryMagic)) throw invalid();
    const reader = new BinaryReader(bytes.subarray(8)),
      fields = new Map();
    while (reader.pos < reader.len) {
      const [field, type] = reader.tag();
      if (fields.has(field) || field < 1 || field > 4 || type !== (field === 1 ? 0 : 2))
        throw invalid();
      fields.set(field, field === 1 ? reader.uint32() : Buffer.from(reader.bytes()));
    }
    if (
      fields.size !== 4 ||
      fields.get(1) !== 1 ||
      fields.get(2).length !== 16 ||
      fields.get(3).length !== 16
    )
      throw invalid();
    const derived = crypto.scryptSync(passphrase, fields.get(3), 32, {
      N: 131072,
      r: 8,
      p: 1,
      maxmem: 256 * 1024 * 1024
    });
    try {
      const key = new StorageCipher(derived).open(
        fields.get(4),
        'key-recovery:' + fields.get(2).toString('hex')
      );
      try {
        const cipher = new StorageCipher(key);
        if (!cipher.keyId.equals(fields.get(2))) throw invalid();
        return cipher;
      } finally {
        key.fill(0);
      }
    } finally {
      derived.fill(0);
    }
  } catch {
    throw Error('Recovery key authentication failed. No storage key was changed.');
  }
}
function composerArtifact(runtime) {
  try {
    return fs.lstatSync(path.join(runtime, 'composer-intents.cbe'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export function installRecoveredKey(runtime, cipher, { protect = windowsProtect } = {}) {
  let authenticated = false;
  const composer = composerArtifact(runtime);
  if (composer) {
    // Key recovery proves cryptographic authority, not application-schema support.
    // Validate before even invoking the key protector; startup owns pure parsing.
    if (!composer.isFile() || composer.isSymbolicLink() || composer.size > 8 * 1024 * 1024 + 65536)
      throw invalid();
    readProtectedFile(path.join(runtime, 'composer-intents.cbe'), cipher);
    authenticated = true;
  }
  const keyFile = path.join(runtime, 'storage-key.dpapi');
  if (fs.existsSync(keyFile)) {
    const stat = fs.lstatSync(keyFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
      throw Error('Invalid protected storage key file.');
    let original;
    try {
      original = protect(fs.readFileSync(keyFile), { decrypt: true });
    } catch {
      // Another Windows profile cannot unwrap this file. Authenticate the
      // recovered key against the existing protected data before replacing it.
    }
    if (original) {
      try {
        if (!new StorageCipher(original).keyId.equals(cipher.keyId))
          throw Error('Recovery key does not match this installation.');
        authenticated = true;
      } finally {
        original.fill(0);
      }
    }
  }
  const policyFile = path.join(runtime, 'storage-policy.json');
  if (
    fs.existsSync(policyFile) &&
    JSON.parse(fs.readFileSync(policyFile, 'utf8')).keyId !== cipher.keyId.toString('hex')
  )
    throw Error('Recovery key does not match this installation.');
  if (fs.existsSync(policyFile)) authenticated = true;
  const schedule = path.join(runtime, 'schedules.json');
  if (fs.existsSync(schedule) && isProtected(fs.readFileSync(schedule)))
    readProtectedFile(schedule, cipher);
  const receipts = path.join(runtime, 'receipts.jsonl');
  if (fs.existsSync(receipts)) {
    const bytes = fs.readFileSync(receipts);
    if (isProtectedJournal(bytes) && bytes.length > 8) {
      if (bytes.length < 12) throw invalid();
      const size = bytes.readUInt32BE(8);
      if (size < 8 || 12 + size > bytes.length) throw invalid();
      cipher.open(bytes.subarray(12, 12 + size), 'receipts:0:' + '0'.repeat(64));
      authenticated = true;
    } else if (isProtected(bytes)) {
      readProtectedFile(receipts, cipher);
      authenticated = true;
    }
  }
  const uploads = path.join(runtime, 'uploads');
  if (fs.existsSync(uploads))
    for (const name of fs.readdirSync(uploads)) {
      const file = path.join(uploads, name);
      if (fs.lstatSync(file).isFile() && isProtected(fs.readFileSync(file))) {
        readProtectedFile(file, cipher);
        authenticated = true;
      }
    }
  for (const entry of fs.readdirSync(runtime, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink() || entry.name === 'storage-key.dpapi') continue;
    const candidate = path.join(runtime, entry.name),
      fd = fs.openSync(candidate, 'r'),
      header = Buffer.alloc(8);
    try {
      fs.readSync(fd, header, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (isProtected(header)) {
      if (fs.statSync(candidate).size > maxProtectedBytes + 1024) throw invalid();
      readProtectedFile(candidate, cipher);
      authenticated = true;
    } else if (header.equals(Buffer.from('CBLOG001'))) {
      // No logging-module import here: protected logging itself depends on
      // this module. Verify every framed record before changing key authority.
      const handle = fs.openSync(candidate, 'r');
      try {
        let position = 8;
        const size = fs.fstatSync(handle).size;
        const exact = (length) => {
          const bytes = Buffer.alloc(length);
          let received = 0;
          while (received < length) {
            const count = fs.readSync(
              handle,
              bytes,
              received,
              length - received,
              position + received
            );
            if (!count) throw invalid();
            received += count;
          }
          position += length;
          return bytes;
        };
        while (position < size) {
          const length = exact(4).readUInt32BE();
          if (length < 8 || length > maxProtectedBytes + 1024 || position + length > size)
            throw invalid();
          cipher.open(exact(length), 'log:' + entry.name);
          authenticated = true;
        }
      } finally {
        fs.closeSync(handle);
      }
    }
  }
  for (const file of protectedDraftFiles(runtime)) {
    readProtectedFile(file, cipher);
    authenticated = true;
  }
  if (!authenticated)
    throw Error(
      'Recovery key cannot be authenticated against this installation. No storage key was changed.'
    );
  const file = path.join(runtime, 'storage-key.dpapi'),
    temporary = file + '.' + crypto.randomUUID() + '.tmp',
    wrapped = cipher.wrapKey(protect),
    fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, wrapped);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
}

export function windowsProtect(bytes, { decrypt = false } = {}) {
  if (process.platform !== 'win32')
    throw Error(
      'Protected production storage requires Windows DPAPI. No plaintext key fallback is available.'
    );
  const executable = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe'
  );
  const script = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$s=[IO.MemoryStream]::new();[Console]::OpenStandardInput().CopyTo($s);$v=[Security.Cryptography.ProtectedData]::${decrypt ? 'Unprotect' : 'Protect'}($s.ToArray(),[Text.Encoding]::UTF8.GetBytes('CodexBridge.StorageKey.v1'),[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::OpenStandardOutput().Write($v,0,$v.Length)`;
  try {
    return execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: bytes,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 45000,
      maxBuffer: 16384
    });
  } catch {
    throw Error(
      'Windows could not unlock the storage key for this user. No new key was substituted.'
    );
  }
}

export function loadStorageCipher(runtime, { create = false, protect = windowsProtect } = {}) {
  const file = path.join(runtime, 'storage-key.dpapi');
  if (!fs.existsSync(file)) {
    if (!create) throw Error('The original protected storage key is missing.');
    // Presence is authoritative even when corruption hides the encryption magic.
    // lstat also catches dangling links; never replace the original key blindly.
    if (composerArtifact(runtime))
      throw Error('Encrypted data exists but its original storage key is missing.');
    const candidates = ['schedules.json', 'receipts.jsonl', 'schedules.json.unsigned-backup'];
    if (protectedDraftFiles(runtime).length)
      throw Error('Encrypted data exists but its original storage key is missing.');
    for (const entry of fs.readdirSync(runtime, { withFileTypes: true }))
      if (entry.isFile() && !entry.isSymbolicLink()) candidates.push(entry.name);
    if (fs.existsSync(path.join(runtime, 'storage-policy.json')))
      throw Error('The original protected storage key is missing.');
    if (fs.existsSync(path.join(runtime, 'uploads')))
      for (const name of fs.readdirSync(path.join(runtime, 'uploads')))
        candidates.push('uploads/' + name);
    for (const name of candidates) {
      const candidate = path.join(runtime, name);
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      const fd = fs.openSync(candidate, 'r'),
        header = Buffer.alloc(8);
      try {
        fs.readSync(fd, header, 0, 8, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (
        isProtected(header) ||
        isProtectedJournal(header) ||
        header.equals(Buffer.from('CBLOG001'))
      )
        throw Error('Encrypted data exists but its original storage key is missing.');
    }
    const key = crypto.randomBytes(32),
      wrapped = protect(key),
      temporary = file + '.' + crypto.randomUUID() + '.tmp';
    key.fill(0);
    const handle = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(handle, wrapped);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    try {
      fs.linkSync(temporary, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      fs.unlinkSync(temporary);
    }
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
    throw Error('Invalid protected storage key file.');
  const key = protect(fs.readFileSync(file), { decrypt: true });
  try {
    return new StorageCipher(key);
  } finally {
    key.fill(0);
  }
}

// Drafts are a new protected format, with no plaintext migration path.
export function protectedDraftFiles(runtime) {
  const directory = path.join(runtime, 'drafts');
  let stat;
  try {
    stat = fs.lstatSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Invalid draft storage directory.');
  return fs
    .readdirSync(directory)
    .sort()
    .map((name) => {
      if (!/^[a-f0-9]{64}\.cbe$/.test(name)) throw Error('Unrecognized draft storage entry.');
      const file = path.join(directory, name),
        stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxProtectedBytes + 1024)
        throw Error('Invalid draft storage entry.');
      const fd = fs.openSync(file, 'r'),
        header = Buffer.alloc(8);
      try {
        fs.readSync(fd, header, 0, 8, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (!isProtected(header)) throw Error('Plaintext draft storage downgrade refused.');
      return file;
    });
}
export function protectedPurpose(file) {
  const name = path.basename(file);
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name)
    ? 'upload:' + name
    : 'file:' + name;
}
export function readProtectedFile(file, cipher, { legacy = false } = {}) {
  const bytes = fs.readFileSync(file);
  if (isProtected(bytes)) {
    if (!cipher) throw Error('This file requires server-side protected storage access.');
    return cipher.open(bytes, protectedPurpose(file));
  }
  if (cipher && !legacy) throw Error('Plaintext storage downgrade refused.');
  return bytes;
}
export function writeProtectedFile(file, bytes, cipher, { exclusive = false } = {}) {
  const output = cipher
      ? cipher.seal(Buffer.from(bytes), protectedPurpose(file))
      : Buffer.from(bytes),
    temporary = file + '.' + crypto.randomUUID() + '.tmp';
  const handle = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(handle, output);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  try {
    if (exclusive) {
      fs.linkSync(temporary, file);
      fs.unlinkSync(temporary);
    } else fs.renameSync(temporary, file);
  } catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
  return output;
}
