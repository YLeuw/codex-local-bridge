import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const body = parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body;
const renderer = body.find((node) => node.id?.name === 'renderMessages');

function fixture() {
  const children = [],
    frames = [],
    renderedItems = new Map();
  const panel = { scrollHeight: 1000, scrollTop: 25, clientHeight: 250 };
  const items = new Map(Array.from({ length: 10000 }, (_, n) => [String(n), { id: String(n) }]));
  const container = {
    children,
    insertBefore(node) {
      children.push(node);
    }
  };
  const ctx = vm.createContext({
    performance: { now: () => 0 },
    requestAnimationFrame: (fn) => frames.push(fn),
    $: (id) => (id === 'messages' ? panel : container),
    renderedItems,
    items,
    messageRender: 0,
    viewGeneration: 1,
    loadingHistory: true,
    messageNode: () => ({
      className: 'message',
      dataset: {},
      remove() {
        throw Error('stale cleanup');
      }
    })
  });
  vm.runInContext(source.slice(renderer.start, renderer.end), ctx);
  return { ctx, children, frames, panel, renderedItems };
}

test('large history yields to the browser and cannot write into the next chat', async () => {
  const { ctx, children, frames, panel } = fixture();
  const rendering = ctx.renderMessages(true);
  assert.ok(children.length > 0 && children.length <= 320);
  assert.equal(frames.length, 1);
  ctx.viewGeneration++;
  children.length = 0;
  panel.scrollTop = 42;
  frames.shift()();
  await rendering;
  assert.equal(children.length, 0);
  assert.equal(panel.scrollTop, 42);
  assert.equal(frames.length, 0);
});

test('one frame cannot consume the entire history even when the clock is coarse', async () => {
  const { ctx, children, frames } = fixture();
  const rendering = ctx.renderMessages(true);
  let previous = 0;
  while (frames.length) {
    assert.ok(children.length - previous <= 320);
    previous = children.length;
    frames.shift()();
    await Promise.resolve();
    await Promise.resolve();
  }
  await rendering;
  assert.equal(children.length, 10000);
  assert.equal(children[9999].dataset.item, '9999');
});
