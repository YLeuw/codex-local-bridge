import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { BridgeService } from '../src/service.mjs';

const thread = 'synthetic-attachment';
function fixture(t, { perThread = true, initialEpoch = 'owner-A' } = {}) {
  const rpc = new EventEmitter(), calls = [], events = [];
  let ownerEpoch = initialEpoch;
  rpc.epoch = perThread ? 7 : initialEpoch;
  if (perThread) rpc.epochFor = () => ownerEpoch;
  rpc.request = (method, params) => {
    assert.equal(method, 'thread/resume');
    assert.equal(params.threadId, thread);
    return new Promise((resolve, reject) => calls.push({ resolve, reject, epoch: perThread ? ownerEpoch : rpc.epoch }));
  };
  const service = new BridgeService(rpc, { workspaces: [] });
  service.on('event', event => events.push(event));
  t.after(() => service.dispose());
  return {
    rpc, service, calls, events,
    attach: () => service.attach(thread).then(() => undefined, error => error),
    replace(epoch) {
      if (perThread) ownerEpoch = epoch; else rpc.epoch = epoch;
      rpc.emit('routeChanged', thread);
    }
  };
}
const settings = model => ({ model, reasoningEffort: 'high' });
const settingsEvents = f => f.events.filter(event => event.method === 'bridge/settingsChanged');

for (const options of [
  { perThread: true, initialEpoch: 'owner-A' },
  { perThread: true, initialEpoch: 0 },
  { perThread: false, initialEpoch: 0 }
]) {
  test(`late resume cannot publish across ${options.perThread ? 'per-thread' : 'fallback'} generation ${JSON.stringify(options.initialEpoch)}`, { timeout: 2000 }, async t => {
    const f = fixture(t, options), pending = f.attach();
    f.replace('owner-B'); f.calls[0].resolve(settings('synthetic-A'));
    assert.ok(await pending instanceof Error, 'stale attachment must refuse its waiting caller');
    assert.equal(f.service.settings.has(thread), false, 'late old-owner settings must not repopulate the chat');
    assert.equal(f.service.subscribed.has(thread), false, 'an old resume cannot certify the replacement writer');
    assert.equal(settingsEvents(f).length, 0, 'phone must not receive stale settings publication');
    const fresh = f.attach();
    assert.equal(f.calls.length, 2, 'replacement owner requires its own resume');
    f.calls[1].resolve(settings('synthetic-B')); await fresh;
    assert.equal(f.service.settings.get(thread).model, 'synthetic-B');
    assert.equal(f.service.subscribed.get(thread), 'owner-B');
  });
}

test('a late old-owner resume cannot overwrite a completed replacement attachment', { timeout: 2000 }, async t => {
  const f = fixture(t), old = f.attach(); f.replace('owner-B');
  const fresh = f.attach(); assert.equal(f.calls.length, 2);
  f.calls[1].resolve(settings('synthetic-B')); await fresh;
  f.calls[0].resolve(settings('synthetic-A')); await old;
  assert.equal(f.service.settings.get(thread).model, 'synthetic-B');
  assert.equal(settingsEvents(f).length, 1);
});

for (const options of [
  { perThread: true, initialEpoch: 0 },
  { perThread: true, initialEpoch: 'same-engine' },
  { perThread: false, initialEpoch: 0 }
]) {
  test(`unchanged ${options.perThread ? 'per-thread' : 'fallback'} generation ${JSON.stringify(options.initialEpoch)} retains attachment reuse`, { timeout: 2000 }, async t => {
    const f = fixture(t, options), pending = f.attach();
    // A route refresh alone does not establish a different native engine.
    f.replace(options.initialEpoch);
    f.calls[0].resolve(settings('synthetic-current')); await pending; await f.attach();
    assert.equal(f.calls.length, 1);
    assert.equal(f.service.settings.get(thread).model, 'synthetic-current');
    assert.equal(settingsEvents(f).length, 1);
  });
}

test('per-thread generation wins over unrelated fallback reconnect during attachment', { timeout: 2000 }, async t => {
  const f = fixture(t), pending = f.attach(); f.rpc.epoch++;
  f.calls[0].resolve(settings('synthetic-current')); await pending; await f.attach();
  assert.equal(f.calls.length, 1);
  assert.equal(f.service.settings.get(thread).model, 'synthetic-current');
});

test('retirement during resume prevents settings events and subscription resurrection', { timeout: 2000 }, async t => {
  const f = fixture(t), pending = f.attach(); f.service.dispose();
  f.calls[0].resolve(settings('synthetic-retired')); await pending;
  assert.equal(f.service.settings.has(thread), false);
  assert.equal(f.service.subscribed.has(thread), false);
  assert.equal(settingsEvents(f).length, 0);
});

test('a Plan change waiting on an old resume must not mutate the replacement owner', { timeout: 2000 }, async t => {
  const f = fixture(t), mutations = [], original = f.rpc.request;
  f.rpc.request = (method, params) => {
    if (method === 'thread/settings/update') { mutations.push(params); return Promise.resolve({}); }
    return original(method, params);
  };
  const changing = f.service.setPlanMode(thread, true).then(() => undefined, error => error);
  f.replace('owner-B'); f.calls[0].resolve(settings('synthetic-A'));
  const outcome = await changing;
  assert.deepEqual(mutations, [], 'an old attachment cannot authorize settings writes on B');
  assert.ok(outcome instanceof Error, 'caller must know the requested change was refused');
});

test('an old active-writer error cannot masquerade as the replacement owner refusing attachment', { timeout: 2000 }, async t => {
  const f = fixture(t), pending = f.attach(); f.replace('owner-B');
  f.calls[0].reject(Error('Another app holds the active writer lock'));
  const outcome = await pending;
  assert.ok(outcome instanceof Error);
  assert.notEqual(outcome.code, 'other_owner', 'Queue treats other_owner as permission to use the native route');
  assert.equal(f.service.subscribed.has(thread), false);
});

test('a later native settings notification wins over the same-owner resume snapshot', { timeout: 2000 }, async t => {
  const f = fixture(t), pending = f.attach();
  f.rpc.emit('notification', { method: 'thread/settings/updated', params: {
    threadId: thread, threadSettings: { model: 'synthetic-newer-native', effort: 'low' }
  } });
  f.calls[0].resolve(settings('synthetic-older-resume')); await pending;
  assert.equal(f.service.settings.get(thread).model, 'synthetic-newer-native');
  assert.equal(f.service.settings.get(thread).effort, 'low');
});

test('an already retired service refuses attachment without issuing resume', { timeout: 2000 }, async t => {
  const f = fixture(t); f.service.dispose();
  const pending = f.attach();
  // Resolve only if buggy code issued a request, so failure remains an assertion, not a fixture timeout.
  for (const call of f.calls) call.resolve(settings('synthetic-retired'));
  const outcome = await pending;
  assert.equal(f.calls.length, 0, 'retired service must not acquire a writer');
  assert.ok(outcome instanceof Error);
});
