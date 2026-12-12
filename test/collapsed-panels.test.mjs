import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LiveState, promptSegment } from '../public/live-state.js';
import { validMediaId } from '../public/media-url.js';

// A small DOM surface keeps these presentation regressions account-free.
class Node {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.open = false;
    this.classList = { add() {}, toggle() {} };
  }
  get childNodes() {
    return this.children;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get nextSibling() {
    return this.parent?.children[this.parent.children.indexOf(this) + 1] || null;
  }
  append(...nodes) {
    for (const node of nodes) this.insertBefore(node, null);
  }
  insertBefore(node, before) {
    node.remove();
    const index = before ? this.children.indexOf(before) : this.children.length;
    assert.ok(index >= 0);
    this.children.splice(index, 0, node);
    node.parent = this;
  }
  remove() {
    if (this.parent) {
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    }
  }
  replaceChildren(...nodes) {
    for (const node of [...this.children]) node.remove();
    this.append(...nodes);
  }
  setAttribute(name, value) {
    this[name] = value;
  }
  querySelector(tag) {
    for (const child of this.children) {
      if (child.tagName === tag) return child;
      const match = child.querySelector(tag);
      if (match) return match;
    }
    return null;
  }
  scrollIntoView() {}
}
const document = { createElement: (tag) => new Node(tag) };
function browserClass(file, name, imports = {}) {
  const source = fs.readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
  return vm.runInNewContext(
    source.replace(/^import .*?;\r?\n/gm, '').replaceAll('export ', '') + '\n' + name,
    { document, ...imports }
  );
}

test('queue snapshots and accepted messages preserve the user-controlled collapsed state', () => {
  const QueuedMessagesView = browserClass('queue.js', 'QueuedMessagesView');
  const elements = Object.fromEntries(
    ['panel', 'list', 'count', 'help', 'more'].map((key) => [key, new Node()])
  );
  const view = new QueuedMessagesView({ ...elements });
  const row = { id: 'queued-one', input: [{ type: 'text', text: 'First prompt' }] };
  view.render({ queue: { data: [row] } });
  assert.equal(elements.panel.hidden, false);
  assert.equal(elements.list.children.length, 1);
  assert.equal(elements.panel.open, false, 'A nonempty queue must not open itself');
  view.accept({ id: 'accepted-two', input: [{ type: 'text', text: 'Second prompt' }] });
  assert.equal(elements.list.children.length, 2);
  assert.equal(elements.panel.open, false, 'A send receipt must not expand the queue');
  elements.panel.open = true;
  view.render({ queue: { data: [row, { id: 'queued-three', input: [] }] } });
  assert.equal(elements.panel.open, true, 'A live update must preserve deliberate expansion');
  elements.panel.open = false;
  view.render({
    queue: { data: [{ ...row, input: [{ type: 'text', text: 'Updated caption' }] }] }
  });
  assert.equal(elements.panel.open, false);
  elements.panel.open = true;
  view.clear();
  assert.equal(elements.panel.open, false, 'Leaving a chat resets expansion');
  assert.equal(elements.panel.hidden, true);
  assert.equal(elements.list.children.length, 0);
});

test('child chat output starts collapsed and refreshes preserve the reader’s expansion', async () => {
  const ChildChats = browserClass('child-chats.js', 'ChildChats', { LiveState, promptSegment });
  let revision = 1;
  const chats = new ChildChats({
    api: async () => ({
      items: [
        { item: { id: 'output-one', type: 'agentMessage', text: 'Visible result ' + revision } }
      ],
      revision: revision++,
      nextCursor: null
    }),
    notice: (message) => assert.fail(message)
  });
  const container = new Node();
  const entry = chats.mount(container, {
    kind: 'native',
    itemId: 'tool-one',
    threadId: 'child-one'
  });
  const details = entry.card.querySelector('details');
  assert.equal(details.open, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(entry.body.firstChild.firstChild.textContent, 'Visible result 1');
  assert.equal(details.open, false);
  details.open = true;
  await chats.refresh(entry);
  assert.equal(entry.body.firstChild.firstChild.textContent, 'Visible result 2');
  assert.equal(details.open, true);
  details.open = false;
  await chats.refresh(entry);
  assert.equal(details.open, false);
  const remounted = chats.mount(container, {
    kind: 'native',
    itemId: 'tool-one',
    threadId: 'child-one'
  });
  assert.equal(remounted, entry);
  assert.equal(details.open, false);
});

test('opening another chat closes existing detail panels before rendering its contents', async () => {
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function openThread(threadId) {');
  const end = source.indexOf("$('back').onclick", start);
  assert.ok(start >= 0 && end > start, 'The actual navigation function must be available');
  const panels = [new Node('details'), new Node('details'), new Node('details')];
  panels[0].open = panels[2].open = true;
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, new Node());
    return elements.get(id);
  };
  let selected;
  const context = {
    navigation: 0,
    validMediaId,
    leaveDraft: async () => {},
    childChats: { reset() {} },
    document: {
      querySelectorAll: (selector) => {
        assert.equal(selector, '#chat details');
        return panels;
      }
    },
    olderBacklog: [],
    attachments: { restore() {} },
    closeComposerOptions() {},
    state: {},
    items: new Map(),
    live: { reset() {} },
    renderedItems: new Map(),
    dirtyItems: new Set(),
    pendingRequests: new Map(),
    queuedMessages: { clear() {} },
    homeAttention: { render() {} },
    pushedQueue: null,
    viewGeneration: 0,
    historyPaged: true,
    loadingHistory: false,
    $,
    composerDrafts: {
      prepare(id) {
        selected = id;
      }
    },
    connectEvents() {},
    renderHeader() {},
    history: { replaceState() {} },
    socket: null,
    fallback: false,
    encodeURIComponent
  };
  vm.runInNewContext(source.slice(start, end) + '\nthis.openThread = openThread;', context);
  await context.openThread('next-chat');
  assert.equal(selected, 'next-chat');
  assert.equal(context.state.threadId, 'next-chat');
  assert.deepEqual(
    panels.map((panel) => panel.open),
    [false, false, false]
  );
});
