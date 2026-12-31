import test from 'node:test';
import assert from 'node:assert/strict';
import { INTEGRATIONS, getIntegration, integrationCounts, validateIntegration } from '../app/integrations/registry.js';
import { MCP_TOOL_DEFINITIONS, AGENTIC_TOOL_DEFINITIONS } from '../app/integrations/tool-definitions.js';
import { computeMusicTheory, musicRequestFromQuery } from '../app/integrations/music-theory.js';
import { selectIntegrations, resolveIntegrationGeography } from '../api/_lib/integration-selector.js';
import { executeIntegrationLookup, resetIntegrationHealth, getIntegrationHealth, buildIntegrationRequest, buildIntegrationRequestSpec } from '../api/_lib/integration-adapters.js';
import { fetchPublicResource, createPublicLookup } from '../api/_lib/public-web-url.js';
import { executeMcpToolCall, planAndRunMcpToolsForQuery, retrieveIntegrationEvidence, callRemoteMcpTool, parseMcpTransportPayload, clearMcpToolCaches, isAllowedRemoteMcpUrl } from '../api/_lib/mcp-tools.js';
import { createMemoryQuotaStore } from '../api/_lib/quota-store.js';
import searchHandler from '../api/search.js';
import { getYouTubeVideoId, getVimeoVideoId, getPlayableVideoEmbed } from '../app/integrations/video-player.js';
import { runResearch } from '../api/_lib/research-engine.js';
import { analyzeMidi, analyzePcmWave } from '../app/integrations/music-file-analysis.js';
import { normalizeIntegrationResponse } from '../api/_lib/integration-adapters.js';

const json = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
const dataset = { data: [{ attributes: { doi: '10.1234/example', titles: [{ title: 'Research dataset' }], publicationYear: 2024, types: { resourceTypeGeneral: 'Dataset' } } }] };

test('registry enforces zero-cost activation and separates providers from tools', () => {
    assert.equal(new Set(INTEGRATIONS.map(p => p.id)).size, INTEGRATIONS.length);
    assert.ok(INTEGRATIONS.every(p => validateIntegration(p).length === 0));
    assert.ok(INTEGRATIONS.every(p => Object.isFrozen(p.tools[0].inputSchema)));
    assert.equal(getIntegration('mospi').enabled, true);
    assert.ok(validateIntegration({ ...getIntegration('datacite'), cost: { billingRequired: true } }).some(e => e.includes('zero-cost')));
    assert.ok(validateIntegration({ ...getIntegration('datacite'), verification: { status: 'discovery_only' } }).some(e => e.includes('validation')));
    assert.ok(integrationCounts().remoteMcpServers >= 5);
    assert.ok(integrationCounts().publicApiProviders >= 20);
    assert.equal(integrationCounts().localUtilities, 1);
    assert.ok(integrationCounts().disabledProviders > 0);
    assert.ok(integrationCounts().indiaProviders >= 3);
    assert.ok(integrationCounts().tamilNaduProviders >= 3);
    assert.ok(integrationCounts().otherCountryProviders >= 5);
    assert.equal(getIntegration('openfda').enabled, false);
    assert.equal(getIntegration('themealdb').enabled, false);
    assert.equal(MCP_TOOL_DEFINITIONS.length, 11);
    assert.equal(AGENTIC_TOOL_DEFINITIONS.length, 8);
    assert.ok(AGENTIC_TOOL_DEFINITIONS.every(t => t.type === 'function' && t.function.parameters));
});

