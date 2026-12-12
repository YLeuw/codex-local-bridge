import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createInstallation, readInstallation } from '../src/installation-payload.mjs';
import { atomicJson } from '../src/install-files.mjs';
import { OwnedGuardian } from '../src/installation-guardian.mjs';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-retire-identity-'));
  t.after(async () => {
    const resolved = await fs.realpath(base);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('bridge-retire-identity-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const root = path.join(base, 'installation');
  await createInstallation(root);
  const state = await readInstallation(root);
  const owner = {
    pid: 12345,
    node: 'synthetic-node',
    script: 'synthetic-script',
    creation: 'synthetic-creation',
    payloadId: 'existing-A'
  };
  await atomicJson(path.join(root, 'data/config.json'), { webHost: '127.0.0.1', webPort: 49998 });
  await atomicJson(path.join(root, 'data/web-owner.json'), owner);
  const events = [];
  let alive = true;
  const guardian = new OwnedGuardian({
    root,
    port: {
      async inspect(record) {
        assert.deepEqual(record, owner);
        return { alive, owned: true };
      }
    },
    fetchImpl: async (url) => {
      events.push(url.endsWith('/quiesce') ? 'quiesce' : 'other');
      assert.ok(url.endsWith('/quiesce'));
      alive = false;
      return Response.json({
        installationId: state.id,
        pid: owner.pid,
        role: 'web',
        payloadId: owner.payloadId
      });
    }
  });
  await guardian.readState();
  guardian.token = 'a'.repeat(43);
  return {
    guardian,
    events,
    alive: () => alive,
    command: (payloadId) =>
      guardian.command({
        installationId: state.id,
        token: guardian.token,
        command: 'retire',
        payloadId
      })
  };
}

test('retiring candidate B cannot quiesce or stop the verified existing A web', async (t) => {
  const f = await fixture(t);
  await f.command('candidate-B').catch(() => {});
  assert.deepEqual(f.events, [], 'A different target must never receive quiesce');
  assert.equal(f.alive(), true);
});

test('retiring the matching verified payload shuts down only that owned web', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.command('existing-A'), { retired: true });
  assert.deepEqual(f.events, ['quiesce']);
  assert.equal(f.alive(), false);
});

for (const [label, value] of [
  ['missing', undefined],
  ['empty', ''],
  ['nonstring', 7],
  ['traversal', '../existing-A']
]) {
  test(`retire rejects a ${label} payload target without contacting the web`, async (t) => {
    const f = await fixture(t);
    await assert.rejects(f.command(value));
    assert.deepEqual(f.events, []);
    assert.equal(f.alive(), true);
  });
}
