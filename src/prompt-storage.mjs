import fs from 'node:fs';
import path from 'node:path';
import {
  loadStorageCipher,
  isProtected,
  isProtectedJournal,
  readProtectedFile,
  writeProtectedFile,
  protectedDraftFiles
} from './protected-storage.mjs';
import { readReceiptFile, writeReceiptSnapshot } from './receipt-store.mjs';
import { ScheduleStore } from './schedule-integrity.mjs';
import { protectStateBackups } from './backup-protection.mjs';
import { logMagic } from './protected-logging.mjs';
import { protectDiagnostics } from './diagnostic-storage.mjs';
import { readComposerIntents } from './composer-intents.mjs';

// Run before accepting connections or starting delivery. Each replacement is
// independently authenticated and atomic, so interrupted migration is resumable.
export async function openPromptStorage(
  runtime,
  { cipher = loadStorageCipher(runtime, { create: true }) } = {}
) {
  // Delivery intent is already a protected format. Never migrate, omit or
  // overwrite unsupported intent knowledge while establishing storage policy.
  readComposerIntents(path.join(runtime, 'composer-intents.cbe'), { cipher });
  // Authenticate every draft before migration can establish a policy marker.
  for (const file of protectedDraftFiles(runtime)) readProtectedFile(file, cipher);
  const uploadLedger = path.join(runtime, 'upload-lifecycle.cbe');
  if (fs.existsSync(uploadLedger)) readProtectedFile(uploadLedger, cipher);
  for (const name of fs.readdirSync(runtime))
    if (/^upload-guard-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.cbe$/.test(name)) {
      const file = path.join(runtime, name),
        stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
        throw Error('Invalid upload retention guard.');
      readProtectedFile(file, cipher);
    }
  const legacy = !fs.existsSync(path.join(runtime, 'storage-policy.json'));
  const file = path.join(runtime, 'schedules.json'),
    key = path.join(runtime, 'schedule-signing-key.pem');
  if (fs.existsSync(file)) {
    const store = new ScheduleStore(file, key, { cipher, legacy });
    store.read();
    const bytes = readProtectedFile(file, cipher, { legacy });
    if (!isProtected(fs.readFileSync(file))) writeProtectedFile(file, bytes, cipher);
    if (fs.existsSync(key)) {
      const bytes = readProtectedFile(key, cipher, { legacy });
      if (!isProtected(fs.readFileSync(key))) writeProtectedFile(key, bytes, cipher);
    }
    new ScheduleStore(file, key, { cipher }).read();
  }
  const original = path.join(runtime, 'schedules.json.unsigned-backup');
  if (fs.existsSync(original)) {
    const bytes = readProtectedFile(original, cipher, { legacy });
    JSON.parse(bytes);
    if (!isProtected(fs.readFileSync(original))) writeProtectedFile(original, bytes, cipher);
  }
  const receipts = path.join(runtime, 'receipts.jsonl');
  if (fs.existsSync(receipts)) {
    const fd = fs.openSync(receipts, 'r'),
      head = Buffer.alloc(8);
    try {
      fs.readSync(fd, head, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (!isProtectedJournal(head)) {
      if (!legacy && !isProtected(head)) throw Error('Plaintext receipt downgrade refused.');
      const old = readReceiptFile(receipts, { cipher: isProtected(head) ? cipher : undefined });
      await writeReceiptSnapshot(receipts, old.entries.values(), { cipher });
    }
    readReceiptFile(receipts, { cipher });
  }
  const uploads = path.join(runtime, 'uploads');
  if (fs.existsSync(uploads))
    for (const name of fs.readdirSync(uploads)) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name))
        throw Error('Unrecognized upload storage entry.');
      const image = path.join(uploads, name),
        stat = fs.lstatSync(image);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024 + 1024)
        throw Error('Invalid upload storage entry.');
      const bytes = readProtectedFile(image, cipher, { legacy });
      if (!isProtected(fs.readFileSync(image))) writeProtectedFile(image, bytes, cipher);
    }
  for (const name of [
    'native-owners.json',
    'scheduled-editor-starts.json',
    'phone-read-events.jsonl'
  ]) {
    const item = path.join(runtime, name);
    if (fs.existsSync(item)) {
      if (
        name === 'phone-read-events.jsonl' &&
        fs.readFileSync(item).subarray(0, 8).equals(logMagic)
      )
        continue;
      const bytes = readProtectedFile(item, cipher, { legacy });
      if (!isProtected(fs.readFileSync(item))) writeProtectedFile(item, bytes, cipher);
    }
  }
  if (fs.existsSync(path.join(runtime, 'backups'))) await protectStateBackups(runtime, cipher);
  protectDiagnostics(runtime, cipher);
  const policy = {
    version: 1,
    algorithm: 'AES-256-GCM',
    record: 'codex.bridge.storage.EncryptedRecord',
    keyId: cipher.keyId.toString('hex')
  };
  const marker = path.join(runtime, 'storage-policy.json');
  if (fs.existsSync(marker)) {
    const previous = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (previous.keyId !== policy.keyId) throw Error('Protected storage key identity changed.');
  } else {
    const fd = fs.openSync(marker, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(policy));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  return cipher;
}