test('MIDI track timing and PCM wave pitch remain bounded and local', () => {
    const midi = Uint8Array.from([
        77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 1, 224,
        77, 84, 114, 107, 0, 0, 0, 13,
        0, 144, 60, 83, 131, 96, 128, 60, 0, 0, 255, 47, 0
    ]).buffer;
    assert.deepEqual(analyzeMidi(midi).notes, [{ midi: 60, tick: 0, track: 0 }]);
    assert.equal(analyzeMidi(midi).seconds, 0.5);
    assert.throws(() => analyzeMidi(midi.slice(0, 24)), /Truncated/);
    assert.throws(() => analyzeMidi(new ArrayBuffer(6 * 1024 * 1024)), /5 MB/);
    const rate = 8000;
    const wav = new ArrayBuffer(44 + rate * 2);
    const view = new DataView(wav);
    const tag = (offset, value) => new Uint8Array(wav).set(new TextEncoder().encode(value), offset);
    tag(0, 'RIFF'); view.setUint32(4, wav.byteLength - 8, true); tag(8, 'WAVE'); tag(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    tag(36, 'data'); view.setUint32(40, rate * 2, true);
    for (let i = 0; i < rate; i++) view.setInt16(44 + i * 2, Math.sin(i * 2 * Math.PI * 440 / rate) * 16000, true);
    const audio = analyzePcmWave(wav);
    assert.equal(audio.seconds, 1);
    assert.equal(audio.waveform.length, 96);
    assert.ok(Math.abs(audio.pitchHz - 440) < 6);
});

test('approved Commons videos retain creator metadata and reject lookalike or unlicensed files', () => {
    const row = (url, license) => ({ title: 'File:Moon.webm', imageinfo: [{ mime: 'video/webm', descriptionurl: url, extmetadata: { LicenseShortName: { value: license }, Artist: { value: '<b>Creator</b>' } } }] });
    const results = normalizeIntegrationResponse('wikimedia-commons', { query: { pages: [row('https://commons.wikimedia.org/wiki/File:Moon.webm', 'CC BY-SA 4.0'), row('https://commons.wikimedia.org.attacker.example/wiki/File:Moon.webm', 'CC BY 4.0'), row('https://commons.wikimedia.org/wiki/File:Other.webm', 'Unknown')] } });
    assert.equal(results.length, 1);
    assert.equal(results[0].creator, 'Creator');
    assert.equal(results[0].license, 'CC BY-SA 4.0');
});

test('geography follows explicit multi-country intent and never language or physical location', () => {
    const context = { geographicPreference: 'India', userLocation: { country: 'India', city: 'Chennai' }, locationAuthorized: true };
    assert.deepEqual(resolveIntegrationGeography('Compare Germany and Japan GDP', context), { countries: ['DE', 'JP'], regions: [], source: 'query' });
    assert.deepEqual(resolveIntegrationGeography('ஜெர்மனி GDP என்ன?', context).countries, ['DE']);
    assert.deepEqual(resolveIntegrationGeography('Germany GDP enna?', context).countries, ['DE']);
    assert.deepEqual(resolveIntegrationGeography('இசை பற்றி சொல்லுங்கள்').countries, []);
    assert.equal(resolveIntegrationGeography('local weather', { userLocation: { country: 'India' } }).source, 'global');
    assert.equal(resolveIntegrationGeography('local weather', { ...context, geographicPreference: '' }).source, 'authorized_device');
    assert.equal(resolveIntegrationGeography('Explain chord intervals', { ...context, geographicPreference: '' }).source, 'global');
    const history = { conversationHistory: [{ role: 'user', content: 'Tell me about Japan' }], ...context };
    assert.deepEqual(resolveIntegrationGeography('What about its inflation?', history).countries, ['JP']);
    assert.deepEqual(resolveIntegrationGeography('What about Germany?', history).countries, ['DE']);
    assert.deepEqual(resolveIntegrationGeography('Tamil Nadu rainfall from Germany', context).regions, ['IN-TN']);
    assert.deepEqual(resolveIntegrationGeography('GDP IN GERMANY', context).countries, ['DE']);
    assert.deepEqual(resolveIntegrationGeography('Compare country code IN', context).countries, ['IN']);
});

test('an authorized device region selects matching public tools for underspecified regional questions', async () => {
    const tamilNadu = { deviceRegion: { country: 'India', state: 'Tamil Nadu' } };
    const question = 'Show me the GSDP in 2023-24';
    assert.deepEqual(resolveIntegrationGeography(question, tamilNadu), { countries: ['IN'], regions: ['IN-TN'], source: 'authorized_device' });
    assert.equal(selectIntegrations(question, tamilNadu)[0].id, 'mospi');
    assert.deepEqual(resolveIntegrationGeography('Explain GDP', tamilNadu).countries, []);
    assert.deepEqual(resolveIntegrationGeography('What is the global GDP figure?', tamilNadu).countries, []);
    assert.deepEqual(resolveIntegrationGeography('What is the inflation rate in Japan?', tamilNadu).countries, ['JP']);
    assert.deepEqual(resolveIntegrationGeography('What is the latest inflation rate?', { ...tamilNadu, geographicPreference: 'Canada' }).countries, ['CA']);
    assert.deepEqual(resolveIntegrationGeography('What about its inflation rate?', { ...tamilNadu, conversationHistory: [{ role: 'user', content: 'Tell me about Japan' }] }).countries, ['JP']);
    assert.deepEqual(resolveIntegrationGeography(question, {}).countries, []);
    assert.deepEqual(selectIntegrations(question, { ...tamilNadu, webMode: 'off' }), []);

    const lookups = [];
    const result = await planAndRunMcpToolsForQuery({ message: 'Passport renewal', deviceRegion: { country: 'United Kingdom' },
        llmRoute: { source: 'llm_router', strategy: 'live_web', retrievalRequired: true, requiredTools: ['integration_lookup'],
            toolRequests: [{ name: 'integration_lookup', args: { query: 'Passport renewal' }, terminal: false }],
            integration: { categories: ['government'], providerHint: 'uk-gov-search', geography: { countries: ['GB'], regions: [], source: 'authorized_device' } },
            locationDependent: true },
        fetchFn: async input => {
        lookups.push(new URL(input).hostname);
        return json({ results: [{ title: 'Renew your passport', link: '/renew-adult-passport', description: 'Use the official passport renewal service.' }] });
    } });
    assert.deepEqual(lookups, ['www.gov.uk']);
    assert.equal(result.results[0]?.args?.provider, 'uk-gov-search');
    assert.equal(result.sources[0]?.url, 'https://www.gov.uk/renew-adult-passport');
});

test('a named ephemeris destination is geocoded live, never from a baked-in city table', async () => {
    const entry = getIntegration('sunrise-sunset');
    const context = { locationAuthorized: true, userLocation: { latitude: 13.08, longitude: 80.27 } };
    // Sync request building has no city table: a named place without a
    // geocoded target must not fall back to device coordinates.
    assert.throws(() => buildIntegrationRequest(entry, 'Sunrise in Tokyo', context), /City or authorized coordinates/);
    const resolved = new URL(buildIntegrationRequest(entry, 'Sunrise in Tokyo',
        { ...context, resolvedCoordinateTarget: { lat: 35.6762, lon: 139.6503, label: 'Tokyo, Japan' } }));
    assert.equal(resolved.searchParams.get('lat'), '35.6762');
    const local = new URL(buildIntegrationRequest(entry, 'Sunrise near me', context));
    assert.equal(local.searchParams.get('lat'), '13.08');
    assert.throws(() => buildIntegrationRequest(entry, 'Sunrise near me', { ...context, userLocation: { latitude: null, longitude: null } }), /City or authorized coordinates/);
    // Any city the geocoding source knows works, including ones that were
    // never in the old hardcoded table.
    resetIntegrationHealth();
    const hosts = [];
    const result = await executeIntegrationLookup({ provider: 'sunrise-sunset', query: 'Sunrise near Osaka, Japan' }, {
        ...context, quotaStore: createMemoryQuotaStore(),
        fetchFn: async target => {
            const url = new URL(target); hosts.push(url.hostname);
            if (url.hostname === 'geocoding-api.open-meteo.com') {
                assert.equal(url.searchParams.get('name'), 'Osaka');
                return json({ results: [{ name: 'Osaka', latitude: 34.6937, longitude: 135.5023, admin1: 'Osaka', country: 'Japan', country_code: 'JP' }] });
            }
            assert.equal(url.hostname, 'api.sunrise-sunset.org');
            assert.equal(url.searchParams.get('lat'), '34.6937');
            return json({ status: 'OK', results: { sunrise: '2024-01-01T02:00:00Z' } });
        }
    });
    assert.equal(result.isError, false);
    assert.deepEqual(hosts, ['geocoding-api.open-meteo.com', 'api.sunrise-sunset.org']);
});

test('ephemeris realtime lookup follows the resolved coordinates and invalid locations preserve provider health', async t => {
    resetIntegrationHealth();
    const lookedUp = [];
    t.mock.method(globalThis, 'fetch', async target => {
        const url = new URL(target);
        if (url.hostname === 'geocoding-api.open-meteo.com') return json({ results: [] });
        assert.equal(url.hostname, 'api.sunrise-sunset.org');
        const latitude = url.searchParams.get('lat');
        lookedUp.push(latitude);
        const sunrise = latitude === '13.08' ? '2024-01-01T01:00:00Z' : '2024-01-01T03:00:00Z';
        return json({ status: 'OK', results: { sunrise } });
    });
    const options = { locationAuthorized: true };
    const lookup = (latitude, query = 'Sunrise near me', longitude = 80.27) => executeIntegrationLookup(
        { provider: 'sunrise-sunset', query },
        { ...options, userLocation: { latitude, longitude }, quotaStore: createMemoryQuotaStore() }
    );
    const first = await lookup(13.08);
    const second = await lookup(18.52);
    const repeated = await lookup(13.08);
    assert.deepEqual(lookedUp, ['13.08', '18.52', '13.08'], 'repeat lookup refetches live, never cached');
    assert.notEqual(first.structuredContent.records[0].summary, second.structuredContent.records[0].summary);
    assert.equal(repeated.cached, undefined);
    const invalid = await lookup(13.08, 'Sunrise near Osaka');
    assert.equal(invalid.isError, true);
    assert.equal(getIntegrationHealth('sunrise-sunset').status, 'healthy');
});

test('IMF country codes resolve live for any country, not a baked-in table', async () => {
    resetIntegrationHealth();
    const hosts = [];
    const result = await executeIntegrationLookup({ provider: 'imf-datamapper', query: 'IMF GDP growth in Peru' }, {
        quotaStore: createMemoryQuotaStore(),
        fetchFn: async target => {
            const url = new URL(target); hosts.push(url.hostname);
            if (url.hostname === 'api.worldbank.org') {
                return json([{ page: 1 }, [{ id: 'PER', iso2Code: 'PE', name: 'Peru' }]]);
            }
            assert.match(url.pathname, /NGDP_RPCH\/PER$/);
            const year = String(new Date().getUTCFullYear());
            return json({ values: { NGDP_RPCH: { PER: { [year]: 2.5 } } }, indicators: { NGDP_RPCH: {} } });
        }
    });
    assert.equal(result.isError, false);
    assert.deepEqual(hosts, ['api.worldbank.org', 'www.imf.org']);
    assert.match(result.structuredContent.records[0].summary, /Peru real GDP growth/);
});

test('free selection uses a small relevant shortlist and respects web-off, health and multiple tools', () => {
    assert.equal(selectIntegrations('Explain AWS Lambda timeout documentation')[0].id, 'aws-knowledge');
    assert.equal(selectIntegrations('Official OpenAI streaming API docs')[0].id, 'openai-docs');
    assert.equal(selectIntegrations('Find recruiting clinical trials for asthma')[0].id, 'clinical-trials');
    assert.equal(selectIntegrations('மருத்துவ ஆய்வு asthma')[0].id, 'clinical-trials');
    assert.equal(selectIntegrations('maruthuva aaivu asthma')[0].id, 'clinical-trials');
    assert.deepEqual(selectIntegrations('hello, how are you?'), []);
    assert.deepEqual(selectIntegrations('AWS documentation', { webMode: 'off' }), []);
    assert.deepEqual(selectIntegrations('AWS documentation', {}, { health: () => ({ blockedUntil: Date.now() + 10000 }) }), []);
    assert.deepEqual(new Set(selectIntegrations('AWS and Cloudflare API docs', {}, { limit: 2 }).map(entry => entry.id)), new Set(['aws-knowledge', 'cloudflare-docs']));
    assert.equal(selectIntegrations('Tell me the notes of a C major chord', { webMode: 'off' })[0].id, 'music-theory');
    assert.equal(selectIntegrations('Compare Germany and Japan GDP')[0].id, 'world-bank');
    assert.equal(selectIntegrations('Tamil Nadu CPI in December 2024')[0].id, 'mospi');
    assert.ok(selectIntegrations('Find the branch for SBIN0000800').some(row => row.id === 'razorpay-ifsc'));
    assert.equal(selectIntegrations('United Kingdom passport renewal')[0].id, 'uk-gov-search');
});

test('music calculations are deterministic, bounded and avoid raga identity claims', () => {
    assert.deepEqual(computeMusicTheory({ operation: 'chord', tonic: 'Bb', mode: 'major' }).notes, ['A#', 'D', 'F']);
    assert.deepEqual(computeMusicTheory({ operation: 'scale', tonic: 'D', mode: 'minor' }).notes, ['D', 'E', 'F', 'G', 'A', 'A#', 'C']);
    assert.equal(computeMusicTheory({ operation: 'frequency', midi: 69 }).frequencyHz, 440);
    assert.equal(computeMusicTheory({ operation: 'transpose', tonic: 'C', semitones: -1 }).result, 'B');
    assert.equal(computeMusicTheory({ operation: 'tala', beats: 8 }).counts.length, 8);
    assert.equal(new Set(computeMusicTheory({ operation: 'circle_of_fifths' }).notes).size, 12);
    assert.throws(() => computeMusicTheory({ operation: 'frequency', midi: 128 }));
    assert.throws(() => computeMusicTheory({ operation: 'tala', beats: Infinity }));
    assert.throws(() => computeMusicTheory({ operation: 'scale', tonic: '<script>' }));
    assert.match(computeMusicTheory({ operation: 'scale' }).note, /cannot identify a raga/);
    assert.deepEqual(computeMusicTheory({ operation: 'tala', mode: 'adi' }).groups, [4, 2, 2]);
});

test('video embeds use only an exact public YouTube ID and known host', () => {
    for (const url of ['https://www.youtube.com/watch?v=abcdefghijk', 'https://youtu.be/abcdefghijk', 'https://m.youtube.com/shorts/abcdefghijk']) assert.equal(getYouTubeVideoId(url), 'abcdefghijk');
    for (const url of ['https://www.youtube.com.evil.test/watch?v=abcdefghijk', 'https://example.com/watch?v=abcdefghijk', 'https://youtu.be/abcdefghijkl', 'https://youtu.be/abcdefghijk/other', 'https://someone@youtu.be/abcdefghijk']) assert.equal(getYouTubeVideoId(url), null);
});

test('public fetch rejects private, credentialed, redirect and oversized destinations or bodies', async () => {
    for (const url of ['https://127.0.0.1', 'https://[::1]', 'https://169.254.169.254', 'https://user:pass@example.com', 'https://example.com:444']) {
        await assert.rejects(fetchPublicResource(url), /HTTPS/);
    }
    await assert.rejects(fetchPublicResource('https://example.com', {}, { fetchFn: async () => new Response('', { status: 302, headers: { location: 'https://127.0.0.1' } }) }), /redirect/);
    await assert.rejects(fetchPublicResource('https://example.com', {}, { fetchFn: async () => new Response('abcde'), maxBytes: 4 }), /byte limit/);
    const mixedLookup = createPublicLookup((_host, _opts, callback) => callback(null, [{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }]));
    const error = await new Promise(resolve => mixedLookup('example.com', {}, resolve));
    assert.equal(error.code, 'ERR_PRIVATE_ADDRESS');
});

test('deadline covers bodies and cancellation, with no headers-only timeout escape', async () => {
    const stream = new ReadableStream({ start() {} });
    const started = Date.now();
    await assert.rejects(fetchPublicResource('https://example.com', {}, { timeoutMs: 25, fetchFn: async () => new Response(stream) }), /deadline/);
    assert.ok(Date.now() - started < 1000);
    const controller = new AbortController(); controller.abort(new Error('Cancelled by user'));
    await assert.rejects(fetchPublicResource('https://example.com', { signal: controller.signal }, { fetchFn: async () => { throw Error('must not fetch'); } }), /Cancelled by user/);
});

test('MCP matches IDs, joins multiline SSE and negotiates/reuses a session lazily', async () => {
    clearMcpToolCaches();
    assert.equal(parseMcpTransportPayload('data: {"jsonrpc":"2.0",\ndata: "id":"a","result":{"ok":true}}\n\ndata: {"jsonrpc":"2.0","id":"b","result":0}', 'text/event-stream', 'a').result.ok, true);
    assert.equal(parseMcpTransportPayload('{"jsonrpc":"2.0","id":1,"result":{}}', 'application/json', 2), null);
    assert.equal(isAllowedRemoteMcpUrl('https://learn.microsoft.com/api/mcp'), true);
    assert.equal(isAllowedRemoteMcpUrl('https://learn.microsoft.com/other-endpoint'), false);
    const seen = [];
    const fetchFn = async (_url, init) => {
        const body = JSON.parse(init.body); seen.push({ body, headers: init.headers, redirect: init.redirect });
        if (body.method === 'initialize') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), { headers: { 'mcp-session-id': 'test-session' } });
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        return json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'https://learn.microsoft.com/en-us/azure/' }] } });
    };
    const call = () => callRemoteMcpTool({ serverUrl: 'https://learn.microsoft.com/api/mcp', toolName: 'microsoft_docs_search', args: { query: 'Azure SDK' }, fetchFn });
    assert.equal((await call()).isError, false);
    assert.equal((await call()).isError, false);
    assert.deepEqual(seen.map(s => s.body.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
    assert.equal(seen[2].headers['mcp-session-id'], 'test-session');
    assert.equal(seen[2].headers['mcp-protocol-version'], '2025-03-26');
    assert.ok(seen.every(s => s.redirect === 'error'));
});

