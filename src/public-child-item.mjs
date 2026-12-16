// @ts-check

/**
 * @typedef {Record<string, unknown> & {id: string}} Candidate
 * @typedef {{id:string, bridgeProjectedOrdinal?:number, bridgeLegacyId?:string,
 *   bridgeNativeId?:string, bridgeTurnId?:string}} Identity
 * @typedef {Identity & (
 *   {type:'agentMessage', text?:string, phase?:string} |
 *   {type:'plan', text?:string} |
 *   {type:'commandExecution', command?:string, aggregatedOutput?:string, status?:string, exitCode?:number} |
 *   {type:'fileChange', status?:string} |
 *   {type:'imageView'} |
 *   {type:'savedToolCall', toolTitle?:string, label?:string, status?:string, outputPreview?:string, imageCount?:number} |
 *   {type:'mcpToolCall', server?:string, tool?:string, status?:string} |
 *   {type:'dynamicToolCall', tool?:string, status?:string}
 * )} PublicChildItem
 */

/** @param {unknown} value */
export const bounded = (value) => (typeof value === 'string' ? value.slice(0, 18000) : undefined);

/** @param {unknown} value */
export const publicPhase = (value) =>
  value == null || value === 'commentary' || value === 'final' || value === 'final_answer';

/** @param {unknown} value @returns {value is Candidate} */
function eligible(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = /** @type {Record<string,unknown>} */ (value);
  if (
    typeof item.id !== 'string' ||
    !item.id ||
    typeof item.type !== 'string' ||
    item.hidden ||
    !publicPhase(item.channel) ||
    !publicPhase(item.phase)
  )
    return false;
  const request =
    /(?:^|[./])(?:request_user_input(?:_async)?|requestUserInput|request_approval|requestApproval)$/;
  return [item.tool, item.name].every(
    (name) => name == null || (typeof name === 'string' && !request.test(name))
  );
}

/** @param {unknown} n */
const integer = (n) => (typeof n === 'number' && Number.isSafeInteger(n) ? n : undefined);

/** @param {Candidate} item @returns {PublicChildItem | null} */
function display(item) {
  /** @type {Identity} */
  const identity = { id: item.id, bridgeProjectedOrdinal: integer(item.bridgeProjectedOrdinal) };
  for (const key of /** @type {const} */ (['bridgeLegacyId', 'bridgeNativeId', 'bridgeTurnId']))
    if (typeof item[key] === 'string') identity[key] = item[key];
  const type = item.type;
  const status = bounded(item.status);
  switch (type) {
    case 'agentMessage':
      return { ...identity, type, text: bounded(item.text), phase: bounded(item.phase) };
    case 'plan':
      return { ...identity, type, text: bounded(item.text) };
    case 'commandExecution':
      return {
        ...identity,
        type,
        status,
        command: bounded(item.command),
        aggregatedOutput: bounded(item.aggregatedOutput),
        exitCode: integer(item.exitCode)
      };
    case 'fileChange':
      return { ...identity, type, status };
    case 'imageView':
      return { ...identity, type };
    case 'savedToolCall':
      return {
        ...identity,
        type,
        status,
        toolTitle: bounded(item.toolTitle),
        label: bounded(item.label),
        outputPreview: bounded(item.outputPreview),
        imageCount: integer(item.imageCount)
      };
    case 'mcpToolCall':
      return { ...identity, type, status, server: bounded(item.server), tool: bounded(item.tool) };
    case 'dynamicToolCall':
      return { ...identity, type, status, tool: bounded(item.tool) };
    default:
      return null;
  }
}

/**
 * Recheck projected items because the history adapter can change identity and kind.
 * @param {unknown} raw
 * @param {(item:Candidate)=>unknown} [project]
 * @returns {PublicChildItem | null}
 */
export function visibleChildItem(raw, project) {
  if (!eligible(raw)) return null;
  const item = project ? project(raw) : raw;
  if (!eligible(item)) return null;
  const result = display(item);
  if (result)
    for (const [key, value] of Object.entries(result))
      if (value === undefined) Reflect.deleteProperty(result, key);
  return result;
}
