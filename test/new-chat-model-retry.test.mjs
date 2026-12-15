import test from 'node:test';
import assert from 'node:assert/strict';
import { installModelControls } from '../public/model-controls.js';

test('reopening an unfinished chat preserves the selected model and nondefault effort through catalogue refresh', async t => {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: '', open: true, options: [], addEventListener() {},
      replaceChildren() { this.options = []; this.value = ''; },
      append(option) { this.options.push(option); }
    });
    return elements.get(id);
  };
  const original = globalThis.document;
  globalThis.document = { getElementById: element, createElement: () => ({}) };
  t.after(() => { if (original) globalThis.document = original; else delete globalThis.document; });
  const controls = installModelControls({ api: async () => ({ data: [{
    model: 'synthetic', displayName: 'Synthetic', defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }]
  }] }) });
  await controls.prepareNew();
  element('new-model-select').value = 'synthetic';
  element('new-model-select').onchange();
  element('new-effort-select').value = 'high';
  const expected = { model: 'synthetic', effort: 'high' };
  const refreshing = controls.prepareNew();
  assert.deepEqual(controls.newSelection(), expected);
  await refreshing;
  assert.deepEqual(controls.newSelection(), expected);
});