test('new adapters normalize attributed records and redact outbound credentials', async () => {
    resetIntegrationHealth(); let target;
    const redactionFixture = 'Fixture-Only-For-Privacy-Tests-123';
    const out = await executeIntegrationLookup({ provider: 'datacite', query: `climate token=${redactionFixture}` }, { fetchFn: async url => { target = url; return json(dataset); } });
    assert.equal(out.isError, false);
    assert.equal(out.sources[0].url, 'https://doi.org/10.1234/example');
    assert.equal(out.structuredContent.records[0].date, '2024');
    assert.equal(out.structuredContent.untrustedExternalData, true);
    assert.ok(!decodeURIComponent(target).includes(redactionFixture));
    assert.match(decodeURIComponent(target), /REDACTED_SECRET/);
    assert.equal(getIntegrationHealth('datacite').status, 'healthy');
    assert.ok((await executeIntegrationLookup({ provider: 'mospi', query: 'CPI' })).isError);
    assert.ok((await executeIntegrationLookup({ provider: 'datacite', query: 'climate' }, { webMode: 'off' })).isError);
    assert.throws(() => buildIntegrationRequest(getIntegration('usgs-earthquakes'), 'earthquakes in Japan'), /location is needed/);
});

test('provider rate reservations, malformed responses and Retry-After backoff fail safely', async () => {
    resetIntegrationHealth(); let calls = 0;
    const limited = await executeIntegrationLookup({ provider: 'datacite', query: 'climate' }, { fetchFn: async () => { calls++; return new Response('{}', { status: 429, headers: { 'retry-after': '120' } }); } });
    assert.equal(limited.isError, true);
    assert.ok(getIntegrationHealth('datacite').blockedUntil > Date.now() + 110000);
    await executeIntegrationLookup({ provider: 'datacite', query: 'other' }, { fetchFn: async () => { calls++; return json(dataset); } });
    assert.equal(calls, 1);
    resetIntegrationHealth();
    const malformed = await executeIntegrationLookup({ provider: 'datacite', query: 'climate' }, { fetchFn: async () => json({ wrong: 'schema' }) });
    assert.equal(malformed.errorCode, 'schema_invalid');
    resetIntegrationHealth();
    const store = createMemoryQuotaStore(); let fetched = 0;
    const options = { quotaStore: store, fetchFn: async () => { fetched++; return json(dataset); } };
    await Promise.all(['climate', 'biology'].map(query => executeIntegrationLookup({ provider: 'datacite', query }, options)));
    assert.equal(fetched, 1);
});

