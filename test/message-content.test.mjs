import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMessageContent, renderMessageContent, copyText } from '../public/message-content.js';

test('fenced commands retain exact code bytes while surrounding Markdown remains literal', () => {
  const parsed = parseMessageContent(
    '**Before**\r\n```powershell\r\n$Value = "<tag>"\r\n  Write-Output $Value\r\n```\r\n_After_'
  );
  assert.deepEqual(parsed, [
    { type: 'text', text: '**Before**\r\n' },
    {
      type: 'code',
      language: 'powershell',
      text: '$Value = "<tag>"\r\n  Write-Output $Value\r\n',
      closed: true
    },
    { type: 'text', text: '_After_' }
  ]);
});
test('only matching complete fences close code; shorter or mixed markers remain code text', () => {
  assert.deepEqual(parseMessageContent('````js\n```\n~~~\n<svg onload=alert(1)>\n````'), [
    { type: 'code', language: 'js', text: '```\n~~~\n<svg onload=alert(1)>\n', closed: true }
  ]);
  assert.equal(parseMessageContent('~~~text\none\n```\ntwo\n~~~~')[0].text, 'one\n```\ntwo\n');
});
test('an unfinished stream is copyable and becomes a closed block without corrupting literal inline backticks', () => {
  assert.deepEqual(parseMessageContent('Inline `code`\n~~~sh\nprintf "a"'), [
    { type: 'text', text: 'Inline `code`\n' },
    { type: 'code', language: 'sh', text: 'printf "a"', closed: false }
  ]);
  assert.equal(parseMessageContent('~~~sh\nprintf "a"\n~~~')[0].closed, true);
  assert.deepEqual(parseMessageContent('    ```js\nnot a fence'), [
    { type: 'text', text: '    ```js\nnot a fence' }
  ]);
  assert.deepEqual(parseMessageContent('```invalid`info\nx'), [
    { type: 'text', text: '```invalid`info\nx' }
  ]);
});
function dom() {
  const document = { activeElement: null };
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = document;
      this.childNodes = [];
      this.parentNode = null;
      this.dataset = {};
      this.style = {};
      this.attributes = {};
      this.listeners = {};
      this.value = '';
      this._text = '';
    }
    set innerHTML(_) {
      throw Error('Message HTML must never be interpreted');
    }
    get textContent() {
      return this._text + this.childNodes.map((n) => n.textContent).join('');
    }
    set textContent(value) {
      this._text = String(value);
      for (const n of this.childNodes) n.parentNode = null;
      this.childNodes = [];
    }
    get lastChild() {
      return this.childNodes.at(-1);
    }
    get isConnected() {
      return this === document.body || Boolean(this.parentNode?.isConnected);
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    append(...nodes) {
      for (const node of nodes) this.insertBefore(node, null);
    }
    insertBefore(node, before) {
      node.remove();
      const index = before ? this.childNodes.indexOf(before) : this.childNodes.length;
      this.childNodes.splice(index, 0, node);
      node.parentNode = this;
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
    focus() {
      document.activeElement = this;
    }
    select() {}
    setSelectionRange(start, end, direction) {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    }
  }
  document.createElement = (tag) => new Element(tag);
  document.body = new Element('body');
  return document;
}
test('safe DOM rendering keeps code inert and streaming retains the Copy button while copying current code only', async () => {
  const document = dom(),
    container = document.createElement('div');
  document.body.append(container);
  const copies = [];
  renderMessageContent(container, 'Before\n```html\n<img src=x onerror=alert(1)>', {
    copy: (text) => {
      copies.push(text);
      return true;
    }
  });
  const codeCard = container.childNodes[1],
    button = codeCard.childNodes[0].childNodes[1];
  assert.equal(codeCard.childNodes[1].childNodes[0].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(codeCard.dataset.closed, 'false');
  renderMessageContent(container, 'Before\n```html\n<img src=x onerror=alert(1)>\nsecond\n```', {
    copy: (text) => {
      copies.push(text);
      return true;
    }
  });
  assert.equal(container.childNodes[1], codeCard);
  assert.equal(codeCard.childNodes[0].childNodes[1], button);
  assert.equal(codeCard.dataset.closed, 'true');
  await button.listeners.click();
  assert.deepEqual(copies, ['<img src=x onerror=alert(1)>\nsecond\n']);
  assert.equal(codeCard.childNodes[2].textContent, 'Copied');
  assert.equal(button.textContent, 'Copied');
});
test('copy fallback runs synchronously inside the gesture and restores input focus and selection', async () => {
  const document = dom(),
    input = document.createElement('textarea');
  document.body.append(input);
  input.value = 'Private unfinished draft';
  input.setSelectionRange(2, 7, 'forward');
  input.focus();
  const calls = [];
  document.execCommand = (command) => {
    calls.push({ command, text: document.activeElement.value });
    return true;
  };
  const pending = copyText('Exact copied command', {
    document,
    window: { document, getSelection: () => null }
  });
  assert.deepEqual(calls, [{ command: 'copy', text: 'Exact copied command' }]);
  assert.equal(document.activeElement, input);
  assert.equal(input.value, 'Private unfinished draft');
  assert.equal(input.selectionStart, 2);
  assert.equal(input.selectionEnd, 7);
  assert.equal(document.body.childNodes.length, 1);
  assert.equal(await pending, true);
});
test('modern clipboard is invoked before yielding when synchronous copying is unavailable, with honest failure', async () => {
  const calls = [];
  const promise = copyText('Exact bytes', {
    window: {
      navigator: {
        clipboard: {
          writeText: (text) => {
            calls.push(text);
            return Promise.resolve();
          }
        }
      }
    }
  });
  assert.deepEqual(calls, ['Exact bytes']);
  assert.equal(await promise, true);
  assert.equal(
    await copyText('x', {
      window: { navigator: { clipboard: { writeText: () => Promise.reject(Error('Denied')) } } }
    }),
    false
  );
  assert.equal(await copyText('x', { window: {} }), false);
});
