import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { INTEGRATIONS, getIntegration } from '../app/integrations/registry.js';
import { MCP_TOOL_DEFINITIONS, mcpInputError } from '../app/integrations/tool-definitions.js';
import { dispatchToolCall } from '../app/tool-dispatcher.js';
import { buildIntegrationRequest, executeIntegrationLookup, getIntegrationHealth } from '../api/_lib/integration-adapters.js';
import { INTEGRATION_COUNTRY_CODES, resolveIntegrationGeography, selectIntegrations } from '../api/_lib/integration-selector.js';
import { executeMcpToolCall, planAndRunMcpToolsForQuery, callRemoteMcpTool, CONTEXT7_MCP_URL } from '../api/_lib/mcp-tools.js';
import searchHandler from '../api/search.js';

async function rpc(name, args, webMode = 'auto') {
    const res = { setHeader() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; }, end() {} };
    await searchHandler({ method: 'POST', headers: { 'content-type': 'application/json' },
        body: { jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name, arguments: args }, webMode } }, res);
    assert.equal(res.statusCode, 200, name);
    assert.equal(res.body.id, 0);
    return res.body.result;
}

const valid = {
    web_search: { query: 'weather', limit: 3 },
    web_fetch: { url: 'https://example.org/' },
    datetime_context: { place: 'Tokyo' },
    context7_docs: { libraryName: 'React', query: 'hooks' },
    deepwiki_ask: { repoName: ['facebook/react'], question: 'How is state managed?' },
    dictionary_lookup: { word: 'time' },
    currency_fx: { amount: 4.25, from: 'USD', to: 'EUR' },
    package_registry_lookup: { ecosystem: 'npm', packageName: '@vercel/blob' },
    science_literature_lookup: { doi: '10.1038/nature14539' },
    integration_lookup: { provider: 'mospi', query: 'India IIP December 2024' },
    music_theory: { operation: 'tempo', bpm: 120 }
};

test('catalog, enabled providers and tool fields agree with the runtime schemas', async () => {
    const catalog = await readFile(new URL('../MCP.md', import.meta.url), 'utf8');
    const providers = INTEGRATIONS.filter(p => p.enabled && p.type !== 'local_compute');
    const ids = providers.map(p => p.id);
    assert.deepEqual(MCP_TOOL_DEFINITIONS.find(t => t.name === 'integration_lookup').inputSchema.properties.provider.enum, ids);
    assert.deepEqual(Object.keys(valid), MCP_TOOL_DEFINITIONS.map(t => t.name));
    for (const id of [...ids, ...Object.keys(valid)]) assert.ok(catalog.includes('`' + id + '`'), id);
    for (const p of INTEGRATIONS.filter(p => !p.enabled)) assert.ok(!catalog.includes('`' + p.id + '`'), p.id);
    for (const { name, inputSchema } of MCP_TOOL_DEFINITIONS) {
        assert.equal(mcpInputError(name, valid[name]), '', name);
        for (const field of Object.keys(inputSchema.properties)) {
            assert.ok(mcpInputError(name, { ...valid[name], [field]: {} }), name + '.' + field);
        }
        for (const key of inputSchema.required || []) {
            const args = { ...valid[name] };
            delete args[key];
            assert.ok(mcpInputError(name, args), name + '.' + key);
        }
    }
});

test('dispatcher and HTTP boundary reject malformed fields and keep external tools offline', async t => {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => { calls++; throw Error('unexpected network'); });
    for (const [name, args] of Object.entries(valid)) {
        assert.equal((await rpc(name, null)).isError, true);
        if (name === 'music_theory') continue;
        assert.equal((await rpc(name, args, 'off')).isError, true, name);
        assert.equal((await dispatchToolCall(name, args, { webMode: 'off' })).success, false, name);
    }
    for (const [name, args] of [
        ['web_search', { query: '  ' }], ['web_search', { query: 'weather', limit: 21 }],
        ['web_fetch', { url: 'http://localhost/' }], ['deepwiki_ask', { repoName: [null] }],
        ['context7_docs', { query: 'hooks' }], ['integration_lookup', { query: 'x', provider: 'svelte-mcp' }],
        ['integration_lookup', { query: 'x', extra: true }], ['science_literature_lookup', { query: 'x', limit: 1.5 }],
        ['currency_fx', { from: 'EUR', to: 'USD', date: '2025-02-29' }],
        ['music_theory', { operation: 'frequency', midi: 128 }], ['datetime_context', { timezone: 'UTC+14:01' }]
    ]) assert.equal((await rpc(name, args)).isError, true, name);
    assert.equal((await rpc('datetime_context', { location: 'UTC+05:45' }, 'off')).structuredContent.utcOffset, '+05:45');
    assert.equal((await rpc('music_theory', valid.music_theory, 'off')).isError, false);
    assert.equal(calls, 0);
});

test('all music operations execute locally and through tools/call', async () => {
    const args = {
        identify_chord: { notes: ['C', 'E', 'G'] }, detect_key: { notes: ['C', 'D', 'E', 'G'] },
        interval: { from: 'C', to: 'G' }, progression: { pattern: 'I-V-vi-IV' }, melakarta: { number: 72 },
        tala: { mode: 'triputa', jati: 'tisra' }, tempo: { bpm: 90, beats: 3 }, frequency: { midi: 0 },
        transpose: { semitones: -12 }
    };
    const music = MCP_TOOL_DEFINITIONS.find(t => t.name === 'music_theory');
    for (const operation of music.inputSchema.properties.operation.enum) {
        const input = { operation, tonic: 'C', ...args[operation] };
        const local = await dispatchToolCall(music.name, input, { webMode: 'off' });
        assert.equal(local.success, true, operation);
        const server = await rpc(music.name, input, 'off');
        assert.equal(server.isError, false, operation);
        assert.deepEqual(server.structuredContent, local.output);
    }
});

