import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
    REGISTERED_TOOLS,
    buildRouterSystemPrompt,
    clearLlmRouterState,
    minimalDeterministicFallbackRoute,
    routeWithLlm,
    validateRoutingDecision
} from '../api/_lib/llm-router.js';
import {
    applyPlacesFollowUp,
    attachRatingEvidence,
    buildPlacesAnswer,
    categoryRadiusMeters,
    clearPlacesCache,
    decidePlacesAction,
    dedupePlaces,
    fetchNearbyPlaces,
    parseOpeningHoursOpenNow,
    parseOverpassElements,
    rankPlaces,
    resolvePlacesTurn,
    sanitizePlaceRequest,
    sanitizePlacesContext
} from '../api/_lib/places.js';

const ORIGIN = { latitude: 12.972, longitude: 77.595, label: 'Bengaluru, Karnataka', city: 'Bengaluru', state: 'Karnataka' };
const NOW = new Date('2026-12-24T13:00:00'); // Thursday 13:00 local

function routerDecision(placeRequest, extra = {}) {
    return {
        intent: 'local place request',
        strategy: 'direct_chat',
        answerScope: 'overview',
        entities: [],
        requiredTools: [],
        retrievalRequired: false,
        freshness: 'current',
        verticalHint: 'general',
        slots: { location: '' },
        standaloneQuery: 'places',
        searchQueries: [],
        placeRequest,
        ...extra
    };
}

// Paraphrase matrix: the LLM router (mocked) makes the semantic call; the
// system must act on its structured placeRequest whatever the phrasing.
const POSITIVE_PARAPHRASES = [
    { text: "I'm starving, what can I do about that around here?", placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '', openNow: true } },
    { text: 'bored out of my mind this evening, any ideas?', placeRequest: { isLocalPlaceRequest: true, confidence: 0.85, category: 'sightseeing', constraints: [], area: '' } },
    { text: 'planning something romantic for tonight, somewhere not too loud', placeRequest: { isLocalPlaceRequest: true, confidence: 0.88, category: 'restaurant', constraints: ['romantic', 'quiet'], area: '' } },
    { text: 'bhai bhook lagi hai, kuch accha khana hai aas paas?', placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '' } },
    { text: 'coffee in Indiranagar that is still open?', placeRequest: { isLocalPlaceRequest: true, confidence: 0.95, category: 'coffee', constraints: [], area: 'Indiranagar', openNow: true } },
    { text: 'make it cheaper than those', placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['cheaper'], area: '', followUpOfPreviousPlaces: true } }
];

const NEGATIVE_PARAPHRASES = [
    { text: "I'm hungry for knowledge about black holes", placeRequest: { isLocalPlaceRequest: false, confidence: 0.05, category: 'generic', constraints: [], area: '' } },
    { text: 'give me a recipe for masala dosa at home', placeRequest: { isLocalPlaceRequest: false, confidence: 0.04, category: 'generic', constraints: [], area: '' } },
    { text: 'when was that famous restaurant founded?', placeRequest: { isLocalPlaceRequest: false, confidence: 0.1, category: 'generic', constraints: [], area: '' } },
    { text: 'write code to find the nearest point in an array', placeRequest: { isLocalPlaceRequest: false, confidence: 0.02, category: 'generic', constraints: [], area: '' } }
];

test('nearby_places is registered and described semantically in the router prompt', () => {
    assert.ok(REGISTERED_TOOLS.includes('nearby_places'));
    const prompt = buildRouterSystemPrompt();
    assert.match(prompt, /nearby_places/);
    assert.match(prompt, /placeRequest/);
    assert.match(prompt, /Judge meaning, not wording/);
    assert.match(prompt, /followUpOfPreviousPlaces/);
});

test('paraphrase matrix: mocked router decisions drive places action', async () => {
    clearLlmRouterState();
    for (const item of POSITIVE_PARAPHRASES) {
        const decision = await routeWithLlm(item.text, {
            bypassCache: true,
            adapter: async () => routerDecision(item.placeRequest)
        });
        assert.equal(decision.source, 'llm_router', item.text);
        assert.equal(decision.placeRequest.isLocalPlaceRequest, true, item.text);
        assert.ok(decision.requiredTools.includes('nearby_places'), item.text);
        assert.equal(decision.verticalHint, 'places', item.text);
        assert.equal(
            decidePlacesAction(decision.placeRequest, { hasLocation: true, hasPrevious: true }),
            'execute',
            item.text
        );
    }
    for (const item of NEGATIVE_PARAPHRASES) {
        const decision = await routeWithLlm(item.text, {
            bypassCache: true,
            adapter: async () => routerDecision(item.placeRequest)
        });
        assert.equal(decision.placeRequest.isLocalPlaceRequest, false, item.text);
        assert.ok(!decision.requiredTools.includes('nearby_places'), item.text);
        assert.equal(
            decidePlacesAction(decision.placeRequest, { hasLocation: true, hasPrevious: true }),
            'chat',
            item.text
        );
    }
});