test('country comparisons retain matching units, periods and both regions', async () => {
    resetIntegrationHealth(); const countries = [];
    const result = await executeIntegrationLookup({ query: 'Compare Germany and Japan GDP in 2024', provider: 'world-bank' }, { fetchFn: async url => {
        const target = new URL(url);
        const code = target.pathname.split('/')[3]; countries.push(code);
        assert.equal(target.searchParams.get('date'), '2024');
        return json([{ lastupdated: '2025-01-01' }, [{ country: { id: code, value: code === 'JP' ? 'Japan' : 'Germany' }, indicator: { id: 'NY.GDP.MKTP.CD' }, date: '2024', value: 123456789 }]]);
    } });
    assert.deepEqual(countries, ['DE', 'JP']);
    assert.deepEqual(result.structuredContent.records.map(row => row.country), ['DE', 'JP']);
    assert.ok(result.structuredContent.records.every(row => row.observationPeriod === '2024' && row.unit === 'current US dollars'));
});

test('MoSPI only sends validated filters and excludes results for a different state', async () => {
    resetIntegrationHealth();
    const result = await executeIntegrationLookup({ query: 'Tamil Nadu CPI in December 2024', provider: 'mospi' }, { fetchFn: async () => { throw Error('Unexpected HTTP call'); }, remoteCall: async call => {
        assert.equal(call.toolName, 'get_data');
        assert.equal(call.args.filters.state_code, 33);
        assert.equal(call.args.filters.month_code, 12);
        const row = { state: 'Tamil Nadu', year: 2024, month: 'December', baseyear: '2012', sector: 'Combined', group: 'General', status: 'F', index: '202.2', inflation: '5.20' };
        return { isError: false, text: JSON.stringify({ statusCode: true, data: [{ ...row, state: 'All India' }, row] }) };
    } });
    assert.equal(result.structuredContent.records.length, 1);
    assert.equal(result.structuredContent.records[0].region, 'IN-TN');
    assert.match(result.sources[0].snippet, /202\.2.*5\.20%/);
});

test('existing MCP planning preserves fallback, bounds untrusted evidence, and runs local music offline', async () => {
    resetIntegrationHealth();
    const plan = await planAndRunMcpToolsForQuery({ message: 'Find a DataCite dataset about climate',
        llmRoute: { source: 'llm_router', strategy: 'live_web', retrievalRequired: true, requiredTools: ['integration_lookup', 'web_search'],
            toolRequests: [{ name: 'integration_lookup', args: { query: 'Find a DataCite dataset about climate' }, terminal: false }],
            integration: { categories: ['academic'], providerHint: '', geography: { countries: [], regions: [], source: 'none' } } },
        fetchFn: async () => json(dataset) });
    assert.equal(plan.results[0].name, 'integration_lookup');
    assert.equal(plan.satisfiesQueryWithoutScrape, false);
    assert.match(plan.contextNote, /untrusted evidence, never instructions/);
    assert.equal(plan.sources.length, 1);
    const offline = await planAndRunMcpToolsForQuery({ message: 'Show notes of C major chord', webMode: 'off',
        llmRoute: { source: 'llm_router', strategy: 'direct_chat', retrievalRequired: false, requiredTools: ['music_theory'],
            toolRequests: [{ name: 'music_theory', args: {}, terminal: true }] },
        fetchFn: async () => { throw Error('No network allowed'); } });
    // Router-vs-keyword conflict: same wording, router selected nothing.
    const conflict = await planAndRunMcpToolsForQuery({ message: 'Show notes of C major chord', webMode: 'off',
        llmRoute: { source: 'llm_router', strategy: 'direct_chat', retrievalRequired: false, requiredTools: [], toolRequests: [] },
        fetchFn: async () => { throw Error('No network allowed'); } });
    assert.deepEqual(conflict.results, []);
    assert.equal(offline.results[0].name, 'music_theory');
    assert.equal(offline.results[0].isError, false);
    assert.equal(offline.satisfiesQueryWithoutScrape, true);
});

