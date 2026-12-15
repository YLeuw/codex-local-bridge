import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { StorageCipher, readProtectedFile, writeProtectedFile } from '../src/protected-storage.mjs';
import { resumeMaintenanceWork } from '../scripts/resume-maintenance-work.mjs';

function fixture(t) {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-recovery-review-')),
    cipher = new StorageCipher(Buffer.alloc(32, 31)),
    file = path.join(runtime, 'maintenance-resume-plan.cbe');
  t.after(() => {
    const actual = fs.realpathSync(runtime);
    assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('bridge-recovery-review-'));
    fs.rmSync(actual, { recursive: true, force: true });
  });
  const row = {
      threadId: 'original_chat',
      status: 'paused',
      originalTurn: { id: 'interrupted_original_turn' },
      originalGoal: { status: 'active', objective: 'SYNTHETIC_ORIGINAL_WORK' },
      resumeRequestId: 'original_goal_request',
      continuationRequestId: 'original_continuation_request',
      resumeGoalBody: { requestId: 'original_goal_request' },
      resumeBody: {
        requestId: 'original_continuation_request',
        mode: 'start',
        text: 'SYNTHETIC_CONTINUATION'
      }
    },
    plan = {
      version: 1,
      status: 'paused',
      resumeDeadline: '2026-12-05T23:15:00Z',
      exclude: ['supervisor', 'worker_one', 'worker_two'],
      targets: [row]
    },
    save = () => writeProtectedFile(file, Buffer.from(JSON.stringify(plan)), cipher),
    stored = () => JSON.parse(readProtectedFile(file, cipher));
  save();
  return { runtime, cipher, row, plan, save, stored };
}

test('maintenance persists its original goal revision before sending and never rebinds a lost reply', async (t) => {
  const f = fixture(t),
    attempts = [];
  let revision = 'original';
  const options = {
    ...f,
    force: true,
    read: async () => ({
      goal: { ...f.row.originalGoal, status: 'paused' },
      goalRevision: revision,
      turns: []
    }),
    request: async (_, url, body) => {
      attempts.push({ body, stored: f.stored().targets[0].resumeGoalBody });
      throw Error('Synthetic loss');
    }
  };
  await resumeMaintenanceWork(options);
  revision = 'newer';
  await resumeMaintenanceWork(options);
  assert.equal(attempts.length, 2);
  for (const { body, stored } of attempts) {
    assert.deepEqual(body, { requestId: 'original_goal_request', expectedRevision: 'original' });
    assert.deepEqual(stored, body);
  }
});

test('a lost goal-resume acknowledgement cannot become a new continuation under another request identity', async (t) => {
  const f = fixture(t),
    requests = [];
  let goalStatus = 'paused';
  const options = {
    ...f,
    force: true,
    read: async () => ({
      goal: { status: goalStatus, objective: f.row.originalGoal.objective },
      turns: [{ id: 'interrupted_original_turn', status: 'interrupted' }]
    }),
    request: async (_runtime, url, body) => {
      requests.push({ url, body });
      if (url.endsWith('/resume-goal')) {
        // The native operation may still be between goal activation and its
        // turn/start; observing active alone cannot settle its lost response.
        goalStatus = 'active';
        throw Error('SYNTHETIC_ACKNOWLEDGEMENT_LOST');
      }
      return { status: 'inProgress', turnId: 'unwanted_second_continuation' };
    }
  };
  assert.equal((await resumeMaintenanceWork(options)).needsAttention, 1);
  const second = await resumeMaintenanceWork(options);
  assert.ok(requests.length >= 1);
  assert.ok(
    requests.every(
      ({ url, body }) => url.endsWith('/resume-goal') && body.requestId === 'original_goal_request'
    ),
    'Uncertainty must not switch from the original goal-resume identity to /send'
  );
  assert.equal(second.complete, false);
  assert.equal(f.stored().targets[0].resumeRequestId, 'original_goal_request');
});

test('a goal completed after the maintenance pause is not restarted from its old interrupted turn', async (t) => {
  const f = fixture(t),
    requests = [];
  const result = await resumeMaintenanceWork({
    ...f,
    force: true,
    read: async () => ({
      goal: { status: 'complete', objective: f.row.originalGoal.objective },
      turns: [{ id: 'interrupted_original_turn', status: 'interrupted' }]
    }),
    request: async (_runtime, url, body) => {
      requests.push({ url, body });
      return { status: 'inProgress', turnId: 'unwanted_restart' };
    }
  });
  assert.equal(requests.length, 0, 'Later completion is not authority to start the old work again');
  assert.ok(result.superseded === 1 || result.needsAttention === 1);
});

test('a malformed automatic recovery deadline fails visibly rather than succeeding as never due', async (t) => {
  const f = fixture(t);
  f.plan.resumeDeadline = 'not-a-deadline';
  f.save();
  let requests = 0;
  await assert.rejects(
    resumeMaintenanceWork({
      ...f,
      read: async () => {
        requests++;
      },
      request: async () => {
        requests++;
      }
    }),
    /deadline|Invalid maintenance recovery plan/i
  );
  assert.equal(requests, 0);
});

test('a new review blocks recovery while retaining the same protected continuation identity', async (t) => {
  const f = fixture(t);
  f.row.originalGoal = null;
  f.save();
  let requests = 0;
  const result = await resumeMaintenanceWork({
    ...f,
    force: true,
    read: async () => ({
      turns: [
        {
          id: 'interrupted_original_turn',
          status: 'failed',
          error: { codexErrorInfo: 'misalignmentPolicyViolation' }
        }
      ]
    }),
    request: async () => {
      requests++;
    }
  });
  assert.equal(result.needsAttention, 1);
  assert.equal(result.complete, false);
  assert.equal(requests, 0);
  const stored = f.stored();
  assert.equal(stored.targets[0].continuationRequestId, 'original_continuation_request');
  assert.equal(stored.targets[0].status, 'needs_attention');
});

test(
  'the hidden Windows recovery wrapper preserves a failing child exit for scheduled-task retries',
  { skip: process.platform !== 'win32' },
  (t) => {
    const f = fixture(t),
      scripts = path.join(f.runtime, 'scripts'),
      bin = path.join(f.runtime, 'bin');
    fs.mkdirSync(scripts);
    fs.mkdirSync(bin);
    // Prefer no extra executable bytes; protected Program Files installations
    // may refuse a hard link. The bounded fixture copy is removed on exit.
    const executable = path.join(bin, 'node.exe');
    try {
      fs.linkSync(process.execPath, executable);
    } catch (error) {
      if (!['EPERM', 'EXDEV'].includes(error.code)) throw error;
      fs.copyFileSync(process.execPath, executable, fs.constants.COPYFILE_EXCL);
    }
    fs.copyFileSync(
      new URL('../scripts/Resume-Maintenance-Work.ps1', import.meta.url),
      path.join(scripts, 'Resume-Maintenance-Work.ps1')
    );
    fs.writeFileSync(path.join(scripts, 'resume-maintenance-work.mjs'), 'process.exitCode = 7;\n');
    const shell = path.join(
      process.env.SystemRoot,
      'System32/WindowsPowerShell/v1.0/powershell.exe'
    );
    assert.throws(
      () =>
        execFileSync(
          shell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-File',
            path.join(scripts, 'Resume-Maintenance-Work.ps1'),
            '-Runtime',
            f.runtime
          ],
          { windowsHide: true, stdio: 'pipe', timeout: 15000 }
        ),
      (error) => error.status === 7,
      'A recovery error must remain a failure so Windows retries are effective'
    );
  }
);
