import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { OwnerHub, RoutedRpc } from '../src/owner-hub.mjs';
import { BridgeService } from '../src/service.mjs';

async function fixture(t) {
  const server = http.createServer(),
    hub = new OwnerHub(server, 'synthetic-stop-owner'),
    sockets = [];
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fallback = new EventEmitter();
  fallback.epoch = 1;
  fallback.ready = true;
  fallback.request = async () => {
    throw Error('Synthetic fixture cannot use a model backend');
  };
  const rpc = new RoutedRpc(fallback, hub),
    service = new BridgeService(rpc, { workspaces: [] });
  t.after(() => {
    service.dispose();
    rpc.dispose();
    for (const ws of sockets) ws.terminate();
    hub.close();
    server.close();
  });
  return {
    service,
    rpc,
    async connect(
      ownerId,
      turnId,
      holdGoal = false,
      {
        holdSet = false,
        holdRead = false,
        holdTurns = false,
        holdInterrupt = false,
        threads = ['target']
      } = {}
    ) {
      const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/owner`, {
        headers: { Authorization: 'Bearer synthetic-stop-owner' }
      });
      sockets.push(ws);
      await once(ws, 'open');
      const requests = [];
      let held, observed, heldSet, observedSet, heldRead, observedRead, heldTurns, observedTurns;
      let heldInterrupt, observedInterrupt;
      const goalObserved = new Promise((resolve) => (observed = resolve));
      const setObserved = new Promise((resolve) => (observedSet = resolve));
      const readObserved = new Promise((resolve) => (observedRead = resolve));
      const turnsObserved = new Promise((resolve) => (observedTurns = resolve));
      const interruptObserved = new Promise((resolve) => (observedInterrupt = resolve));
      const reply = (frame, result) =>
        ws.send(JSON.stringify({ type: 'reply', id: frame.id, result }));
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (frame.type !== 'request') return;
        requests.push(frame);
        if (frame.method === 'thread/goal/get' && holdGoal) {
          held = frame;
          observed();
          return;
        }
        if (frame.method === 'thread/goal/set' && holdSet) {
          heldSet = frame;
          observedSet();
          return;
        }
        if (frame.method === 'thread/read' && holdRead) {
          heldRead = frame;
          observedRead();
          return;
        }
        if (frame.method === 'thread/turns/list' && holdTurns) {
          heldTurns = frame;
          observedTurns();
          return;
        }
        if (frame.method === 'turn/interrupt' && holdInterrupt) {
          heldInterrupt = frame;
          observedInterrupt();
          return;
        }
        let result = {};
        if (frame.method === 'thread/goal/get') result = { goal: { status: 'active' } };
        if (frame.method === 'thread/read')
          result = { thread: { id: 'target', status: { type: 'active' } } };
        if (frame.method === 'thread/turns/list')
          result = { data: [{ id: turnId, status: 'inProgress' }] };
        reply(frame, result);
      });
      const changed = once(hub, 'routeChanged');
      ws.send(JSON.stringify({ type: 'hello', ownerId, threads }));
      await changed;
      return {
        ws,
        requests,
        goalObserved,
        setObserved,
        readObserved,
        turnsObserved,
        interruptObserved,
        releaseGoal() {
          reply(held, { goal: { status: 'active' } });
        },
        releaseSet() {
          reply(heldSet, {});
        },
        releaseRead(status) {
          reply(heldRead, { thread: { id: 'target', status: { type: status } } });
        },
        releaseTurns() {
          reply(heldTurns, { data: [{ id: turnId, status: 'inProgress' }] });
        },
        releaseInterrupt() {
          reply(heldInterrupt, {});
        }
      };
    },
    async claim(owner) {
      const changed = once(hub, 'routeChanged');
      owner.ws.send(JSON.stringify({ type: 'claim', threadId: 'target' }));
      await changed;
    },
    async native(owner, message) {
      owner.ws.send(JSON.stringify({ type: 'native', message }));
      const pong = once(owner.ws, 'pong');
      owner.ws.ping();
      await pong;
    }
  };
}
const mutations = (owner) =>
  owner.requests.filter((frame) => ['thread/goal/set', 'turn/interrupt'].includes(frame.method));
for (const transition of ['unchanged', 'replacement', 'A-B-A']) {
  test(
    `Stop pending goal observation stays within its admitted owner lifetime: ${transition}`,
    { timeout: 4000 },
    async (t) => {
      const f = await fixture(t),
        a = await f.connect('synthetic-A', 'original-A-turn', true);
      f.service.active.set('target', { id: 'original-A-turn' });
      const stopping = f.service.stop('target', 'original-A-turn').then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await a.goalObserved;
      let b;
      if (transition !== 'unchanged') {
        b = await f.connect('synthetic-B', 'replacement-B-turn');
        if (transition === 'A-B-A') await f.claim(a);
      }
      a.releaseGoal();
      const outcome = await stopping;
      if (transition === 'unchanged') {
        assert.equal(outcome.error, undefined);
        assert.deepEqual(
          mutations(a).map((frame) => frame.method),
          ['thread/goal/set', 'turn/interrupt']
        );
        assert.equal(outcome.value.turnId, 'original-A-turn');
      } else {
        assert.deepEqual(
          mutations(b),
          [],
          'A late observation must not pause or interrupt the replacement owner'
        );
        assert.deepEqual(
          mutations(a),
          [],
          'Returning A must not revive authority of the pre-handoff Stop'
        );
        assert.ok(
          outcome.error instanceof Error,
          'A stale Stop must reject rather than report success'
        );
      }
    }
  );
}

test(
  'Stop cannot mutate after service disposal while its goal observation waits',
  { timeout: 4000 },
  async (t) => {
    const f = await fixture(t),
      a = await f.connect('synthetic-A', 'original-A-turn', true);
    f.service.active.set('target', { id: 'original-A-turn' });
    const stopping = f.service.stop('target', 'original-A-turn').then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    await a.goalObserved;
    f.service.dispose();
    a.releaseGoal();
    const outcome = await stopping;
    assert.deepEqual(
      mutations(a),
      [],
      'Disposed service must not pause a goal or interrupt after its old read completes'
    );
    assert.ok(outcome.error instanceof Error);
  }
);

for (const transition of ['unchanged', 'replacement', 'A-B-A', 'disposed']) {
  test(
    `An admitted goal pause does not authorize later Stop work after ${transition}`,
    { timeout: 4000 },
    async (t) => {
      const f = await fixture(t),
        a = await f.connect('synthetic-A', 'original-A-turn', false, { holdSet: true });
      f.service.active.set('target', { id: 'original-A-turn' });
      const stopping = f.service.stop('target', 'original-A-turn').then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await a.setObserved;
      assert.deepEqual(
        mutations(a).map((frame) => frame.method),
        ['thread/goal/set'],
        'Original owner pause was legitimately admitted before handoff'
      );
      let b;
      if (transition === 'disposed') f.service.dispose();
      else if (transition !== 'unchanged') {
        // A replacement connection can still expose the same persisted turn ID.
        // The ID alone does not revive permission from a different owner lifetime.
        b = await f.connect('synthetic-B', 'original-A-turn');
        if (transition === 'A-B-A') await f.claim(a);
      }
      a.releaseSet();
      const outcome = await stopping;
      if (transition === 'unchanged') {
        assert.equal(outcome.error, undefined);
        assert.deepEqual(
          mutations(a).map((frame) => frame.method),
          ['thread/goal/set', 'turn/interrupt']
        );
      } else {
        if (b)
          assert.deepEqual(
            mutations(b),
            [],
            'No post-handoff goal mutation or interrupt may reach replacement B'
          );
        assert.deepEqual(
          mutations(a).map((frame) => frame.method),
          ['thread/goal/set'],
          'Only the already-admitted pause may reach original A'
        );
        assert.ok(
          outcome.error instanceof Error,
          'Interrupted owner lifetime must reject the remaining Stop'
        );
        assert.equal(outcome.error.status, 503);
        assert.equal(
          outcome.error.code,
          'delivery_unknown',
          'An already-admitted pause must not be reported as a rejected unsent Stop'
        );
      }
    }
  );
}

test(
  'Another chat changing route does not cancel the original Stop lifetime',
  { timeout: 4000 },
  async (t) => {
    const f = await fixture(t),
      a = await f.connect('synthetic-A', 'original-A-turn', true);
    f.service.active.set('target', { id: 'original-A-turn' });
    const stopping = f.service.stop('target', 'original-A-turn');
    await a.goalObserved;
    const other = await f.connect('synthetic-unrelated', 'unrelated-turn', false, {
      threads: ['other-chat']
    });
    a.releaseGoal();
    const outcome = await stopping;
    assert.equal(outcome.turnId, 'original-A-turn');
    assert.deepEqual(
      mutations(a).map((frame) => frame.method),
      ['thread/goal/set', 'turn/interrupt']
    );
    assert.deepEqual(mutations(other), []);
  }
);

for (const stage of ['initial-read', 'post-pause-read']) {
  test(
    `Stale idle ${stage} cannot erase the replacement owner's active turn`,
    { timeout: 4000 },
    async (t) => {
      const f = await fixture(t),
        a = await f.connect('synthetic-A', 'original-A-turn', false, { holdRead: true });
      if (stage === 'post-pause-read') f.service.active.set('target', { id: 'original-A-turn' });
      const stopping = f.service.stop('target', 'original-A-turn').then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await a.readObserved;
      const b = await f.connect('synthetic-B', 'replacement-B-turn');
      await f.native(b, {
        method: 'turn/started',
        params: { threadId: 'target', turn: { id: 'replacement-B-turn', status: 'inProgress' } }
      });
      assert.equal(
        f.service.active.get('target')?.id,
        'replacement-B-turn',
        'New owner notification establishes the authoritative active cache'
      );
      a.releaseRead('idle');
      const outcome = await stopping;
      assert.equal(
        f.service.active.get('target')?.id,
        'replacement-B-turn',
        'Old idle read must not erase a newer owner active turn'
      );
      assert.deepEqual(mutations(b), []);
      assert.ok(outcome.error instanceof Error);
      if (stage === 'post-pause-read') {
        assert.equal(outcome.error.status, 503);
        assert.equal(outcome.error.code, 'delivery_unknown');
      }
    }
  );
}

test(
  'Stale active read cannot continue Stop discovery through the replacement owner',
  { timeout: 4000 },
  async (t) => {
    const f = await fixture(t),
      a = await f.connect('synthetic-A', 'original-A-turn', false, { holdRead: true });
    const stopping = f.service.stop('target', 'original-A-turn').then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    await a.readObserved;
    const b = await f.connect('synthetic-B', 'replacement-B-turn');
    a.releaseRead('active');
    const outcome = await stopping;
    assert.deepEqual(
      b.requests,
      [],
      'An A read must not authorize follow-up turn discovery or mutations on B'
    );
    assert.ok(outcome.error instanceof Error);
  }
);

for (const replacementCache of [false, true]) {
  test(
    `Guarded active turn lookup refuses an A turns reply after B replacement (cache ${replacementCache})`,
    { timeout: 4000 },
    async (t) => {
      const f = await fixture(t),
        a = await f.connect('synthetic-A', 'original-A-turn', false, { holdTurns: true });
      const epoch = f.rpc.epochFor('target');
      const assertCurrent = () => {
        if (f.rpc.epochFor('target') !== epoch) throw Error('Synthetic stale owner lookup');
      };
      const lookup = f.service.activeTurn('target', assertCurrent).then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await a.turnsObserved;
      const b = await f.connect('synthetic-B', 'replacement-B-turn');
      if (replacementCache)
        await f.native(b, {
          method: 'turn/started',
          params: { threadId: 'target', turn: { id: 'replacement-B-turn', status: 'inProgress' } }
        });
      a.releaseTurns();
      const result = await lookup;
      assert.ok(
        result.error instanceof Error,
        'A stale native turn result must reject rather than return old or replacement state'
      );
      assert.equal(result.value, undefined);
      assert.deepEqual(b.requests, []);
      if (replacementCache) assert.equal(f.service.active.get('target')?.id, 'replacement-B-turn');
    }
  );
}

for (const transition of ['replacement', 'A-B-A']) {
  test(
    `Confirmed original interrupt ACK settles only its original Stop after ${transition}`,
    { timeout: 4000 },
    async (t) => {
      const f = await fixture(t),
        a = await f.connect('synthetic-A', 'original-A-turn', false, { holdInterrupt: true });
      f.service.active.set('target', { id: 'original-A-turn' });
      const stopping = f.service.stop('target', 'original-A-turn').then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await a.interruptObserved;
      assert.deepEqual(
        mutations(a).map((frame) => frame.method),
        ['thread/goal/set', 'turn/interrupt']
      );
      const beforeReply = a.requests.length;
      const b = await f.connect('synthetic-B', 'replacement-B-turn');
      if (transition === 'A-B-A') await f.claim(a);
      a.releaseInterrupt();
      const outcome = await stopping;
      assert.equal(
        outcome.error,
        undefined,
        'An authoritative ACK from original A confirms the admitted original interrupt'
      );
      assert.deepEqual(outcome.value, {
        threadId: 'target',
        turnId: 'original-A-turn',
        status: 'stop_requested',
        goalPaused: true
      });
      assert.equal(
        a.requests.length,
        beforeReply,
        'Settling original ACK must not issue later discovery or mutations'
      );
      assert.deepEqual(b.requests, [], 'Original ACK cannot authorize follow-up actions on B');
    }
  );
}
