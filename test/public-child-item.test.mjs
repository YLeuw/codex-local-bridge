import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleChildItem, ChildOutputVisibility } from '../src/child-output.mjs';

const message = { id: 'one', type: 'agentMessage', text: 'Hello' };
test('the public projection requires a concrete, nonempty identity and a scalar kind', () => {
  for (const bad of [
    { id: '' },
    { type: ['agentMessage'] },
    { type: 'constructor' },
    { type: 'unknown' }
  ]) {
    assert.equal(visibleChildItem({ ...message, ...bad }), null);
    assert.equal(
      visibleChildItem(message, () => ({ ...message, ...bad })),
      null
    );
  }
});
test('a projection cannot reintroduce a question into live child output', () => {
  for (const tool of [['requestApproval'], { name: 'requestApproval' }]) {
    assert.equal(visibleChildItem({ ...message, type: 'dynamicToolCall', tool }), null);
  }
  const view = new ChildOutputVisibility();
  const project = () => ({
    id: 'one',
    type: 'dynamicToolCall',
    tool: 'functions.request_user_input_async'
  });
  assert.equal(view.admit('child', message, 'turn', project), null);
  assert.equal(view.admit('child', message, 'turn'), null);
});
test('a public tool contains only its own typed display fields', () => {
  const item = visibleChildItem({
    id: 'tool',
    type: 'commandExecution',
    command: 'sample',
    aggregatedOutput: 'x'.repeat(20000),
    exitCode: 'zero',
    text: 'unrelated',
    status: 7,
    arguments: { example: 'private' },
    path: 'local'
  });
  assert.equal(item.aggregatedOutput.length, 18000);
  assert.deepEqual(
    { ...item, aggregatedOutput: item.aggregatedOutput.slice(-1) },
    {
      id: 'tool',
      type: 'commandExecution',
      command: 'sample',
      aggregatedOutput: 'x'
    }
  );
  assert.deepEqual(visibleChildItem({ id: 'i', type: 'imageView', path: 'local', url: 'other' }), {
    id: 'i',
    type: 'imageView'
  });
});
