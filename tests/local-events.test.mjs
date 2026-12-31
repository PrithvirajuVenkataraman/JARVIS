import test from 'node:test';
import assert from 'node:assert/strict';
import {
    earthquakeArguments,
    earthquakeWindow,
    isSemanticEarthquakeRoute,
    isSemanticLocalCurrentRoute,
    buildLocalCurrentSearchQueries,
    isLocalCurrentFact,
    resolveEarthquakeTurn,
    resolveLocalCurrentTurn
} from '../api/_lib/local-events.js';

const route = {
    source: 'llm_router',
    intents: ['local earthquake check'],
    locationDependent: true,
    temporalWindow: 'day',
    integration: { categories: ['earthquakes'], providerHint: '', geography: { countries: [], regions: [], source: 'none' } },
    structuredVerticals: ['disasters'],
    slots: { location: '' }
};
const bengaluru = {
    latitude: 12.972, longitude: 77.594,
    city: 'Bengaluru', state: 'Karnataka', country: 'India',
    label: 'Bengaluru, Karnataka, India'
};
// 31 Dec 2026 15:40 IST
const nowMs = Date.parse('2026-12-31T10:10:00Z');

function usgsFetch(features, capture = {}) {
    return async url => {
        capture.url = String(url);
        if (String(url).includes('nominatim.openstreetmap.org')) {
            return Response.json([{
                lat: '12.972', lon: '77.594',
                display_name: 'Bengaluru, Karnataka, India',
                address: { city: 'Bengaluru', state: 'Karnataka', country: 'India' }
            }]);
        }
        return Response.json({ type: 'FeatureCollection', features });
    };
}

test('semantic earthquake route is router-field based, not keyword based', () => {
    assert.equal(isSemanticEarthquakeRoute(route), true);
    assert.equal(isSemanticEarthquakeRoute({ ...route, integration: { categories: [] } }), false);
    assert.equal(isSemanticEarthquakeRoute({ source: 'fallback', integration: { categories: ['earthquakes'] } }), false);
});

test('today means local calendar day; radius and magnitude arguments parse after routing', () => {
    const window = earthquakeWindow('Was there any earthquake today, near me?', route, { nowMs, timeZone: 'Asia/Kolkata' });
    assert.equal(new Date(window.startMs).toISOString(), '2026-12-30T18:30:00.000Z');
    assert.equal(window.label, 'today');
    assert.deepEqual(earthquakeArguments('earthquake within 100 km, magnitude above 4', route), { radiusKm: 100, minMagnitude: 4 });
    assert.deepEqual(earthquakeArguments('earthquake near me', route), { radiusKm: 300, minMagnitude: 2.5 });
});

test('no location asks instead of searching literal near me worldwide', async () => {
    let fetched = false;
    const result = await resolveEarthquakeTurn({
        query: 'Was there any earthquake today, Near me?',
        route,
        timeZone: 'Asia/Kolkata',
        nowMs,
        fetchFn: async () => { fetched = true; return Response.json({ features: [] }); }
    });
    assert.equal(result.action, 'needs_location');
    assert.equal(result.needsLocation, true);
    assert.match(result.response, /need your location/);
    assert.equal(fetched, false);
});

test('zero catalogue result is a direct local no with radius, magnitude and source', async () => {
    const capture = {};
    const result = await resolveEarthquakeTurn({
        query: 'Was there any earthquake today, Near me?',
        route,
        userLocation: bengaluru,
        timeZone: 'Asia/Kolkata',
        nowMs,
        fetchFn: usgsFetch([], capture)
    });
    assert.match(result.response, /^No — USGS recorded no M2\.5\+ earthquake within 300 km of Bengaluru/);
    assert.doesNotMatch(result.response, /worldwide|1,810|###|Check the timestamp/);
    assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0].domain, 'earthquake.usgs.gov');
    const url = new URL(capture.url);
    assert.equal(url.searchParams.get('latitude'), '12.972');
    assert.equal(url.searchParams.get('maxradiuskm'), '300');
    assert.equal(url.searchParams.get('minmagnitude'), '2.5');
    assert.equal(url.searchParams.get('starttime'), '2026-12-30T18:30:00.000Z');
});

