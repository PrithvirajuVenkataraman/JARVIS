import test from 'node:test';
import assert from 'node:assert/strict';

import {
    CONTEXT7_MCP_URL,
    DEEPWIKI_MCP_URL,
    MCP_TOOL_DEFINITIONS,
    callRemoteMcpTool,
    clearMcpToolCaches,
    detectStructuralTimeInPlaceIntent,
    executeContext7Docs,
    executeCurrencyFx,
    executeDatetimeContextTool,
    executeDeepWiki,
    executeDictionaryLookup,
    executeMcpToolCall,
    executePackageRegistryLookup,
    executeScienceLiteratureLookup,
    extractTopContext7LibraryId,
    isAllowedRemoteMcpUrl,
    listRemoteMcpTools,
    normalizeGitHubRepoName,
    parseMcpTransportPayload,
    planAndRunMcpToolsForQuery,
    resolvePlaceTimezone
} from '../api/_lib/mcp-tools.js';
import searchHandler from '../api/search.js';
import chatHandler from '../api/chat-groq.js';
import { dispatchToolCall } from '../app/tool-dispatcher.js';
import { isAuthorizedTool, REGISTERED_TOOLS, validateRoutingDecision } from '../api/_lib/llm-router.js';

function createMockRes() {
    const res = {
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
    return res;
}

test('MCP Transport, SSRF Protection, and Streamable HTTP SSE/JSON Parsing', async () => {
    assert.equal(isAllowedRemoteMcpUrl('https://mcp.context7.com/mcp'), true);
    assert.equal(isAllowedRemoteMcpUrl('https://mcp.deepwiki.com/mcp'), true);
    assert.equal(isAllowedRemoteMcpUrl('http://mcp.context7.com/mcp'), false);
    assert.equal(isAllowedRemoteMcpUrl('https://127.0.0.1/mcp'), false);
    assert.equal(isAllowedRemoteMcpUrl('https://169.254.169.254/latest/meta-data'), false);
    assert.equal(isAllowedRemoteMcpUrl('https://evil.example.com/mcp'), false);

    const ssePayload = [
        ': keepalive',
        'event: message',
        'data: {"jsonrpc":"2.0","id":1,"result":{"isError":false,"content":[{"type":"text","text":"SSE doc chunk"}]}}',
        '',
        'data: [DONE]'
    ].join('\n');
    const parsedSse = parseMcpTransportPayload(ssePayload, 'text/event-stream');
    assert.equal(parsedSse?.result?.content?.[0]?.text, 'SSE doc chunk');

    const parsedJson = parseMcpTransportPayload('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"demo"}]}}', 'application/json');
    assert.equal(parsedJson?.result?.tools?.[0]?.name, 'demo');
    assert.equal(parseMcpTransportPayload('not-json', 'application/json'), null);

    // Session handshake retry on 400 + mcp-session-id propagation
    const seenMethods = [];
    const seenSessionHeaders = [];
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        seenMethods.push(body.method);
        seenSessionHeaders.push(init.headers['mcp-session-id'] || null);
        if (body.method === 'tools/call' && !init.headers['mcp-session-id']) {
            return new Response('Missing session', { status: 400 });
        }
        if (body.method === 'initialize') {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
                status: 200,
                headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-xyz' }
            });
        }
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { isError: false, content: [{ type: 'text', text: 'Ok after init' }] } })}`, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' }
        });
    };
    const rpcOut = await callRemoteMcpTool({ serverUrl: CONTEXT7_MCP_URL, toolName: 'query-docs', args: { libraryId: '/a/b', query: 'routing' }, fetchFn: mockFetch });
    assert.equal(rpcOut.isError, false);
    assert.equal(rpcOut.text, 'Ok after init');
    assert.deepEqual(seenMethods, ['tools/call', 'initialize', 'notifications/initialized', 'tools/call']);
    assert.deepEqual(seenSessionHeaders, [null, null, 'sess-xyz', 'sess-xyz']);

    const listOut = await listRemoteMcpTools({
        serverUrl: DEEPWIKI_MCP_URL,
        fetchFn: async (_url, init) => new Response(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { tools: [{ name: 'ask_wiki_question' }] } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    });
    assert.equal(listOut.isError, false);
    assert.equal(listOut.tools[0].name, 'ask_wiki_question');
});

test('Context7 Remote MCP resolves library IDs, queries docs, and handles missing inputs', async () => {
    assert.equal(
        extractTopContext7LibraryId('- Context7-compatible library ID: /vercel/next.js\n- Description: React framework'),
        '/vercel/next.js'
    );
    const missing = await executeContext7Docs({});
    assert.equal(missing.isError, true);

    const calls = [];
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ tool: body.params?.name, args: body.params?.arguments });
        if (body.params?.name === 'resolve-library-id') {
            return new Response(`event: message\ndata: ${JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: { isError: false, content: [{ type: 'text', text: 'Top match:\nContext7-compatible library ID: /tiangolo/fastapi\nCode Snippets: 450' }] }
            })}`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response(`event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { isError: false, content: [{ type: 'text', text: 'FastAPI Depends() injects dependencies declaratively.' }] }
        })}`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    const out = await executeContext7Docs({ libraryName: 'FastAPI', query: 'dependency injection', language: 'Python', version: '0.115' }, { fetchFn: mockFetch });
    assert.equal(out.isError, false);
    assert.equal(out.libraryId, '/tiangolo/fastapi');
    assert.match(out.text, /Depends\(\)/);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].tool, 'resolve-library-id');
    assert.equal(calls[1].tool, 'query-docs');
    assert.equal(calls[1].args.libraryId, '/tiangolo/fastapi');
    assert.equal(calls[1].args.language, 'Python');
    assert.equal(calls[1].args.version, '0.115');
});

test('DeepWiki Remote MCP normalizes GitHub URLs, handles array repos, and validates format', async () => {
    assert.equal(normalizeGitHubRepoName('https://github.com/facebook/react/tree/main/packages'), 'facebook/react');
    assert.equal(normalizeGitHubRepoName('https://github.com/vercel/ai.git'), 'vercel/ai');
    assert.equal(normalizeGitHubRepoName('invalid-repo-only'), '');

    const bad = await executeDeepWiki({ repoName: 'not-a-repo', question: 'how?' });
    assert.equal(bad.isError, true);

    const calls = [];
    const mockFetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body.params);
        return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { isError: false, structuredContent: { result: 'Fiber reconciliation schedules concurrent work units.' } }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const res = await executeDeepWiki({ repoName: 'https://github.com/facebook/react', question: 'How does Fiber work?' }, { fetchFn: mockFetch });
    assert.equal(res.isError, false);
    assert.equal(res.repoName, 'facebook/react');
    assert.equal(res.toolUsed, 'ask_wiki_question');
    assert.match(res.text, /Fiber reconciliation/);
    assert.equal(res.sources[0]?.url, 'https://deepwiki.com/facebook/react');

    const structRes = await executeDeepWiki({ repoName: ['facebook/react', 'https://github.com/vercel/next.js'], mode: 'structure' }, { fetchFn: mockFetch });
    assert.equal(structRes.toolUsed, 'read_wiki_structure');
    assert.equal(calls[1].arguments.repoName, 'facebook/react');
});

test('Place-aware datetime_context handles IANA zones, UTC offsets, disambiguation, Nominatim fallback, and non-clock filters', async () => {
    clearMcpToolCaches();
    const fixedNow = new Date('2026-12-07T12:00:00.000Z');

    // Non-clock queries MUST NOT trigger place-time tool
    assert.equal(detectStructuralTimeInPlaceIntent('What is the time complexity of quicksort?'), false);
    assert.equal(detectStructuralTimeInPlaceIntent('What happened at that time in 1995?'), false);
    assert.equal(detectStructuralTimeInPlaceIntent('What is the time in Tokyo?'), true);
    assert.equal(detectStructuralTimeInPlaceIntent('Current local time in London, Ontario right now'), true);

    // Fixed UTC offset
    const offsetRes = await executeDatetimeContextTool({ place: 'UTC+5:30' }, { now: fixedNow, allowRemoteGeo: false });
    assert.equal(offsetRes.isError, false);
    assert.match(offsetRes.clock.formatted, /5:30:00 PM.*UTC\+05:30/);

    // IANA zone offline
    const ianaRes = await executeDatetimeContextTool({ place: 'Asia/Tokyo' }, { now: fixedNow, allowRemoteGeo: false });
    assert.equal(ianaRes.isError, false);
    assert.equal(ianaRes.clock.timezone, 'Asia/Tokyo');
    assert.match(ianaRes.clock.formatted, /9:00:00 PM/);

    // Ambiguous city disambiguation: "London, Ontario" -> America/Toronto instead of Europe/London
    const mockGeoFetch = async (url) => {
        if (String(url).includes('geocoding-api.open-meteo.com')) {
            return new Response(JSON.stringify({
                results: [
                    { name: 'London', admin1: 'England', country: 'United Kingdom', country_code: 'GB', population: 8961989, latitude: 51.5085, longitude: -0.1257, timezone: 'Europe/London' },
                    { name: 'London', admin1: 'Ontario', country: 'Canada', country_code: 'CA', population: 383822, latitude: 42.9834, longitude: -81.233, timezone: 'America/Toronto' }
                ]
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('[]', { status: 200 });
    };
    const ontarioRes = await executeDatetimeContextTool({ place: 'London, Ontario right now?' }, { now: fixedNow, fetchFn: mockGeoFetch });
    assert.equal(ontarioRes.isError, false);
    assert.equal(ontarioRes.clock.timezone, 'America/Toronto');
    assert.match(ontarioRes.clock.resolvedPlace, /Ontario/i);

    // Nominatim fallback + Open-Meteo timezone=auto when Open-Meteo search misses
    clearMcpToolCaches();
    const nomMockFetch = async (url) => {
        const u = String(url);
        if (u.includes('geocoding-api.open-meteo.com')) return new Response(JSON.stringify({ results: [] }), { status: 200 });
        if (u.includes('nominatim.openstreetmap.org')) return new Response(JSON.stringify([{ lat: '64.1466', lon: '-21.9426', address: { city: 'Reykjavik', country: 'Iceland', country_code: 'is' } }]), { status: 200 });
        if (u.includes('api.open-meteo.com/v1/forecast')) return new Response(JSON.stringify({ timezone: 'Atlantic/Reykjavik' }), { status: 200 });
        return new Response('{}', { status: 404 });
    };
    const icelandGeo = await resolvePlaceTimezone('Reykjavik', { fetchFn: nomMockFetch });
    assert.equal(icelandGeo?.timezone, 'Atlantic/Reykjavik');
});

test('Free Structured Knowledge & Science Tools: Dictionary, Currency FX, npm/PyPI, CrossRef/PubMed/Wikipedia', async () => {
    // Currency FX: identical currency, historical date, invalid codes, negative amount, non-ECB fallback
    const sameFx = await executeCurrencyFx({ amount: 50, from: 'USD', to: 'usd' });
    assert.equal(sameFx.isError, false);
    assert.equal(sameFx.data.converted, 50);

    const badFx = await executeCurrencyFx({ amount: -5, from: 'USD', to: 'INR' });
    assert.equal(badFx.isError, true);

    const badCodeFx = await executeCurrencyFx({ amount: 10, from: 'XXXX', to: 'INR' });
    assert.equal(badCodeFx.isError, true);

    const fxFallback = await executeCurrencyFx({ amount: 100, from: 'USD', to: 'AED' }, {
        fetchFn: async (url) => {
            if (String(url).includes('frankfurter')) return new Response('Not found', { status: 404 });
            return new Response(JSON.stringify({ result: 'success', time_last_update_utc: 'Mon, 07 Dec 2026', rates: { AED: 3.6725 } }), { status: 200 });
        }
    });
    assert.equal(fxFallback.isError, false);
    assert.equal(fxFallback.data.converted, 367.25);

    // Dictionary fallback to Wiktionary when DictionaryAPI returns 404
    const dictRes = await executeDictionaryLookup({ word: 'serendipity' }, {
        fetchFn: async (url) => {
            if (String(url).includes('dictionaryapi.dev')) return new Response('{}', { status: 404 });
            return new Response(JSON.stringify({ en: [{ partOfSpeech: 'Noun', definitions: [{ definition: '<b>Unsought</b> good fortune.' }] }] }), { status: 200 });
        }
    });
    assert.equal(dictRes.isError, false);
    assert.equal(dictRes.data.meanings[0].definitions[0].definition, 'Unsought good fortune.');

    // npm scoped & PyPI lookup + invalid package name
    const badPkg = await executePackageRegistryLookup({ ecosystem: 'npm', packageName: '../evil' });
    assert.equal(badPkg.isError, true);

    const npmRes = await executePackageRegistryLookup({ ecosystem: 'npm', packageName: '@vercel/blob' }, {
        fetchFn: async (url) => {
            assert.match(String(url), /@vercel%2Fblob$/);
            return new Response(JSON.stringify({ name: '@vercel/blob', 'dist-tags': { latest: '2.4.0' }, versions: { '2.4.0': { license: 'Apache-2.0', description: 'Vercel Blob SDK' } } }), { status: 200 });
        }
    });
    assert.equal(npmRes.isError, false);
    assert.equal(npmRes.data.latestVersion, '2.4.0');

    const pypiRes = await executePackageRegistryLookup({ ecosystem: 'pypi', packageName: 'fastapi' }, {
        fetchFn: async () => new Response(JSON.stringify({ info: { name: 'fastapi', version: '0.115.0', summary: 'FastAPI framework', license: 'MIT', requires_python: '>=3.8' } }), { status: 200 })
    });
    assert.equal(pypiRes.isError, false);
    assert.equal(pypiRes.data.latestVersion, '0.115.0');

    // CrossRef DOI & PubMed lookup
    const crRes = await executeScienceLiteratureLookup({ doi: 'https://doi.org/10.1038/nature12373' }, {
        fetchFn: async (url) => {
            assert.match(String(url), /api\.crossref\.org\/works\/10\.1038%2Fnature12373/);
            return new Response(JSON.stringify({
                message: { DOI: '10.1038/nature12373', title: ['Sample Paper'], author: [{ given: 'Ada', family: 'Lovelace' }], published: { 'date-parts': [[2013]] }, 'container-title': ['Nature'], 'is-referenced-by-count': 99 }
            }), { status: 200 });
        }
    });
    assert.equal(crRes.isError, false);
    assert.equal(crRes.data[0].doi, '10.1038/nature12373');

    const pmRes = await executeScienceLiteratureLookup({ pmid: 'PMID: 43146433' }, {
        fetchFn: async (url) => {
            assert.match(String(url), /esummary\.fcgi.*id=43146433/);
            return new Response(JSON.stringify({
                result: { '43146433': { uid: '43146433', title: 'Biomedical Discovery', source: 'Essays Biochem', pubdate: '2026 Dec', authors: [{ name: 'Smith J' }] } }
            }), { status: 200 });
        }
    });
    assert.equal(pmRes.isError, false);
    assert.equal(pmRes.data[0].pmid, '43146433');
});

test('End-to-end integration: Router, /api/search tools/list + tools/call, app/tool-dispatcher, and /api/chat-groq time-in-place', async () => {
    clearMcpToolCaches();
    // 1. Router recognizes all new tools
    for (const tool of ['context7_docs', 'deepwiki_ask', 'dictionary_lookup', 'currency_fx', 'package_registry_lookup', 'science_literature_lookup']) {
        assert.ok(REGISTERED_TOOLS.includes(tool), `${tool} must be in REGISTERED_TOOLS`);
        assert.equal(isAuthorizedTool(tool), true);
    }
    const routeCheck = validateRoutingDecision({
        intent: 'check live local time in Tokyo',
        strategy: 'direct_chat',
        requiredTools: ['datetime_context'],
        retrievalRequired: false,
        slots: { location: 'Tokyo' },
        standaloneQuery: 'What is the time in Tokyo?'
    }, 'What is the time in Tokyo?');
    assert.equal(routeCheck.valid, true);
    assert.deepEqual(routeCheck.decision.requiredTools, ['datetime_context']);
    assert.equal(routeCheck.decision.slots.location, 'Tokyo');

    // 2. /api/search tools/list exposes all advertised MCP tools
    const listRes = createMockRes();
    await searchHandler({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id: 700, method: 'tools/list', params: {} } }, listRes);
    assert.equal(listRes.statusCode, 200);
    const exposedNames = listRes.body?.result?.tools?.map(t => t.name) || [];
    for (const expected of MCP_TOOL_DEFINITIONS.map(d => d.name)) {
        assert.ok(exposedNames.includes(expected), `tools/list must expose ${expected}`);
    }

    // 3. webMode === 'off' must NOT make remote network calls for place time or FX
    let netCalls = 0;
    const offlinePlan = await planAndRunMcpToolsForQuery({
        message: 'What is the time in Tokyo?',
        llmRoute: routeCheck.decision,
        webMode: 'off',
        fetchFn: async () => { netCalls++; return new Response('{}', { status: 200 }); }
    });
    assert.equal(netCalls, 0);
    assert.equal(offlinePlan.satisfiesQueryWithoutScrape, false);

    // 4. Online plan resolves multi-place time + app/tool-dispatcher dispatches JSON-RPC 2.0 to /api/search
    const origFetch = globalThis.fetch;
    const origGroqKey = process.env.GROQ_API_KEY;
    const origGeminiKey = process.env.GEMINI_API_KEY;
    try {
        process.env.GROQ_API_KEY = 'mock-groq-key';
        delete process.env.GEMINI_API_KEY;
        const llmBodies = [];
        globalThis.fetch = async (url, init = {}) => {
            const u = String(url);
            if (u.includes('geocoding-api.open-meteo.com')) {
                return new Response(JSON.stringify({
                    results: [{ name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', country_code: 'JP', population: 9733276, latitude: 35.6895, longitude: 139.6917, timezone: 'Asia/Tokyo' }]
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (u.includes('api.groq.com/openai/v1/chat/completions')) {
                const body = JSON.parse(init.body);
                llmBodies.push(body);
                const isRouter = String(body.messages?.[0]?.content || '').includes('centralized semantic router');
                return new Response(JSON.stringify({
                    choices: [{ message: { content: isRouter ? JSON.stringify({
                        intent: 'time in place', strategy: 'direct_chat', answerScope: 'narrow_fact',
                        requiredTools: ['datetime_context'], retrievalRequired: false,
                        toolRequests: [{ name: 'datetime_context', args: { place: 'Tokyo' }, terminal: true }],
                        evidence: { required: false, mode: 'model_knowledge', claim: '', facets: [], sourcePolicy: 'none' },
                        slots: { location: 'Tokyo' }, standaloneQuery: 'What is the time in Tokyo?', searchQueries: []
                    }) : 'It is currently evening in Tokyo (Asia/Tokyo).' } }],
                    usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 }
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            if (u === '/api/search') {
                return new Response(JSON.stringify({
                    jsonrpc: '2.0',
                    id: JSON.parse(init.body).id,
                    result: { isError: false, content: [{ type: 'text', text: '{"converted":929.8}' }], sources: [{ title: 'ECB', url: 'https://www.frankfurter.app/' }] }
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('{}', { status: 404 });
        };

        const chatRes = createMockRes();
        await chatHandler({
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: {
                message: 'What is the time in Tokyo?',
                stream: false,
                webMode: 'auto'
            }
        }, chatRes);

        assert.equal(chatRes.statusCode, 200);
        assert.match(String(chatRes.body?.response || ''), /Tokyo/i);
        assert.ok(llmBodies.some(b => JSON.stringify(b).includes('Asia/Tokyo')), 'Chat prompt sent to LLM must include resolved Asia/Tokyo clock observation');
        assert.ok(Array.isArray(chatRes.body?.sources) && chatRes.body.sources.some(s => String(s.title).includes('Asia/Tokyo')));

        const dispatched = await dispatchToolCall('currency_fx', { amount: 10, from: 'USD', to: 'INR' });
        assert.equal(dispatched.success, true);
        assert.equal(dispatched.output.converted, 929.8);
    } finally {
        globalThis.fetch = origFetch;
        if (origGroqKey === undefined) delete process.env.GROQ_API_KEY;
        else process.env.GROQ_API_KEY = origGroqKey;
        if (origGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = origGeminiKey;
    }

    // Direct smoke check for unknown MCP tool
    const unknownOut = await executeMcpToolCall('non_existent_tool', {});
    assert.equal(unknownOut.isError, true);
});

test('a successful tool cannot suppress retrieval while another selected tool is unavailable or outstanding', async () => {
    const plan = await planAndRunMcpToolsForQuery({
        message: 'Check the current UTC time and look up the missing package.',
        webMode: 'auto',
        llmRoute: { source: 'llm_router', retrievalRequired: true,
            requiredTools: ['datetime_context', 'package_registry_lookup'],
            toolRequests: [
                { name: 'datetime_context', args: { timezone: 'UTC' }, terminal: true },
                { name: 'package_registry_lookup', args: { ecosystem: 'npm', packageName: 'missing-test-package' }, terminal: true }
            ] },
        fetchFn: async () => { throw new Error('Provider disconnected'); }
    });
    assert.equal(plan.satisfiesQueryWithoutScrape, false);
    assert.ok(plan.results.some(result => result.name === 'datetime_context' && !result.isError));
    assert.ok(plan.results.some(result => result.name === 'package_registry_lookup' && result.isError));
    assert.match(plan.contextNote, /datetime_context/);
});
