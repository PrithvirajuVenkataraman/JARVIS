import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
    approximateTimeZoneFromCoords,
    buildPlacesAnswer,
    clearPlacesCache,
    evaluateOpeningHours,
    parseOpeningHoursOpenNow,
    resolvePlacesTimeZone,
    resolvePlacesTurn,
    validateTimeZone
} from '../api/_lib/places.js';
import { resolveExaSearchConfig, searchExa, searchSerper } from '../api/search.js';
import { clearJinaReaderState, searchJina } from '../api/_lib/jina-reader.js';
import { clearTinyFishState, searchTinyFish } from '../api/_lib/tinyfish-client.js';

// 2026-12-24 is a Thursday. 14:30 UTC is 20:00 in Asia/Kolkata.
const IST_EVENING = new Date('2026-12-24T14:30:00Z');
const BENGALURU = { latitude: 12.972, longitude: 77.595, label: 'Bengaluru, Karnataka' };

function overpassWith(openingHours, name = 'Evening Place') {
    return {
        elements: [{
            type: 'node', id: 1, lat: 12.9725, lon: 77.5955,
            tags: { name, amenity: 'restaurant', cuisine: 'indian', opening_hours: openingHours }
        }]
    };
}

test('validateTimeZone accepts IANA zones and rejects junk', () => {
    // Canonical name may be the Asia/Calcutta alias depending on ICU data.
    assert.match(validateTimeZone('Asia/Kolkata'), /^Asia\/(Kolkata|Calcutta)$/);
    assert.equal(validateTimeZone(' America/New_York '), 'America/New_York');
    assert.equal(validateTimeZone('UTC'), 'UTC');
    assert.equal(validateTimeZone('Etc/GMT-5'), 'Etc/GMT-5');
    for (const junk of ['', null, undefined, 42, 'Not/AZone', 'Asia/Kolkata; DROP', '../etc/passwd', 'GMT+5:30', 'a b', 'x'.repeat(100)]) {
        assert.equal(validateTimeZone(junk), '', String(junk));
    }
});

test('open-now is evaluated in the user timezone, not server UTC (IST evening)', () => {
    // 20:00 IST: a place open till 23:00 local is open, with local till time.
    const open = evaluateOpeningHours('09:00-23:00', IST_EVENING, { timeZone: 'Asia/Kolkata' });
    assert.equal(open.openNow, true);
    assert.equal(open.closesAt, '23:00');
    assert.equal(open.openTill, '11:00 pm');

    // Same instant, place closing 18:00 local: closed in IST even though
    // the UTC wall clock (14:30) would wrongly say open.
    assert.equal(parseOpeningHoursOpenNow('09:00-18:00', IST_EVENING, { timeZone: 'Asia/Kolkata' }), false);
    assert.equal(parseOpeningHoursOpenNow('09:00-18:00', IST_EVENING, { timeZone: 'UTC' }), true);

    // 20:00 UTC is 01:30 IST next day: closed in IST, open by UTC clock.
    const lateUtc = new Date('2026-12-24T20:00:00Z');
    assert.equal(parseOpeningHoursOpenNow('09:00-23:00', lateUtc, { timeZone: 'Asia/Kolkata' }), false);
    assert.equal(parseOpeningHoursOpenNow('09:00-23:00', lateUtc, { timeZone: 'UTC' }), true);

    // Day-of-week also follows the local zone: Friday 01:30 IST is still
    // Thursday in UTC.
    assert.equal(parseOpeningHoursOpenNow('Fr 00:00-06:00', lateUtc, { timeZone: 'Asia/Kolkata' }), true);
    assert.equal(parseOpeningHoursOpenNow('Fr 00:00-06:00', lateUtc, { timeZone: 'UTC' }), false);

    // Invalid zone in an explicit options object falls back to UTC,
    // never to whatever zone the server process happens to run in.
    assert.equal(parseOpeningHoursOpenNow('09:00-18:00', IST_EVENING, { timeZone: 'Not/AZone' }), true);
    assert.equal(evaluateOpeningHours('24/7', IST_EVENING, { timeZone: 'Asia/Kolkata' }).alwaysOpen, true);
});

