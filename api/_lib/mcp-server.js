// Stateless MCP (Streamable HTTP) protocol layer shared by the
// lightweight /api/mcp endpoint and the legacy /api/search multiplex.
// No session is stored: initialize negotiates a protocol version and
// every later request stands alone, which is what serverless allows
// for free and what current MCP clients accept from stateless servers.

export const MCP_PROTOCOL_VERSIONS = Object.freeze([
    '2024-11-05',
    '2025-03-26',
    '2025-06-18',
    '2025-11-25'
]);
export const MCP_LATEST_PROTOCOL = '2025-06-18';

const PROTOCOL_METHODS = new Set([
    'initialize',
    'ping',
    'tools/list',
    'tools/call',
    'prompts/list',
    'resources/list',
    'resources/templates/list'
]);

export function isMcpProtocolMethod(method) {
    const value = String(method || '');
    return PROTOCOL_METHODS.has(value) || value.startsWith('notifications/');
}

export function negotiateMcpProtocol(requested) {
    const value = String(requested || '').trim();
    return MCP_PROTOCOL_VERSIONS.includes(value) ? value : MCP_LATEST_PROTOCOL;
}

function rpcResult(id, result) {
    return { status: 200, payload: { jsonrpc: '2.0', id, result } };
}
function rpcError(id, code, message, status = 200) {
    return { status, payload: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } };
}

/**
 * Handle one MCP JSON-RPC message. `callTool(name, args)` must resolve
 * to an MCP tool result ({ content, isError, ... }); `tools` is the
 * advertised definition list. Returns { status, payload } where a
 * null payload means "202 Accepted, no body" (notifications).
 */
export async function handleMcpMessage(body, { tools = [], callTool } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return rpcError(null, -32600, 'Invalid Request: expected a single JSON-RPC object.', 400);
    }
    const method = String(body.method || '');
    const isNotification = !Object.hasOwn(body, 'id') || method.startsWith('notifications/');
    if (body.jsonrpc !== '2.0' || !method) {
        return rpcError(body.id ?? null, -32600, 'Invalid Request: jsonrpc "2.0" and method are required.', 400);
    }
    if (isNotification) {
        // notifications/initialized, notifications/cancelled, ... :
        // accepted and ignored; stateless server keeps no session.
        return { status: 202, payload: null };
    }
    const id = body.id;
    switch (method) {
        case 'initialize':
            return rpcResult(id, {
                protocolVersion: negotiateMcpProtocol(body.params?.protocolVersion),
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'jarvis', title: 'JARVIS', version: '1.0.0' },
                instructions: 'JARVIS live tools: web search/fetch, datetime, docs, dictionary, FX, packages, science literature, integrations and music theory. Results are live evidence; cite sources where provided.'
            });
        case 'ping':
            return rpcResult(id, {});
        case 'tools/list':
            return rpcResult(id, { tools });
        case 'prompts/list':
            return rpcResult(id, { prompts: [] });
        case 'resources/list':
            return rpcResult(id, { resources: [] });
        case 'resources/templates/list':
            return rpcResult(id, { resourceTemplates: [] });
        case 'tools/call': {
            const name = String(body.params?.name || '').trim();
            if (!name) return rpcError(id, -32602, 'Invalid params: tool name is required.');
            const args = body.params?.arguments ?? {};
            if (!args || typeof args !== 'object' || Array.isArray(args)) {
                return rpcError(id, -32602, 'Invalid params: arguments must be an object.');
            }
            const result = await callTool(name, args);
            return rpcResult(id, result);
        }
        default:
            return rpcError(id, -32601, `Method not found: ${method}`);
    }
}
