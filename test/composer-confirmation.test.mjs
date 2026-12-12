import test from 'node:test';
import assert from 'node:assert/strict';
import { ComposerAttempts } from '../public/composer-attempts.js';

function fixture() {
  let id = 0;
  const attempts = new ComposerAttempts(() => 'synthetic_request_' + ++id);
  const session = { version: 1 };
  const begin = () =>
    attempts.begin({
      threadId: 'chat_A',
      text: 'Synthetic message',
      attachments: ['photo_A'],
      mode: 'queue',
      capture: () => ({ session, text: 'Synthetic message', attachments: ['photo_A'] })
    });
  return { attempts, begin, session };
}
test('failed acknowledgment restores only the settled original as complete confirmation card without resend', () => {
  const { attempts, begin, session } = fixture(),
    original = begin();
  const body = original.body,
    capture = original.capture;
  attempts.success(original);
  assert.equal(attempts.size, 0);
  assert.equal(attempts.requireConfirmation(original), original);
  assert.equal(original.status, 'complete');
  assert.equal(attempts.size, 1);
  assert.deepEqual(attempts.forThread('chat_A'), [original]);
  assert.equal(original.body, body);
  assert.equal(original.capture, capture);
  assert.equal(Object.isFrozen(body.attachments), true);
  session.version = 2;
  assert.equal(capture.session.version, 2);
  assert.equal(attempts.retry(body.requestId), null);
  assert.equal(attempts.pendingFor('chat_A'), undefined);
  assert.equal(attempts.references('photo_A'), true);
  attempts.success(original);
  assert.equal(attempts.size, 0);
});
test('restoring old confirmation never steals newer same-text lookup or pending ownership', () => {
  const { attempts, begin } = fixture(),
    original = begin();
  attempts.success(original);
  const newer = begin();
  attempts.requireConfirmation(original);
  assert.equal(attempts.pendingFor('chat_A'), newer);
  assert.equal(attempts.find('chat_A', 'Synthetic message', ['photo_A'], 'queue'), newer);
  assert.equal(attempts.size, 2);
  attempts.success(original);
  assert.equal(attempts.pendingFor('chat_A'), newer);
  assert.equal(attempts.find('chat_A', 'Synthetic message', ['photo_A'], 'queue'), newer);
  assert.equal(attempts.size, 1);
});
test('foreign attempt cannot create a confirmation card or change another action', () => {
  const { attempts, begin } = fixture(),
    original = begin();
  const foreign = { ...original, body: { ...original.body } };
  assert.equal(attempts.requireConfirmation(foreign), null);
  assert.equal(attempts.pendingFor('chat_A'), original);
  assert.equal(attempts.size, 1);
});