test('resolvePlacesTimeZone: client, coords-approx, UTC-labelled fallback', () => {
    const client = resolvePlacesTimeZone({ timeZone: 'Asia/Kolkata', origin: BENGALURU, now: IST_EVENING });
    assert.match(client.timeZone, /^Asia\/(Kolkata|Calcutta)$/);
    assert.equal(client.source, 'client');
    assert.equal(client.approximate, false);
    // Invalid client zone + coordinates -> approximate zone from longitude.
    const approx = resolvePlacesTimeZone({ timeZone: 'junk!!', origin: BENGALURU, now: IST_EVENING });
    assert.equal(approx.source, 'coords_approx');
    assert.equal(approx.timeZone, 'Etc/GMT-5'); // UTC+05, near IST's +05:30
    assert.equal(approx.label, 'UTC+05:00');
    assert.equal(approx.approximate, true);
    // Nothing usable -> UTC, explicitly labelled as fallback.
    assert.deepEqual(
        resolvePlacesTimeZone({ timeZone: 'junk', now: IST_EVENING }),
        { timeZone: 'UTC', source: 'utc_fallback', approximate: true, label: 'UTC' }
    );
    assert.equal(approximateTimeZoneFromCoords(91, 0), null);
    assert.equal(approximateTimeZoneFromCoords(0, 181), null);
    assert.equal(approximateTimeZoneFromCoords(51.5, -0.12).timeZone, 'UTC');
    assert.equal(approximateTimeZoneFromCoords(40.7, -74).timeZone, 'Etc/GMT+5');
});

test('resolvePlacesTurn uses client timezone for open-now, card and spoken till times', async () => {
    clearPlacesCache();
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '', openNow: true },
        userLocation: BENGALURU,
        timeZone: 'Asia/Kolkata',
        now: IST_EVENING,
        fetchFn: async () => ({ ok: true, json: async () => overpassWith('Mo-Su 09:00-23:00') }),
        searchFn: async () => ({ sources: [], ragText: '' })
    });
    assert.equal(result.action, 'execute');
    assert.equal(result.timeZoneInfo.source, 'client');
    assert.equal(result.places[0].openNow, true);
    assert.equal(result.places[0].openTill, '11:00 pm');
    assert.match(result.response, /open now · till 11:00 pm/);
    assert.match(result.spokenSummary, /open now till 11:00 pm/);
    assert.match(result.placesContext.timeZone, /^Asia\/(Kolkata|Calcutta)$/);
});

test('invalid client timezone falls back to coords-approx and says so', async () => {
    clearPlacesCache();
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: BENGALURU,
        timeZone: 'Not/A Real Zone',
        now: IST_EVENING, // 19:30 in the UTC+05 approximation
        fetchFn: async () => ({ ok: true, json: async () => overpassWith('Mo-Su 09:00-23:00') }),
        searchFn: async () => ({ sources: [], ragText: '' })
    });
    assert.equal(result.timeZoneInfo.source, 'coords_approx');
    assert.equal(result.places[0].openNow, true);
    assert.match(result.response, /approximate local timezone \(UTC\+05:00\)/);
});

test('named area in a different timezone uses the area zone; nearby area keeps client zone', async () => {
    const fetchFor = (lat, lon) => async url => {
        if (String(url).includes('nominatim')) {
            return { ok: true, json: async () => [{ lat: String(lat), lon: String(lon), display_name: 'Somewhere' }] };
        }
        const fixture = overpassWith('Mo-Su 09:00-23:00');
        fixture.elements[0].lat = lat + 0.001;
        fixture.elements[0].lon = lon + 0.001;
        return { ok: true, json: async () => fixture };
    };
    // User in IST (Fri 01:30 local) asking about London (Thu 20:00):
    // the place is open by London time even though IST says closed.
    clearPlacesCache();
    const london = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.95, category: 'restaurant', constraints: [], area: 'London' },
        userLocation: BENGALURU,
        timeZone: 'Asia/Kolkata',
        now: new Date('2026-12-24T20:00:00Z'),
        fetchFn: fetchFor(51.507, -0.128),
        searchFn: async () => ({ sources: [], ragText: '' })
    });
    assert.equal(london.timeZoneInfo.source, 'area_approx');
    assert.equal(london.places[0].openNow, true);
    assert.equal(london.places[0].openTill, '11:00 pm');

    // Named area near the user: precise client zone wins over the
    // whole-hour approximation.
    clearPlacesCache();
    const nearby = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.95, category: 'restaurant', constraints: [], area: 'Indiranagar' },
        userLocation: null,
        timeZone: 'Asia/Kolkata',
        now: IST_EVENING,
        fetchFn: fetchFor(12.978, 77.64),
        searchFn: async () => ({ sources: [], ragText: '' })
    });
    assert.equal(nearby.timeZoneInfo.source, 'client');
    assert.match(nearby.timeZoneInfo.timeZone, /^Asia\/(Kolkata|Calcutta)$/);
});

