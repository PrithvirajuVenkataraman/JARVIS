import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { normalizeUserLocation, applyLocationToSearchQuery } from '../api/_lib/user-location.js';
import { factualAnswer } from '../api/_lib/factual-answer.js';
import { runResearch } from '../api/_lib/research-engine.js';
import { resetTokenBudgetState } from '../api/_lib/token-budget.js';
import { isCurrentLocationIntent } from '../app/location-suite.js';
import { normalizeResolvedLocation } from '../app/location-controller.js';

const location = { latitude: 12.9716, longitude: 77.5946, city: 'Bengaluru', state: 'Karnataka', country: 'India' };

test('questions using the current location continue to the API rather than becoming coordinate-only replies', () => {
    for (const query of ['Coffee shops around my location', 'Local news for my current location', 'Weather near my location', 'Hey Jarvis can you show me some good restaurants nearby', 'Show me hotels nearby', 'find me a pharmacy', 'find me somewhere quiet to work', 'where am I going to eat tonight?']) {
        assert.equal(isCurrentLocationIntent(query), false, query);
    }
    assert.equal(isCurrentLocationIntent('Where am I?'), true);
    const runtime = readFileSync('app/legacy-runtime.js', 'utf8');
    assert.ok(!runtime.includes('isCurrentLocationIntentText(searchSubject)'), 'no frontend regex hijack in sendTextInput');
    assert.equal(isCurrentLocationIntent('What is my current location?'), true);
});

test('location normalization preserves missing coordinates across API handoffs and accepts zero coordinates', () => {
    const labelOnly = normalizeUserLocation({ label: 'London', latitude: null, longitude: null });
    assert.equal(normalizeUserLocation(labelOnly).latitude, null);
    assert.equal(normalizeUserLocation(labelOnly).longitude, null);
    assert.equal(normalizeUserLocation(labelOnly).accuracy, null);
    assert.equal(normalizeUserLocation({ latitude: '', longitude: '77' }), null);
    assert.equal(normalizeUserLocation({ latitude: 0, longitude: 0 }).latitude, 0);
    assert.equal(normalizeUserLocation({ latitude: 91, longitude: 77 }), null);
});

test('location search grounding is stable across repeated chat, search and research handoffs', () => {
    for (const query of ['local news', 'Best coffee shops near me', 'Weather here today']) {
        const first = applyLocationToSearchQuery(query, location).query;
        assert.match(first, /Bengaluru, Karnataka/);
        assert.equal(applyLocationToSearchQuery(first, location).query, first);
    }
    for (const query of ['What is 2 + 2?', 'Weather in London today', 'local news in Paris', 'nearest airport in Tokyo']) {
        assert.equal(applyLocationToSearchQuery(query, location).query, query);
    }
});

test('evidence-based chat forwards device location into research and grounds router-generated search queries', async () => {
    resetTokenBudgetState();
    const queries = [];
    const result = await factualAnswer('Coffee shops near me', {
        userLocation: location,
        precomputedRoute: { source: 'llm_router', standaloneQuery: 'Coffee shops near me', searchQueries: ['coffee near me opening hours'], strategy: 'live_web', retrievalRequired: true, locationDependent: true, evidence: { required: true, mode: 'retrieved_passages', claim: '', facets: [], sourcePolicy: 'general' } }
    }, (query, options) => {
        assert.deepEqual(options.userLocation, location);
        return runResearch(query, { ...options, answer: false, timeoutMs: 1200 }, {
            search: async candidate => {
                queries.push(candidate);
                return [{ title: 'Coffee shops in Bengaluru, Karnataka', url: 'https://example.org/bengaluru-coffee', snippet: 'Bengaluru coffee shops include local cafes in Karnataka.', pageFetched: true, fullArticleText: 'Bengaluru coffee shops include local cafes in Karnataka.' }];
            },
            extract: async () => null
        });
    });
    assert.ok(queries.length > 0);
    assert.ok(queries.every(query => !/near me/i.test(query)), queries.join('\n'));
    assert.ok(queries.every(query => /Bengaluru/i.test(query)), queries.join('\n'));
    assert.match(result.research.plan.query, /Bengaluru/);
});