test('no hardcoded intent keywords: router/places code has no intent regexes or keyword lists', async () => {
    // Category -> OSM tag tables and the router prompt's semantic tool
    // description are allowed; classifying raw user text by keyword is not.
    for (const file of ['../api/_lib/llm-router.js', '../api/_lib/places.js']) {
        const rawSource = await readFile(new URL(file, import.meta.url), 'utf8');
        // Strip strings/comments first so the router prompt's semantic
        // description (prose, not code) is not mistaken for a regex.
        const source = rawSource
            .replace(/\/\*[\s\S]*?\*\//g, ' ')
            .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
            .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
            .replace(/`(?:\\.|[^`\\])*`/g, '``');
        const regexLiterals = source.match(/\/(?:\\.|[^\/\n])+\/[a-z]*/g) || [];
        for (const literal of regexLiterals) {
            assert.doesNotMatch(
                literal,
                /hungry|starving|bored|restaurant|cafe|nearby|near\\s|date.?night|khana|bhook/i,
                `${file} must not classify intent with regex ${literal}`
            );
        }
        assert.doesNotMatch(source, /(?:INTENT|PLACE|LOCATION)_?KEYWORDS|keywordList|intentWords/i, file);
    }
});

test('placeRequest sanitisation clamps confidence, category, constraints, radius', () => {
    const clean = sanitizePlaceRequest({
        isLocalPlaceRequest: true,
        confidence: 7,
        category: 'Food!!',
        constraints: ['Veg', 'veg', 'x'.repeat(80), 42, 'quiet', 'a', 'b', 'c', 'd', 'e'],
        area: '  Indiranagar   Bengaluru ',
        radiusMeters: 999999,
        openNow: 'yes',
        followUpOfPreviousPlaces: 1
    });
    assert.equal(clean.confidence, 1);
    assert.equal(clean.category, 'restaurant');
    assert.ok(clean.constraints.length <= 6);
    assert.ok(clean.constraints.every(c => c.length <= 40));
    assert.equal(clean.area, 'Indiranagar Bengaluru');
    assert.equal(clean.radiusMeters, 15000);
    assert.equal(clean.openNow, false);
    assert.equal(clean.followUpOfPreviousPlaces, false);
    assert.equal(sanitizePlaceRequest(null), null);
    assert.equal(sanitizePlaceRequest('restaurant near me'), null);
    assert.equal(categoryRadiusMeters('coffee', null), 1500);
    assert.equal(categoryRadiusMeters('restaurant', null), 3000);
    assert.equal(categoryRadiusMeters('sightseeing', null), 8000);
});

test('guardrails: web off, medium confidence, missing location, named area', () => {
    const high = { isLocalPlaceRequest: true, confidence: 0.9, category: 'cafe', constraints: [], area: '' };
    const medium = { ...high, confidence: 0.55 };
    const low = { ...high, confidence: 0.2 };
    assert.equal(decidePlacesAction(high, { webOff: true, hasLocation: true }), 'chat');
    assert.equal(decidePlacesAction(high, { hasLocation: false }), 'needs_location');
    assert.equal(decidePlacesAction({ ...high, area: 'Koramangala' }, { hasLocation: false }), 'execute');
    assert.equal(decidePlacesAction(high, { hasLocation: true }), 'execute');
    assert.equal(decidePlacesAction(medium, { hasLocation: true }), 'execute');
    assert.equal(decidePlacesAction(low, { hasLocation: true }), 'chat');

    // Web Off strips the tool in validation, like web_search.
    const checked = validateRoutingDecision(
        routerDecision(high, { requiredTools: ['nearby_places', 'web_search'] }),
        'coffee?',
        { webMode: 'off' }
    );
    assert.equal(checked.valid, true);
    assert.ok(!checked.decision.requiredTools.includes('nearby_places'));
    assert.ok(!checked.decision.requiredTools.includes('web_search'));

    // Heuristic fallback (router down) never invents a places request.
    assert.equal(minimalDeterministicFallbackRoute('I am hungry').placeRequest, null);
});

function overpassFixture() {
    return {
        elements: [
            { type: 'node', id: 1, lat: 12.9725, lon: 77.5955, tags: { name: 'Dosa House', amenity: 'restaurant', cuisine: 'south_indian;vegetarian', opening_hours: 'Mo-Su 07:00-22:00', 'addr:street': 'MG Road', 'addr:city': 'Bengaluru', website: 'https://example.com/dosa', 'diet:vegetarian': 'yes' } },
            // Duplicate of Dosa House a few metres away (way vs node).
            { type: 'way', id: 2, center: { lat: 12.97255, lon: 77.59555 }, tags: { name: 'Dosa House', amenity: 'restaurant', cuisine: 'south_indian' } },
            { type: 'node', id: 3, lat: 12.975, lon: 77.598, tags: { name: 'Night Owl Biryani', amenity: 'restaurant', cuisine: 'biryani', opening_hours: 'Mo-Su 18:00-02:00' } },
            { type: 'node', id: 4, lat: 12.98, lon: 77.60, tags: { name: 'Green Bowl', amenity: 'restaurant', cuisine: 'vegetarian;salad', opening_hours: '24/7', 'diet:vegetarian': 'yes' } },
            { type: 'node', id: 5, lat: 12.99, lon: 77.61, tags: { amenity: 'restaurant' } }
        ]
    };
}

test('overpass parsing: dedupe, distance, open-now, ranking, constraint match', () => {
    const request = sanitizePlaceRequest({ isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], openNow: true });
    const parsed = parseOverpassElements(overpassFixture().elements, ORIGIN, request, NOW);
    assert.equal(parsed.length, 4); // unnamed dropped
    const deduped = dedupePlaces(parsed);
    assert.equal(deduped.length, 3);
    const dosa = deduped.find(p => p.name === 'Dosa House');
    assert.ok(dosa.distanceMeters < 200);
    assert.equal(dosa.openNow, true);
    assert.match(dosa.address, /MG Road/);
    assert.equal(deduped.find(p => p.name === 'Night Owl Biryani').openNow, false);
    assert.equal(deduped.find(p => p.name === 'Green Bowl').openNow, true);
    const ranked = rankPlaces(deduped, request);
    assert.equal(ranked[0].name, 'Dosa House');
    assert.ok(ranked.every(p => p.openNow !== false), 'openNow request filters closed places when enough remain');
});

test('opening hours parser handles ranges, days, overnight, unknown', () => {
    assert.equal(parseOpeningHoursOpenNow('24/7', NOW), true);
    assert.equal(parseOpeningHoursOpenNow('09:00-22:00', NOW), true);
    assert.equal(parseOpeningHoursOpenNow('18:00-02:00', NOW), false);
    assert.equal(parseOpeningHoursOpenNow('Mo-Fr 09:00-17:00; Sa 10:00-14:00', NOW), true); // Thursday
    assert.equal(parseOpeningHoursOpenNow('Sa-Su 10:00-14:00', NOW), false);
    assert.equal(parseOpeningHoursOpenNow('Mo-Su off', NOW), false);
    assert.equal(parseOpeningHoursOpenNow('sunrise-sunset', NOW), null);
    assert.equal(parseOpeningHoursOpenNow('', NOW), null);
});

test('fetchNearbyPlaces widens once, caches, and survives timeout/empty', async () => {
    clearPlacesCache();
    const request = { isLocalPlaceRequest: true, confidence: 0.9, category: 'coffee', constraints: [], area: '' };
    let calls = 0;
    const wideningFetch = async (url, init) => {
        calls++;
        assert.match(String(init.headers['User-Agent']), /JARVIS/);
        const body = decodeURIComponent(String(init.body));
        assert.match(body, /around:\d+,12\.972,77\.595/);
        const elements = calls === 1
            ? overpassFixture().elements.slice(0, 1)
            : overpassFixture().elements;
        return { ok: true, json: async () => ({ elements }) };
    };
    const widened = await fetchNearbyPlaces({ placeRequest: request, origin: ORIGIN, fetchFn: wideningFetch, now: NOW });
    assert.equal(calls, 2);
    assert.equal(widened.widened, true);
    assert.equal(widened.radiusMeters, 3000);
    assert.ok(widened.places.length >= 3);

    const cached = await fetchNearbyPlaces({ placeRequest: request, origin: ORIGIN, fetchFn: wideningFetch, now: NOW });
    assert.equal(cached.cached, true);
    assert.equal(calls, 2, 'cache hit must not refetch');

    clearPlacesCache();
    const empty = await fetchNearbyPlaces({
        placeRequest: request,
        origin: ORIGIN,
        fetchFn: async () => ({ ok: true, json: async () => ({ elements: [] }) }),
        now: NOW
    });
    assert.equal(empty.status, 'empty');
    assert.deepEqual(empty.places, []);

    clearPlacesCache();
    const timedOut = await fetchNearbyPlaces({
        placeRequest: request,
        origin: ORIGIN,
        fetchFn: async () => { throw Object.assign(new Error('places_timeout'), { name: 'AbortError' }); },
        now: NOW
    });
    assert.equal(timedOut.status, 'timeout');
    assert.deepEqual(timedOut.places, []);
});

test('ratings attach only with explicit source evidence', () => {
    const places = parseOverpassElements(overpassFixture().elements, ORIGIN, { category: 'restaurant' }, NOW);
    attachRatingEvidence(places, [
        { title: 'Dosa House reviews', description: 'Dosa House is rated 4.6/5 by diners', url: 'https://reviews.example.com/dosa', domain: 'reviews.example.com' },
        { title: 'Green Bowl', description: 'A lovely spot, no score mentioned', url: 'https://example.com/green', domain: 'example.com' }
    ]);
    assert.equal(places.find(p => p.name === 'Dosa House').rating, 4.6);
    assert.equal(places.find(p => p.name === 'Dosa House').ratingSource.domain, 'reviews.example.com');
    assert.equal(places.find(p => p.name === 'Green Bowl').rating, null);
    assert.equal(rankPlaces(places, {})[0].name, 'Dosa House', 'highest rated first');
});

test('resolvePlacesTurn: execute, needs-location, named area, search-only, empty fallback', async () => {
    clearPlacesCache();
    const fetchFn = async url => {
        if (String(url).includes('nominatim')) {
            return { ok: true, json: async () => [{ lat: '12.978', lon: '77.640', display_name: 'Indiranagar, Bengaluru' }] };
        }
        return { ok: true, json: async () => overpassFixture() };
    };
    const searchFn = async query => {
        assert.doesNotMatch(query, /12\.97|77\.59/, 'search queries must not contain coordinates');
        return { sources: [{ title: 'Dosa House', description: 'Dosa House rated 4.6/5', url: 'https://reviews.example.com/dosa', domain: 'reviews.example.com' }], ragText: 'sources' };
    };

    const executed = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '', openNow: true },
        userLocation: ORIGIN, fetchFn, searchFn, now: NOW
    });
    assert.equal(executed.action, 'execute');
    assert.ok(executed.places.length >= 2 && executed.places.length <= 6); // open-now filter drops the closed place
    assert.ok(executed.places[0].directionsUrl.includes('google.com/maps/dir'));
    assert.equal(executed.places.find(p => p.name === 'Dosa House').rating, 4.6);
    assert.ok(executed.placesContext.places.length >= 2);
    assert.equal(executed.placesContext.origin.latitude, 12.972);

    const needsLocation = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: null, fetchFn, searchFn, now: NOW
    });
    assert.equal(needsLocation.action, 'needs_location');
    assert.equal(needsLocation.needsLocation, true);
    assert.match(needsLocation.response, /Use my location/);
    assert.match(needsLocation.spokenSummary, /Which area/);

    // Named area geocodes and wins without any device location.
    clearPlacesCache();
    const named = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.95, category: 'coffee', constraints: [], area: 'Indiranagar' },
        userLocation: null, fetchFn, searchFn, now: NOW
    });
    assert.equal(named.action, 'execute');
    assert.ok(named.places.length >= 1);

    const medium = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.55, category: 'restaurant', constraints: [], area: '' },
        userLocation: ORIGIN, fetchFn, searchFn, now: NOW
    });
    assert.equal(medium.action, 'execute');
    assert.ok(medium.places.length >= 1, 'medium confidence uses verified map places, never LLM-invented names');

    // Map data down -> search-only with disclosure, no invented places.
    clearPlacesCache();
    const down = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: ORIGIN,
        fetchFn: async () => { throw new Error('down'); },
        searchFn,
        now: NOW
    });
    assert.equal(down.action, 'execute');
    assert.deepEqual(down.places, []);
    assert.match(down.disclosure, /not listing unverified names/);
    assert.ok(down.sources.length >= 1);
});

test('follow-up refinement filters/reranks cached results without re-query', async () => {
    const previous = sanitizePlacesContext({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '' },
        areaLabel: 'Bengaluru',
        origin: ORIGIN,
        places: parseOverpassElements(overpassFixture().elements, ORIGIN, { category: 'restaurant' }, NOW),
        savedAt: NOW.getTime()
    });
    const vegetarian = applyPlacesFollowUp(previous, sanitizePlaceRequest({
        isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant',
        constraints: ['vegetarian'], followUpOfPreviousPlaces: true
    }));
    assert.ok(vegetarian.length >= 2);
    assert.ok(vegetarian.every(p => /vegetarian/.test(p._haystack)));

    const closer = applyPlacesFollowUp(previous, sanitizePlaceRequest({
        isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant',
        constraints: ['closer'], followUpOfPreviousPlaces: true
    }));
    const distances = closer.map(p => p.distanceMeters);
    assert.deepEqual(distances, [...distances].sort((a, b) => a - b));

    // Unmatchable refinement signals a fresh query.
    assert.equal(applyPlacesFollowUp(previous, sanitizePlaceRequest({
        isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant',
        constraints: ['sushi'], followUpOfPreviousPlaces: true
    })), null);

    // End-to-end follow-up uses cache even with no location/search.
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], area: '', followUpOfPreviousPlaces: true },
        userLocation: null,
        previousContext: previous,
        fetchFn: async () => { throw new Error('must not fetch'); },
        searchFn: async () => { throw new Error('must not search'); },
        now: NOW
    });
    assert.equal(result.action, 'execute');
    assert.equal(result.fromCache, true);
    assert.ok(result.places.length >= 2);
});

test('converse spoken summary: top 3 only, no URLs or addresses', () => {
    const places = rankPlaces(
        dedupePlaces(parseOverpassElements(overpassFixture().elements, ORIGIN, { category: 'restaurant' }, NOW)),
        { category: 'restaurant', constraints: [] }
    );
    const many = [...places, ...places.map((p, i) => ({ ...p, id: `x${i}`, name: `Extra Place ${i}`, distanceMeters: 3000 + i }))];
    const answer = buildPlacesAnswer({
        places: many,
        placeRequest: { category: 'restaurant', constraints: [] },
        areaLabel: 'Bengaluru'
    });
    assert.ok(answer.places.length <= 6);
    assert.doesNotMatch(answer.spokenSummary, /https?:|www\.|MG Road/);
    const mentioned = many.filter(p => answer.spokenSummary.includes(p.name));
    assert.ok(mentioned.length <= 3, `spoken summary mentioned ${mentioned.length} places`);
    assert.match(answer.spokenSummary, /full list with directions is in the chat/);
});

test('frontend wiring: coarse cached location, cards, chip, spokenSummary preference', async () => {
    const legacy = await readFile(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.match(legacy, /round3/);
    assert.match(legacy, /placesContext: globalThis\.__jarvisLastPlacesContext/);
    assert.match(legacy, /buildPlaceCardsHtml/);
    assert.match(legacy, /Use my location/);
    assert.match(legacy, /donePayload\.spokenSummary/);
    assert.match(legacy, /meta\?\.spokenSummary \|\| cleanText/);
    // Card fields are escaped, never interpolated raw.
    assert.match(legacy, /escapeHtml\(place\.name/);
    assert.match(legacy, /escapeHtml\(place\.address\)/);

    const chat = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.match(chat, /routerProbeOnly/);
    assert.match(chat, /Searching nearby/);
    assert.match(chat, /Reading live sources/);
    assert.match(chat, /resolvePlacesTurn/);
});

test('rating: hotel class is not a rating; distant rating not attached', () => {
    const places = [{ name: 'Grand Hotel' }, { name: 'Far Place' }];
    attachRatingEvidence(places, [
        { title: 'Grand Hotel, a 5 star hotel', description: 'luxury stay' },
        { title: 'Far Place guide', description: 'x'.repeat(300) + ' rated 4.9/5' }
    ]);
    assert.equal(places[0].rating, undefined);
    assert.equal(places[1].rating, undefined);
});