test('UTC fallback is labelled in the answer; follow-up re-evaluates stale open-now', async () => {
    const answer = buildPlacesAnswer({
        places: [{
            name: 'Evening Place', kind: 'restaurant', cuisine: '', distanceMeters: 100,
            latitude: 12.97, longitude: 77.59, address: '', openNow: true, openTill: '11:00 pm'
        }],
        placeRequest: { category: 'restaurant', constraints: [] },
        timeZoneInfo: { timeZone: 'UTC', source: 'utc_fallback', approximate: true, label: 'UTC' }
    });
    assert.match(answer.response, /checked in UTC/);

    // Cached context says closed (stale); at 20:00 IST it is open.
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '', followUpOfPreviousPlaces: true },
        userLocation: null,
        timeZone: 'Asia/Kolkata',
        now: IST_EVENING,
        previousContext: {
            placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '' },
            areaLabel: 'Bengaluru',
            origin: BENGALURU,
            timeZone: 'Asia/Kolkata', savedAt: IST_EVENING.getTime(),
            places: [{
                id: 'node/1', name: 'Evening Place', category: 'restaurant', kind: 'restaurant',
                latitude: 12.9725, longitude: 77.5955, distanceMeters: 100, address: '',
                openingHours: 'Mo-Su 09:00-23:00', openNow: false
            }]
        },
        fetchFn: async () => { throw new Error('must not fetch'); },
        searchFn: async () => { throw new Error('must not search'); }
    });
    assert.equal(result.fromCache, true);
    assert.equal(result.places[0].openNow, true);
    assert.equal(result.places[0].openTill, '11:00 pm');
});

