import { createHash } from 'node:crypto';
import { HttpError } from './journal.mjs';
import { checkId, checkText } from './validation.mjs';

// Usage and updatedAt change while work runs. Only bind fields that identify
// the goal or affect what an operator is about to change.
export function goalRevision(threadId, goal) {
  if (
    !goal ||
    goal.threadId !== threadId ||
    !Number.isSafeInteger(goal.createdAt) ||
    typeof goal.objective !== 'string' ||
    typeof goal.status !== 'string'
  )
    return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        threadId,
        goal.createdAt,
        goal.objective,
        goal.tokenBudget ?? null,
        goal.status
      ])
    )
    .digest('hex');
}

const conflict = () =>
  new HttpError(
    409,
    'This goal changed. Review the current goal before trying again.',
    'goal_revision_conflict'
  );
const uncertain = () =>
  new HttpError(
    503,
    'The goal change could not be confirmed. Check this chat before trying again.',
    'delivery_unknown'
  );

export class GoalControls {
  #pending = new Map();
  constructor(service) {
    this.service = service;
  }

  async change(id, input) {
    checkId(id);
    const body = structuredClone(input);
    const service = this.service;
    const epoch = () => service.rpc.epochFor?.(id) ?? service.rpc.epoch;
    const owner = epoch();
    let dispatched = false;
    const verify = () => {
      if (service.disposed || epoch() !== owner) throw dispatched ? uncertain() : conflict();
    };
    const run = async () => {
      verify();
      await service.attach(id);
      verify();
      const { action, expectedRevision, objective, tokenBudget } = body;
      if (!['edit', 'pause', 'resume', 'delete'].includes(action))
        throw new HttpError(400, 'Unknown goal action.');
      if (action === 'edit') {
        checkText(objective);
        if (tokenBudget != null && (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1))
          throw new HttpError(400, 'Enter a positive token budget.');
      }
      const target = action === 'pause' ? await service.activeTurn(id) : null;
      verify();
      const read = async () => {
        const { goal } = await service.rpc.request('thread/goal/get', { threadId: id });
        verify();
        return goal;
      };
      const original = await read();
      if (!expectedRevision || expectedRevision !== goalRevision(id, original)) throw conflict();
      const request = async (method, params) => {
        verify();
        dispatched = true;
        const result = await service.rpc.request(method, { threadId: id, ...params });
        verify();
        return result;
      };
      if (action === 'delete') {
        if (!(await request('thread/goal/clear', { origin: 'user' }))?.cleared) throw uncertain();
      } else {
        if (action === 'resume' && !['paused', 'blocked'].includes(original.status))
          throw conflict();
        const change =
          action === 'edit'
            ? { objective, ...(tokenBudget != null ? { tokenBudget } : {}) }
            : { status: action === 'resume' ? 'active' : 'paused' };
        const result = await request('thread/goal/set', { ...change, origin: 'user' });
        const expected = goalRevision(id, { ...original, ...change });
        if (goalRevision(id, result?.goal) !== expected) throw uncertain();
        if (action === 'resume' || target) {
          const current = await service.activeTurn(id);
          verify();
          if (goalRevision(id, await read()) !== expected) throw uncertain();
          if (action === 'resume') {
            const turn =
              current ||
              (
                await request('turn/start', {
                  input: [
                    {
                      type: 'text',
                      text: 'Resume work toward the existing active goal. Keep its full objective and verify completion before marking it complete.',
                      text_elements: []
                    }
                  ]
                })
              ).turn;
            if (!turn?.id) throw uncertain();
            return { threadId: id, turnId: turn.id, status: 'goal_resumed' };
          }
          if (target?.id && current?.id === target.id)
            await request('turn/interrupt', { turnId: target.id });
        }
      }
      return { threadId: id, status: action };
    };
    // Serialize the read and mutation across both web routes. Native clients
    // have no conditional-write API and can still change a goal independently.
    const prior = this.#pending.get(id);
    const pending = (prior || Promise.resolve()).then(run, run);
    this.#pending.set(id, pending);
    try {
      return await pending;
    } catch (error) {
      // Once a mutation leaves the Bridge, even a failed follow-up read
      // can mean the goal changed without its turn being confirmed.
      if (!dispatched || error?.code === 'delivery_unknown') throw error;
      const failure = uncertain();
      failure.cause = error;
      throw failure;
    } finally {
      if (this.#pending.get(id) === pending) this.#pending.delete(id);
    }
  }
}
