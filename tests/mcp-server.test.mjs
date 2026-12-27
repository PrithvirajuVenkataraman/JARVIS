import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { handleMcpMessage, negotiateMcpProtocol, MCP_LATEST_PROTOCOL } from '../api/_lib/mcp-server.js';
import { isMcpRequestBody } from '../api/_lib/security.js';
import mcpHandler from '../api/mcp.js';
import searchHandler from '../api/search.js';

function createMockRes() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        writableEnded: false,
        setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
        status(code) { this.statusCode = code; return this; },
        json(data) { this.body = data; this.writableEnded = true; return this; },
        write() {},
        end(data) { if (data) this.body = data; this.writableEnded = true; return this; }
    };
}
const rpcReq = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body });

test('MCP initialize negotiates protocol and advertises tools capability', async () => {
    const { status, payload } = await handleMcpMessage(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
        { tools: [], callTool: async () => ({}) }
    );
    assert.equal(status, 200);
    assert.equal(payload.id, 1);
    assert.equal(payload.result.protocolVersion, '2025-03-26');
    assert.deepEqual(payload.result.capabilities, { tools: { listChanged: false } });
    assert.equal(payload.result.serverInfo.name, 'jarvis');
    assert.equal(negotiateMcpProtocol('1999-01-01'), MCP_LATEST_PROTOCOL);
    assert.equal(negotiateMcpProtocol(undefined), MCP_LATEST_PROTOCOL);
});

test('MCP ping, notifications, empty lists, unknown method', async () => {
    const opts = { tools: [{ name: 'x' }], callTool: async () => ({ content: [], isError: false }) };
    const ping = await handleMcpMessage({ jsonrpc: '2.0', id: 'p', method: 'ping' }, opts);
    assert.deepEqual(ping.payload.result, {});
    const note = await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, opts);
    assert.equal(note.status, 202);
    assert.equal(note.payload, null);
    const prompts = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'prompts/list' }, opts);
    assert.deepEqual(prompts.payload.result, { prompts: [] });
    const resources = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, opts);
    assert.deepEqual(resources.payload.result, { resources: [] });
    const unknown = await handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'sampling/createMessage' }, opts);
    assert.equal(unknown.payload.error.code, -32601);
    const badArgs = await handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'x', arguments: [] } }, opts);
    assert.equal(badArgs.payload.error.code, -32602);
});

test('MCP protocol bodies are recognised by the security gate', () => {
    for (const method of ['initialize', 'ping', 'tools/list', 'tools/call', 'prompts/list', 'resources/list', 'notifications/initialized']) {
        assert.equal(isMcpRequestBody({ method }), true, method);
    }
    assert.equal(isMcpRequestBody({ query: 'hello' }), false);
});

test('dedicated /api/mcp endpoint: handshake, list, ping, local tool', async () => {
    const initRes = createMockRes();
    await mcpHandler(rpcReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }), initRes);
    assert.equal(initRes.statusCode, 200);
    assert.equal(initRes.body.result.protocolVersion, '2025-06-18');

    const noteRes = createMockRes();
    await mcpHandler(rpcReq({ jsonrpc: '2.0', method: 'notifications/initialized' }), noteRes);
    assert.equal(noteRes.statusCode, 202);

    const listRes = createMockRes();
    await mcpHandler(rpcReq({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }), listRes);
    assert.equal(listRes.body.result.tools.length, 11);

    const callRes = createMockRes();
    await mcpHandler(rpcReq({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'music_theory', arguments: { operation: 'frequency', midi: 69 } } }), callRes);
    assert.equal(callRes.body.result.isError, false);
    assert.match(callRes.body.result.content[0].text, /440/);
});

test('legacy /api/search multiplex answers initialize and ping', async () => {
    const initRes = createMockRes();
    await searchHandler(rpcReq({ jsonrpc: '2.0', id: 9, method: 'initialize', params: { protocolVersion: '2024-11-05' } }), initRes);
    assert.equal(initRes.body.result.protocolVersion, '2024-11-05');
    const pingRes = createMockRes();
    await searchHandler(rpcReq({ jsonrpc: '2.0', id: 10, method: 'ping' }), pingRes);
    assert.deepEqual(pingRes.body.result, {});
});

test('lightweight MCP endpoint does not statically import the search engine', async () => {
    const source = await readFile(new URL('../api/mcp.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /from '\.\/search\.js'/);
    assert.match(source, /await import\('\.\/search\.js'\)/);
    assert.match(source, /retrievalOnly: true/);
    assert.match(source, /skipAutoDeepCrawl: true/);
});
