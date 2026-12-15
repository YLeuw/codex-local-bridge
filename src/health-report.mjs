const codes = new Set([
  'ready',
  'starting',
  'stopped',
  'missing',
  'unavailable',
  'partial',
  'unsupported',
  'uncertain',
  'stale',
  'failed',
  'conflict',
  'disabled',
  'review_required',
  'signed_out',
  'offline',
  'choice_required',
  'unconfigured',
  'pending',
  'contacted',
  'approved'
]);
const versions = (value) =>
  typeof value === 'string' &&
  /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-(?:alpha|beta|rc|dev)(?:\.\d{1,8})+)?$/.test(value)
    ? value
    : null;
const errorCodes = new Set([
  'not_checked',
  'web_ready',
  'web_stopped',
  'web_unreachable',
  'backend_ready',
  'backend_auth',
  'backend_unavailable',
  'native_partial',
  'native_missing',
  'native_unsupported',
  'tailscale_ready',
  'tailscale_missing',
  'tailscale_signed_out',
  'tailscale_offline',
  'tailscale_route_conflict',
  'tailscale_unavailable',
  'installation_ready',
  'installation_pending',
  'installation_damaged',
  'configuration_ready',
  'configuration_invalid',
  'storage_ready',
  'storage_review',
  'storage_failed',
  'watcher_ready',
  'watcher_stale',
  'phone_pending',
  'phone_contacted',
  'phone_approved',
  'phone_disabled',
  'port_conflict',
  'ownership_uncertain'
]);
const componentNames = [
  'web',
  'backend',
  'native',
  'tailscale',
  'installation',
  'configuration',
  'storage',
  'watchers',
  'phone'
];
// Read-only, bounded and deliberately discards all account identifiers.
export async function backendHealth(rpc) {
  if (!rpc?.ready) return { state: 'unavailable', code: 'backend_unavailable' };
  try {
    const value = await rpc.request('account/read', { refreshToken: false }, 2500);
    if (typeof value?.requiresOpenaiAuth !== 'boolean')
      return { state: 'partial', code: 'backend_auth' };
    if (value.requiresOpenaiAuth && !value.account)
      return { state: 'signed_out', code: 'backend_auth' };
    return { state: 'ready', code: 'backend_ready' };
  } catch {
    return { state: 'partial', code: 'backend_auth' };
  }
}
export function healthReport(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
  const components = {};
  for (const name of componentNames) {
    const item = input.components?.[name] || input[name] || {};
    components[name] = {
      state: codes.has(item.state) ? item.state : 'unavailable',
      code: errorCodes.has(item.code) ? item.code : 'not_checked'
    };
  }
  const storage =
    input.storage?.categories &&
    typeof input.storage.categories === 'object' &&
    !Array.isArray(input.storage.categories) &&
    Number.isSafeInteger(input.storage.totalBytes)
      ? storageReport(input.storage)
      : undefined;
  return {
    format: 1,
    ...(storage ? { storage } : {}),
    at: new Date().toISOString(),
    versions: {
      installed: versions(input.versions?.installed),
      running: versions(input.versions?.running),
      node: versions(
        typeof input.versions?.node === 'string' ? input.versions.node.replace(/^v/, '') : null
      ),
      ownerInstalled: versions(input.versions?.ownerInstalled),
      ownerRunning: versions(input.versions?.ownerRunning),
      controlsInstalled: versions(input.versions?.controlsInstalled),
      controlsRunning: versions(input.versions?.controlsRunning)
    },
    components
  };
}
export const healthActions = {
  web: 'Start Bridge or inspect the owned installation.',
  backend:
    'Open Codex in Microsoft VS Code and complete its native sign-in; use executable repair if it moved.',
  native:
    'Keep existing editor sessions. Install or reconnect a compatible companion when convenient.',
  tailscale: 'Open Tailscale, connect both devices, and recheck the selected private route.',
  installation: 'Recover the interrupted update or choose a verified payload.',
  configuration: 'Repair the active configuration; preserve its original credentials.',
  storage:
    'Check available disk space and protected backup integrity. Do not remove receipts to retry.',
  watchers: 'Reconnect observation; last good data is retained but may be stale.',
  phone: 'Scan the pairing QR and approve the browser key from this PC.'
};
export function healthDisplay(input) {
  const report = healthReport(input);
  return {
    ...report,
    components: Object.fromEntries(
      Object.entries(report.components).map(([name, value]) => [
        name,
        { ...value, action: ['ready', 'approved'].includes(value.state) ? '' : healthActions[name] }
      ])
    )
  };
}

function storageReport(input) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  if (!count(input.totalBytes) || !count(input.skipped) || typeof input.incomplete !== 'boolean')
    return undefined;
  const categories = {};
  for (const name of ['uploads', 'backups', 'diagnostics', 'state', 'other']) {
    const value = input.categories?.[name];
    if (
      !value ||
      !count(value.bytes) ||
      !count(value.files) ||
      !count(value.budgetBytes) ||
      typeof value.overBudget !== 'boolean'
    )
      return undefined;
    categories[name] = {
      bytes: value.bytes,
      files: value.files,
      budgetBytes: value.budgetBytes,
      overBudget: value.overBudget || value.bytes > value.budgetBytes
    };
  }
  if (Object.values(categories).reduce((sum, value) => sum + value.bytes, 0) !== input.totalBytes)
    return undefined;
  const forecast = input.backupForecast;
  const backupForecast =
    !input.incomplete &&
    !input.skipped &&
    count(forecast?.sourceBytes) &&
    forecast.sourceBytes > 0 &&
    forecast.sourceBytes <= input.totalBytes &&
    ['insufficient', 'low', 'room', 'unknown'].includes(forecast.space)
      ? { sourceBytes: forecast.sourceBytes, space: forecast.space }
      : undefined;
  const inspectedAt =
    typeof input.inspectedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.inspectedAt) &&
    Number.isFinite(Date.parse(input.inspectedAt)) &&
    new Date(input.inspectedAt).toISOString() === input.inspectedAt
      ? input.inspectedAt
      : undefined;
  return {
    categories,
    totalBytes: input.totalBytes,
    ...(backupForecast ? { backupForecast } : {}),
    incomplete: input.incomplete,
    skipped: input.skipped,
    ...(inspectedAt ? { inspectedAt } : {})
  };
}