const runtime = readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
function locationRuntime({ permission = 'granted', cached = null, geolocation, fetchFn = async () => { throw new Error('Offline'); }, approximate = null } = {}) {
    const context = {
        console, Date, URL, Number, Math, AbortSignal, AbortController, setTimeout, clearTimeout,
        APP_CONFIG: { timeouts: { geolocationCacheMs: 300000 }, externalUrls: { nominatimReverse: 'https://example.org/reverse' } },
        navigator: { geolocation }, fetch: fetchFn,
        __jarvisLastResolvedLocation: cached,
        window: { location: { origin: 'https://example.org' }, JarvisPermissions: {
            getPermissionChoices: () => ({ geolocation: permission !== 'disabled_by_user' }),
            getEffectivePermission: async (_name, _nav, { explicit = false } = {}) => explicit && permission === 'disabled_by_user'
                ? { state: 'prompt', allowed: true }
                : { state: permission, allowed: !['denied', 'disabled_by_user'].includes(permission) }
        } },
        JarvisLocationSuite: { fetchApproximateLocationByIp: async () => approximate }
    };
    context.window.APP_CONFIG = context.APP_CONFIG;
    vm.createContext(context);
    for (const name of ['getGeolocationPermissionState', 'getCachedUserLocationSnapshot', 'resolveBestEffortUserLocation', 'getCurrentPositionAsync', 'createTimeoutSignal']) {
        const match = new RegExp(`(?:^|\\n)([ \\t]*)(?:async )?function ${name}\\(`).exec(runtime);
        assert.ok(match, name);
        const start = match.index + (runtime[match.index] === '\n' ? 1 : 0);
        const end = runtime.indexOf(`\n${match[1]}}`, start);
        vm.runInContext(runtime.slice(start, end + match[1].length + 2), context);
    }
    return context;
}

test('fresh coordinates are used even when reverse geocoding fails, stored fix never reused', async () => {
    let gpsCalls = 0, nameCalls = 0;
    const context = locationRuntime({
        cached: { ...location, updatedAt: Date.now(), label: '', city: '', state: '', country: '' },
        geolocation: { getCurrentPosition(ok) { gpsCalls++; ok({ coords: { latitude: location.latitude, longitude: location.longitude, accuracy: 20 } }); } },
        fetchFn: async () => { nameCalls++; throw new Error('Offline'); }
    });
    const resolved = await context.resolveBestEffortUserLocation({ allowPrompt: true });
    assert.equal(gpsCalls, 1, 'realtime policy geolocates fresh instead of reusing stored coordinates');
    assert.equal(nameCalls, 1);
    assert.equal(resolved.latitude, location.latitude);
    assert.equal(resolved.label, '', 'labels must never be raw coordinates');
});

test('ambient location cannot bypass a disabled or denied permission and never prompts', async () => {
    for (const permission of ['disabled_by_user', 'denied']) {
        const context = locationRuntime({ permission, cached: { ...location, label: 'Bengaluru', updatedAt: Date.now() },
            geolocation: { getCurrentPosition() { assert.fail('Ambient use must not prompt'); } },
            fetchFn: async () => assert.fail('Must not request network location') });
        assert.equal(await context.resolveBestEffortUserLocation({ allowPrompt: false }), null);
    }
});

test('an explicit location ask prompts again after an earlier no', async () => {
    for (const permission of ['disabled_by_user', 'denied']) {
        let gpsCalls = 0;
        const context = locationRuntime({ permission,
            geolocation: { getCurrentPosition(ok) { gpsCalls++; ok({ coords: { latitude: location.latitude, longitude: location.longitude, accuracy: 20 } }); } } });
        const resolved = await context.resolveBestEffortUserLocation({ allowPrompt: true });
        assert.equal(gpsCalls, 1, `${permission}: the explicit ask reaches the browser again`);
        assert.equal(resolved.latitude, location.latitude);
    }
});

test('device failure retries browser network positioning before using approximate IP location', async () => {
    let gpsCalls = 0;
    const context = locationRuntime({
        geolocation: { getCurrentPosition(_ok, fail) { gpsCalls++; fail({ code: 2 }); } },
        approximate: { ...location, region: location.state, accuracy: 5000 }
    });
    const resolved = await context.resolveBestEffortUserLocation({ allowPrompt: true });
    assert.equal(gpsCalls, 2);
    assert.equal(resolved.latitude, location.latitude);
    assert.equal(resolved.approximate, true);
    assert.equal(resolved.source, 'ip_lookup');
});

test('declining the browser permission prompt stops location lookup without network fallback', async () => {
    let gpsCalls = 0;
    const context = locationRuntime({ permission: 'prompt',
        geolocation: { getCurrentPosition(_ok, fail) { gpsCalls++; fail({ code: 1 }); } },
        fetchFn: async () => assert.fail('Must not request IP location after denial') });
    context.JarvisLocationSuite.fetchApproximateLocationByIp = async () => assert.fail('Must not bypass browser denial');
    assert.equal(await context.resolveBestEffortUserLocation({ allowPrompt: true }), null);
    assert.equal(gpsCalls, 1);
});

test('denial during the browser network retry also stops approximate IP lookup', async () => {
    let gpsCalls = 0;
    const context = locationRuntime({
        geolocation: { getCurrentPosition(_ok, fail) { fail({ code: ++gpsCalls === 1 ? 2 : 1 }); } },
        fetchFn: async () => assert.fail('Must not request IP location after denial')
    });
    context.JarvisLocationSuite.fetchApproximateLocationByIp = async () => assert.fail('Must not bypass browser denial');
    assert.equal(await context.resolveBestEffortUserLocation({ allowPrompt: true }), null);
    assert.equal(gpsCalls, 2);
});

