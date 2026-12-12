const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;

// Only the native empty tool-approval form is understood here. Generic forms,
// URL elicitations and future schemas must stay with their originating client.
export function mcpToolApproval(params) {
  if (!object(params) || params.mode !== 'form' || !text(params.serverName, 256)) return null;
  const meta = params._meta, schema = params.requestedSchema;
  if (!object(meta) || meta.codex_approval_kind !== 'mcp_tool_call'
      || !text(meta.tool_name, 256) || !object(meta.tool_params)
      || !text(params.message, 16384) || !object(schema) || schema.type !== 'object'
      || !object(schema.properties) || Object.keys(schema.properties).length
      || Object.keys(schema).some(key => !['type', 'properties'].includes(key))) return null;
  let argumentsText;
  try { argumentsText = JSON.stringify(meta.tool_params, null, 2); } catch { return null; }
  if (argumentsText.length > 65536) return null;
  if (meta.tool_description !== undefined && !text(meta.tool_description, 16384)) return null;
  return { server: params.serverName, tool: meta.tool_name, message: params.message,
    description: meta.tool_description, argumentsText };
}
