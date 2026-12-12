import { HttpError } from './journal.mjs';
import { createStateBackup } from './state-backup.mjs';

export class StateMaintenance {
  constructor({
    runtime,
    cipher,
    journal,
    scheduler,
    service,
    version,
    uploadLifecycle,
    restoreBlocked = false,
    pendingBackground = () => [],
    pendingPromptWrites = () => [],
    onIdle = () => {},
    isSuspended = () => false
  }) {
    Object.assign(this, {
      runtime,
      cipher,
      journal,
      scheduler,
      service,
      version,
      uploadLifecycle,
      restoreBlocked,
      pendingBackground,
      pendingPromptWrites,
      onIdle,
      isSuspended
    });
    this.busy = false;
    this.deferredSchedulerStart = false;
  }
  async run(requestId, kind, { automatic = false, client } = {}) {
    if (this.isSuspended()) throw new HttpError(503, 'Bridge writers are temporarily suspended.');
    if (this.restoreBlocked)
      throw new HttpError(
        503,
        'Restored state requires delivery reconciliation before maintenance or agent actions.'
      );
    if (this.busy) throw new HttpError(409, 'Bridge state maintenance is already running.');
    this.busy = true;
    const service = this.service(),
      wasStarted = Boolean(this.scheduler?.started);
    if (service) {
      service.maintenance = true;
      service.queues.suspended = true;
    }
    this.scheduler?.stop();
    try {
      return await this.journal.run(
        requestId,
        'maintenance:' + kind,
        {},
        async () => {
          let timeout;
          const drain = async () => {
            await this.scheduler?.whenIdle();
            while (true) {
              const requests = [...this.journal.inflight]
                  .filter(([id]) => id !== requestId)
                  .map(([, entry]) => entry.promise),
                queues = [
                  ...(service?.queueOperations.values() || []),
                  ...(this.service()?.queueOperations.values() || [])
                ],
                background = [...this.pendingBackground(), ...this.pendingPromptWrites()];
              if (!requests.length && !queues.length && !background.length) break;
              await Promise.allSettled([...requests, ...queues, ...background]);
            }
            await this.journal.writing;
          };
          try {
            await Promise.race([
              drain(),
              new Promise((_, reject) => {
                timeout = setTimeout(
                  () =>
                    reject(
                      new HttpError(
                        409,
                        'Active Bridge requests did not settle. Maintenance was not performed.'
                      )
                    ),
                  45000
                );
              })
            ]);
          } finally {
            clearTimeout(timeout);
          }
          if (kind === 'cleanup-uploads')
            return this.uploadLifecycle?.collect() || { removed: 0, bytes: 0 };
          if (kind === 'compact') return this.journal.compact();
          if (kind !== 'backup') throw new HttpError(400, 'Unknown maintenance operation.');
          this.scheduler?.storage.export();
          await this.journal.writing;
          return createStateBackup(this.runtime, {
            version: this.version,
            cipher: this.cipher,
            purpose: automatic ? 'automatic' : 'manual'
          });
        },
        client ?? { surface: automatic ? 'automatic_state_maintenance' : 'state_maintenance' }
      );
    } finally {
      this.busy = false;
      this.deferredSchedulerStart ||= wasStarted;
      if (!this.isSuspended()) {
        for (const current of new Set([service, this.service()]))
          if (current) {
            current.maintenance = false;
            current.queues.suspended = false;
            for (const id of current.waitingQueues) current.advanceQueue(id);
          }
        if (
          !this.restoreBlocked &&
          this.deferredSchedulerStart &&
          !this.scheduler?.storage?.failed
        ) {
          this.deferredSchedulerStart = false;
          this.scheduler?.start();
        }
        this.onIdle();
      }
    }
  }
  resumeAfterSuspension() {
    if (this.isSuspended() || this.busy || this.restoreBlocked) return false;
    const current = this.service();
    if (current) {
      current.maintenance = false;
      current.queues.suspended = false;
      for (const id of current.waitingQueues) current.advanceQueue(id);
    }
    if (this.deferredSchedulerStart && !this.scheduler?.storage?.failed) {
      this.deferredSchedulerStart = false;
      this.scheduler?.start();
    }
    this.onIdle();
    return true;
  }
}
