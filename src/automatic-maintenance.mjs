import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { readProtectedFile } from './protected-storage.mjs';
import { automaticBackups, pruneAutomaticBackups } from './state-backup.mjs';

// Startup and durable changes are wakeups. No repeating timer scans idle state.
export class AutomaticMaintenance {
  constructor(maintenance, { enabled = true, now = Date.now, intervalMs = 86400000 } = {}) {
    Object.assign(this, { maintenance, enabled, now, intervalMs });
    this.listener = ({ operation }) => {
      if (!operation.startsWith('maintenance:')) this.wake();
    };
    this.lastBackupAt = 0;
    this.nextAttemptAt = 0;
    this.closed = false;
    this.paused = false;
    this.pauseGeneration = 0;
    this.error = null;
  }
  start() {
    if (this.started || !this.enabled || this.maintenance.restoreBlocked) return;
    this.started = true;
    this.maintenance.journal.on('settled', this.listener);
    this.wake();
  }
  wake() {
    if (
      this.closed ||
      this.paused ||
      !this.enabled ||
      this.maintenance.restoreBlocked ||
      this.pending ||
      this.maintenance.busy ||
      this.now() < this.nextAttemptAt ||
      this.now() - this.lastBackupAt < this.intervalMs
    )
      return this.pending;
    const generation = this.pauseGeneration;
    this.pending = Promise.resolve()
      .then(async () => {
        if (this.closed || this.paused || generation !== this.pauseGeneration) return;
        const { runtime } = this.maintenance;
        let publicKey;
        try {
          publicKey = crypto
            .createPublicKey(
              readProtectedFile(
                path.join(runtime, 'schedule-signing-key.pem'),
                this.maintenance.cipher
              )
            )
            .export({ format: 'pem', type: 'spki' });
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        const existing = publicKey
          ? await automaticBackups(runtime, publicKey, { cipher: this.maintenance.cipher })
          : [];
        if (existing.length)
          this.lastBackupAt = Math.max(this.lastBackupAt, Date.parse(existing[0].createdAt));
        if (
          this.closed ||
          this.paused ||
          generation !== this.pauseGeneration ||
          this.maintenance.busy ||
          this.now() - this.lastBackupAt < this.intervalMs
        )
          return;
        const backup = await this.maintenance.run(crypto.randomUUID(), 'backup', {
          automatic: true
        });
        this.lastBackupAt = this.now();
        this.nextAttemptAt = 0;
        this.error = null;
        await pruneAutomaticBackups(runtime, backup.publicKey, 3, {
          cipher: this.maintenance.cipher
        });
      })
      .catch(() => {
        this.nextAttemptAt = this.now() + 300000;
        this.error =
          'Automatic backup could not complete. Existing state and snapshots were retained; check storage and manual maintenance.';
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }
  stop() {
    this.closed = true;
    this.pauseGeneration++;
    this.maintenance.journal.off('settled', this.listener);
  }
  pause() {
    const snapshot = {
      paused: this.paused,
      enabled: Boolean(this.started && this.enabled && !this.closed)
    };
    this.paused = true;
    this.pauseGeneration++;
    return snapshot;
  }
  resume(snapshot) {
    this.paused = snapshot.paused;
    if (snapshot.enabled && this.started && this.enabled && !this.closed && !this.paused)
      this.wake();
  }
}