test('client sends timeZone and chat-groq passes it to the places service', async () => {
    const legacy = await readFile(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.match(legacy, /timeZone: Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone/);
    assert.match(legacy, /Open now\$\{place\.openTill \? ` till \$\{place\.openTill\}`/);
    const chat = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.match(chat, /resolvePlacesTurn\(\{[\s\S]*?timeZone: req\.body\?\.timeZone/);
});

// --- Item 8: provider credential / host pairing ---------------------------

const PROVIDER_ENV_KEYS = [
    'EXA_API_KEY', 'EXA_KEY', 'AI_GATEWAY_TOKEN', 'VERCEL_AI_GATEWAY_TOKEN',
    'GATEWAY_TOKEN', 'AI_GATEWAY_EXA_URL', 'SERPER_API_KEY', 'SERPER_KEY',
    'JINA_API_KEY', 'TINYFISH_API_KEY'
];

async function withProviderEnv(env, fetchImpl, run) {
    const savedEnv = Object.fromEntries(PROVIDER_ENV_KEYS.map(k => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    for (const key of PROVIDER_ENV_KEYS) delete process.env[key];
    Object.assign(process.env, env);
    if (fetchImpl) globalThis.fetch = fetchImpl;
    try {
        return await run();
    } finally {
        globalThis.fetch = savedFetch;
        for (const key of PROVIDER_ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
    }
}

function recordingFetch(calls, payload = { results: [] }) {
    return async (url, init = {}) => {
        calls.push({ url: String(url), headers: init.headers || {} });
        return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => payload,
            text: async () => JSON.stringify(payload)
        };
    };
}

function headerValues(headers) {
    return Object.values(headers).join(' ');
}

test('resolveExaSearchConfig pairs credentials with hosts', () => {
    assert.deepEqual(resolveExaSearchConfig({}), { enabled: false, mode: null, endpoint: '', diagnostic: '' });
    assert.equal(resolveExaSearchConfig({ EXA_API_KEY: 'k' }).mode, 'exa');
    // Gateway token + Exa key but no gateway URL: direct Exa, token unused.
    assert.equal(resolveExaSearchConfig({ EXA_API_KEY: 'k', AI_GATEWAY_TOKEN: 'g' }).mode, 'exa');
    const gatewayOnly = resolveExaSearchConfig({ AI_GATEWAY_TOKEN: 'g' });
    assert.equal(gatewayOnly.enabled, false);
    assert.equal(gatewayOnly.diagnostic, 'exa_disabled_gateway_token_without_gateway_url');
    const gateway = resolveExaSearchConfig({ AI_GATEWAY_TOKEN: 'g', AI_GATEWAY_EXA_URL: 'https://gateway.example/exa/search' });
    assert.deepEqual(gateway, { enabled: true, mode: 'gateway', endpoint: 'https://gateway.example/exa/search', diagnostic: '' });
    // A gateway URL pointing at Exa itself is rejected: token must not go there.
    const evil = resolveExaSearchConfig({ VERCEL_AI_GATEWAY_TOKEN: 'g', AI_GATEWAY_EXA_URL: 'https://api.exa.ai/search' });
    assert.equal(evil.enabled, false);
    assert.equal(evil.diagnostic, 'exa_disabled_invalid_gateway_url');
    assert.equal(resolveExaSearchConfig({ GATEWAY_TOKEN: 'g', AI_GATEWAY_EXA_URL: 'http://gateway.example/exa' }).enabled, false);
});

test('gateway-token-only config makes no exa.ai call and reports a diagnostic', async () => {
    const calls = [];
    const diagnostics = [];
    const results = await withProviderEnv(
        { AI_GATEWAY_TOKEN: 'gateway-secret-value' },
        recordingFetch(calls),
        () => searchExa('test query', { onDiagnostic: d => diagnostics.push(d) })
    );
    assert.deepEqual(results, []);
    assert.equal(calls.length, 0, 'no request may be made, least of all to api.exa.ai');
    assert.deepEqual(diagnostics, [{ provider: 'exa', reason: 'exa_disabled_gateway_token_without_gateway_url' }]);
});

test('exa key goes only to api.exa.ai; gateway token never rides along', async () => {
    const calls = [];
    await withProviderEnv(
        { EXA_API_KEY: 'exa-secret-value', AI_GATEWAY_TOKEN: 'gateway-secret-value' },
        recordingFetch(calls),
        () => searchExa('test query')
    );
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).host, 'api.exa.ai');
    assert.equal(calls[0].headers['x-api-key'], 'exa-secret-value');
    assert.equal(calls[0].headers.Authorization, undefined);
    assert.doesNotMatch(headerValues(calls[0].headers), /gateway-secret-value/);
});

test('gateway mode sends only the gateway token, only to the gateway URL', async () => {
    const calls = [];
    await withProviderEnv(
        {
            EXA_API_KEY: 'exa-secret-value',
            VERCEL_AI_GATEWAY_TOKEN: 'gateway-secret-value',
            AI_GATEWAY_EXA_URL: 'https://gateway.example/exa/search'
        },
        recordingFetch(calls),
        () => searchExa('test query')
    );
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).host, 'gateway.example');
    assert.equal(calls[0].headers.Authorization, 'Bearer gateway-secret-value');
    assert.equal(calls[0].headers['x-api-key'], undefined);
    assert.doesNotMatch(headerValues(calls[0].headers), /exa-secret-value/);
});

test('audit: Serper, Jina and TinyFish keys go only to their own hosts', async () => {
    clearJinaReaderState();
    clearTinyFishState();
    const calls = [];
    const fetchImpl = recordingFetch(calls, { results: [], organic: [], data: [] });
    await withProviderEnv(
        {
            SERPER_API_KEY: 'serper-secret-value',
            JINA_API_KEY: 'jina-secret-value',
            TINYFISH_API_KEY: 'tinyfish-secret-value',
            EXA_API_KEY: 'exa-secret-value',
            AI_GATEWAY_TOKEN: 'gateway-secret-value'
        },
        fetchImpl,
        async () => {
            await searchSerper('test query');
            await searchJina('test query', { fetchFn: fetchImpl });
            await searchTinyFish('test query', { fetchFn: fetchImpl });
        }
    );
    assert.equal(calls.length, 3);
    const byHost = Object.fromEntries(calls.map(c => [new URL(c.url).host, c]));
    assert.equal(byHost['google.serper.dev'].headers['X-API-KEY'], 'serper-secret-value');
    assert.equal(byHost['s.jina.ai'].headers.Authorization, 'Bearer jina-secret-value');
    assert.equal(byHost['api.search.tinyfish.ai'].headers['X-API-Key'], 'tinyfish-secret-value');
    const secrets = ['serper-secret-value', 'jina-secret-value', 'tinyfish-secret-value', 'exa-secret-value', 'gateway-secret-value'];
    for (const call of calls) {
        const host = new URL(call.url).host;
        const own = { 'google.serper.dev': 'serper-secret-value', 's.jina.ai': 'jina-secret-value', 'api.search.tinyfish.ai': 'tinyfish-secret-value' }[host];
        for (const secret of secrets) {
            if (secret !== own) {
                assert.doesNotMatch(headerValues(call.headers), new RegExp(secret), `${secret} must not be sent to ${host}`);
            }
        }
    }
});