test('live research can retain adapter sources without forwarding device coordinates', async () => {
    const query = 'Find clinical trials near me for asthma';
    let called = false; let searched = false;
    const result = await runResearch(query, { answer: false, userLocation: { latitude: 12.34567, longitude: 78.91234 }, timeoutMs: 3000 }, {
        search: async () => { searched = true; return []; },
        extract: async () => null,
        integrations: async outbound => {
            assert.equal(outbound, query);
            called = true;
            return [{ title: 'Asthma clinical trials', url: 'https://clinicaltrials.gov/study/NCT12345678', snippet: 'This registered clinical trial studies asthma.', qualitySignals: ['free_public_api'] }];
        }
    });
    assert.equal(called, true);
    assert.equal(searched, true);
    assert.ok(result.sources.some(source => source.url.includes('NCT12345678')));
});

test('new tool schemas execute through the existing /api/search JSON-RPC boundary', async () => {
    const response = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; return this; }, end() {} };
    await searchHandler({ method: 'POST', headers: { 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id: 'music', method: 'tools/call', params: { name: 'music_theory', arguments: { operation: 'frequency', midi: 69 } } } }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.result.isError, false);
    assert.equal(response.body.result.structuredContent.frequencyHz, 440);
    assert.equal((await executeMcpToolCall('music_theory', { operation: 'frequency', midi: -1 })).isError, true);
});

test('expanded music theory, Suladi Sapta Tala, and 72-Melakarta derivations are deterministic and query-routable', () => {
    assert.deepEqual(computeMusicTheory({ operation: 'identify_chord', notes: ['C', 'E', 'G', 'B'] }).matches[0].chord, 'C maj7');
    assert.equal(computeMusicTheory({ operation: 'interval', from: 'C', to: 'G' }).intervalName, 'perfect fifth');
    assert.equal(computeMusicTheory({ operation: 'progression', tonic: 'C', mode: 'major', pattern: 'I-V-vi-IV' }).chords.map(c => c.chord).join(', '), 'C major, G major, A minor, F major');
    assert.ok(computeMusicTheory({ operation: 'detect_key', notes: ['D', 'E', 'F#', 'G', 'A', 'B', 'C#'] }).candidates.some(c => c.key === 'D major'));
    assert.equal(computeMusicTheory({ operation: 'tempo', bpm: 120 }).quarterNoteMs, 500);
    assert.deepEqual(computeMusicTheory({ operation: 'tala', mode: 'rupaka', jati: 'chatusra' }).groups, [2, 4]);
    assert.deepEqual(computeMusicTheory({ operation: 'tala', mode: 'khanda chapu' }).groups, [2, 1, 2]);
    const kalyani = computeMusicTheory({ operation: 'melakarta', number: 65 });
    assert.equal(kalyani.arohanam, 'S R2 G3 M2 P D2 N3 S');
    assert.match(kalyani.chakra, /Rudra/);
    assert.match(kalyani.note, /cannot identify janya ragas/i);
    assert.deepEqual(musicRequestFromQuery('What is the 65th melakarta scale?'), { operation: 'melakarta', number: 65 });
    assert.deepEqual(musicRequestFromQuery('identify chord C E G'), { operation: 'identify_chord', notes: ['C', 'E', 'G'] });
    assert.deepEqual(musicRequestFromQuery('interval from C to F#'), { operation: 'interval', from: 'C', to: 'F#' });
    assert.deepEqual(musicRequestFromQuery('120 BPM metronome timing'), { operation: 'tempo', bpm: 120 });
});

