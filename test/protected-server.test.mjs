import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';
import {
  isProtected,
  isProtectedJournal,
  loadStorageCipher,
  readProtectedFile
} from '../src/protected-storage.mjs';
import {
  canonicalDevicePayload,
  deviceBodyHash,
  deviceAttachmentHash,
  verifyDeviceAudit
} from '../src/device-attribution.mjs';
import { readReceiptFile } from '../src/receipt-store.mjs';
import { localDeviceRequest } from '../scripts/device-control.mjs';
import { SecureChannel, encryptedProtocol } from '../public/channel-crypto.js';
import { verifyStateBackup } from '../src/state-backup.mjs';
import { readProtectedLog } from '../src/protected-logging.mjs';

async function encryptedClient(t, base, token) {
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/api/live', encryptedProtocol, {
      origin: base,
      headers: { Authorization: 'Bearer ' + token }
    }),
    channel = new SecureChannel('client'),
    pending = new Map();
  let sequence = 0,
    ready,
    failed;
  const opened = new Promise((resolve, reject) => {
      ready = resolve;
      failed = reject;
    }),
    deadline = setTimeout(() => failed(Error('Fixture encrypted channel did not open.')), 5000);
  ws.on('open', async () => {
    try {
      ws.send(await channel.offer());
    } catch (error) {
      failed(error);
    }
  });
  ws.on('error', (error) => failed(error));
  ws.on('close', () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Error('Fixture encrypted channel closed.'));
    }
    pending.clear();
  });
  ws.on('message', async (bytes) => {
    try {
      if (!channel.ready) {
        await channel.handshake(bytes);
        clearTimeout(deadline);
        ready();
        return;
      }
      const frame = await channel.open(bytes);
      if (frame.event) return;
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.error)
        entry.reject(Object.assign(Error(frame.error), { status: frame.status, code: frame.code }));
      else entry.resolve(frame.result);
    } catch (error) {
      failed(error);
      ws.terminate();
    }
  });
  t.after(() => {
    clearTimeout(deadline);
    ws.terminate();
  });
  await opened;
  return {
    ws,
    request(frame) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('Fixture encrypted request timed out.'));
        }, 5000);
        pending.set(id, { resolve, reject, timer });
        channel
          .seal({ ...frame, id })
          .then((bytes) => ws.send(bytes))
          .catch(reject);
      });
    }
  };
}