test('semantic router receives raw location wording, not the city-rewritten query', async () => {
    const { default: chatHandler, __test: chatApi } = await import('../api/chat-groq.js');
    const { clearLlmRouterState } = await import('../api/_lib/llm-router.js');
    const { EventEmitter } = await import('node:events');
    const originalFetch = globalThis.fetch;
    const savedGroq = process.env.GROQ_API_KEY;
    const savedGemini = process.env.GEMINI_API_KEY;
    process.env.GROQ_API_KEY = 'test-router-key';
    delete process.env.GEMINI_API_KEY;
    const routerPayloads = [];
    try {
        clearLlmRouterState();
        chatApi.resetModelAvailabilityCache(); resetTokenBudgetState();
        globalThis.fetch = async (url, init) => {
            if (String(url).includes('groq.com')) {
                const body = JSON.parse(init.body);
                const text = JSON.stringify(body.messages || []);
                if (text.includes('centralized semantic router')) {
                    routerPayloads.push(text);
                    const selfLocation = text.includes('What is my location?');
                    return Response.json({ choices: [{ message: { content: JSON.stringify({
                        intent: selfLocation ? 'self location' : 'nearby places',
                        intents: [selfLocation ? 'self location' : 'nearby places'],
                        strategy: selfLocation ? 'direct_chat' : 'live_web',
                        answerScope: 'overview', entities: [], requiredTools: [],
                        retrievalRequired: !selfLocation, freshness: 'current',
                        verticalHint: selfLocation ? 'general' : 'places', slots: { location: '' },
                        standaloneQuery: selfLocation ? 'What is my location?' : 'restaurants near me',
                        searchQueries: [],
                        selfLocationRequest: { isSelfLocationRequest: selfLocation, confidence: selfLocation ? 0.99 : 0.02 },
                        placeRequest: { isLocalPlaceRequest: !selfLocation, confidence: selfLocation ? 0.02 : 0.95, category: 'restaurant', constraints: [], area: '', openNow: false }
                    }) } }] });
                }
                return Response.json({ choices: [{ message: { content: 'ok' } }] });
            }
            return Response.json({});
        };
        const cases = [
            { message: 'What is my location?', intent: 'self_location' },
            { message: 'restaurants near me', intent: 'nearby_places' }
        ];
        for (const [index, item] of cases.entries()) {
            const req = Object.assign(new EventEmitter(), {
                method: 'POST',
                headers: { host: 'localhost', 'content-type': 'application/json', 'x-session-id': `raw-router-${index}` },
                socket: { remoteAddress: `10.0.0.${210 + index}` },
                body: { message: item.message, stream: false, webMode: 'off', userLocation: location }
            });
            const res = Object.assign(new EventEmitter(), {
                headers: {}, chunks: [], statusCode: 200,
                setHeader(k, v) { this.headers[k] = v; },
                status(code) { this.statusCode = code; return this; },
                json(data) { this.data = data; this.writableEnded = true; return this; },
                write(chunk) { this.chunks.push(chunk); },
                end() { this.writableEnded = true; }
            });
            await chatHandler(req, res);
            assert.equal(res.data?.intent, item.intent, item.message);
        }
        assert.equal(routerPayloads.length, 2);
        assert.match(routerPayloads[0], /What is my location\?/);
        assert.match(routerPayloads[1], /restaurants near me/);
        for (const payload of routerPayloads) {
            assert.doesNotMatch(payload, /Bengaluru|Karnataka/, 'router input must not be city-rewritten');
        }
        // Grounding still happens downstream on actual search queries.
        assert.match(applyLocationToSearchQuery('restaurants near me', location).query, /Bengaluru, Karnataka/);
    } finally {
        globalThis.fetch = originalFetch;
        if (savedGroq === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = savedGroq;
        if (savedGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedGemini;
    }
});

test('same-turn location is shared once, no second reverse lookup or cross-turn reuse', () => {
    assert.deepEqual(normalizeResolvedLocation({ latitude: 12.97, longitude: 77.59, label: 'Example City, Example State, Example Country' }),
        { latitude: 12.97, longitude: 77.59, place: 'Example City, Example State, Example Country', accuracy: null });
    assert.equal(normalizeResolvedLocation({ latitude: 12.97, longitude: 77.59, label: '' }), null);
    const controller = readFileSync(new URL('../app/location-controller.js', import.meta.url), 'utf8');
    assert.match(controller, /const supplied = normalizeResolvedLocation\(resolvedLocation\);\s+const value = supplied \|\| await resolveDeviceLocation/);
    assert.match(runtime, /function consumeActiveTurnLocation\(\) \{[^}]*__jarvisActiveTurnUserLocation = null;/s);
    assert.equal((runtime.match(/resolvedLocation: (?:consumeActiveTurnLocation\(\)|turnLocation)/g) || []).length, 2);
});
