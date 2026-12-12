import crypto from 'node:crypto';
import { HttpError } from './journal.mjs';
import { checkId } from './validation.mjs';

const conflict = () => new HttpError(409, 'Chat permissions or connection changed. Read the current permissions before retrying.');

function context(service, id) {
  checkId(id);
  const rpc = service.rpc, settings = service.settings.get(id);
  const epoch = rpc.epochFor?.(id) ?? rpc.epoch;
  const owner = rpc.hub?.routes.get(id);
  if (service.disposed || !settings || typeof settings.cwd !== 'string' || !settings.cwd ||
      service.subscribed.get(id) !== epoch)
    throw new HttpError(409, 'Permissions require an already loaded chat with current native settings.');
  const revision = crypto.createHash('sha256').update(JSON.stringify([id, epoch, settings])).digest('hex');
  const assertCurrent = () => {
    if (service.disposed || service.settings.get(id) !== settings ||
        (rpc.epochFor?.(id) ?? rpc.epoch) !== epoch || rpc.hub?.routes.get(id) !== owner ||
        service.subscribed.get(id) !== epoch) throw conflict();
  };
  return {settings, revision, assertCurrent, request: (method, params) => {
    assertCurrent();
    return owner ? rpc.hub.request(owner, method, params, 10000) : rpc.request(method, params, 10000);
  }};
}

async function catalogue(ctx) {
  const rows = new Map(), cursors = new Set();
  let cursor;
  for (let page = 0; page < 10; page++) {
    const result = await ctx.request('permissionProfile/list', {cwd:ctx.settings.cwd, limit:100, ...(cursor ? {cursor} : {})});
    ctx.assertCurrent();
    if (!Array.isArray(result?.data)) throw new HttpError(503, 'Codex permission profiles could not be loaded.');
    for (const row of result.data) {
      if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 200 ||
          typeof row.allowed !== 'boolean' || rows.has(row.id))
        throw new HttpError(503, 'Codex permission profiles could not be validated.');
      rows.set(row.id, {id:row.id, allowed:row.allowed, description:typeof row.description === 'string' ? row.description : null});
    }
    if (result.nextCursor == null) return [...rows.values()];
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor)) break;
    cursors.add(result.nextCursor);cursor = result.nextCursor;
  }
  throw new HttpError(503, 'Codex permission profiles did not finish loading.');
}

export async function permissionSnapshot(service, id) {
  const ctx = context(service, id);
  return {data:await catalogue(ctx), expectedRevision:ctx.revision, settings:ctx.settings};
}

export async function updatePermissions(service, id, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !['requestId','profileId','approvalPolicy','expectedRevision'].includes(key)) ||
      typeof body.profileId !== 'string' || !body.profileId || body.profileId.length > 200 ||
      !/^[a-f0-9]{64}$/.test(body.expectedRevision || '') ||
      (body.approvalPolicy !== undefined && !['untrusted','on-request','never'].includes(body.approvalPolicy)))
    throw new HttpError(400, 'Choose an allowed Codex permission profile and current revision.');
  const ctx = context(service, id);
  if (body.expectedRevision !== ctx.revision) throw conflict();
  const profiles = await catalogue(ctx);
  if (!profiles.some(row => row.id === body.profileId && row.allowed))
    throw new HttpError(400, 'That permission profile is unavailable or disallowed by Codex.');
  ctx.assertCurrent();
  await ctx.request('thread/settings/update', {threadId:id, permissions:body.profileId,
    ...(body.approvalPolicy === undefined ? {} : {approvalPolicy:body.approvalPolicy})});
  // Only native settings notifications confirm the effective result. Never
  // replace settings optimistically or retry an uncertain native mutation.
  service.emit('event', {method:'bridge/settingsChanged', params:{threadId:id}});
  return {threadId:id, status:'submitted', profileId:body.profileId};
}
