import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { createInstallation, readInstallation } from '../src/installation-payload.mjs';
import { atomicJson } from '../src/install-files.mjs';
import { InstallationHost, hostPipe } from '../src/installation-control.mjs';
async function fixture(
  t,
  {
    alive = true,
    owned = true,
    version = 1,
    wrongGuardian = false,
    missingAck = false,
    wrongReleaseId = false,
    initialBarrier = null
  } = {}
) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-host-drain-')),
    root = path.join(base, 'installation');
  await createInstallation(root);
  const state = await readInstallation(root),
    token = crypto.randomBytes(32).toString('base64url'),
    calls = [];
  const guardian = { pid: 12345, creation: 'guardian', node: 'node', script: 'guardian' },
    web = { pid: 12346, creation: 'web-A', node: 'node', script: 'web', payloadId: 'payload-A' };
  await fs.writeFile(path.join(root, 'data/host-token'), token);
  await atomicJson(path.join(root, 'data/guardian-owner.json'), guardian);
  await atomicJson(path.join(root, 'data/web-owner.json'), web);
  let heldId = initialBarrier?.id ?? null,
    barrierState = initialBarrier?.state ?? 'idle';
  const server = net.createServer((socket) => {
    let text = '';
    socket.on('error', () => {});
    socket.on('data', (bytes) => {
      text += bytes;
      if (!text.includes('\n')) return;
      const request = JSON.parse(text.split('\n')[0]);
      assert.equal(request.token, token);
      assert.equal(request.installationId, state.id);
      calls.push(request);
      if (
        request.command === 'drain' &&
        heldId &&
        (heldId !== request.barrierId || barrierState === 'failed')
      ) {
        socket.end(JSON.stringify({ ok: false, installationId: state.id }) + '\n');
        return;
      }
      if (request.command === 'drain') {
        heldId = request.barrierId;
        barrierState = 'held';
      }
      if (request.command === 'release-drain') {
        heldId = null;
        barrierState = 'idle';
      }
      if (request.command === 'drain' && missingAck) {
        socket.end();
        return;
      }
      const health = {
        pid: web.pid,
        payloadId: web.payloadId,
        role: 'web',
        installationId: state.id,
        writerBarrierVersion: version,
        writerBarrier: {
          id:
            request.command === 'release-drain'
              ? wrongReleaseId
                ? 'foreign-barrier'
                : request.barrierId
              : heldId,
          state: barrierState
        }
      };
      socket.end(
        JSON.stringify({
          ok: true,
          installationId: state.id,
          pid: wrongGuardian ? 99999 : guardian.pid,
          role: 'guardian',
          web: health,
          drained: request.command === 'drain',
          released: request.command === 'release-drain'
        }) + '\n'
      );
    });
  });
  await new Promise((resolve) => server.listen(hostPipe(state.id), resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    const real = await fs.realpath(base);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('bridge-host-drain-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  const host = new InstallationHost(root, {
    async inspect(record) {
      return {
        alive: alive && (record.pid === guardian.pid || record.pid === web.pid),
        owned: record.pid === guardian.pid ? true : owned
      };
    }
  });
  return {
    host,
    calls,
    web,
    root,
    revokeHold() {
      heldId = null;
      barrierState = 'idle';
    },
    async replaceWeb() {
      heldId = null;
      barrierState = 'idle';
      web.pid++;
      web.creation = 'web-B';
      web.payloadId = 'payload-B';
      await atomicJson(path.join(root, 'data/web-owner.json'), web);
    }
  };
}
test('offline writer drain executes callback without contacting guardian', async (t) => {
  const f = await fixture(t, { alive: false });
  let ran = 0;
  assert.equal(await f.host.withWriterDrain(async () => ++ran), 1);
  assert.equal(ran, 1);
  assert.deepEqual(f.calls, []);
});
test('owned live writer drain acquires and releases exact identity around callback', async (t) => {
  const f = await fixture(t);
  let ran = 0;
  await f.host.withWriterDrain(async () => {
    ran++;
    assert.deepEqual(
      f.calls.map((x) => x.command),
      ['status', 'drain']
    );
  });
  assert.equal(ran, 1);
  const [status, drain, release] = f.calls;
  assert.equal(status.command, 'status');
  assert.equal(release.command, 'release-drain');
  assert.equal(drain.barrierId, release.barrierId);
  for (const field of ['webPid', 'webCreation', 'payloadId'])
    assert.equal(drain[field], release[field]);
  assert.equal(drain.webCreation, 'web-A');
});
for (const options of [
  { owned: false },
  { version: null },
  { version: 0 },
  { wrongGuardian: true }
])
  test(
    'uncertain ownership or unsupported writer capability refuses before callback ' +
      JSON.stringify(options),
    async (t) => {
      const f = await fixture(t, options);
      let ran = false;
      await assert.rejects(
        f.host.withWriterDrain(async () => {
          ran = true;
        })
      );
      assert.equal(ran, false);
      assert.equal(
        f.calls.some((x) => x.command === 'drain'),
        false
      );
    }
  );
