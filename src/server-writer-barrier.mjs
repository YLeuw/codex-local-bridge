import { WriterBarrier } from './writer-barrier.mjs';

// Reversible suspension is distinct from the terminal shutdown drain. Existing
// native connections keep receiving output while Bridge-owned writers settle.
export function createServerWriterBarrier({
  service,
  scheduler,
  automaticMaintenance,
  uploadLifecycle,
  journal,
  maintenance,
  supervisor,
  background,
  blocked,
  setBlocked,
  canResume
}) {
  return new WriterBarrier({
    suspend() {
      const snapshot = { blocked: blocked(), schedulerStarted: Boolean(scheduler?.started) };
      setBlocked(true);
      snapshot.automatic = automaticMaintenance?.pause();
      snapshot.uploads = uploadLifecycle?.pause();
      scheduler?.stop();
      const current = service();
      if (current) {
        current.maintenance = true;
        current.queues.suspended = true;
      }
      return snapshot;
    },
    async drain({ signal }) {
      signal.throwIfAborted();
      await Promise.allSettled(
        [
          automaticMaintenance?.pending,
          uploadLifecycle?.pending,
          supervisor()?.operation,
          scheduler?.whenIdle()
        ].filter(Boolean)
      );
      while (true) {
        signal.throwIfAborted();
        const writes = [
          ...[...journal.inflight.values()].map((item) => item.promise),
          ...(service()?.queueOperations.values() || []),
          ...background()
        ];
        if (!writes.length) break;
        await Promise.allSettled(writes);
      }
      signal.throwIfAborted();
      await journal.writing;
      signal.throwIfAborted();
    },
    async resume(snapshot) {
      if (!snapshot) throw Error('The original writer suspension state is unavailable.');
      if (!(await canResume())) return;
      setBlocked(snapshot.blocked);
      if (snapshot.blocked) return;
      maintenance.resumeAfterSuspension();
      if (snapshot.schedulerStarted && !maintenance.busy && !scheduler?.storage?.failed)
        scheduler?.start();
      automaticMaintenance?.resume(snapshot.automatic);
      uploadLifecycle?.resume(snapshot.uploads);
      await supervisor()?.flush();
    }
  });
}