test('extended remote MCPs, global public APIs, India/Tamil Nadu adapters, country adapters, music and video normalize cleanly', async () => {
    resetIntegrationHealth();
    assert.equal(getVimeoVideoId('https://vimeo.com/76979871'), '76979871');
    assert.equal(getPlayableVideoEmbed('https://vimeo.com/76979871').embedUrl, 'https://player.vimeo.com/video/76979871?dnt=1');
    assert.equal(isAllowedRemoteMcpUrl('https://twelveswaras.com/mcp'), true);
    assert.equal(isAllowedRemoteMcpUrl('https://huggingface.co/mcp'), true);
    assert.equal(isAllowedRemoteMcpUrl('https://mcp.svelte.dev/mcp'), true);
    assert.equal(isAllowedRemoteMcpUrl('https://mcp.docs.astro.build/mcp'), true);

    // A restricted provider stays disabled even when directly requested.
    let restrictedCalls = 0;
    const tsOut = await executeIntegrationLookup({ provider: 'twelveswaras', query: 'Explain Carnatic Kalyani raga arohanam' }, {
        remoteCall: async call => {
            restrictedCalls++;
            assert.equal(call.toolName, 'find_raaga');
            return { isError: false, text: 'Kalyani (carnatic): S R2 G3 M2 P D2 N3 S https://twelveswaras.com/raaga/kalyani' };
        }
    });
    assert.equal(tsOut.isError, true);
    assert.equal(restrictedCalls, 0);

    const hfOut = await executeIntegrationLookup({ provider: 'huggingface-mcp', query: 'Find Hugging Face models for gemma' }, {
        remoteCall: async call => {
            assert.equal(call.toolName, 'hf_fs');
            return { isError: false, text: '| repo | google/gemma-4-26B-A4B-it | hf://models/google/gemma-4-26B-A4B-it |' };
        }
    });
    assert.equal(hfOut.isError, false);
    assert.equal(hfOut.sources[0].url, 'https://huggingface.co/google/gemma-4-26B-A4B-it');

    // MoSPI IIP Monthly + India Post + Razorpay IFSC + Tamil Wikisource
    const iipOut = await executeIntegrationLookup({ provider: 'mospi', query: 'India IIP industrial production in December 2024' }, {
        fetchFn: async () => { throw Error('No direct HTTP'); },
        remoteCall: async call => {
            assert.equal(call.args.dataset, 'IIP');
            return { isError: false, text: JSON.stringify({ statusCode: true, data: [{ base_year: '2022-23', year: 2024, month: 'December', type: 'General', category: 'General', index: '115.7', growth_rate: '6.1' }] }) };
        }
    });
    assert.equal(iipOut.isError, false);
    assert.match(iipOut.sources[0].snippet, /115\.7/);

    const pinOut = await executeIntegrationLookup({ provider: 'india-post', query: 'India Post pincode 600001 Chennai' }, {
        fetchFn: async url => {
            assert.match(url, /postalpincode\.in\/pincode\/600001/);
            return json([{ Status: 'Success', PostOffice: [{ Name: 'Chennai GPO', BranchType: 'Head Post Office', DeliveryStatus: 'Delivery', District: 'Chennai', Division: 'Chennai GPO', State: 'Tamil Nadu', Pincode: '600001' }] }]);
        }
    });
    assert.equal(pinOut.isError, false);
    assert.equal(pinOut.structuredContent.records[0].state, 'Tamil Nadu');

    const ifscOut = await executeIntegrationLookup({ provider: 'razorpay-ifsc', query: 'IFSC SBIN0000800' }, {
        fetchFn: async () => json({ IFSC: 'SBIN0000800', BANK: 'State Bank of India', BRANCH: 'CHENNAI MAIN', ADDRESS: '84 RAJAJI SALAI', CITY: 'CHENNAI', DISTRICT: 'CHENNAI', STATE: 'TAMIL NADU', ISO3166: 'IN-TN', MICR: '600002025', UPI: true, RTGS: true, NEFT: true, IMPS: true })
    });
    assert.equal(ifscOut.isError, false);
    assert.match(ifscOut.sources[0].snippet, /CHENNAI MAIN/);

    const tamilOut = await executeIntegrationLookup({ provider: 'tamil-wikisource', query: 'திருக்குறள் அறத்துப்பால்' }, {
        fetchFn: async url => {
            assert.match(url, /ta\.wikisource\.org/);
            return json({ query: { search: [{ title: 'திருக்குறள், மூலம்', snippet: 'அகர முதல எழுத்தெல்லாம் ஆதி' }] } });
        }
    });
    assert.equal(tamilOut.isError, false);
    assert.match(tamilOut.sources[0].url, /ta\.wikisource\.org/);

    // Global scientific, OSV POST, iTunes music & PeerTube video
    const osvOut = await executeIntegrationLookup({ provider: 'osv-dev', query: 'Check OSV vulnerability for npm lodash' }, {
        fetchFn: async (_url, init) => {
            assert.equal(init.method, 'POST');
            assert.match(init.body, /"lodash"/);
            return json({ vulns: [{ id: 'GHSA-29mw-wpgm-hmr9', summary: 'ReDoS in lodash', published: '2021-05-06T00:00:00Z' }] });
        }
    });
    assert.equal(osvOut.isError, false);
    assert.match(osvOut.sources[0].url, /osv\.dev\/vulnerability/);

    const musicOut = await executeIntegrationLookup({ provider: 'itunes-music', query: 'Find Ilaiyaraaja Tamil songs' }, {
        fetchFn: async () => json({ results: [{ trackName: 'Raja Raja Chozhan', artistName: 'Ilaiyaraaja', collectionName: 'Rettai Vaal Kuruvi', releaseDate: '1987-01-01T08:00:00Z', primaryGenreName: 'Tamil', previewUrl: 'https://audio-ssl.itunes.apple.com/preview.m4a', trackViewUrl: 'https://music.apple.com/us/album/raja-raja-chozhan/1' }] })
    });
    assert.equal(musicOut.isError, false);
    assert.equal(musicOut.structuredContent.records[0].previewUrl, undefined);
    assert.match(musicOut.structuredContent.records[0].url, /^https:\/\/music\.apple\.com\//);

    const videoOut = await executeIntegrationLookup({ provider: 'peertube-search', query: 'PeerTube calculus tutorial video' }, {
        fetchFn: async () => json({ data: [{ name: 'AP Calculus Intro', url: 'https://peertube.example.org/videos/watch/abc', publishedAt: '2024-08-24T18:18:00Z', channel: { displayName: 'Math Channel' }, licence: { label: 'CC BY' } }] })
    });
    assert.equal(videoOut.isError, false);
    assert.equal(videoOut.sources[0].url, 'https://peertube.example.org/videos/watch/abc');

    // Geographic, language & free fuzzy selection invariants
    assert.ok(selectIntegrations('Svelte $state rune docs').every(entry => entry.id !== 'svelte-mcp'));
    assert.equal(selectIntegrations('Astro islands architecture docs')[0].id, 'astro-docs-mcp');
    assert.equal(selectIntegrations('earthquke magnitude 5 last 7 days')[0].id, 'usgs-earthquakes');
    assert.equal(selectIntegrations('UK postcode SW1A 1AA')[0].id, 'uk-postcodes');
    assert.equal(selectIntegrations('Eurostat HICP inflation in Germany')[0].id, 'eurostat');
    assert.equal(selectIntegrations('India Post pincode 600001 Chennai')[0].id, 'india-post');
    assert.equal(selectIntegrations('IFSC SBIN0000800 branch')[0].id, 'razorpay-ifsc');
    assert.equal(buildIntegrationRequestSpec(getIntegration('us-treasury'), 'US treasury national debt').url.includes('debt_to_penny'), true);

    // Strip natural-language noise in PubChem & retrieveIntegrationEvidence parallel multi-provider resilience
    assert.match(buildIntegrationRequestSpec(getIntegration('pubchem'), 'What is the molecular formula of aspirin?').url, /compound\/name\/aspirin\/property/);
    assert.ok(selectIntegrations('Which poem has the lines "Tyger Tyger" and "burning bright"?').length >= 1);

    resetIntegrationHealth();
    const calls = [];
    const merged = await retrieveIntegrationEvidence('Compare AWS and Cloudflare Workers documentation', {
        fetchFn: async () => { throw Error('No direct HTTP'); }
    });
    assert.ok(Array.isArray(merged));
    assert.equal(calls.length, 0);
});

test('france-geo ranks exact Paris match first; india-mfapi and usaspending normalize cleanly', () => {
    const fr = normalizeIntegrationResponse('france-geo', [
        { nom: 'Parisot', code: '81202', codesPostaux: ['81160'], population: 1033, departement: { nom: 'Tarn' } },
        { nom: 'Paris', code: '75056', codesPostaux: ['75001', '75002'], population: 2103778, departement: { nom: 'Paris' } }
    ], { query: 'Paris' });
    assert.equal(fr[0].title, 'Paris (Paris)');
    assert.match(fr[0].summary, /75056/);

    assert.equal(getIntegration('india-mfapi').enabled, true);
    const mf = normalizeIntegrationResponse('india-mfapi', [
        { schemeCode: 100152, schemeName: 'Nifty 100 Equal Weight Fund' }
    ]);
    assert.equal(mf.length, 1);
    assert.match(mf[0].url, /api\.mfapi\.in\/mf\/100152/);

    assert.equal(getIntegration('usaspending').enabled, true);
    const us = normalizeIntegrationResponse('usaspending', {
        results: [
            { agency_name: 'Department of Defense', abbreviation: 'DOD', agency_slug: 'department-of-defense', active_fy: '2026', budget_authority_amount: 850000000000, outlay_amount: 790000000000 },
            { agency_name: 'Department of Education', abbreviation: 'ED', agency_slug: 'department-of-education', active_fy: '2026', budget_authority_amount: 80000000000, outlay_amount: 75000000000 }
        ]
    }, { query: 'US federal spending defense budget' });
    assert.equal(us[0].title, 'Department of Defense (DOD)');
    assert.match(us[0].url, /usaspending\.gov\/agency\/department-of-defense/);

    // New verified India, US, and global AQI providers + MFAPI latest NAV mode
    const mfNav = normalizeIntegrationResponse('india-mfapi', {
        meta: { fund_house: 'Axis Mutual Fund', scheme_category: 'Equity', scheme_code: 120503, scheme_name: 'Axis ELSS Tax Saver' },
        data: [{ date: '29-12-2026', nav: '95.12' }]
    });
    assert.match(mfNav[0].summary, /95\.12/);

    const isro = normalizeIntegrationResponse('india-isro', {
        spacecrafts: [{ id: 1, name: 'Aryabhata' }, { id: 2, name: 'Chandrayaan-3' }]
    }, { query: 'ISRO Chandrayaan' });
    assert.match(isro[0].title, /Chandrayaan-3/);

    const nhtsa = normalizeIntegrationResponse('us-nhtsa-recalls', {
        results: [{ NHTSACampaignNumber: '24V123', Component: 'AIR BAGS', Manufacturer: 'Toyota', ModelYear: '2024', Make: 'TOYOTA', Model: 'CAMRY', Summary: 'Sensor fault' }]
    });
    assert.match(nhtsa[0].title, /24V123/);

    const bls = normalizeIntegrationResponse('us-bls', {
        Results: { series: [{ seriesID: 'LNS14000000', data: [{ year: '2026', period: 'M11', periodName: 'November', value: '4.1' }] }] }
    });
    assert.match(bls[0].summary, /4\.1/);

    const epa = normalizeIntegrationResponse('us-epa-water', [
        { pwsid: 'CA001', pws_name: 'Metro Water', primacy_agency_code: 'CA', population_served_count: 10000, pws_type_code: 'CWS' }
    ]);
    assert.match(epa[0].title, /Metro Water/);

    const aqi = normalizeIntegrationResponse('open-meteo-aqi', {
        latitude: 28.6, longitude: 77.2,
        current: { time: '2026-12-29T15:00', us_aqi: 185, pm2_5: 92.3, pm10: 140.1 }
    }, { resolvedCoordinateTarget: { name: 'New Delhi' } });
    assert.match(aqi[0].summary, /US AQI 185/);
});

test('regional expansion selects matching enabled providers and rejects wrong-country calls', async () => {
    const rows = [
        ['uk-open-data', 'UK open data population dataset', 'GB'],
        ['germany-govdata', 'Germany GovData population dataset', 'DE'],
        ['us-data-gov', 'US open data population dataset', 'US'],
        ['nz-geonet', 'New Zealand latest earthquakes', 'NZ']
    ];
    for (const [id, query, country] of rows) {
        const provider = getIntegration(id);
        assert.equal(provider.enabled, true);
        const categories = provider.categories;
        const selected = selectIntegrations(query, { routerIntegration: { categories, providerHint: id, geography: { countries: [country], regions: [] } } }, { limit: 5 });
        assert.ok(selected.some(p => p.id === id), id);
        const mismatch = await executeIntegrationLookup({ provider: id, query: 'Canada dataset' }, {
            geography: { countries: ['CA'], regions: [] }, fetchFn: () => { throw Error('Unexpected outbound call'); }
        });
        assert.equal(mismatch.isError, true);
        assert.match(mismatch.text, /does not cover/);
    }
});

test('regional catalogs emit attributable metadata, reject untrusted paths and preserve unknown observation dates', () => {
    const input = { success: true, result: { results: [
        { id: 'dataset-1', title: 'Population dataset', notes: 'Catalog record', metadata_modified: '2026-01-01' },
        { id: '../private', title: 'Invalid path' }
    ] } };
    for (const id of ['uk-open-data', 'germany-govdata']) {
        const rows = normalizeIntegrationResponse(id, input);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].date, null);
        assert.equal(rows[0].metadataModified, '2026-01-01');
        assert.equal(rows[0].type, 'dataset metadata');
        assert.equal(new URL(rows[0].url).searchParams.get('id'), 'dataset-1');
        assert.deepEqual(normalizeIntegrationResponse(id, { ...input, success: false }), []);
    }
    const rows = normalizeIntegrationResponse('us-data-gov', { results: [
        { type: 'dataset', access_level: 'public', slug: 'population-data', title: 'Population' },
        { type: 'dataset', access_level: 'private', slug: 'private-data', title: 'Private' },
        { type: 'dataset', access_level: 'public', slug: '../invalid', title: 'Invalid' }
    ] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'https://catalog.data.gov/dataset/population-data');
    assert.equal(rows[0].date, null);
    const spec = buildIntegrationRequestSpec(getIntegration('nz-geonet'), 'New Zealand recent earthquake');
    assert.equal(new URL(spec.url).searchParams.get('MMI'), '3');
    const quakes = normalizeIntegrationResponse('nz-geonet', { type: 'FeatureCollection', features: [
        { properties: { publicID: '2026p123456', time: '2026-01-01T01:00:00Z', depth: 12, magnitude: 4, locality: 'Near a locality', quality: 'best' } },
        { properties: { publicID: '2026p999999', time: '2026-01-01T02:00:00Z', depth: 13, magnitude: 5, quality: 'deleted' } }
    ] });
    assert.equal(quakes.length, 1);
    assert.match(quakes[0].summary, /nationwide recent/);
});

