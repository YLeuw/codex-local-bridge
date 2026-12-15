import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { localDeviceRead, localDeviceRequest } from './device-control.mjs';
import {
  loadStorageCipher,
  readProtectedFile,
  writeProtectedFile
} from '../src/protected-storage.mjs';

// Local operator recovery, never a browser-controlled command or an agent
// safety-review bypass. Original request identities survive every retry.
export async function resumeMaintenanceWork({
  runtime,
  now = Date.now(),
  force = false,
  read = localDeviceRead,
  request = localDeviceRequest,
  cipher: providedCipher
}) {
  runtime = fs.realpathSync(runtime);
  const file = path.join(runtime, 'maintenance-resume-plan.cbe'),
    cipher = providedCipher || loadStorageCipher(runtime);
  const load = () => JSON.parse(readProtectedFile(file, cipher));
  const save = (plan) => writeProtectedFile(file, Buffer.from(JSON.stringify(plan)), cipher);
  let plan = load();
  if (
    plan.version !== 1 ||
    !Array.isArray(plan.targets) ||
    !Array.isArray(plan.exclude) ||
    plan.targets.length > 500 ||
    new Set(plan.targets.map((row) => row.threadId)).size !== plan.targets.length ||
    plan.targets.some((row) => plan.exclude.includes(row.threadId))
  )
    throw Error('Invalid maintenance recovery plan.');
  const deadline = Date.parse(plan.resumeDeadline);
  if (!Number.isFinite(deadline)) throw Error('The maintenance recovery deadline is invalid.');
  if (!force && now < deadline) return { due: false };
  const report = {
    due: true,
    resumed: 0,
    alreadyRunning: 0,
    needsAttention: 0,
    notPaused: 0,
    superseded: 0
  };
  for (const initial of plan.targets) {
    plan = load();
    const row = plan.targets.find((value) => value.threadId === initial.threadId);
    if (!row || plan.exclude.includes(row.threadId)) throw Error('Recovery scope changed.');
    if (['resumed', 'already_running', 'not_paused', 'superseded'].includes(row.status)) continue;
    if (row.status === 'prepared') {
      row.status = 'not_paused';
      save(plan);
      report.notPaused++;
      continue;
    }
    try {
      const current = await read(runtime, '/api/threads/' + row.threadId);
      if (
        current.reviewRequired ||
        current.turns?.[0]?.error?.codexErrorInfo === 'misalignmentPolicyViolation'
      )
        throw Error('Native review requires a human decision.');
      const wasGoal = row.originalGoal?.status === 'active';
      if (wasGoal && current.goal?.objective !== row.originalGoal.objective)
        throw Error('The original goal changed; automatic restoration was withheld.');
      if (
        wasGoal &&
        ['createdAt', 'tokenBudget'].some(
          (field) =>
            Object.hasOwn(row.originalGoal, field) &&
            (row.originalGoal[field] ?? null) !== (current.goal?.[field] ?? null)
        )
      )
        throw Error('The original goal changed. Review it before resuming.');
      if (wasGoal && current.goal?.status === 'blocked')
        throw Error('The native goal became blocked; human review is required.');
      if (
        wasGoal &&
        row.pausedGoalUpdatedAt &&
        current.goal?.status === 'paused' &&
        current.goal.updatedAt !== row.pausedGoalUpdatedAt
      )
        throw Error(
          'The paused goal changed after maintenance; automatic restoration was withheld.'
        );
      const running =
        current.activeTurn || current.turns?.find((turn) => turn.status === 'inProgress');
      if (running && !(wasGoal && current.goal?.status === 'paused')) {
        row.status = 'already_running';
        row.restoredAt = new Date(now).toISOString();
        save(plan);
        report.alreadyRunning++;
        continue;
      }
      const last = current.turns?.[0],
        original = typeof row.originalTurn === 'string' ? row.originalTurn : row.originalTurn?.id;
      if (last && original && last.id !== original) {
        row.status = 'superseded';
        row.restoredAt = new Date(now).toISOString();
        row.reason = 'Later native work observed; no replay.';
        save(plan);
        report.superseded++;
        continue;
      }
      if (!wasGoal && last?.status === 'completed') {
        row.status = 'not_paused';
        save(plan);
        report.notPaused++;
        continue;
      }
      if (wasGoal && current.goal?.status !== 'paused') {
        if (['complete', 'completed', 'cancelled', 'canceled'].includes(current.goal?.status)) {
          row.status = 'superseded';
          row.reason = 'The original goal ended after maintenance.';
          save(plan);
          report.superseded++;
          continue;
        }
        // A prior goal/set may have succeeded before its turn/start reply was
        // lost. Never switch that uncertain operation to a fresh send ID.
        throw Error(
          'Goal recovery is not paused. Its original resume identity is retained for reconciliation.'
        );
      }
      const endpoint = wasGoal ? '/resume-goal' : '/send';
      const body = endpoint === '/resume-goal' ? row.resumeGoalBody : row.resumeBody;
      if (
        !body?.requestId ||
        body.requestId !==
          (endpoint === '/resume-goal' ? row.resumeRequestId : row.continuationRequestId)
      )
        throw Error('Original recovery identity is missing.');
      // The persisted request body is immutable once dispatch is possible.
      if (wasGoal && !row.resumeAttemptAt && !body.expectedRevision && current.goalRevision)
        body.expectedRevision = current.goalRevision;
      row.status = 'resume_requested';
      row.resumeAttemptAt = new Date(now).toISOString();
      save(plan);
      const result = await request(runtime, '/api/threads/' + row.threadId + endpoint, body);
      if (!['goal_resumed', 'started', 'inProgress', 'completed'].includes(result.status))
        throw Error('Native continuation was not acknowledged.');
      row.status = 'resumed';
      row.restoredAt = new Date().toISOString();
      row.resumeResult = { status: result.status, turnId: result.turnId };
      delete row.error;
      save(plan);
      report.resumed++;
    } catch (error) {
      row.status = 'needs_attention';
      row.error = String(error.message).slice(0, 1000);
      save(plan);
      report.needsAttention++;
    }
  }
  plan = load();
  if (
    plan.targets.every((row) =>
      ['resumed', 'already_running', 'not_paused', 'superseded'].includes(row.status)
    )
  ) {
    plan.status = 'complete';
    plan.completedAt = new Date().toISOString();
    save(plan);
  }
  return { ...report, complete: plan.status === 'complete' };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { runtime: { type: 'string' }, now: { type: 'boolean' } }
  });
  if (!values.runtime || !path.isAbsolute(values.runtime))
    throw Error('Provide the absolute active runtime directory.');
  try {
    const result = await resumeMaintenanceWork({
      runtime: values.runtime,
      force: values.now === true
    });
    console.log(JSON.stringify(result));
    if (result.needsAttention) process.exitCode = 1;
  } catch {
    console.error(
      'Maintenance recovery could not finish. The encrypted plan and original request identities were retained.'
    );
    process.exitCode = 1;
  }
}