test('nested same-web drain reuses held barrier and releases once after callback failure', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.host.withWriterDrain(async () =>
      f.host.withWriterDrain(async () => {
        throw Error('synthetic callback');
      })
    ),
    /synthetic callback/
  );
  assert.equal(f.calls.filter((x) => x.command === 'drain').length, 1);
  assert.equal(f.calls.filter((x) => x.command === 'release-drain').length, 1);
});
test('missing drain acknowledgment attempts exact-barrier cleanup without running callback', async (t) => {
  const f = await fixture(t, { missingAck: true });
  let ran = false;
  await assert.rejects(
    f.host.withWriterDrain(async () => {
      ran = true;
    })
  );
  assert.equal(ran, false);
  const drain = f.calls.find((x) => x.command === 'drain'),
    release = f.calls.find((x) => x.command === 'release-drain');
  assert.ok(release);
  assert.equal(release.barrierId, drain.barrierId);
  assert.equal(release.webCreation, drain.webCreation);
});
test('changed nested web gets its own barrier and never receives old release identity', async (t) => {
  const f = await fixture(t);
  await f.host.withWriterDrain(async () => {
    await f.replaceWeb();
    await f.host.withWriterDrain(async () => {});
  });
  const drains = f.calls.filter((x) => x.command === 'drain'),
    releases = f.calls.filter((x) => x.command === 'release-drain');
  assert.equal(drains.length, 2);
  assert.notEqual(drains[0].barrierId, drains[1].barrierId);
  for (const r of releases) {
    const d = drains.find((x) => x.barrierId === r.barrierId);
    assert.equal(r.webPid, d.webPid);
    assert.equal(r.webCreation, d.webCreation);
  }
});

test('writer barrier release preserves explicit Stop without issuing resume', async (t) => {
  const f = await fixture(t);
  const { setLifecycle, lifecycleState } = await import('../src/install-files.mjs');
  await f.host.withWriterDrain(async () => {
    await setLifecycle(f.root, 'stopped');
  });
  assert.equal((await lifecycleState(f.root)).desired, 'stopped');
  assert.deepEqual(
    f.calls.map((x) => x.command),
    ['status', 'drain', 'release-drain']
  );
});
test('reader gate rejects foreign root or installation context without contacting guardian', async (t) => {
  const f = await fixture(t),
    state = await readInstallation(f.root);
  const context = {
    installationId: state.id,
    payloadRoot: path.join(f.root, 'versions', 'payload-A'),
    dataRoot: path.join(f.root, 'data'),
    record: { id: 'payload-A', manifest: 'a'.repeat(64) }
  };
  for (const changed of [
    { installationId: 'foreign' },
    { dataRoot: path.dirname(f.root) },
    { payloadRoot: path.dirname(f.root) },
    { record: { id: '..', manifest: context.record.manifest } }
  ])
    await assert.rejects(
      f.host.verifyStoredState({ ...context, ...changed }),
      /Invalid installation reader context/
    );
  assert.deepEqual(f.calls, []);
});

test('release acknowledgment for a different barrier cannot confirm successful cleanup', async (t) => {
  const f = await fixture(t, { wrongReleaseId: true });
  let ran = false;
  await assert.rejects(
    f.host.withWriterDrain(async () => {
      ran = true;
    })
  );
  assert.equal(ran, true);
  assert.equal(f.calls.filter((x) => x.command === 'release-drain').length, 1);
});
test('nested callback cannot inherit an externally revoked writer hold', async (t) => {
  const f = await fixture(t);
  let nestedRan = false;
  await f.host.withWriterDrain(async () => {
    f.revokeHold();
    await assert.rejects(
      f.host.withWriterDrain(async () => {
        nestedRan = true;
      })
    );
  });
  assert.equal(nestedRan, false);
  assert.equal(f.calls.filter((x) => x.command === 'drain').length, 1);
});

for (const state of ['held', 'acquiring', 'failed'])
  test(`fresh controller reconciles original ${state} barrier before callback`, async (t) => {
    const id = crypto.randomUUID(),
      f = await fixture(t, { initialBarrier: { id, state } });
    let ran = false;
    await f.host.withWriterDrain(async () => {
      ran = true;
    });
    assert.equal(ran, true);
    const mutations = f.calls.filter((x) => x.command !== 'status');
    if (state === 'failed') {
      assert.deepEqual(
        mutations.map((x) => x.command),
        ['release-drain', 'drain', 'release-drain']
      );
      assert.equal(mutations[0].barrierId, id);
      assert.notEqual(mutations[1].barrierId, id);
    } else {
      assert.deepEqual(
        mutations.map((x) => x.command),
        ['drain', 'release-drain']
      );
      assert.equal(mutations[0].barrierId, id);
    }
    assert.equal(mutations.at(-1).barrierId, mutations.at(-2).barrierId);
  });
for (const initialBarrier of [
  { id: 'malformed', state: 'held' },
  { id: crypto.randomUUID(), state: 'unknown' }
])
  test('malformed prior barrier cannot authorize callback ' + initialBarrier.state, async (t) => {
    const f = await fixture(t, { initialBarrier });
    let ran = false;
    await assert.rejects(
      f.host.withWriterDrain(async () => {
        ran = true;
      })
    );
    assert.equal(ran, false);
    assert.deepEqual(
      f.calls.map((x) => x.command),
      ['status']
    );
  });
