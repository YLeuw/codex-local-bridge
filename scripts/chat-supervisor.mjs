import fs from 'node:fs';
import { UploadLifecycle } from '../src/upload-lifecycle.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { localDeviceRequest, localDeviceRead } from './device-control.mjs';
import {
  loadStorageCipher,
  readProtectedFile,
  writeProtectedFile
} from '../src/protected-storage.mjs';
import { validateInput } from '../src/input-security.mjs';
import { checkId } from '../src/validation.mjs';
import { SecureChannel, encryptedProtocol } from '../src/channel-crypto.mjs';

export async function supervisorMain(args = process.argv.slice(2)) {
  const [action, ...rest] = args,
    options = {};
  if (
    !['prepare', 'list', 'start', 'reopen', 'add', 'prompt', 'stop', 'close', 'watch'].includes(
      action
    )
  )
    throw Error(
      'Use chat-supervisor.mjs prepare|list|start|reopen|add|prompt|stop|close|watch --runtime <directory> [--parent <main-chat>] [--input <encrypted-request-file>]. Prepare reads JSON from stdin and saves encrypted input without sending it.'
    );
  for (let i = 0; i < rest.length; i += 2) {
    if (!['--runtime', '--parent', '--input'].includes(rest[i]) || !rest[i + 1] || options[rest[i]])
      throw Error('Invalid supervisor arguments.');
    options[rest[i]] = rest[i + 1];
  }
  if (!options['--runtime']) throw Error('Choose the active Bridge runtime.');
  const runtime = fs.realpathSync(options['--runtime']),
    parent = options['--parent'];
  if (parent && !/^[a-zA-Z0-9_-]{1,120}$/.test(parent)) throw Error('Invalid main chat.');
  if (action === 'prepare') {
    if (options['--input'])
      throw Error('Prepare creates a new encrypted file; do not supply --input.');
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += Buffer.byteLength(chunk);
      if (size > 220000) throw Error('Supervisor request is too large.');
      chunks.push(Buffer.from(chunk));
    }
    const result = prepareSupervisorRequest(
      runtime,
      JSON.parse(Buffer.concat(chunks).toString('utf8')),
      { parentThreadId: parent || process.env.CODEX_THREAD_ID }
    );
    console.log(JSON.stringify(result));
    return result;
  }
  if (action === 'list') {
    const result = await localDeviceRead(
      runtime,
      '/api/supervisors' + (parent ? '?parentThreadId=' + encodeURIComponent(parent) : '')
    );
    console.log(
      JSON.stringify(
        {
          memory: result.memory,
          data: result.data.map((g) => ({
            ...g,
            workers: g.workers.map(({ taskText, pendingTask, ...w }) => w)
          }))
        },
        null,
        2
      )
    );
    return;
  }
  if (action === 'watch') {
    if (!parent) throw Error('Choose --parent for event streaming.');
    let children = new Set(),
      lastAttention = null;
    const announced = new Map();
    const attention = (value) => {
      lastAttention = value;
      for (const childThreadId of children) {
        const group = value.data?.find((row) => row.threadId === childThreadId);
        if (!group && value.incomplete) continue;
        const requests = (group?.requests || []).map(({ id, status, question }) => ({
          id,
          status,
          kind: question ? 'question' : 'approval'
        }));
        const signature = JSON.stringify(requests);
        if (announced.get(childThreadId) === signature) continue;
        announced.set(childThreadId, signature);
        console.log(
          JSON.stringify({
            method: 'bridge/supervisorNeedsInput',
            params: { threadId: parent, childThreadId, requests }
          })
        );
      }
    };
    const team = (value) => {
      children = new Set(
        (value.data || [value])
          .filter((g) => g.parentThreadId === parent && !g.closed)
          .flatMap((g) => g.workers.map((w) => w.threadId))
          .filter(Boolean)
      );
      if (lastAttention) attention(lastAttention);
    };
    const config = JSON.parse(fs.readFileSync(path.join(runtime, 'config.json'))),
      token = fs.readFileSync(path.join(runtime, 'access-token'), 'utf8').trim();
    const origin = `http://${config.webHost === '::1' ? '[::1]' : '127.0.0.1'}:${config.webPort}`;
    const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/api/live', encryptedProtocol, {
        origin,
        headers: { Authorization: 'Bearer ' + token },
        maxPayload: 4 * 1024 * 1024 + 65536
      }),
      channel = new SecureChannel('client');
    await new Promise((resolve, reject) => {
      let receiving = Promise.resolve(),
        queued = 0,
        queuedBytes = 0,
        closed = false,
        receivedFrames = 0,
        lastFrameBytes = 0,
        peakQueued = 0,
        phase = 'opening';
      const invalid = (reason = 'receive_failed') => {
        if (closed) return;
        closed = true;
        ws.close();
        console.error(
          JSON.stringify({
            stream: 'failed',
            reason,
            phase,
            receivedFrames,
            lastFrameBytes,
            peakQueued,
            queued,
            queuedBytes
          })
        );
        reject(Error('Invalid supervisor stream (' + reason + ').'));
      };
      const send = async (frame) => {
        const bytes = await channel.seal(frame);
        if (!closed) ws.send(bytes);
      };
      const deadline = setTimeout(() => {
        closed = true;
        ws.close();
        reject(Error('Supervisor event stream did not open.'));
      }, 10000);
      ws.once('error', (error) => {
        closed = true;
        clearTimeout(deadline);
        const reason =
          error?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
            ? 'frame_too_large'
            : 'transport_error';
        console.error(
          JSON.stringify({
            stream: 'failed',
            reason,
            phase,
            receivedFrames,
            lastFrameBytes,
            peakQueued,
            queued,
            queuedBytes
          })
        );
        reject(Error('Supervisor event stream unavailable (' + reason + ').'));
      });
      ws.on('open', async () => {
        try {
          const bytes = await channel.offer();
          if (!closed) ws.send(bytes);
        } catch {
          ws.close();
        }
      });
      ws.on('message', (bytes) => {
        if (closed) return;
        receivedFrames++;
        const size = bytes?.byteLength;
        lastFrameBytes = Number.isSafeInteger(size) ? size : 0;
        if (!Number.isSafeInteger(size) || size < 1) return invalid('invalid_frame_size');
        if (queued >= 256) return invalid('pending_frame_limit');
        if (queuedBytes + size > 32 * 1024 * 1024) return invalid('pending_byte_limit');
        queued++;
        queuedBytes += size;
        peakQueued = Math.max(peakQueued, queued);
        // The entire hello/decrypt/dispatch sequence must share one order.
        // Crypto.open() alone cannot protect the still-pending hello phase.
        receiving = receiving
          .then(async () => {
            if (closed) return;
            try {
              if (!channel.ready) {
                phase = 'handshake';
                await channel.handshake(bytes);
                if (closed) return;
                clearTimeout(deadline);
                await send({ id: 1, subscribe: parent });
                await send({
                  id: 2,
                  path: '/api/supervisors?parentThreadId=' + encodeURIComponent(parent)
                });
                await send({ id: 3, path: '/api/attention' });
                if (closed) return;
                console.log(JSON.stringify({ stream: 'connected', parentThreadId: parent }));
                return;
              }
              phase = 'decrypt';
              const frame = await channel.open(bytes),
                e = frame.event;
              if (closed) return;
              phase = 'projection';
              if (frame.id === 2 && frame.result) team(frame.result);
              if (frame.id === 3 && frame.result) attention(frame.result);
              if (e?.method === 'bridge/attention') attention(e.params);
              if (
                e?.params?.threadId === parent &&
                [
                  'bridge/supervisorActivity',
                  'bridge/childTranscript',
                  'bridge/childStreamLimit'
                ].includes(e.method)
              )
                console.log(
                  JSON.stringify({
                    method: e.method,
                    params: {
                      threadId: parent,
                      childThreadId: e.params.childThreadId,
                      state: e.params.state,
                      records: Array.isArray(e.params.items) ? e.params.items.length : undefined,
                      activity: e.params.output?.method
                    }
                  })
                );
              if (['bridge/supervisorChanged', 'bridge/supervisorFault'].includes(e?.method)) {
                const value = structuredClone(e);
                if (value.params.group) team(value.params.group);
                if (value.params.group)
                  for (const w of value.params.group.workers) {
                    delete w.taskText;
                    delete w.pendingTask;
                  }
                console.log(JSON.stringify(value));
              }
            } catch {
              invalid(
                phase === 'projection'
                  ? 'projection_failed'
                  : phase === 'handshake'
                    ? 'handshake_failed'
                    : 'channel_open_failed'
              );
            }
          })
          .finally(() => {
            queued--;
            queuedBytes -= size;
          })
          .catch(() => invalid('receive_failed'));
      });
      ws.once('close', () => {
        closed = true;
        clearTimeout(deadline);
        resolve();
      });
    });
    return;
  }
  let value = {};
  if (options['--input'])
    value = JSON.parse(
      readProtectedFile(path.resolve(options['--input']), loadStorageCipher(runtime))
    );
  if (action !== 'start' && !parent) throw Error('Choose --parent for this action.');
  if (['start', 'reopen', 'add', 'prompt', 'stop'].includes(action) && !options['--input'])
    throw Error(
      'Provide an encrypted --input file. Prompts are never accepted on the command line.'
    );
  if (
    options['--input'] &&
    (typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(value.requestId))
  )
    throw Error(
      'The encrypted request must retain its original requestId for safe reconciliation.'
    );
  value.requestId ??= crypto.randomUUID();
  const endpoint = action === 'start' ? '/api/supervisors' : `/api/supervisors/${parent}/${action}`;
  const result = await localDeviceRequest(runtime, endpoint, value);
  if (result.workers)
    for (const w of result.workers) {
      delete w.taskText;
      delete w.pendingTask;
    }
  console.log(JSON.stringify(result, null, 2));
}

export function prepareSupervisorRequest(
  runtime,
  body,
  { cipher, parentThreadId = process.env.CODEX_THREAD_ID } = {}
) {
  validateInput(body);
  const value = structuredClone(body);
  value.requestId ??= crypto.randomUUID();
  if (typeof value.requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(value.requestId))
    throw Error('Retain a valid original supervisor requestId.');
  if (value.activation === 'bridge-supervisor') {
    value.parentThreadId ??= parentThreadId;
    checkId(value.parentThreadId);
  }
  const file = path.join(
    fs.realpathSync(runtime),
    'supervisor-request-' + crypto.randomUUID() + '.cbe'
  );
  const preparedCipher = cipher || loadStorageCipher(runtime);
  new UploadLifecycle({
    runtime: fs.realpathSync(runtime),
    cipher: preparedCipher
  }).pinReferences(value);
  writeProtectedFile(file, Buffer.from(JSON.stringify(value)), preparedCipher, { exclusive: true });
  return { requestId: value.requestId, input: file };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  supervisorMain().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