test(
  'real Windows server enforces signed device controls while encrypting schedules and images',
  { skip: process.platform !== 'win32', timeout: 150000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-protected-server-'));
    const eventLoop = monitorEventLoopDelay({ resolution: 20 }),
      diagnostics = {
        node: process.version,
        helperStages: [],
        fetchFailures: [],
        childStderrBytes: 0,
        childStderrCodes: []
      };
    eventLoop.enable();
    let completed = false;
    let child,
      holdNextQueueAdd = false,
      releaseHeldQueue,
      heldQueueEntered;
    const backendCalls = [],
      queued = [];
    const backend = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(backend, 'listening');
    t.after(async () => {
      eventLoop.disable();
      if (!completed)
        t.diagnostic(
          JSON.stringify({
            ...diagnostics,
            childExitCode: child?.exitCode ?? null,
            childSignal: child?.signalCode ?? null,
            eventLoopMaxMs: Math.round(eventLoop.max / 1e6),
            backendMethods: backendCalls.slice(-8)
          })
        );
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
      for (const socket of backend.clients) socket.terminate();
      await new Promise((resolve) => backend.close(resolve));
      const actual = fs.realpathSync(root);
      if (
        path.dirname(actual) !== fs.realpathSync(os.tmpdir()) ||
        !path.basename(actual).startsWith('bridge-protected-server-')
      )
        throw Error('Unexpected fixture');
      fs.rmSync(actual, { recursive: true, force: true });
    });
    let activeWorkspace = 'fixture-workspace';
    backend.on('connection', (ws) =>
      ws.on('message', (bytes) => {
        const message = JSON.parse(bytes);
        if (message.id === undefined) return;
        backendCalls.push(message.method);
        let result = {};
        if (message.method === 'account/read')
          result = { requiresOpenaiAuth:true, account:{type:'chatgpt',email:null,planType:'plus'},
            userId:'fixture-user', workspaceRouting:{chatgptAccountId:activeWorkspace} };
        else if (message.method === 'thread/read')
          result = {
            thread: {
              id: message.params.threadId === 'fixture_photo' ? 'fixture_photo' : 'fixture_thread',
              name: 'Synthetic fixture',
              cwd: root,
              turns: [],
              status: { type: 'active' }
            }
          };
        else if (message.method === 'thread/loaded/list') result = { data: [] };
        else if (message.method === 'thread/list') result = { data: [], nextCursor: null };
        else if (message.method === 'thread/turns/list')
          result = {
            data: [{ id: 'synthetic_running_turn', status: 'inProgress', items: [] }],
            nextCursor: null
          };
        else if (message.method === 'thread/queue/list')
          result = { data: queued, nextCursor: null };
        else if (message.method === 'thread/queue/add') {
          const row = {
            id: 'synthetic_queued_' + queued.length,
            clientUserMessageId: message.params.clientUserMessageId,
            input: message.params.input
          };
          queued.push(row);
          result = { queuedSubmission: row };
          if (holdNextQueueAdd) {
            holdNextQueueAdd = false;
            releaseHeldQueue = () => ws.send(JSON.stringify({ id: message.id, result }));
            heldQueueEntered();
            return;
          }
        }
        ws.send(JSON.stringify({ id: message.id, result }));
      })
    );
    for (const name of ['src', 'public', 'editor-owner'])
      fs.cpSync(name, path.join(root, name), { recursive: true });
    fs.copyFileSync('package.json', path.join(root, 'package.json'));
    fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
    const runtime = path.join(root, 'runtime');
    fs.mkdirSync(runtime);
    fs.mkdirSync(path.join(root, 'fake-appdata'));
    fs.mkdirSync(path.join(root, 'fake-codex'));
    const web = net.createServer();
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    const port = web.address().port;
    await new Promise((resolve) => web.close(resolve));
    const token = crypto.randomBytes(32).toString('base64url');
    for (const name of ['access-token', 'backend-token'])
      fs.writeFileSync(path.join(runtime, name), token);
    fs.writeFileSync(
      path.join(runtime, 'config.json'),
      JSON.stringify({
        codexPath: process.execPath,
        workspaces: [root],
        webHost: '127.0.0.1',
        webPort: port,
        backendHost: '127.0.0.1',
        backendPort: backend.address().port,
        automaticBackups: false
      })
    );
    child = spawn(process.execPath, ['src/server.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        APPDATA: path.join(root, 'fake-appdata'),
        CODEX_HOME: path.join(root, 'fake-codex')
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    child.stderr.on('data', (bytes) => {
      diagnostics.childStderrBytes += bytes.length;
      for (const code of bytes
        .toString('utf8')
        .match(/ERR_[A-Z_]{1,60}|E(?:ADDRINUSE|CONNRESET|PIPE|NOENT|ACCES|TIMEDOUT)/g) || [])
        if (!diagnostics.childStderrCodes.includes(code) && diagnostics.childStderrCodes.length < 8)
          diagnostics.childStderrCodes.push(code);
    });
    const base = 'http://127.0.0.1:' + port,
      headers = {
        Authorization: 'Bearer ' + token,
        Origin: base,
        'Content-Type': 'application/json'
      };
    const helperFetch = async (input, options) => {
      const pathname = new URL(input).pathname,
        started = performance.now();
      try {
        return await fetch(input, options);
      } catch (error) {
        if (diagnostics.fetchFailures.length < 8)
          diagnostics.fetchFailures.push({
            path: pathname,
            elapsedMs: Math.round(performance.now() - started),
            name: error.name,
            code: error.cause?.code ?? error.code ?? null,
            requestBytes: error.cause?.socket?.bytesWritten ?? null,
            responseBytes: error.cause?.socket?.bytesRead ?? null
          });
        throw error;
      }
    };
    const deviceRequest = async (target, value, binary) => {
      const started = performance.now();
      try {
        const result = await localDeviceRequest(runtime, target, value, binary, {
          fetch: helperFetch
        });
        if (diagnostics.helperStages.length < 16)
          diagnostics.helperStages.push({
            path: target,
            elapsedMs: Math.round(performance.now() - started),
            ok: true
          });
        return result;
      } catch (error) {
        if (diagnostics.helperStages.length < 16)
          diagnostics.helperStages.push({
            path: target,
            elapsedMs: Math.round(performance.now() - started),
            ok: false,
            code: error.code ?? null
          });
        throw error;
      }
    };
    let status;
    for (let deadline = Date.now() + 110000; Date.now() < deadline;) {
      try {
        status = await (
          await fetch(base + '/api/status', { headers, signal: AbortSignal.timeout(1000) })
        ).json();
        if (status.backendReady) break;
      } catch {}
      if (child.exitCode !== null) throw Error('Protected fixture server exited.');
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(status?.backendReady, true);
    assert.equal(status.liveProtocol, (await import('../public/channel-crypto.js')).encryptedProtocol);
    assert.equal(status.storageProtection.encrypted, true);
    assert.equal(status.deviceAttribution.required, true);
    assert.equal((await fetch(base + '/api/schedules')).status, 401);
    const secret = 'SYNTHETIC_PROTECTED_HTTP_PROMPT_489372',
      due = new Date(Date.now() + 3600000).toISOString().slice(0, 19),
      body = {
        requestId: crypto.randomUUID(),
        threadId: 'fixture_thread',
        text: secret,
        mode: 'queue',
        dueLocal: due,
        timeZone: 'UTC',
        encrypted: false,
        cipher: null,
        key: 'untrusted',
        purpose: 'untrusted',
        ownerDigest: 'a'.repeat(64),
        actor: { deviceId: 'forged_claim' }
      };
    const readsBefore = backendCalls.filter((m) => m === 'thread/read').length;
    const unsigned = await fetch(base + '/api/schedules', {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    assert.equal(unsigned.status, 403);
    assert.equal((await unsigned.json()).code, 'device_pairing_required');
    assert.equal(backendCalls.filter((m) => m === 'thread/read').length, readsBefore);
    const forged = await fetch(base + '/api/schedules', {
      method: 'POST',
      headers: {
        ...headers,
        'X-Bridge-Device-Proof': JSON.stringify({
          deviceId: crypto.randomUUID(),
          nonce: 'a'.repeat(64),
          signature: 'b'.repeat(128)
        })
      },
      body: JSON.stringify(body)
    });
    assert.equal(forged.status, 403);
    assert.equal(backendCalls.filter((m) => m === 'thread/read').length, readsBefore);
    const first = await deviceRequest('/api/schedules', body),
      duplicate = await deviceRequest('/api/schedules', body);
    assert.deepEqual(duplicate, first);
    activeWorkspace = 'different-workspace';
    const beforeEdit = await (await fetch(base + '/api/schedules', { headers })).json();
    await assert.rejects(
      deviceRequest(`/api/schedules/${first.scheduleId}/update`, {
        // Older schedule lists omit revisions. Signed payloads cannot encode undefined.
        ...(beforeEdit.data[0].revision === undefined
          ? {}
          : { expectedRevision: beforeEdit.data[0].revision }),
        ...body, requestId: crypto.randomUUID(), text: 'Replacement from another workspace'
      }),
      {status:409, code:'account_changed'}
    );
    activeWorkspace = 'fixture-workspace';
    const list = await (await fetch(base + '/api/schedules', { headers })).json();
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].text, secret);
    assert.equal(Object.hasOwn(list.data[0], 'ownerDigest'), false);
    const storageUsage = await (await fetch(base + '/api/storage', { headers })).json();
    assert.equal(typeof storageUsage.totalBytes, 'number');
    assert.equal(JSON.stringify(storageUsage).includes(runtime), false);
    const supervisorList = await (await fetch(base + '/api/supervisors', { headers })).json();
    assert.deepEqual(supervisorList.data, []);
    const supervisorBody = {
      requestId: crypto.randomUUID(),
      parentThreadId: 'fixture_thread',
      workspace: root,
      workers: [{ title: 'Synthetic worker', text: 'Never submitted in this test' }]
    };
    assert.equal(
      (
        await fetch(base + '/api/supervisors', {
          method: 'POST',
          headers,
          body: JSON.stringify(supervisorBody)
        })
      ).status,
      403
    );
    await assert.rejects(
      deviceRequest('/api/supervisors', supervisorBody),
      (error) => error.status === 400
    );
    await assert.rejects(
      deviceRequest('/api/supervisors', {
        ...supervisorBody,
        requestId: crypto.randomUUID(),
        activation: 'bridge-supervisor',
        workers: Array(4).fill(supervisorBody.workers[0])
      }),
      (error) => error.status === 400
    );
    assert.equal(
      backendCalls.includes('thread/start'),
      false,
      'Invalid supervisor requests must not create real chats.'
    );
    const cipher = loadStorageCipher(runtime),
      schedules = fs.readFileSync(path.join(runtime, 'schedules.json'));
    assert.ok(isProtected(schedules));
    assert.equal(schedules.includes(Buffer.from(secret)), false);
    assert.ok(isProtectedJournal(fs.readFileSync(path.join(runtime, 'receipts.jsonl'))));
    const marker = JSON.parse(
        readProtectedFile(path.join(runtime, 'local-action-device.json'), cipher)
      ),
      receipt = readReceiptFile(path.join(runtime, 'receipts.jsonl'), { cipher }).entries.get(
        body.requestId
      );
    assert.equal(receipt.client.attribution.deviceId, marker.deviceId);
    assert.equal(receipt.client.attribution.kind, 'device');
    assert.notEqual(receipt.client.attribution.deviceId, body.actor.deviceId);
    const scheduleState = JSON.parse(
        readProtectedFile(path.join(runtime, 'schedules.json'), cipher)
      ),
      revision = scheduleState.audit.events.find(
        (event) => event.context?.requestId === body.requestId
      );
    assert.equal(revision.context.source.attribution.deviceId, marker.deviceId);
    const expectedOwner = crypto.createHash('sha256')
      .update(JSON.stringify(['chatgpt','fixture-user','fixture-workspace'])).digest('hex');
    assert.equal(scheduleState.jobs[0].ownerDigest, expectedOwner);
    assert.equal(JSON.stringify(list).includes(expectedOwner), false);
    assert.equal(JSON.stringify(first).includes(expectedOwner), false);
    const signingKey = crypto.createPrivateKey(
        readProtectedFile(path.join(runtime, 'schedule-signing-key.pem'), cipher)
      ),
      trustedPublicKey = crypto.createPublicKey(signingKey),
      audit = await (await fetch(base + '/api/devices/audit', { headers })).json();
    verifyDeviceAudit(audit, trustedPublicKey);
    assert.equal(JSON.stringify(audit).includes(secret), false);
    assert.ok(
      audit.entries.some(
        (entry) => entry.kind === 'action' && entry.proof.payload.bodyHash === deviceBodyHash(body)
      )
    );
    const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
        'base64'
      ),
      image = await deviceRequest('/api/uploads', { mime: 'image/png' }, png),
      file = path.join(runtime, 'uploads', image.id);
    assert.ok(isProtected(fs.readFileSync(file)));
    assert.deepEqual(readProtectedFile(file, cipher), png);
    const releasedImage = await deviceRequest('/api/uploads/' + image.id + '/release', {
      requestId: crypto.randomUUID(),
      unused: true
    });
    assert.equal(releasedImage.releaseScheduled, true);
    const earlyCleanup = await deviceRequest('/api/maintenance/cleanup-uploads', {
      requestId: crypto.randomUUID(),
      olderThan: '1970-01-01'
    });
    assert.equal(
      earlyCleanup.removed,
      0,
      'The server grace period cannot be shortened by a client'
    );
    assert.ok(fs.existsSync(file));
    await assert.rejects(
      deviceRequest('/api/uploads', { mime: 'image/png' }, Buffer.from('not an image')),
      (error) => error.status === 415
    );
    const scheduledUpload = await deviceRequest('/api/uploads', { mime: 'image/png' }, png);
    const withImage = { ...body, requestId: crypto.randomUUID(), attachments: [scheduledUpload.id] };
    const acceptedImage = await deviceRequest('/api/schedules', withImage);
    const scheduledState = JSON.parse(readProtectedFile(path.join(runtime, 'schedules.json'), cipher));
    const imageJob = scheduledState.jobs.find(job => job.id === acceptedImage.scheduleId);
    assert.deepEqual(imageJob.attachments, [scheduledUpload.id]);
    assert.equal(fs.readFileSync(path.join(runtime, 'schedules.json')).includes(Buffer.from(scheduledUpload.id)), false);
    await assert.rejects(
      deviceRequest('/api/schedules', {...withImage, requestId:crypto.randomUUID(), attachments:[crypto.randomUUID()]}),
      {status:404}
    );
    assert.equal((await deviceRequest('/api/uploads/' + scheduledUpload.id + '/release', {
      requestId: crypto.randomUUID(), unused: true
    })).releaseScheduled,false);
    const privateKey = crypto.createPrivateKey(
      readProtectedFile(path.join(runtime, 'local-action-key.pem'), cipher)
    );
    const proof = async (target, value, binary) => {
      const pool = await (
          await fetch(base + '/api/devices/nonces?deviceId=' + marker.deviceId + '&count=1', {
            headers
          })
        ).json(),
        nonce = pool.nonces[0],
        payload = {
          ...nonce.payloadBase,
          method: 'POST',
          path: target,
          requestId: value.requestId ?? null,
          bodyHash: deviceBodyHash(value),
          attachmentHash: deviceAttachmentHash(binary)
        };
      return {
        deviceId: marker.deviceId,
        nonce: nonce.nonce,
        signature: crypto
          .sign('sha256', Buffer.from(canonicalDevicePayload(payload)), {
            key: privateKey,
            dsaEncoding: 'ieee-p1363'
          })
          .toString('hex')
      };
    };
    const changed = await proof('/api/schedules', body),
      changedResponse = await fetch(base + '/api/schedules', {
        method: 'POST',
        headers: { ...headers, 'X-Bridge-Device-Proof': JSON.stringify(changed) },
        body: JSON.stringify({ ...body, text: 'Changed after signature' })
      });
    assert.equal(changedResponse.status, 403);
    const channel = await encryptedClient(t, base, token),
      target = '/api/threads/fixture_thread/send',
      queuedBody = {
        requestId: crypto.randomUUID(),
        text: 'SYNTHETIC_QUEUE_TRANSPORT_FALLBACK_6892',
        mode: 'queue'
      };
    await assert.rejects(
      channel.request({ path: target, body: queuedBody }),
      (error) => error.status === 403
    );
    assert.equal(queued.length, 0);
    const accepted = await channel.request({
        path: target,
        body: queuedBody,
        proof: await proof(target, queuedBody)
      }),
      fallback = await deviceRequest(target, queuedBody);
    assert.deepEqual(fallback, accepted);
    assert.equal(queued.length, 1);
    assert.equal(backendCalls.filter((method) => method === 'thread/queue/add').length, 1);
    assert.equal(
      backendCalls.some((method) =>
        ['turn/start', 'turn/steer', 'thread/queue/start'].includes(method)
      ),
      false
    );
    const draftTarget = '/api/threads/fixture_thread/draft',
      draftBody = {
        requestId: crypto.randomUUID(),
        text: 'SYNTHETIC_PROTECTED_DRAFT_3947',
        attachments: [image.id],
        expectedRevision: null
      },
      savedDraft = await deviceRequest(draftTarget, draftBody);
    assert.equal(savedDraft.draft.text, draftBody.text);
    assert.equal(savedDraft.nativeWritable, false);
    // Exercise the real service factory, not a manually assigned draft store:
    // saved browser photos must still resolve after their blob URL is gone.
    const photoTarget = '/api/threads/fixture_photo/draft';
    const photoDraft = await deviceRequest(photoTarget, {
      requestId: crypto.randomUUID(),
      text: 'SYNTHETIC_PHOTO_CAPTION_9721',
      attachments: [image.id],
      expectedRevision: null
    });
    const photoPath = '/api/threads/fixture_photo/media/draft-' + image.id + '/0';
    const photoResponse = await fetch(base + photoPath, { headers });
    assert.equal(
      photoResponse.status,
      200,
      'The backend-created service must receive the shared protected draft store'
    );
    assert.equal(photoResponse.headers.get('content-type'), 'image/png');
    const photoBytes = Buffer.from(await photoResponse.arrayBuffer());
    assert.deepEqual(photoBytes, png);
    assert.equal(photoBytes.readUInt32BE(16), 1);
    assert.equal(photoBytes.readUInt32BE(20), 1);
    assert.ok(
      isProtected(fs.readFileSync(file)),
      'Reading a preview must leave its stored image encrypted'
    );
    for (const deniedPath of [
      '/api/threads/fixture_unrelated/media/draft-' + image.id + '/0',
      '/api/threads/fixture_photo/media/draft-' + crypto.randomUUID() + '/0',
      '/api/threads/fixture_photo/media/draft-' + image.id + '/1'
    ])
      assert.equal((await fetch(base + deniedPath, { headers })).status, 404);
    await deviceRequest(photoTarget, {
      requestId: crypto.randomUUID(),
      text: '',
      attachments: [],
      expectedRevision: photoDraft.draft.revision
    });
    assert.equal(
      (await fetch(base + photoPath, { headers })).status,
      404,
      'Removing the draft attachment revokes its preview even while another draft retains the upload'
    );
    assert.equal(
      (
        await fetch(base + '/api/threads/fixture_thread/media/draft-' + image.id + '/0', {
          headers
        })
      ).status,
      200
    );
    assert.equal(
      (
        await deviceRequest('/api/uploads/' + image.id + '/release', {
          requestId: crypto.randomUUID(),
          unused: true
        })
      ).releaseScheduled,
      false,
      'A browser cannot release an attachment referenced by a saved draft'
    );
    // Hold an already-admitted control through journal settlement. Backup must
    // also wait for its outer device-audit outcome, rather than copying midway.
    const heldBody = { ...queuedBody, requestId: crypto.randomUUID() },
      backupBody = { requestId: crypto.randomUUID() },
      blockedBody = { ...body, requestId: crypto.randomUUID() },
      heldProof = await proof(target, heldBody),
      backupProof = await proof('/api/maintenance/backup', backupBody),
      blockedProof = await proof('/api/schedules', blockedBody),
      blockedDraftBody = {
        ...draftBody,
        requestId: crypto.randomUUID(),
        expectedRevision: savedDraft.draft.revision
      },
      blockedDraftProof = await proof(draftTarget, blockedDraftBody),
      enrollmentChallenge = await (
        await fetch(base + '/api/devices/challenge', { headers })
      ).json(),
      enrollmentKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
      { kty, crv, x, y } = enrollmentKeys.publicKey.export({ format: 'jwk' }),
      enrollmentFields = {
        publicJwk: { kty, crv, x, y },
        name: 'Concurrent browser',
        fingerprint: null
      },
      enrollment = {
        challengeId: enrollmentChallenge.challengeId,
        ...enrollmentFields,
        signature: crypto
          .sign(
            'sha256',
            Buffer.from(
              canonicalDevicePayload({ ...enrollmentChallenge.payload, ...enrollmentFields })
            ),
            { key: enrollmentKeys.privateKey, dsaEncoding: 'ieee-p1363' }
          )
          .toString('hex')
      };
    const operatorChallenge = await (
        await fetch(base + '/api/devices/operator/challenge', {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'revoke', deviceId: marker.deviceId })
        })
      ).json(),
      operatorCommit = {
        nonce: operatorChallenge.nonce,
        signature: crypto
          .sign(null, Buffer.from(canonicalDevicePayload(operatorChallenge.payload)), signingKey)
          .toString('hex')
      };
    const entered = new Promise((resolve) => {
      heldQueueEntered = resolve;
    });
    holdNextQueueAdd = true;
    const heldControl = fetch(base + target, {
      method: 'POST',
      headers: { ...headers, 'X-Bridge-Device-Proof': JSON.stringify(heldProof) },
      body: JSON.stringify(heldBody)
    });
    heldControl.catch(() => {});
    let enterTimer;
    await Promise.race([
      entered,
      new Promise((_, reject) => {
        enterTimer = setTimeout(
          () => reject(Error('Held fixture queue call did not arrive.')),
          5000
        );
      })
    ]).finally(() => clearTimeout(enterTimer));
    const backupRequest = fetch(base + '/api/maintenance/backup', {
      method: 'POST',
      headers: { ...headers, 'X-Bridge-Device-Proof': JSON.stringify(backupProof) },
      body: JSON.stringify(backupBody)
    });
    backupRequest.catch(() => {});
    let busy = false;
    for (let deadline = Date.now() + 5000; Date.now() < deadline;) {
      busy = (await (await fetch(base + '/api/status', { headers })).json()).maintenance;
      if (busy) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(busy, true);
    const auditBefore = fs.readFileSync(path.join(runtime, 'device-audit.jsonl')),
      registryBefore = fs.readFileSync(path.join(runtime, 'devices.json'));
    for (const [pathName, value, extra] of [
      [
        draftTarget,
        blockedDraftBody,
        { 'X-Bridge-Device-Proof': JSON.stringify(blockedDraftProof) }
      ],
      ['/api/schedules', blockedBody, { 'X-Bridge-Device-Proof': JSON.stringify(blockedProof) }],
      ['/api/devices/enroll', enrollment, {}],
      ['/api/devices/operator/commit', operatorCommit, {}]
    ]) {
      const response = await fetch(base + pathName, {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: JSON.stringify(value)
      });
      assert.equal(response.status, 503);
      assert.deepEqual(fs.readFileSync(path.join(runtime, 'device-audit.jsonl')), auditBefore);
      assert.deepEqual(fs.readFileSync(path.join(runtime, 'devices.json')), registryBefore);
    }
    releaseHeldQueue();
    const heldResponse = await heldControl;
    assert.equal(heldResponse.status, 200);
    await heldResponse.json();
    const backupResponse = await backupRequest,
      backupResult = await backupResponse.json();
    assert.equal(backupResponse.status, 200, JSON.stringify(backupResult));
    const backupDirectory = path.join(runtime, 'backups', backupResult.backupId);
    const draftName = crypto.createHash('sha256').update('fixture_thread').digest('hex') + '.cbe';
    assert.deepEqual(
      JSON.parse(readProtectedFile(path.join(backupDirectory, 'drafts', draftName), cipher)),
      savedDraft.draft
    );
    await verifyStateBackup(
      backupDirectory,
      trustedPublicKey.export({ format: 'pem', type: 'spki' }),
      { cipher }
    );
    const snapshotEntries = readProtectedLog(
        path.join(backupDirectory, 'device-audit.jsonl'),
        cipher
      )
        .toString('utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
      heldIntent = snapshotEntries.find(
        (entry) => entry.kind === 'action' && entry.proof.payload.requestId === heldBody.requestId
      );
    assert.ok(heldIntent);
    assert.ok(
      snapshotEntries.some(
        (entry) =>
          entry.kind === 'outcome' &&
          entry.authorization === heldIntent.hash &&
          entry.state === 'complete'
      )
    );
    assert.equal(
      readReceiptFile(path.join(backupDirectory, 'receipts.jsonl'), { cipher }).entries.get(
        heldBody.requestId
      ).state,
      'complete'
    );
    const challenge = await (
        await fetch(base + '/api/devices/operator/challenge', {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'revoke', deviceId: marker.deviceId })
        })
      ).json(),
      closed = once(channel.ws, 'close'),
      revoked = await fetch(base + '/api/devices/operator/commit', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          nonce: challenge.nonce,
          signature: crypto
            .sign(null, Buffer.from(canonicalDevicePayload(challenge.payload)), signingKey)
            .toString('hex')
        })
      });
    assert.equal(revoked.status, 200);
    await closed;
    await assert.rejects(
      deviceRequest(target, { ...queuedBody, requestId: crypto.randomUUID() }),
      /was revoked/
    );
    assert.equal(queued.length, 2);
    assert.equal(
      (await fetch(base + '/api/schedules', { headers })).status,
      200,
      'Shared account read access remains separate from device control revocation.'
    );
    assert.equal((await fetch(base + '/api/storage-key', { headers })).status, 404);
    completed = true;
  }
);
