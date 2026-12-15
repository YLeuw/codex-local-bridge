// Fences are parsed as data. Message markup is never interpreted as HTML.
export function parseMessageContent(text) {
  if (typeof text !== 'string') throw new TypeError('Message text must be a string.');
  const segments = [];
  let plain = '',
    block = null;
  for (const match of text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    if (!match[0]) continue;
    const [, line, ending] = match;
    if (block) {
      const closing = /^ {0,3}([`~]+)[ \t]*$/.exec(line);
      if (
        closing &&
        closing[1].length >= block.width &&
        [...closing[1]].every((char) => char === block.marker)
      ) {
        segments.push({ type: 'code', text: block.text, language: block.language, closed: true });
        block = null;
      } else block.text += line + ending;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!opening || (opening[1][0] === '`' && opening[2].includes('`'))) {
      plain += line + ending;
      continue;
    }
    if (plain) {
      segments.push({ type: 'text', text: plain });
      plain = '';
    }
    block = {
      marker: opening[1][0],
      width: opening[1].length,
      language: opening[2].trim().split(/\s+/, 1)[0].slice(0, 128),
      text: ''
    };
  }
  if (block)
    segments.push({ type: 'code', text: block.text, language: block.language, closed: false });
  if (plain) segments.push({ type: 'text', text: plain });
  return segments;
}

function copyWithSelection(text, document, window) {
  if (typeof document?.execCommand !== 'function' || !document.body) return false;
  const active = document.activeElement,
    selection = window?.getSelection?.();
  const ranges = [];
  for (let index = 0; index < (selection?.rangeCount || 0); index++)
    ranges.push(selection.getRangeAt(index).cloneRange());
  let inputSelection;
  try {
    if (typeof active?.selectionStart === 'number')
      inputSelection = [active.selectionStart, active.selectionEnd, active.selectionDirection];
  } catch {}
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.tabIndex = -1;
  field.setAttribute('aria-hidden', 'true');
  Object.assign(field.style, { position: 'fixed', left: '-9999px', top: '0', fontSize: '16px' });
  try {
    document.body.append(field);
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    field.remove();
    try {
      if (active?.isConnected !== false) active?.focus?.({ preventScroll: true });
      if (inputSelection) active.setSelectionRange(...inputSelection);
      if (selection) {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
    } catch {
      /* Copying must not move or replace a newer input. */
    }
  }
}

export async function copyText(
  text,
  { window = globalThis.window, document = window?.document } = {}
) {
  if (typeof text !== 'string') return false;
  // Both attempts start inside the caller's gesture. Safari may reject a
  // clipboard fallback started only after an asynchronous permission failure.
  if (copyWithSelection(text, document, window)) return true;
  try {
    if (typeof window?.navigator?.clipboard?.writeText !== 'function') return false;
    await window.navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const views = new WeakMap();
export function renderMessageContent(container, text, { copy = copyText } = {}) {
  const segments = parseMessageContent(text),
    document = container.ownerDocument;
  const previous = views.get(container) || [];
  const records = segments.map((segment, index) => {
    let record = previous[index];
    if (!record || record.type !== segment.type) {
      if (segment.type === 'text') record = { type: 'text', node: document.createElement('span') };
      else {
        const node = document.createElement('section'),
          header = document.createElement('div'),
          language = document.createElement('span'),
          button = document.createElement('button'),
          pre = document.createElement('pre'),
          code = document.createElement('code'),
          status = document.createElement('span');
        node.className = 'message-code';
        header.className = 'message-code-header';
        language.className = 'message-code-language';
        button.className = 'message-code-copy';
        button.type = 'button';
        button.textContent = 'Copy';
        pre.tabIndex = 0;
        status.className = 'message-code-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        header.append(language, button);
        pre.append(code);
        node.append(header, pre, status);
        record = { type: 'code', node, language, button, code, status };
        button.addEventListener('click', async () => {
          if (record.copying) return;
          record.copying = true;
          button.disabled = true;
          try {
            const result = await record.copy(record.text);
            status.textContent =
              result === false ? 'Could not copy. Select the code to copy it.' : 'Copied';
            button.textContent = result === false ? 'Copy failed' : 'Copied';
          } catch {
            status.textContent = 'Could not copy. Select the code to copy it.';
            button.textContent = 'Copy failed';
          } finally {
            record.copying = false;
            button.disabled = false;
          }
        });
      }
    }
    if (segment.type === 'text') {
      record.node.className = 'message-content-text';
      if (record.node.textContent !== segment.text) record.node.textContent = segment.text;
    } else {
      record.text = segment.text;
      record.copy = copy;
      record.node.dataset.closed = String(segment.closed);
      record.language.textContent = segment.language || 'Code';
      record.button.setAttribute(
        'aria-label',
        segment.language ? 'Copy ' + segment.language + ' code' : 'Copy code'
      );
      if (record.code.textContent !== segment.text) {
        record.code.textContent = segment.text;
        record.status.textContent = '';
        if (!record.copying) record.button.textContent = 'Copy';
      }
    }
    return record;
  });
  for (let index = 0; index < records.length; index++)
    if (container.childNodes[index] !== records[index].node)
      container.insertBefore(records[index].node, container.childNodes[index] || null);
  while (container.childNodes.length > records.length) container.lastChild.remove();
  views.set(container, records);
}

export async function copyTextPromise(
  promise,
  { window = globalThis.window, document = window?.document } = {}
) {
  const content = Promise.resolve(promise).then((text) => {
    if (typeof text !== 'string') throw Error('Copy requires loaded message text.');
    const BlobClass = window?.Blob || globalThis.Blob;
    return new BlobClass([text], { type: 'text/plain' });
  });
  // The pending native read must not become an unhandled rejection when this
  // browser cannot construct promise-backed clipboard items.
  content.catch(() => {});
  try {
    if (
      typeof window?.ClipboardItem !== 'function' ||
      typeof window?.navigator?.clipboard?.write !== 'function'
    )
      throw Error();
    const item = new window.ClipboardItem({ 'text/plain': content });
    // WebKit requires this call in the original click gesture, before the
    // source text's asynchronous read has resolved.
    const operation = window.navigator.clipboard.write([item]);
    if (!operation || typeof operation.then !== 'function') throw Error();
    await Promise.all([operation, content]);
    return true;
  } catch {
    throw Object.assign(
      Error('Copy is not ready in this browser. Load the message, then tap Copy again.'),
      { code: 'clipboard_async_unavailable' }
    );
  }
}
