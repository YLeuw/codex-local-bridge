import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { testArguments } from '../scripts/run-tests.mjs';

const execute = promisify(execFile),
  runner = new URL('../scripts/run-tests.mjs', import.meta.url).href;
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'phone-test-runner-'));
  await fs.mkdir(path.join(root, 'test'));
  t.after(async () => {
    const resolved = await fs.realpath(root);
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('phone-test-runner-'));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return root;
}
function run(root, fixtureEnv = {}) {
  const env = { ...process.env, ...fixtureEnv };
  delete env.NODE_TEST_CONTEXT;
  return execute(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      'const {runTests} = await import(process.argv[1]); runTests(process.argv[2]);',
      '--',
      runner,
      root
    ],
    { env, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 }
  );
}

test('test discovery preserves every current test file and both CI platforms limit file concurrency', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const expected = (await fs.readdir(path.join(root, 'test')))
    .filter((name) => name.endsWith('.test.mjs'))
    .map((name) => path.join('test', name))
    .sort();
  assert.ok(expected.length >= 114);
  assert.deepEqual(testArguments(root, 'linux'), ['--test', '--test-concurrency=2', ...expected]);
  assert.deepEqual(testArguments(root, 'win32'), ['--test', '--test-concurrency=2', ...expected]);
});
test('zero test discovery fails the actual child runner instead of returning a false successful suite', async (t) => {
  const root = await fixture(t);
  await fs.writeFile(
    path.join(root, 'test', 'ignored.mjs'),
    'throw Error("must not run non-test files");'
  );
  await assert.rejects(run(root), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /No test\/\*\.test\.mjs files found/);
    return true;
  });
});
test('an actual assertion failure propagates through the runner unchanged and is executed only once', async (t) => {
  const root = await fixture(t),
    marker = path.join(root, 'executions.txt');
  await fs.writeFile(
    path.join(root, 'test', 'fails.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';test('independent consequential failure',()=>{fs.appendFileSync(process.env.PHONE_TEST_RUNNER_MARKER,'once\\n');assert.equal(1,2);});"
  );
  await assert.rejects(run(root, { PHONE_TEST_RUNNER_MARKER: marker }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /independent consequential failure/);
    assert.match(error.stdout, /fail 1/);
    return true;
  });
  assert.equal(await fs.readFile(marker, 'utf8'), 'once\n');
});
test('an actual passing test completes successfully through the same spawned runner', async (t) => {
  const root = await fixture(t);
  await fs.writeFile(
    path.join(root, 'test', 'passes.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';test('actual child assertion',()=>assert.equal(2+2,4));"
  );
  const result = await run(root);
  assert.match(result.stdout, /pass 1/);
  assert.match(result.stdout, /fail 0/);
});
