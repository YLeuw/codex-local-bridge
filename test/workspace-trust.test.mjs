import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const root = new URL('../editor-owner/', import.meta.url);
for (const file of ['package.json', 'controls-package.json']) {
  const manifest = JSON.parse(fs.readFileSync(new URL(file, root)));
  test(manifest.name + ' explicitly declines Restricted Mode', () => {
    assert.equal(manifest.capabilities?.untrustedWorkspaces?.supported, false);
  });

  for (const isTrusted of [false, undefined]) {
    test(manifest.name + ' stays inactive when workspace trust is ' + isTrusted, async () => {
      const entry = new URL(manifest.main, root);
      const load = createRequire(entry);
      const api = new Proxy(
        { workspace: { isTrusted } },
        {
          get(object, key) {
            assert.equal(key, 'workspace', 'only the trust check may run');
            return object[key];
          }
        }
      );
      const extension = {};
      vm.runInNewContext(fs.readFileSync(entry, 'utf8'), {
        exports: extension,
        require: (name) => (name === 'vscode' ? api : load(name))
      });
      await extension.activate(
        new Proxy(
          {},
          {
            get() {
              assert.fail('activation touched extension state before establishing trust');
            }
          }
        )
      );
    });
  }
}