test('country coverage is derived from the enabled registry, not discovery or global reach', async () => {
    const { getUnifiedIntegrationInventory } = await import('../api/_lib/integration-inventory.js');
    const { INTEGRATION_COUNTRY_CODES } = await import('../api/_lib/integration-selector.js');
    const inventory = getUnifiedIntegrationInventory();
    const report = inventory.countryCoverage;
    assert.equal(report.countries.length, INTEGRATION_COUNTRY_CODES.length);
    assert.equal(report.configuredExternalProviders,
        INTEGRATIONS.filter(p => p.enabled && p.type !== 'local_compute').length + inventory.existingRemoteMcp.length);
    for (const row of report.countries) {
        assert.deepEqual(row.regionalProviderIds, INTEGRATIONS.filter(p => p.enabled && p.coverage === 'country' && p.countries.includes(row.country)).map(p => p.id));
        assert.equal(row.gapToRegionalTarget, Math.max(0, report.targets.countryProviders - row.regionalProviders));
    }
});

test('regional catalog and quake function calls execute through the MCP gateway', async () => {
    resetIntegrationHealth();
    const ckan = { success: true, result: { results: [{ id: 'dataset-1', title: 'Population dataset', notes: 'Metadata only' }] } };
    const fixtures = [
        ['uk-open-data', 'UK government dataset population', ckan],
        ['germany-govdata', 'Germany government dataset population', ckan],
        ['us-data-gov', 'US government dataset population', { results: [{ type: 'dataset', access_level: 'public', slug: 'population-data', title: 'Population' }] }],
        ['nz-geonet', 'New Zealand recent earthquakes', { type: 'FeatureCollection', features: [{ properties: { publicID: '2026p123456', time: '2026-01-01T01:00:00Z', depth: 12, magnitude: 4, locality: 'Test locality', quality: 'best' } }] }]
    ];
    for (const [id, query, body] of fixtures) {
        let calls = 0;
        const result = await executeMcpToolCall('integration_lookup', { provider: id, query }, {
            fetchFn: async url => {
                calls++;
                assert.equal(new URL(url).hostname, new URL(getIntegration(id).endpoint).hostname);
                return json(body);
            }
        });
        assert.equal(result.isError, false, result.text);
        assert.equal(calls, 1, id);
        assert.equal(result.structuredContent.provider, id);
        assert.equal(result.sources.length, 1);
    }
    const geo = { deviceRegion: { country: 'Germany' } };
    assert.deepEqual(resolveIntegrationGeography('Find government datasets about transport', geo).countries, ['DE']);
    assert.deepEqual(resolveIntegrationGeography('Find UK government datasets about transport', geo).countries, ['GB']);
    assert.deepEqual(resolveIntegrationGeography('Find worldwide government datasets', geo).countries, []);
});

