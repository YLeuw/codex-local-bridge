import { copyText } from './message-content.js';

const installed = new WeakMap();
function icon(document, name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    name === 'copy'
      ? 'M9 8h10v13H9z M5 16H3V3h10v2'
      : 'm15 4 5 5 M4 20l5-1L21 7a2.1 2.1 0 0 0-5-3L4 16z'
  );
  svg.append(path);
  return svg;
}

export function installMessageActions(node, { role, text = '', onEdit, copy = copyText } = {}) {
  installed.get(node)?.destroy();
  const document = node.ownerDocument,
    toolbar = document.createElement('div'),
    copyButton = document.createElement('button'),
    editButton = document.createElement('button'),
    status = document.createElement('span');
  const user = role === 'user';
  toolbar.className = 'message-actions';
  toolbar.dataset.role = user ? 'user' : 'assistant';
  toolbar.setAttribute('aria-label', user ? 'Your message actions' : 'Codex message actions');
  copyButton.type = 'button';
  copyButton.className = 'message-action';
  copyButton.setAttribute('aria-label', 'Copy message');
  copyButton.append(icon(document, 'copy'));
  editButton.type = 'button';
  editButton.className = 'message-action';
  editButton.setAttribute('aria-label', 'Edit message');
  status.className = 'message-actions-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  toolbar.append(copyButton);
  let menu, reasonText;
  if (user && typeof onEdit === 'function') {
    editButton.append(icon(document, 'edit'));
    toolbar.append(editButton);
  } else if (typeof onEdit === 'function') {
    menu = document.createElement('details');
    menu.className = 'message-action-menu';
    const summary = document.createElement('summary'),
      panel = document.createElement('div');
    summary.className = 'message-action';
    summary.textContent = '•••';
    summary.setAttribute('aria-label', 'More message actions');
    summary.title = 'More message actions';
    panel.className = 'message-action-menu-panel';
    editButton.textContent = 'Edit';
    reasonText = document.createElement('p');
    reasonText.className = 'message-action-reason';
    panel.append(editButton, reasonText);
    menu.append(summary, panel);
    toolbar.append(menu);
  }
  toolbar.append(status);
  node.append(toolbar);
  node.classList.add('message-has-actions');
  let latestText = typeof text === 'string' ? text : '',
    editable = false,
    reason = 'Editing is not available until this chat’s native capability is verified.',
    copying = false,
    editing = false,
    destroyed = false,
    feedback = '';
  function render() {
    copyButton.disabled = copying || !latestText.trim();
    copyButton.title = !latestText.trim()
      ? 'This message has no text to copy'
      : feedback === 'copied'
        ? 'Copied'
        : feedback === 'failed'
          ? 'Copy failed'
          : 'Copy message';
    copyButton.dataset.copyState = feedback || 'idle';
    copyButton.childNodes[0].childNodes[0].setAttribute(
      'd',
      feedback === 'copied' ? 'm5 12 4 4L19 6' : 'M9 8h10v13H9z M5 16H3V3h10v2'
    );
    editButton.disabled = editing || !editable || typeof onEdit !== 'function';
    editButton.title = editButton.disabled
      ? reason || 'Editing is unavailable for this message'
      : 'Edit message';
    editButton.setAttribute('aria-description', editButton.disabled ? editButton.title : '');
    if (reasonText) {
      reasonText.textContent = editButton.disabled ? editButton.title : '';
      reasonText.hidden = !editButton.disabled;
    }
  }
  async function copyMessage() {
    if (destroyed || copyButton.disabled) return;
    const content = latestText;
    feedback = '';
    copying = true;
    render();
    try {
      const result = await copy(content);
      if (!destroyed) {
        status.textContent = result === false ? 'Could not copy this message.' : 'Message copied';
        feedback = result === false ? 'failed' : 'copied';
      }
    } catch {
      if (!destroyed) {
        status.textContent = 'Could not copy this message.';
        feedback = 'failed';
      }
    } finally {
      copying = false;
      if (!destroyed) render();
    }
  }
  async function editMessage() {
    if (destroyed || editButton.disabled) return;
    if (menu) menu.open = false;
    editing = true;
    render();
    try {
      await onEdit({});
    } catch {
      if (!destroyed) status.textContent = 'Could not open editing for this message.';
    } finally {
      editing = false;
      if (!destroyed) render();
    }
  }
  copyButton.addEventListener('click', copyMessage);
  editButton.addEventListener('click', editMessage);
  const api = {
    update(value = {}) {
      if (destroyed) return;
      if (Object.hasOwn(value, 'text')) {
        const nextText = typeof value.text === 'string' ? value.text : '';
        if (nextText !== latestText) {
          status.textContent = '';
          feedback = '';
        }
        latestText = nextText;
      }
      if (Object.hasOwn(value, 'editable')) editable = value.editable === true;
      if (Object.hasOwn(value, 'reason'))
        reason = typeof value.reason === 'string' ? value.reason : '';
      render();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      copyButton.removeEventListener('click', copyMessage);
      editButton.removeEventListener('click', editMessage);
      toolbar.remove();
      if (installed.get(node) === api) {
        installed.delete(node);
        node.classList.remove('message-has-actions');
      }
    }
  };
  installed.set(node, api);
  render();
  return api;
}
