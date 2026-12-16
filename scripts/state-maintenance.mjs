import fs from 'node:fs/promises';
import { appendAudit, parseUnverifiedArchive } from '../src/audit-archive.mjs';
import path from 'node:path';
import { verifyStateBackup, restoreStateBackup } from '../src/state-backup.mjs';
import { recoverStorageCipher, installRecoveredKey } from '../src/protected-storage.mjs';
import { readPassphrase } from './protected-storage.mjs';
import { localDeviceRequest } from './device-control.mjs';

const [action, ...args] = process.argv.slice(2),
  options = {};
const rotation = action === 'rotate-backup' || action === 'verify-rotation';
try {
  for (let i = 0; i < args.length; i += 2) {
    if (
      ![
        '--runtime',
        ...(rotation ? ['--manifest-sha256'] : []),
        '--backup',
        '--trusted-key',
        '--destination',
        '--recovery-key',
        '--schedule-head',
        '--device-head',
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
  const readCheckpoint = async (file) => {
    if (!file) return undefined;
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
      throw Error('Cannot read the supplied checkpoint as JSON.');
    }
  };

  if (rotation) {
    const required = ['--backup', '--trusted-key', '--destination', '--manifest-sha256'];
    if (required.some((name) => !options[name]) || Object.keys(options).length !== required.length)
      throw Error(
        'Use ' + action + ' with --backup, --trusted-key, --manifest-sha256 and --destination.'
      );
    const { rotateBackup, verifyRotation } = await import('../src/rotate-backup.mjs');
    const operation = action === 'rotate-backup' ? rotateBackup : verifyRotation;
    const result = await operation(
      options['--backup'],
      options['--destination'],
      await fs.readFile(options['--trusted-key']),
      { manifestHash: options['--manifest-sha256'] }
    );
    console.log(JSON.stringify(result));
  } else if (action === 'archive') {
    const kind = options['--schedule-checkpoint'] ? 'schedule' : 'device';
    const input = '--' + kind + '-checkpoint',
      head = '--' + kind + '-head';
    if (
      !options[input] ||
      !options['--destination'] ||
      !options['--trusted-key'] ||
      Object.keys(options).some(
        (name) => ![input, head, '--destination', '--trusted-key'].includes(name)
      )
    )
      throw Error(
        'Supply one audit export, its trusted key, an archive destination and the previous head for appends.'
      );
    const result = await appendAudit(
      options['--destination'],
      kind,
      await readCheckpoint(options[input]),
      await fs.readFile(options['--trusted-key']),
      options[head]
    );
    console.log(JSON.stringify(result));
  } else if (['backup', 'compact'].includes(action)) {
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

    const checkpoint = async (kind) => {
      const file = options['--' + kind + '-checkpoint'];
      const tip = options['--' + kind + '-head'];
      if (!tip) return readCheckpoint(file);
      if (!file) throw Error('A retained head requires its archive directory.');
      if (action === 'restore') {
        const destination = path.resolve(options['--destination']);
        const target = path.join(
          await fs.realpath(path.dirname(destination)),
          path.basename(destination)
        );
        const relative = path.relative(await fs.realpath(file), target);
        if (
          !path.isAbsolute(relative) &&
          relative !== '..' &&
          !relative.startsWith('..' + path.sep)
        )
          throw Error('Restore outside the retained archive.');
      }
      // Like the JSON path, defer signature checks to verifyStateBackup.
      // Only the authenticated candidate knows which key signed this tip.
      return (await parseUnverifiedArchive(file, kind, tip)).audit;
    };
    const scheduleCheckpoint = await checkpoint('schedule');
    const deviceCheckpoint = await checkpoint('device');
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
      'Usage: state-maintenance.mjs archive --trusted-key <public-key.pem> --destination <archive> (--schedule-checkpoint <file> [--schedule-head <hash>] or --device-checkpoint <file> [--device-head <hash>]), backup|compact --runtime <directory>, or verify|restore --backup <directory> --trusted-key <public-key.pem> [--destination <new-runtime-directory>] [--checkpoint-backup <directory>] [--schedule-checkpoint <file-or-directory> [--schedule-head <hash>]] [--device-checkpoint <file-or-directory> [--device-head <hash>]].'
    );
} catch (error) {
  console.error(
    error instanceof SyntaxError ? 'Cannot parse maintenance input or saved state.' : error.message
  );
  process.exitCode = 1;
}
