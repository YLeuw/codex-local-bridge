import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';
import { LiveState, promptSegment } from '../public/live-state.js';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const functions = parse(source, { sourceType: 'module', ecmaVersion: 'latest' })
  .body.filter(
    (node) =>
      node.type === 'FunctionDeclaration' &&
      ['observeEnvelope', 'applyDetail', 'refreshDetail', 'loadHistory', 'receiveEvent'].includes(
        node.id.name
      )
  )
  .map((node) => source.slice(node.start, node.end))
  .join('\n');
const message = (id, text = id) => ({ id, type: 'userMessage', text });
const snapshot = (streamId, revision, items = []) => ({
  streamId,
  revision,
  items,
  nextCursor: streamId + '-cursor',
  historyView: 'saved'
});
function fixture() {
  const items = new Map(),
    live = new LiveState(items),
    reads = [];
  const button = {};
  const context = vm.createContext({
    items,
    live,
    promptSegment,
    viewGeneration: 1,
    loadingHistory: false,
    historyPaged: false,
    olderBacklog: [],
    pushedQueue: null,
    state: { threadId: 'fixture', detail: {} },
    itemObject: (x) => x.item || x,
    renderedItems: new Map(),
    queuedMessages: { render() {} },
    renderHeader() {},
    renderMessages() {},
    renderApprovals() {},
    renderStreamedMessages() {},
    subscribe: () => reads.push('subscribe'),
    $: () => button,
    api: (path) => new Promise((resolve) => reads.push({ path, resolve }))
  });
  vm.runInContext(functions, context);
  context.applyDetail(snapshot('old', 900, [message('obsolete'), message('same', 'old text')]));
  return { context, reads, button };
}
test('an empty revision-one snapshot retires paged items and cursors from the previous PC epoch', () => {
  const { context: c } = fixture();
  c.historyPaged = true;
  c.olderBacklog = [message('stale')];
  c.applyDetail(snapshot('new', 1));
  assert.equal(c.items.size, 0);
  assert.equal(c.olderBacklog.length, 0);
  assert.equal(c.state.historyCursor, 'new-cursor');
  assert.equal(c.live.revision, 1);
});
test('a late detail response cannot replace a restarted stream even with a larger revision', async () => {
  const { context: c, reads } = fixture();
  const old = c.refreshDetail();
  c.applyDetail(snapshot('new', 1, [message('same', 'current')]));
  reads[0].resolve(snapshot('old', 901, [message('same', 'late')]));
  await old;
  assert.equal(c.live.streamId, 'new');
  assert.deepEqual([...c.items.keys()], ['same']);
  assert.equal(c.items.get('same').text, 'current');
});
test('a history page in flight across restart cannot prepend or steal the new cursor', async () => {
  const { context: c, reads, button } = fixture();
  const old = c.loadHistory();
  c.applyDetail(snapshot('new', 1, [message('current')]));
  reads[0].resolve(snapshot('old', 902, [message('old-page')]));
  await old;
  assert.deepEqual([...c.items.keys()], ['current']);
  assert.equal(c.state.historyCursor, 'new-cursor');
  assert.equal(button.disabled, false);
  assert.equal(c.live.revision, 1);
});
test('a patch from a different PC run requests a full snapshot before merging', () => {
  const { context: c, reads } = fixture();
  c.receiveEvent({
    streamId: 'new',
    revision: 1,
    method: 'bridge/threadPatch',
    params: { threadId: 'fixture', detail: { items: [] } }
  });
  assert.deepEqual(reads, ['subscribe']);
  assert.equal(c.state.detail.streamId, 'old');
});

test('a delta before the first full head cannot append to text from another epoch', () => {
  const { context: c } = fixture();
  c.receiveEvent({
    streamId: 'new',
    revision: 3,
    method: 'item/agentMessage/delta',
    params: { threadId: 'fixture', itemId: 'same', delta: 'fresh' }
  });
  c.applyDetail(snapshot('new', 2, [message('second')]));
  assert.equal(c.items.get('same').text, 'fresh');
  assert.ok(c.items.has('second'));
});

test('same-epoch gaps allow current history and newer text to coexist', async () => {
  const { context: c, reads } = fixture();
  const page = c.loadHistory();
  c.applyDetail(snapshot('old', 940, [message('same', 'current')]));
  reads[0].resolve(snapshot('old', 903, [message('page')]));
  await page;
  assert.ok(c.items.has('page'));
  assert.equal(c.items.get('same').text, 'current');
  assert.equal(c.live.revision, 940);
});