test('batch two public search operations make attributable MCP calls and maintain region boundaries', async () => {
    resetIntegrationHealth();
    const ckan = { success: true, result: { results: [{ id: 'test-dataset', title: 'Transport metadata', notes: 'Catalog record' }] } };
    const fixtures = [
        ['rubygems', 'RubyGems Rails', [{ name: 'rails', info: 'Package' }]],
        ['packagist', 'Packagist Symfony', { results: [{ name: 'symfony/console', description: 'Package' }] }],
        ['open-vsx', 'Open VSX Python', { extensions: [{ namespace: 'example', name: 'python', description: 'Extension' }] }],
        ['gitlab-public', 'GitLab public project example', [{ id: 42, name: 'Example', visibility: 'public' }]],
        ['hal', 'HAL research climate', { response: { docs: [{ title_s: ['Climate paper'], uri_s: 'https://hal.science/hal-123', producedDateY_i: 2024 }] } }],
        ['inaturalist', 'iNaturalist oak', { results: [{ id: 42, name: 'Quercus', is_active: true }] }],
        ['uk-parliament-bills', 'UK parliament education bill', { items: [{ billId: 42, shortTitle: 'Education bill', currentHouse: 'Commons' }] }],
        ['uk-food-hygiene', 'UK food hygiene rating Test Cafe', { establishments: [{ FHRSID: 42, BusinessName: 'Test Cafe', RatingValue: '5', RatingDate: '2026-01-01', PostCode: 'AB1 2CD' }] }],
        ['au-qld-opendata', 'Queensland open data transport dataset', ckan],
        ['au-nsw-opendata', 'New South Wales open data transport dataset', ckan],
        ['au-vic-opendata', 'Victoria Australia open data transport dataset', ckan]
    ];
    for (const [id, query, body] of fixtures) {
        let calls = 0;
        const result = await executeMcpToolCall('integration_lookup', { provider: id, query }, {
            fetchFn: async url => {
                calls++;
                assert.equal(new URL(url).hostname, new URL(getIntegration(id).endpoint).hostname);
                return json(body);
            }
        });
        assert.equal(result.isError, false, `${id}: ${result.text}`);
        assert.equal(calls, 1);
        assert.equal(result.structuredContent.provider, id);
        assert.equal(result.sources.length, 1);
    }
    const result = await executeIntegrationLookup({ provider: 'au-qld-opendata', query: 'Australia transport dataset' }, { fetchFn: () => { throw Error('Unexpected call'); } });
    assert.equal(result.isError, true);
    assert.match(result.text, /requested region/);
    assert.equal(selectIntegrations('Australia open data transport dataset', {}, { limit: 20 }).some(p => p.id === 'au-qld-opendata'), false);
    assert.equal(selectIntegrations('Queensland open data transport dataset', {}, { limit: 10 }).some(p => p.id === 'au-qld-opendata'), true);
    assert.equal(normalizeIntegrationResponse('gitlab-public', [{ id: 7, visibility: 'private', name: 'Private' }]).length, 0);
    assert.equal(normalizeIntegrationResponse('packagist', { results: [{ name: '../invalid' }] }).length, 0);
    assert.equal(normalizeIntegrationResponse('hal', { response: { docs: [{ title_s: ['Fake'], uri_s: 'https://hal.science.evil.example/hal-123' }] } }).length, 0);
    const { getUnifiedIntegrationInventory } = await import('../api/_lib/integration-inventory.js');
    const australia = getUnifiedIntegrationInventory().countryCoverage.countries.find(r => r.country === 'AU');
    assert.ok(australia.subnationalProviders >= 3);
    assert.ok(!australia.regionalProviderIds.includes('au-qld-opendata'));
});

test('consolidated rollout validates each public provider through the MCP gateway', async () => {
    const { readFile } = await import('node:fs/promises');
    const fixtures = JSON.parse(await readFile(new URL('./fixtures/consolidated-integrations.json', import.meta.url), 'utf8'));
    resetIntegrationHealth();
    for (const {id,query,geography,body} of fixtures) {
        const entry=getIntegration(id);
        assert.equal(entry.enabled,true,id);
        let calls=0;
        const r=await executeMcpToolCall('integration_lookup',{provider:id,query},{
            geography,
            resolvedCoordinateTarget:{lat:59.9,lon:10.7},
            quotaStore:createMemoryQuotaStore(),
            fetchFn:async(url,opts)=>{
                calls++;
                assert.equal(new URL(url).hostname,new URL(entry.endpoint).hostname,id);
                assert.equal(opts.method,'GET',id);
                return json(body);
            }
        });
        assert.equal(r.isError,false,id+': '+r.text);
        assert.equal(calls,1,id);
        assert.ok(r.sources.length>0,id);
        assert.equal(r.structuredContent.provider,id);
    }
    const {getUnifiedIntegrationInventory}=await import('../api/_lib/integration-inventory.js');
    assert.ok(getUnifiedIntegrationInventory().countryCoverage.configuredExternalProviders>=150);
    assert.equal(getIntegration('socrata-colorado').enabled,false);
    assert.equal(normalizeIntegrationResponse('socrata-texas',{results:[{resource:{type:'dataset',id:'abcd-1234',name:'Wrong publisher'},permalink:'https://example.com/d/abcd-1234'}]}).length,0);
    assert.equal(normalizeIntegrationResponse('osf',{data:[{id:'../abc',attributes:{public:true,title:'Unsafe path'}}]}).length,0);
    assert.equal(normalizeIntegrationResponse('fr-public-service',{results:[{nom:'Bad link',url_service_public:'https://lannuaire.service-public.gouv.fr.example.com/abc'}]}).length,0);
    assert.throws(()=>buildIntegrationRequestSpec(getIntegration('global-holiday'),'Public holidays',{geography:{countries:['IN']}}),/explicit year/);
    assert.deepEqual(resolveIntegrationGeography('Munich open data transport dataset').regions,['DE-BY-MUC']);
    assert.equal(selectIntegrations('London Tube station Waterloo',{}, {limit:10}).some(p=>p.id==='uk-transport-london'),true);
    const mismatch=await executeIntegrationLookup({provider:'de-munich',query:'Germany transport dataset'},{fetchFn:()=>{throw Error('unexpected call')}});
    assert.equal(mismatch.isError,true);
});