test('every runtime time zone preserves its local calendar year and time across the date line', async () => {
    for (const now of [new Date('2026-12-31T17:30:00Z'), new Date('2026-07-01T04:00:00Z')]) {
        for (const timezone of Intl.supportedValuesOf('timeZone')) {
            const clock = (await executeMcpToolCall('datetime_context', { timezone }, { now, webMode: 'off' })).structuredContent;
            const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
                timeZone: timezone, year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
            }).formatToParts(now).map(p => [p.type, p.value]));
            assert.equal(clock.year, Number(parts.year), timezone);
            assert.equal(clock.time24.slice(0, 5), parts.hour + ':' + parts.minute, timezone);
        }
    }
    for (const timezone of ['UTC+14', 'UTC-12', 'GMT+0545', 'UTC-03:30', 'UTC+15', 'not/a-zone']) {
        const local = await dispatchToolCall('datetime_context', { timezone });
        const remote = await executeMcpToolCall('datetime_context', { timezone });
        assert.equal(local.success, !remote.isError);
        if (local.success) assert.equal(local.output.utcOffset, remote.structuredContent.utcOffset);
    }
});

test('all recognized country names override preferences and respect provider coverage', () => {
    const names = new Intl.DisplayNames(['en'], { type: 'region' });
    assert.equal(INTEGRATION_COUNTRY_CODES.length, 249);
    for (const code of INTEGRATION_COUNTRY_CODES) {
        const query = 'GDP and inflation in ' + names.of(code);
        assert.deepEqual(resolveIntegrationGeography(query, { geographicPreference: 'India' }).countries, [code], query);
        for (const { id } of selectIntegrations(query)) {
            const entry = getIntegration(id);
            assert.ok(entry.coverage === 'global' || entry.countries.includes(code), query + ' ' + id);
        }
    }
    for (const code of getIntegration('eurostat').countries) {
        const url = new URL(buildIntegrationRequest(getIntegration('eurostat'), 'Eurostat inflation in ' + names.of(code)));
        assert.equal(url.searchParams.get('geo'), code === 'GR' ? 'EL' : code);
    }
    assert.deepEqual(resolveIntegrationGeography('US NWS weather alerts CA').countries, ['US']);
    assert.deepEqual(resolveIntegrationGeography('GDP in CA').countries, ['CA']);
});

test('out-of-coverage or incomplete requests leave upstream health and quotas alone', async () => {
    for (const [provider, query] of [
        ['mospi', 'India and Japan CPI in July 2024'], ['eurostat', 'Eurostat inflation'],
        ['eurostat', 'Eurostat France and Germany inflation'], ['open-food-facts', 'nutrition'],
        ['us-nws', 'US NWS weather alerts']
    ]) {
        let calls = 0;
        const result = await executeIntegrationLookup({ provider, query }, { fetchFn: async () => { calls++; throw Error(); } });
        assert.equal(result.isError, true, provider);
        assert.equal(calls, 0);
        assert.equal(getIntegrationHealth(provider).status, 'unknown', provider);
    }
});

test('multilingual clock requests do not replace missing places with a different city or conclude partial comparisons', async () => {
    const plan = await planAndRunMcpToolsForQuery({ message: 'What time is it in 東京 and London, Ontario?',
        llmRoute: { source: 'llm_router', strategy: 'direct_chat', retrievalRequired: false, requiredTools: ['datetime_context'],
            toolRequests: [{ name: 'datetime_context', args: {}, terminal: true }],
            entities: [{ name: '東京', type: 'place' }, { name: 'London, Ontario', type: 'place' }], slots: { location: '東京' } },
        fetchFn: async url => {
        const target = new URL(url);
        if (!target.hostname.startsWith('geocoding')) return Response.json([]);
        const row = target.searchParams.get('name') === '東京'
            ? { name: '東京', timezone: 'Asia/Tokyo', latitude: 35, longitude: 139 }
            : { name: 'London', country: 'United Kingdom', timezone: 'Europe/London', latitude: 51, longitude: 0 };
        return Response.json({ results: [null, { timezone: 'invalid' }, row] });
    } });
    assert.equal(plan.results[0].structuredContent.timezone, 'Asia/Tokyo');
    assert.equal(plan.results[1].isError, true);
    assert.equal(plan.satisfiesQueryWithoutScrape, false);
});

test('fragmented MCP event streams settle on the correct ID without waiting for EOF or cleanup', async () => {
    let cancelled = false;
    const result = await callRemoteMcpTool({ serverUrl: CONTEXT7_MCP_URL, toolName: 'query-docs', timeoutMs: 500,
        fetchFn: async (_, init) => {
            const { id } = JSON.parse(init.body);
            const text = 'data: {"jsonrpc":"2.0","id":"other","result":{}}\r\n\r\n' +
                'data: ' + JSON.stringify({ jsonrpc: '2.0', id, result: { structuredContent: { title: 'தமிழ்' } } }) + '\r\n\r\n';
            return new Response(new ReadableStream({
                start(controller) { for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte)); },
                cancel() { cancelled = true; return new Promise(() => {}); }
            }), { headers: { 'content-type': 'text/event-stream' } });
        } });
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.text), { title: 'தமிழ்' });
    assert.ok(cancelled);
});
