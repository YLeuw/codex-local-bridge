import test from 'node:test';
import assert from 'node:assert/strict';
import { validMediaId, threadMediaUrl } from '../public/media-url.js';

test('native images and protected draft previews keep the existing private media route', () => {
  assert.equal(threadMediaUrl('thread_A-1', 'item_B-2', 0), '/api/threads/thread_A-1/media/item_B-2/0');
  assert.equal(threadMediaUrl('thread_A-1', 'draft-image_3', 2), '/api/threads/thread_A-1/media/draft-image_3/2');
});

test('invalid path fragments cannot become media routes or run object coercion', () => {
  const invalid = ['', '..', 'a/b', 'a\\b', 'a?b', 'a#b', '<synthetic>', 'scheme:synthetic', 'a\n', 'a\r', 'a\0', 'a b', 'é', null, undefined, 7, {}, { toString() { throw Error('Must not coerce'); } }];
  for (const id of invalid) {
    assert.equal(validMediaId(id), false);
    assert.equal(threadMediaUrl(id, 'valid_item', 0), null);
    assert.equal(threadMediaUrl('valid_thread', id, 0), null);
  }
});

test('image offsets must be nonnegative safe integers, without coercion', () => {
  for (const index of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', null, undefined, {}])
    assert.equal(threadMediaUrl('valid_thread', 'valid_item', index), null);
  assert.equal(threadMediaUrl('valid_thread', 'valid_item', 1), '/api/threads/valid_thread/media/valid_item/1');
});
