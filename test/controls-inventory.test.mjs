import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

test('unrelated extension inventory changes preserve the native connection while a native upgrade or removal refreshes it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-controls-inventory-'));
  t.after(() => {
    const real = fs.realpathSync(dir);
    assert.equal(path.dirname(real).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(real).startsWith('bridge-controls-inventory-'));
    fs.rmSync(real, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'bridge.json'), JSON.stringify({ install: dir }));
  let activations = 0;
  let native = {
      id: 'openai.chatgpt',
      isActive: true,
      activate() {
        activations++;
        return Promise.resolve();
      },
      extensionPath: path.join(dir, 'native-v1'),
      packageJSON: { name: 'chatgpt', publisher: 'openai', version: '1' }
    },
    changed,
    reconnect,
    client;
  const subscriptions = [];
  class Client extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.starts = 0;
      this.refreshes = 0;
      this.stops = 0;
      client = this;
    }
    start() {
      this.starts++;
    }
    refresh() {
      this.refreshes++;
    }
    stop() {
      this.stops++;
    }
  }
  const uri = (file) => ({ fsPath: file, toString: () => pathToFileURL(file).href });
  const vscode = {
    workspace: { isTrusted: true },
    Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
    extensions: {
      getExtension: (id) => {
        assert.equal(id, 'openai.chatgpt');
        return native;
      },
      onDidChange: (callback) => {
        changed = callback;
        return { dispose() {} };
      }
    },
    commands: {
      registerCommand: (_id, callback) => {
        reconnect = callback;
        return { dispose() {} };
      }
    },
    window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) }
  };
  const require = createRequire(new URL('../editor-owner/controls-extension.cjs', import.meta.url)),
    module = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(new URL('../editor-owner/controls-extension.cjs', import.meta.url), 'utf8'),
    {
      module,
      exports: module.exports,
      require: (name) =>
        name === 'vscode'
          ? vscode
          : name === './editor-host-client.cjs'
            ? { EditorHostClient: Client }
            : name === './native-queue-host.cjs'
              ? { NativeQueueHost: class {} }
              : name === path.join(dir, 'node_modules', 'ws')
                ? class {}
                : require(name)
    }
  );
  await module.exports.activate({
    extensionPath: dir,
    globalStorageUri: { fsPath: path.join(dir, 'profile/globalStorage/local.controls') },
    subscriptions
  });
  assert.equal(client.starts, 1);
  assert.equal(activations, 0, 'An already-active native extension must not be reactivated');
  changed();
  changed();
  assert.equal(
    client.refreshes,
    0,
    'Installing or removing unrelated helpers must not restart expensive discovery'
  );
  native = { ...native, packageJSON: { version: '2' } };
  changed();
  assert.equal(client.refreshes, 1);
  changed();
  assert.equal(client.refreshes, 1);
  native = { ...native, extensionPath: path.join(dir, 'native-v2') };
  changed();
  assert.equal(client.refreshes, 2);
  native = undefined;
  changed();
  assert.equal(client.refreshes, 3);
  changed();
  assert.equal(client.refreshes, 3);
  reconnect();
  assert.equal(client.refreshes, 4, 'The explicit reconnect command still works');
  subscriptions.forEach((value) => value.dispose());
  assert.equal(client.stops, 1);
});
