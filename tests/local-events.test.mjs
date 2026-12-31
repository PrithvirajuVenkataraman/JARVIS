import test from 'node:test';
import assert from 'node:assert/strict';
import {
    earthquakeArguments,
    earthquakeWindow,
    isSemanticEarthquakeRoute,
    resolveEarthquakeTurn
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

test('router disasters vertical plus seismic intent label normalizes category', async () => {
    const { validateRoutingDecision } = await import('../api/_lib/llm-router.js');
    const checked = validateRoutingDecision({
        intent: 'check recent earthquakes near the user',
        intents: ['check recent earthquakes near the user'],
        strategy: 'live_web', answerScope: 'narrow_fact',
        requiredTools: ['web_search'], retrievalRequired: true,
        freshness: 'current', temporalWindow: 'day', locationDependent: true,
        verticalHint: 'disasters', structuredVerticals: ['disasters'],
        integration: { categories: [], providerHint: '', geography: { countries: [], regions: [], source: 'none' } },
        standaloneQuery: 'Was there any earthquake today near me?', searchQueries: []
    }, 'Was there any earthquake today, Near me?');
    assert.ok(checked.decision.integration.categories.includes('earthquakes'));
    assert.ok(checked.decision.requiredTools.includes('integration_lookup'));
});

test('router-down fallback still routes local seismic check to catalogue', async () => {
    const { minimalDeterministicFallbackRoute } = await import('../api/_lib/llm-router.js');
    const nearMe = minimalDeterministicFallbackRoute('Was there any earthquake today, Near me?', { webMode: 'auto' });
    assert.equal(nearMe.source, 'minimal_fallback');
    assert.equal(isSemanticEarthquakeRoute(nearMe), true);
    assert.equal(nearMe.locationDependent, true);
    const named = minimalDeterministicFallbackRoute('Was there an earthquake today near Bengaluru?', { webMode: 'auto' });
    assert.equal(named.slots.location, 'Bengaluru');
    assert.equal(named.locationDependent, false);
    const explainer = minimalDeterministicFallbackRoute('Explain what causes an earthquake', { webMode: 'auto' });
    assert.equal(isSemanticEarthquakeRoute(explainer), false);
});
