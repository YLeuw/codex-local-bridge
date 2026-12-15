import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { ROOT } from '../src/config.mjs';
import * as upstream from '../scripts/check-upstream.mjs';

const targets = JSON.parse(
  fs.readFileSync(new URL('../docs/compatibility-targets.json', import.meta.url))
);
test('the disposable runner gets each declared version exactly once from the maintained manifest', () => {
  const text = execFileSync(process.execPath, ['scripts/check-upstream.mjs', '--targets'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    stdio: 'pipe'
  });
  assert.deepEqual(
    text.trim().split(/\r?\n/),
    targets.codex.map((t) => t.version)
  );
});

test('target selection rejects an empty or excessive run and refuses mutable, repeated or unpinned versions', () => {
  const select = upstream.targetVersions;
  assert.equal(typeof select, 'function');
  const first = targets.codex[0];
  for (const codex of [
    [],
    [first, first],
    [{ ...first, version: 'latest' }],
    [{ ...first, version: '1.2.3\nother' }],
    [{ ...first, npmIntegrity: '' }],
    Array.from({ length: 5 }, (_, i) => ({ ...first, version: '1.0.' + i }))
  ]) {
    assert.throws(() => select({ ...targets, codex }), /target/i);
  }
  assert.deepEqual(select({ ...targets, codex: [{ ...first, version: '1.2.3' }] }), ['1.2.3']);
});
