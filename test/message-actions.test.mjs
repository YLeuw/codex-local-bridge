import test from 'node:test';
import assert from 'node:assert/strict';
import { installMessageActions } from '../public/message-actions.js';
function fixture() {
  const document = {};
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = document;
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = {};
      this.dataset = {};
      this.listeners = {};
      this.className = '';
      this.textContent = '';
      this.classList = {
        add: (name) => {
          this.className += ' ' + name;
        },
        remove: (name) => {
          this.className = this.className
            .split(' ')
            .filter((x) => x !== name)
            .join(' ');
        }
      };
    }
    set innerHTML(_) {
      throw Error('Message action markup cannot be interpreted');
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    append(...nodes) {
      for (const node of nodes) {
        node.remove();
        this.childNodes.push(node);
        node.parentNode = this;
      }
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
        this.parentNode = null;
      }
    }
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    }
    removeEventListener(name, fn) {
      if (this.listeners[name] === fn) delete this.listeners[name];
    }
  }
  document.createElement = (tag) => new Element(tag);
  document.createElementNS = (_, tag) => new Element(tag);
  const node = document.createElement('article'),
    walk = (node, predicate) => {
      if (predicate(node)) return node;
      for (const child of node.childNodes) {
        const found = walk(child, predicate);
        if (found) return found;
      }
    };
  return {
    node,
    find: (label) => walk(node, (n) => n.attributes['aria-label'] === label),
    byTag: (tag) => walk(node, (n) => n.tagName === tag.toUpperCase())
  };
}

test('user Copy reads the latest exact text and Edit requires an explicitly verified capability', async () => {
  const f = fixture(),
    copied = [],
    edits = [];
  const api = installMessageActions(f.node, {
    role: 'user',
    text: 'Old text',
    copy: (text) => {
      copied.push(text);
      return true;
    },
    onEdit: (value) => edits.push(value)
  });
  const copy = f.find('Copy message'),
    edit = f.find('Edit message');
  assert.equal(edit.disabled, true);
  assert.match(edit.title, /verified/);
  await edit.listeners.click();
  assert.deepEqual(edits, []);
  api.update({ text: 'Latest <unsafe> text\n', editable: true });
  await copy.listeners.click();
  await edit.listeners.click();
  assert.deepEqual(copied, ['Latest <unsafe> text\n']);
  assert.deepEqual(edits, [{}]);
  assert.equal(f.byTag('details'), undefined);
});
test('assistant Edit stays in an accessible ellipsis menu and unavailable capability keeps its reason', async () => {
  const f = fixture();
  let edits = 0;
  const api = installMessageActions(f.node, {
    role: 'assistant',
    text: 'A reply',
    onEdit: () => {
      edits++;
    }
  });
  assert.ok(f.find('More message actions'));
  const menu = f.byTag('details'),
    edit = f.find('Edit message');
  assert.ok(menu);
  api.update({ editable: false, reason: 'Native context changes are unavailable' });
  assert.equal(edit.disabled, true);
  assert.equal(edit.title, 'Native context changes are unavailable');
  const reason = menu.childNodes[1].childNodes[1];
  assert.equal(reason.textContent, edit.title);
  api.update({ editable: true });
  menu.open = true;
  await edit.listeners.click();
  assert.equal(edits, 1);
  assert.equal(menu.open, false);
});
test('image-only messages cannot copy text and withdrawing edit capability prevents later callbacks', async () => {
  const f = fixture();
  let copies = 0,
    edits = 0;
  const api = installMessageActions(f.node, {
    role: 'user',
    text: '',
    copy: () => {
      copies++;
    },
    onEdit: () => {
      edits++;
    }
  });
  const copy = f.find('Copy message'),
    edit = f.find('Edit message');
  assert.equal(copy.disabled, true);
  await copy.listeners.click();
  assert.equal(copies, 0);
  api.update({ text: 'Ready', editable: true });
  api.update({ editable: false, reason: 'The message changed' });
  await edit.listeners.click();
  assert.equal(edits, 0);
  assert.equal(edit.title, 'The message changed');
});
test('destroy or replacement removes owned handlers without changing message content', async () => {
  const f = fixture(),
    body = f.node.ownerDocument.createElement('p');
  body.textContent = 'Unmodified message';
  f.node.append(body);
  const first = installMessageActions(f.node, { role: 'user', text: 'Message' }),
    old = f.find('Copy message');
  const second = installMessageActions(f.node, { role: 'assistant', text: 'Reply' });
  assert.equal(old.listeners.click, undefined);
  assert.equal(f.node.childNodes.length, 2);
  assert.equal(body.textContent, 'Unmodified message');
  first.destroy();
  assert.ok(f.find('Copy message'));
  second.destroy();
  second.update({ text: 'Do not resurrect' });
  assert.equal(f.node.childNodes.length, 1);
  assert.equal(body.textContent, 'Unmodified message');
  assert.equal(f.find('Copy message'), undefined);
});
test('a rejected copy reports failure without invoking edit or changing source text', async () => {
  const f = fixture();
  let edited = false;
  installMessageActions(f.node, {
    role: 'user',
    text: 'Keep me',
    copy: () => Promise.reject(Error('Denied')),
    onEdit: () => {
      edited = true;
    }
  });
  const copy = f.find('Copy message');
  await copy.listeners.click();
  assert.equal(edited, false);
  assert.equal(copy.disabled, false);
  assert.equal(f.node.childNodes[0].childNodes.at(-1).textContent, 'Could not copy this message.');
});
test('copy-only views do not advertise a dead edit action or empty menu', () => {
  for (const role of ['user', 'assistant']) {
    const f = fixture();
    installMessageActions(f.node, { role, text: 'Ready' });
    assert.ok(f.find('Copy message'));
    assert.equal(Boolean(f.find('Edit message')), false);
    assert.equal(Boolean(f.find('More message actions')), false);
  }
});