test('catalogued event answers yes with magnitude, place, distance and time', async () => {
    const result = await resolveEarthquakeTurn({
        query: 'Was there any earthquake today, Near me?',
        route,
        userLocation: bengaluru,
        timeZone: 'Asia/Kolkata',
        nowMs,
        fetchFn: usgsFetch([{
            properties: {
                mag: 3.7, place: '12 km SSW of Bengaluru, India',
                time: Date.parse('2026-12-31T04:30:00Z'),
                url: 'https://earthquake.usgs.gov/earthquakes/eventpage/test'
            },
            geometry: { coordinates: [77.55, 12.87, 10] }
        }])
    });
    assert.match(result.response, /^Yes — USGS recorded 1 M2\.5\+ earthquake/);
    assert.match(result.response, /M3\.7/);
    assert.match(result.response, /km from Bengaluru/);
    assert.equal(result.eventCount, 1);
    assert.ok(result.sources.length >= 2);
});

test('named place and saved location resolve without device coordinates', async () => {
    const named = await resolveEarthquakeTurn({
        query: 'Was there an earthquake today near Bengaluru?',
        route: { ...route, locationDependent: false, slots: { location: 'Bengaluru' } },
        timeZone: 'Asia/Kolkata',
        nowMs,
        fetchFn: usgsFetch([])
    });
    assert.match(named.response, /^No —/);
    assert.equal(named.target.source, 'named_place');

    const saved = await resolveEarthquakeTurn({
        query: 'Was there any earthquake today, Near me?',
        route,
        geographicPreference: 'Bengaluru, Karnataka, India',
        timeZone: 'Asia/Kolkata',
        nowMs,
        fetchFn: usgsFetch([])
    });
    assert.match(saved.response, /^No —/);
    assert.equal(saved.target.source, 'saved_location');
});

test('web off and multi-intent do not fabricate a catalogue answer', async () => {
    const off = await resolveEarthquakeTurn({
        query: 'earthquake near me today', route, userLocation: bengaluru, webOff: true, nowMs,
        fetchFn: async () => { throw new Error('must not fetch'); }
    });
    assert.match(off.response, /Web search is off/);
    const multi = await resolveEarthquakeTurn({
        query: 'earthquake near me and explain plate tectonics',
        route: { ...route, intents: ['earthquake', 'explanation'] },
        userLocation: bengaluru, nowMs, fetchFn: usgsFetch([])
    });
    assert.equal(multi, null);
});

