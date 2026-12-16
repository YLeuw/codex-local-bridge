import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

for (const configGate of [false, true])
  test(
    'restored state refuses data and execution with ' +
      (configGate ? 'a configuration guard' : 'a marker guard'),
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-restore-gate-'));
      let child, backend;
      t.after(async () => {
        if (child && child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        }
        if (backend?.listening) await new Promise((resolve) => backend.close(resolve));
        const resolved = fs.realpathSync(root);
        if (
          path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
          !path.basename(resolved).startsWith('bridge-restore-gate-')
        )
          throw Error('Unexpected fixture');
        await fs.promises.rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      });
      for (const name of ['src', 'public', 'editor-owner'])
        fs.cpSync(name, path.join(root, name), { recursive: true });
      fs.copyFileSync('package.json', path.join(root, 'package.json'));
      fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction');
      const runtime = path.join(root, 'runtime');
      fs.mkdirSync(runtime);
      fs.mkdirSync(path.join(root, 'fake-codex'));
      fs.mkdirSync(path.join(root, 'fake-appdata'));
      let backendConnections = 0;
      backend = net.createServer((socket) => {
        backendConnections++;
        socket.destroy();
      });
      backend.listen(0, '127.0.0.1');
      await once(backend, 'listening');
      const web = net.createServer();
      web.listen(0, '127.0.0.1');
      await once(web, 'listening');
      const port = web.address().port;
      await new Promise((resolve) => web.close(resolve));
      const token = crypto.randomBytes(32).toString('base64url');
      fs.writeFileSync(path.join(runtime, 'access-token'), token);
      fs.writeFileSync(
        path.join(runtime, 'backend-token'),
        crypto.randomBytes(32).toString('base64url')
      );
      fs.writeFileSync(
        path.join(runtime, 'config.json'),
        JSON.stringify({
          codexPath: process.execPath,
          workspaces: [root],
          webHost: '127.0.0.1',
          webPort: port,
          backendHost: '127.0.0.1',
          backendPort: backend.address().port,
          restoreReviewRequired: configGate
        })
      );
      if (!configGate)
        fs.writeFileSync(
          path.join(runtime, 'restore-review.json'),
          JSON.stringify({ version: 1, backupId: 'fixture' })
        );
      child = spawn(process.execPath, ['src/server.mjs'], {
        cwd: root,
        env: {
          ...process.env,
          CODEX_HOME: path.join(root, 'fake-codex'),
          APPDATA: path.join(root, 'fake-appdata')
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', () => {});
      const deadline = Date.now() + 10000;
      while (!output.includes('listening on')) {
        if (child.exitCode !== null || Date.now() > deadline)
          throw Error('Fixture web server did not start');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const base = 'http://127.0.0.1:' + port,
        headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const status = await (await fetch(base + '/api/status', { headers })).json();
      assert.equal(status.restoreReviewRequired, true);
      assert.equal(status.backendReady, false);
      assert.deepEqual(status.workspaces, []);
      for (const [endpoint, method, body] of [
        ['/api/login', 'POST', { token }],
        ['/api/schedules', 'GET'],
        [
          '/api/threads/fixture/send',
          'POST',
          { requestId: crypto.randomUUID(), text: 'Must not execute', mode: 'queue' }
        ],
        ['/api/events', 'GET']
      ]) {
        const response = await fetch(base + endpoint, {
          method,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {})
        });
        assert.equal(response.status, 503);
        assert.equal((await response.json()).code, 'restore_review_required');
      }
      assert.equal(backendConnections, 0);
      assert.equal(fs.existsSync(path.join(runtime, 'backend.json')), false);
    }
  );
