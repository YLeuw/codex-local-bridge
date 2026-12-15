import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { FormAttempts } from '../public/form-attempts.js';

for (const action of ['update', 'cancel']) {
  test('schedule ' + action + ' retires a confirmed conflict but preserves ambiguous delivery', async () => {
    const url = '/api/schedules/fixture/' + action;
    const bodies = [];
    const forms = new FormAttempts(async (_, body) => {
      bodies.push(body);
      if (body.expectedRevision === 'old')
        throw Object.assign(Error('Changed'), { status: 409, code: 'schedule_revision_conflict' });
      if (bodies.length === 2)
        throw Object.assign(Error('Unknown'), { status: 409, code: 'delivery_unknown' });
      return { scheduleId: 'fixture' };
    }, randomUUID);
    const submit = expectedRevision => forms.submit(url, { expectedRevision }, { entity: 'schedule:fixture' });
    await assert.rejects(submit('old'), { code: 'schedule_revision_conflict' });
    assert.equal(forms.size, 0, 'a stale form should not permanently block page updates');
    await assert.rejects(submit('current'), { code: 'delivery_unknown' });
    assert.equal(forms.size, 1);
    await submit('current');
    assert.deepEqual(bodies[1], bodies[2]);
    assert.notEqual(bodies[0].requestId, bodies[1].requestId);
    assert.equal(forms.size, 0);
  });
}
