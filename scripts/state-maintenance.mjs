import fs from 'node:fs/promises';
import path from 'node:path';
import { verifyStateBackup, restoreStateBackup } from '../src/state-backup.mjs';
import { recoverStorageCipher, installRecoveredKey } from '../src/protected-storage.mjs';
import { readPassphrase } from './protected-storage.mjs';
import { localDeviceRequest } from './device-control.mjs';

const [action, ...args] = process.argv.slice(2),
  options = {};
try {
  for (let i = 0; i < args.length; i += 2) {
    if (
      ![
        '--runtime',
        '--backup',
        '--trusted-key',
        '--destination',
        '--recovery-key',
        '--schedule-checkpoint',
        '--checkpoint-backup',
        '--device-checkpoint'
      ].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--') ||
      options[args[i]]
    )
      throw Error('Invalid maintenance arguments.');
    options[args[i]] = args[i + 1];
  }
  if (['backup', 'compact'].includes(action)) {
    if (!options['--runtime'] || Object.keys(options).length !== 1)
      throw Error('Use backup or compact with --runtime <active-runtime-directory>.');
    const runtime = path.resolve(options['--runtime']);
    const { randomUUID } = await import('node:crypto'),
      result = await localDeviceRequest(runtime, `/api/maintenance/${action}`, {
        requestId: randomUUID()
      });
    console.log(JSON.stringify(result, null, 2));
  } else if (['verify', 'restore'].includes(action)) {
    if (
      !options['--backup'] ||
      !options['--trusted-key'] ||
      options['--runtime'] ||
      (action === 'verify' && options['--destination']) ||
      (action === 'restore' && !options['--destination'])
    )
      throw Error(
        'Use verify/restore with --backup <directory> --trusted-key <public-key.pem> and, for restore, --destination <new-runtime-directory>.'
      );
    const key = await fs.readFile(options['--trusted-key']);
    const readCheckpoint = async (file) => {
      if (!file) return undefined;
      try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
      } catch {
        throw Error('Cannot read the supplied checkpoint as JSON.');
      }
    };
    const scheduleCheckpoint = await readCheckpoint(options['--schedule-checkpoint']);
    const deviceCheckpoint = await readCheckpoint(options['--device-checkpoint']);
    const checkpointBackup = options['--checkpoint-backup'];
    const cipher = options['--recovery-key']
      ? recoverStorageCipher(await fs.readFile(options['--recovery-key']), await readPassphrase())
      : undefined;
    if (action === 'verify') {
      const manifest = await verifyStateBackup(options['--backup'], key, {
        cipher,
        scheduleCheckpoint,
        deviceCheckpoint,
        checkpointBackup
      });
      console.log(
        JSON.stringify({
          verified: true,
          backupId: manifest.backupId,
          fileCount: manifest.files.length
        })
      );
    } else {
      const result = await restoreStateBackup(options['--backup'], options['--destination'], key, {
        cipher,
        scheduleCheckpoint,
        deviceCheckpoint,
        checkpointBackup
      });
      if (cipher) installRecoveredKey(options['--destination'], cipher);
      console.log(JSON.stringify(result));
    }
  } else
    throw Error(
      'Usage: state-maintenance.mjs backup|compact --runtime <directory>, or verify|restore --backup <directory> --trusted-key <public-key.pem> [--destination <new-runtime-directory>] [--checkpoint-backup <directory>] [--schedule-checkpoint <audit.json>] [--device-checkpoint <audit.json>].'
    );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