test('extractive fallback rejects screenshot dump classes and keeps local evidence', async () => {
    const { extractVerifiedPassagesFallback } = await import('../api/_lib/research-engine.js');
    const { assessSourceRelevance, researchTerms } = await import('../api/_lib/research-evidence.js');
    assert.deepEqual(researchTerms('earthquake near me'), ['earthquake']);
    assert.equal(assessSourceRelevance('earthquake near me', {
        title: 'How arguments change minds',
        snippet: 'People who live near each other argue about ideas and evidence every day.'
    }).relevant, false);

    const sources = [
        {
            id: 1, url: 'https://earthquake.usgs.gov/earthquakes/map',
            title: 'Latest Earthquakes',
            fullArticleText: [
                'We show all earthquakes recorded by the USGS within your chosen radius of 25 to 500 km from a place.',
                'The map below shows recent events: ### Was there an earthquake near me today? Check the timestamp shown above the map to see when each earthquake occurred.',
                'There have been 1,810 earthquakes worldwide in the past 24 hours across every continent and ocean basin.'
            ].join(' ')
        },
        {
            id: 2, url: 'https://example.org/arguments',
            title: 'Arguments',
            fullArticleText: 'I took this idea from a long argument about evidence and changed my mind near the end of the discussion.'
        },
        {
            id: 3, url: 'https://news.example.org/bengaluru-tremor',
            title: 'Bengaluru tremor',
            fullArticleText: 'A magnitude 3.1 earthquake was recorded near Bengaluru in Karnataka early on Thursday morning, officials said. No damage was reported in Bengaluru after the earthquake, according to the district administration.'
        }
    ];
    const picked = extractVerifiedPassagesFallback('earthquake near Bengaluru, Karnataka', sources);
    assert.ok(picked.length >= 1);
    assert.ok(picked.every(p => p.sourceId === 3), JSON.stringify(picked));
    assert.doesNotMatch(picked.map(p => p.value).join(' '), /###|Check the timestamp|1,810|arguments|We show/);
});

test('extractive scope gate is generic across local events and explicit places', async () => {
    const { extractVerifiedPassagesFallback } = await import('../api/_lib/research-engine.js');
    for (const [query, local, global] of [
        ['flood near Bengaluru, Karnataka',
            'Flooding closed underpasses across Bengaluru in Karnataka after overnight rain, the city corporation said on Thursday morning.',
            'Flooding affected 40 countries worldwide this year according to a global disaster statistics report.'],
        ['earthquake in Japan',
            'A magnitude 5.2 earthquake struck northern Japan on Thursday morning, the meteorological agency reported in its bulletin.',
            'There have been 1,810 earthquakes worldwide in the past 24 hours across every continent and ocean.']
    ]) {
        const picked = extractVerifiedPassagesFallback(query, [
            { id: 1, url: 'https://example.org/global', title: 'Global', fullArticleText: global },
            { id: 2, url: 'https://example.org/local', title: 'Local', fullArticleText: local }
        ]);
        assert.ok(picked.length >= 1, query);
        assert.ok(picked.every(p => p.sourceId === 2), `${query}: ${JSON.stringify(picked)}`);
    }
    // Unscoped control: worldwide statistics may answer a worldwide ask,
    // but UI instructions and markdown still may not.
    const unscoped = extractVerifiedPassagesFallback('recent earthquakes', [{
        id: 1, url: 'https://earthquake.usgs.gov/map', title: 'Earthquakes',
        fullArticleText: 'Check the timestamp shown above the map to see when each earthquake occurred. There have been 1,810 earthquakes worldwide in the past 24 hours across every continent and ocean basin.'
    }]);
    assert.ok(unscoped.some(p => /1,810 earthquakes worldwide/.test(p.value)));
    assert.ok(unscoped.every(p => !/Check the timestamp|###/.test(p.value)));
});

test('router earthquake category normalizes to disasters integration and never places', async () => {
    const { validateRoutingDecision } = await import('../api/_lib/llm-router.js');
    const checked = validateRoutingDecision({
        intent: 'local earthquake check',
        intents: ['local earthquake check'],
        strategy: 'live_web',
        answerScope: 'narrow_fact',
        requiredTools: ['web_search'],
        retrievalRequired: true,
        evidenceRequired: true,
        freshness: 'current',
        temporalWindow: 'day',
        locationDependent: true,
        integration: { categories: ['earthquakes'], providerHint: '', geography: { countries: [], regions: [], source: 'none' } },
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'earthquake', radiusMeters: 300000 },
        standaloneQuery: 'Was there any earthquake today near me?',
        searchQueries: []
    }, 'Was there any earthquake today, Near me?');
    assert.equal(checked.valid, true);
    assert.ok(checked.decision.structuredVerticals.includes('disasters'));
    assert.ok(checked.decision.requiredTools.includes('integration_lookup'));
    assert.ok(!checked.decision.requiredTools.includes('nearby_places'));
    assert.equal(checked.decision.locationDependent, true);
});

test('router local-current domain normalizes; intent label alone does not invent it', async () => {
    const { validateRoutingDecision } = await import('../api/_lib/llm-router.js');
    const base = {
        intent: 'check recent ground shaking near the user',
        intents: ['check recent ground shaking near the user'],
        strategy: 'live_web', answerScope: 'narrow_fact',
        requiredTools: ['web_search'], retrievalRequired: true,
        freshness: 'current', temporalWindow: 'day', locationDependent: true,
        verticalHint: 'disasters', structuredVerticals: ['disasters'],
        integration: { categories: [], providerHint: '', geography: { countries: [], regions: [], source: 'none' } },
        standaloneQuery: 'ground shaking near the user today', searchQueries: []
    };
    const labelOnly = validateRoutingDecision(base, 'Was there any earthquake today, Near me?');
    assert.ok(!labelOnly.decision.integration.categories.includes('earthquakes'),
        'router intent wording must not keyword-invent the earthquake domain');
    assert.equal(labelOnly.decision.localCurrentRequest, null);
    const semantic = validateRoutingDecision({
        ...base,
        localCurrentRequest: { isLocalCurrentRequest: true, confidence: 0.94, domain: 'earthquake',
            subject: 'earthquake', place: '', userArea: true, timeScope: 'today' },
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'generic', constraints: [], area: '' }
    }, 'Was there any earthquake today, Near me?');
    assert.ok(semantic.decision.integration.categories.includes('earthquakes'));
    assert.ok(semantic.decision.requiredTools.includes('integration_lookup'));
    assert.ok(!semantic.decision.requiredTools.includes('nearby_places'));
    assert.equal(semantic.decision.locationDependent, true);
    assert.equal(semantic.decision.localCurrentRequest.domain, 'earthquake');
});

test('router-down fallback never invents local-current intent from wording', async () => {
    const { minimalDeterministicFallbackRoute } = await import('../api/_lib/llm-router.js');
    for (const text of [
        'Was there any earthquake today, Near me?',
        'Is it flooding near me today?',
        'What is the AQI near me?',
        'Traffic near Bengaluru right now?'
    ]) {
        const fallback = minimalDeterministicFallbackRoute(text, { webMode: 'auto' });
        assert.equal(fallback.source, 'minimal_fallback');
        assert.equal(isSemanticLocalCurrentRoute(fallback), false, text);
        assert.equal(fallback.localCurrentRequest, null, text);
        assert.ok(!fallback.requiredTools.includes('integration_lookup'), text);
    }
});

function localRoute(domain, subject, extra = {}) {
    return {
        source: 'llm_router',
        intent: `local current ${domain}`,
        intents: [`local current ${domain}`],
        strategy: 'live_web',
        freshness: 'current',
        temporalWindow: 'day',
        locationDependent: extra.userArea !== false,
        integration: { categories: domain === 'earthquake' ? ['earthquakes'] : [], providerHint: '' },
        structuredVerticals: [],
        slots: { location: extra.place || '' },
        localCurrentRequest: { isLocalCurrentRequest: true, confidence: 0.95, domain, subject,
            place: extra.place || '', userArea: extra.userArea !== false, timeScope: extra.timeScope || 'today' }
    };
}

test('weather direct answer from Open-Meteo with rounded coords and source', async () => {
    let seenUrl = '';
    const result = await resolveLocalCurrentTurn({
        query: 'weather near me today',
        route: localRoute('weather', 'weather'),
        userLocation: { ...bengaluru, latitude: 12.97244, longitude: 77.59455 },
        timeZone: 'Asia/Kolkata', nowMs,
        fetchFn: async url => {
            seenUrl = String(url);
            return Response.json({
                current: { temperature_2m: 27.4, apparent_temperature: 29.1, relative_humidity_2m: 48,
                    precipitation: 0, weather_code: 2, wind_speed_10m: 11 },
                daily: { temperature_2m_max: [30], temperature_2m_min: [19], precipitation_probability_max: [10] }
            });
        }
    });
    assert.equal(result.action, 'answer');
    assert.match(result.response, /27\.4°C and partly cloudy in Bengaluru/);
    assert.match(result.response, /Today: 19–30°C/);
    assert.equal(result.sources[0].domain, 'api.open-meteo.com');
    const url = new URL(seenUrl);
    assert.equal(url.searchParams.get('latitude'), '12.972');
    assert.equal(url.searchParams.get('longitude'), '77.595');
});

test('air quality direct answer from Open-Meteo AQI with band and PM', async () => {
    const result = await resolveLocalCurrentTurn({
        query: 'AQI near me',
        route: localRoute('air_quality', 'air quality'),
        userLocation: bengaluru, timeZone: 'Asia/Kolkata', nowMs,
        fetchFn: async () => Response.json({
            current: { us_aqi: 132, european_aqi: 68, pm2_5: 48.2, pm10: 71.5 }
        })
    });
    assert.match(result.response, /US AQI 132 \(unhealthy for sensitive groups\)/);
    assert.match(result.response, /PM2\.5 48\.2 µg\/m³/);
    assert.equal(result.sources[0].publisher, 'Open-Meteo');
});

test('search-backed domains resolve place first and scope subject+place+time', async () => {
    for (const [domain, subject] of [
        ['hazard', 'flooding'], ['traffic', 'traffic congestion'], ['outage', 'power outage'],
        ['local_news', 'local news'], ['events', 'live music events'], ['prices', 'petrol price'],
        ['opening_hours', 'library opening hours'], ['other', 'road closure']
    ]) {
        const result = await resolveLocalCurrentTurn({
            query: `${subject} near me today`,
            route: localRoute(domain, subject),
            userLocation: bengaluru, timeZone: 'Asia/Kolkata', nowMs,
            fetchFn: async () => { throw new Error('search action must not fetch'); }
        });
        assert.equal(result.action, 'search', domain);
        assert.equal(result.placeLabel, 'Bengaluru, Karnataka, India', domain);
        assert.ok(result.searchQueries.length >= 2, domain);
        for (const q of result.searchQueries) {
            assert.match(q, /Bengaluru/, `${domain}: ${q}`);
            assert.doesNotMatch(q, /near me|my location|nearby/i, `${domain}: ${q}`);
            assert.match(q, /31 Dec 2026/, `${domain}: ${q}`);
        }
        assert.match(result.searchQueries[0], new RegExp(subject.split(' ')[0], 'i'), domain);
    }
    // Named place, no device location.
    const named = await resolveLocalCurrentTurn({
        query: 'flooding in Bengaluru today?',
        route: localRoute('hazard', 'flooding', { place: 'Bengaluru', userArea: false }),
        timeZone: 'Asia/Kolkata', nowMs, fetchFn: usgsFetch([])
    });
    assert.equal(named.action, 'search');
    assert.match(named.searchQueries[0], /flooding Bengaluru/);
    assert.deepEqual(buildLocalCurrentSearchQueries(
        { domain: 'hazard', subject: 'flooding near me', place: '', userArea: true, timeScope: 'today' },
        'Bengaluru', { nowMs, timeZone: 'Asia/Kolkata' }
    ).filter(q => /near me/i.test(q)), []);
});

test('user-area search-backed request without location gates, never worldwide', async () => {
    for (const domain of ['hazard', 'traffic', 'outage', 'local_news', 'events', 'prices', 'opening_hours', 'weather', 'air_quality']) {
        let fetched = false;
        const result = await resolveLocalCurrentTurn({
            query: 'near me today',
            route: localRoute(domain, domain.replace(/_/g, ' ')),
            timeZone: 'Asia/Kolkata', nowMs,
            fetchFn: async () => { fetched = true; return Response.json({}); }
        });
        assert.equal(result.action, 'needs_location', domain);
        assert.equal(result.needsLocation, true, domain);
        assert.equal(result.localCurrentRequest.domain, domain);
        assert.equal(fetched, false, domain);
    }
});

test('local-current fact gate rejects worldwide, other-place and old facts', () => {
    const scope = { domain: 'hazard', subject: 'flooding', placeLabel: 'Bengaluru, Karnataka, India', temporalWindow: 'day' };
    assert.equal(isLocalCurrentFact(
        { value: 'Flooding closed underpasses across Bengaluru after overnight rain.', quote: 'Flooding closed underpasses across Bengaluru.' },
        scope, { title: 'Bengaluru flooding', publishedAt: '2026-12-31T05:00:00Z' }, { nowMs }), true);
    assert.equal(isLocalCurrentFact(
        { value: 'Flooding affected 40 countries worldwide this year.', quote: 'Flooding affected 40 countries worldwide.' },
        scope, { title: 'Global flooding', publishedAt: '2026-12-31T05:00:00Z' }, { nowMs }), false);
    assert.equal(isLocalCurrentFact(
        { value: 'Flooding closed roads across Mumbai after heavy rain.', quote: 'Flooding closed roads across Mumbai.' },
        scope, { title: 'Mumbai flooding', publishedAt: '2026-12-31T05:00:00Z' }, { nowMs }), false);
    assert.equal(isLocalCurrentFact(
        { value: 'Flooding closed underpasses across Bengaluru in 2023.', quote: 'Flooding in Bengaluru in 2023.' },
        scope, { title: 'Bengaluru flooding', publishedAt: '2023-06-01T05:00:00Z' }, { nowMs }), false);
    // Opening hours pages may be undated/older yet still current facts.
    assert.equal(isLocalCurrentFact(
        { value: 'The Bengaluru central library is open from 8 am to 8 pm.', quote: 'open from 8 am to 8 pm' },
        { ...scope, domain: 'opening_hours' }, { title: 'Bengaluru library hours', publishedAt: '2024-01-01T00:00:00Z' }, { nowMs }), true);
});

test('extractive rescue with local scope caps at caller limit and drops worldwide/old', async () => {
    const { extractVerifiedPassagesFallback } = await import('../api/_lib/research-engine.js');
    const scope = { domain: 'hazard', subject: 'flooding', placeLabel: 'Bengaluru, Karnataka', temporalWindow: 'day' };
    const local = i => `Flooding update ${i} closed roads across Bengaluru in Karnataka on Thursday morning, officials said in bulletin ${i}.`;
    const sources = [
        { id: 1, url: 'https://example.org/global', title: 'Global flooding',
          fullArticleText: 'Flooding affected 40 countries worldwide this year according to a global disaster statistics report published for every continent.' },
        { id: 2, url: 'https://example.org/old', title: 'Bengaluru flooding archive', publishedAt: '2023-06-01T00:00:00Z',
          fullArticleText: 'Flooding closed underpasses across Bengaluru in Karnataka during the monsoon of 2023, the city corporation said at the time.' },
        ...[3, 4, 5, 6, 7, 8].map(id => ({
            id, url: `https://example.org/local-${id}`, title: `Bengaluru flooding ${id}`,
            publishedAt: '2026-12-31T05:00:00Z',
            fullArticleText: `${local(id)} Waterlogging slowed traffic near Bengaluru junctions while crews cleared drains through the morning hours.`
        }))
    ];
    const picked = extractVerifiedPassagesFallback('flooding Bengaluru Karnataka today 31 Dec 2026', sources,
        [], [], 4, [], null, false, { scopeTerms: ['bengaluru', 'karnataka'], localCurrentScope: scope });
    assert.ok(picked.length >= 1 && picked.length <= 4, JSON.stringify(picked));
    assert.ok(picked.every(p => p.sourceId >= 3), JSON.stringify(picked));
});

test('compact semantic retry recovers inside total budget; router-down invents nothing', async () => {
    const { routeWithLlm, clearLlmRouterState, buildCompactRouterSystemPrompt } = await import('../api/_lib/llm-router.js');
    clearLlmRouterState();
    assert.ok(buildCompactRouterSystemPrompt().length < 6000);
    let calls = 0;
    const recovered = await routeWithLlm('Is it flooding near me today?', {
        bypassCache: true,
        timeoutMs: 1600,
        providers: [{ name: 'groq', key: 'g-compact', model: 'openai/gpt-oss-20b' }],
        adapter: async ({ system }) => {
            calls++;
            if (!system.includes('compact') && calls === 1) return { broken: true };
            // Compact prompt is identified by size, not a marker word.
            if (system.length > 6000) return { broken: true };
            return {
                intent: 'local flooding check', intents: ['local flooding check'],
                strategy: 'live_web', answerScope: 'narrow_fact', requiredTools: ['web_search'],
                retrievalRequired: true, freshness: 'current', temporalWindow: 'day',
                locationDependent: true, standaloneQuery: 'flooding near user today',
                searchQueries: ['flooding today'],
                localCurrentRequest: { isLocalCurrentRequest: true, confidence: 0.93, domain: 'hazard',
                    subject: 'flooding', place: '', userArea: true, timeScope: 'today' }
            };
        }
    });
    assert.equal(recovered.source, 'llm_router');
    assert.equal(recovered.routerRetry, 'compact');
    assert.equal(recovered.localCurrentRequest.domain, 'hazard');
    assert.equal(calls, 2);

    clearLlmRouterState();
    const down = await routeWithLlm('Was there any earthquake today, Near me?', {
        bypassCache: true,
        timeoutMs: 900,
        providers: [{ name: 'groq', key: 'g-down', model: 'openai/gpt-oss-20b' }],
        adapter: async () => { throw new Error('provider_down'); }
    });
    assert.equal(down.source, 'minimal_fallback');
    assert.equal(down.localCurrentRequest, null);
    assert.ok(!down.requiredTools.includes('integration_lookup'));
    assert.ok(down.attempts.some(a => a.outcome.startsWith('compact_')));
});

test('local-current clarify decision converts to live lookup with location gate downstream', async () => {
    const { validateRoutingDecision } = await import('../api/_lib/llm-router.js');
    const checked = validateRoutingDecision({
        intent: 'local air quality check', intents: ['local air quality check'],
        strategy: 'clarify', clarification: 'Which city?',
        answerScope: 'narrow_fact', requiredTools: [], retrievalRequired: false,
        freshness: 'current', temporalWindow: 'day', locationDependent: true,
        standaloneQuery: 'AQI near user now', searchQueries: [],
        localCurrentRequest: { isLocalCurrentRequest: true, confidence: 0.9, domain: 'air_quality',
            subject: 'air quality', place: '', userArea: true, timeScope: 'now' }
    }, 'What is the AQI near me right now?');
    assert.equal(checked.decision.strategy, 'live_web');
    assert.equal(checked.decision.clarification, '');
    assert.equal(checked.decision.localCurrentRequest.domain, 'air_quality');
    assert.equal(checked.decision.locationDependent, true);
});

test('local-current domain other plus earthquakes category normalizes to catalogue domain', async () => {
    const { validateRoutingDecision } = await import('../api/_lib/llm-router.js');
    const checked = validateRoutingDecision({
        intent: 'local_current', intents: ['local_current'], strategy: 'live_web',
        answerScope: 'narrow_fact', requiredTools: ['web_search'], retrievalRequired: true,
        freshness: 'current', temporalWindow: 'day', locationDependent: true,
        integration: { categories: ['earthquakes'], providerHint: '', geography: { countries: [], regions: [], source: 'none' } },
        standaloneQuery: 'earthquake near user today', searchQueries: [],
        localCurrentRequest: { isLocalCurrentRequest: true, confidence: 0.9, domain: 'other',
            subject: 'earthquake', place: '', userArea: true, timeScope: 'today' }
    }, 'Was there any earthquake today, near me?');
    assert.equal(checked.decision.localCurrentRequest.domain, 'earthquake');
    assert.ok(checked.decision.requiredTools.includes('integration_lookup'));
});
