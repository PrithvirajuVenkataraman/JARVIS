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
    buildOverpassQuery,
    countUsablePlaces,
    detectPlaceCountConflicts,
    extractWebPlaceCandidates,
    filterPlacesForRequest,
    geocodeArea,
    haversineMeters,
    normalizePlaceCategory,
    parseOpeningHoursOpenNow,
    resolvePlacesTimeZoneAccurate,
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

test('fetchNearbyPlaces widens once, never caches, and survives timeout/empty', async () => {
    clearPlacesCache();
    const request = { isLocalPlaceRequest: true, confidence: 0.9, category: 'coffee', constraints: [], area: '' };
    let calls = 0;
    const wideningFetch = async (url, init) => {
        calls++;
        assert.match(String(init.headers['User-Agent']), /JARVIS/);
        const body = decodeURIComponent(String(init.body));
        assert.match(body, /around:\d+,12\.972,77\.595/);
        const cafeElements = overpassFixture().elements.map(el => ({
            ...el, tags: { ...el.tags, amenity: 'cafe' }
        }));
        const elements = calls === 1
            ? cafeElements.slice(0, 1)
            : cafeElements;
        return { ok: true, json: async () => ({ elements }) };
    };
    const widened = await fetchNearbyPlaces({ placeRequest: request, origin: ORIGIN, fetchFn: wideningFetch, now: NOW });
    assert.equal(calls, 2);
    assert.equal(widened.widened, true);
    assert.equal(widened.radiusMeters, 3000);
    assert.ok(widened.places.length >= 3);

    const repeated = await fetchNearbyPlaces({ placeRequest: request, origin: ORIGIN, fetchFn: wideningFetch, now: NOW });
    assert.equal(repeated.cached, undefined);
    assert.ok(calls > 2, 'realtime policy: repeat places lookup refetches live');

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
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.95, category: 'restaurant', constraints: [], area: 'Indiranagar' },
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
    assert.match(legacy, /placesContext: currentPlacesContext\(\)/);
    assert.match(legacy, /buildPlaceCardsHtml/);
    assert.match(legacy, /Use my location/);
    assert.match(legacy, /donePayload\.spokenSummary/);
    assert.match(legacy, /meta\?\.spokenSummary \|\| cleanText/);
    // Card fields are escaped, never interpolated raw.
    assert.match(legacy, /escapeHtml\(place\.name/);
    assert.match(legacy, /escapeHtml\(place\.address\)/);

    const chat = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.doesNotMatch(chat, /routerProbeOnly|probeRestore/);
    assert.match(chat, /routerDecided/);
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

test('batch4: category vocabulary haircut/dentist/grocery', async () => {
    const { normalizePlaceCategory, buildOverpassQuery } = await import('../api/_lib/places.js');
    assert.equal(normalizePlaceCategory('haircut'), 'haircut');
    assert.equal(normalizePlaceCategory('barber'), 'haircut');
    assert.equal(normalizePlaceCategory('dentist'), 'dentist');
    assert.equal(normalizePlaceCategory('dental clinic'), 'dentist');
    assert.equal(normalizePlaceCategory('grocery'), 'grocery');
    assert.equal(normalizePlaceCategory('supermarket'), 'grocery');
    assert.match(buildOverpassQuery('haircut', 1, 2, 1000), /hairdresser/);
    assert.match(buildOverpassQuery('dentist', 1, 2, 1000), /dentist/);
    assert.match(buildOverpassQuery('grocery', 1, 2, 1000), /supermarket/);
    assert.match(buildRouterSystemPrompt(), /haircut\|dentist\|grocery/);
});

test('batch4: 0.41 places does not suppress 0.99 self-location; clarify not overwritten', () => {
    const selfWins = validateRoutingDecision(routerDecision(
        { isLocalPlaceRequest: true, confidence: 0.41, category: 'restaurant', constraints: [], area: '' },
        { selfLocationRequest: { isSelfLocationRequest: true, confidence: 0.99 } }
    ), 'where am I', {});
    assert.equal(selfWins.decision.selfLocationRequest.confidence, 0.99);
    assert.ok(!selfWins.decision.requiredTools.includes('nearby_places'));

    const clarify = validateRoutingDecision(routerDecision(
        { isLocalPlaceRequest: true, confidence: 0.95, category: 'restaurant', constraints: [], area: '' },
        { strategy: 'clarify', clarification: 'Which area?' }
    ), 'food?', {});
    assert.equal(clarify.decision.strategy, 'clarify');
    assert.equal(clarify.decision.clarification, 'Which area?');
});

test('batch4: vegetarian=no is not a match; intro does not claim zero matches', async () => {
    const { constraintMatchScore } = await import('../api/_lib/places.js');
    const places = parseOverpassElements([
        { type: 'node', id: 1, lat: 12.9725, lon: 77.5955, tags: { name: 'Meat Place', amenity: 'restaurant', 'diet:vegetarian': 'no' } },
        { type: 'node', id: 2, lat: 12.973, lon: 77.596, tags: { name: 'Non Vegetarian House', amenity: 'restaurant' } },
        { type: 'node', id: 3, lat: 12.974, lon: 77.597, tags: { name: 'Green Place', amenity: 'restaurant', 'diet:vegetarian': 'yes' } }
    ], ORIGIN, { category: 'restaurant' }, NOW);
    assert.equal(constraintMatchScore(places[0], ['vegetarian']), 0);
    assert.equal(constraintMatchScore(places[1], ['vegetarian']), 0);
    assert.equal(constraintMatchScore(places[2], ['vegetarian']), 1);
    const answer = buildPlacesAnswer({
        places: [places[0]],
        placeRequest: { category: 'restaurant', constraints: ['vegetarian'] },
        areaLabel: 'Bengaluru'
    });
    assert.doesNotMatch(answer.response, /matching vegetarian/);
    assert.match(answer.response, /could not verify vegetarian/);
});

test('batch4: rating sort yields to open-now and constraints; copy and spoken lead agree', () => {
    const base = { kind: 'restaurant', cuisine: '', distanceMeters: 500, priceLevel: '', website: '' };
    const closedTop = { ...base, id: 'a', name: 'Closed Top', rating: 4.9, openNow: false, _haystack: 'closed top restaurant' };
    const openLower = { ...base, id: 'b', name: 'Open Lower', rating: 4.1, openNow: true, _haystack: 'open lower restaurant vegetarian' };
    const unknown = { ...base, id: 'c', name: 'Unknown Hours', rating: 4.8, openNow: null, _haystack: 'unknown hours restaurant' };
    const ranked = rankPlaces([closedTop, unknown, openLower], { category: 'restaurant', constraints: [], openNow: true });
    assert.deepEqual(ranked.map(p => p.name), ['Open Lower', 'Unknown Hours'], 'closed dropped, unknown after open');
    const answer = buildPlacesAnswer({ places: ranked, placeRequest: { category: 'restaurant', constraints: [], openNow: true }, areaLabel: 'Bengaluru' });
    assert.match(answer.response, /open-now options first/);
    assert.match(answer.response, /opening hours unknown/);
    assert.match(answer.spokenSummary, /Open now, first is Open Lower/);
    assert.doesNotMatch(answer.spokenSummary, /Top rated is|Closest is/);

    const vegRanked = rankPlaces([closedTop, openLower], { category: 'restaurant', constraints: ['vegetarian'] });
    assert.equal(vegRanked[0].name, 'Open Lower', 'constraint fit beats rating');
    const closer = buildPlacesAnswer({
        places: rankPlaces([{ ...openLower, distanceMeters: 100 }, { ...closedTop, openNow: true, distanceMeters: 900 }],
            { category: 'restaurant', constraints: ['closer'] }),
        placeRequest: { category: 'restaurant', constraints: ['closer'] },
        areaLabel: 'Bengaluru'
    });
    assert.match(closer.response, /closest first/);
    assert.match(closer.spokenSummary, /Closest is Open Lower/);
});

test('batch4: open-now all closed is labelled; follow-up all closed re-queries', () => {
    const closed = [{ id: 'a', name: 'Shut', kind: 'cafe', cuisine: '', distanceMeters: 100, openNow: false, rating: null, _haystack: 'shut cafe' }];
    const answer = buildPlacesAnswer({ places: closed, placeRequest: { category: 'cafe', constraints: [], openNow: true }, areaLabel: 'Bengaluru' });
    assert.match(answer.response, /could not find cafés near Bengaluru that are open now/);
    assert.match(answer.spokenSummary, /None look open now/);
    const previous = sanitizePlacesContext({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'cafe', constraints: [], area: '' },
        places: closed.map(p => ({ ...p, latitude: 12.97, longitude: 77.59, openingHours: 'Mo-Su 09:00-10:00' })),
        savedAt: NOW.getTime()
    });
    assert.equal(applyPlacesFollowUp(previous, sanitizePlaceRequest({
        isLocalPlaceRequest: true, confidence: 0.9, category: 'cafe', constraints: [], openNow: true, followUpOfPreviousPlaces: true
    }), { now: NOW, timeZone: 'Asia/Kolkata' }), null);
});

test('batch4: widen retry merges and keeps first results on widen failure', async () => {
    clearPlacesCache();
    const request = { isLocalPlaceRequest: true, confidence: 0.9, category: 'coffee', constraints: [], area: '' };
    let calls = 0;
    const merged = await fetchNearbyPlaces({
        placeRequest: request, origin: ORIGIN, now: NOW,
        fetchFn: async () => {
            calls++;
            const elements = calls === 1
                ? [{ type: 'node', id: 1, lat: 12.9725, lon: 77.5955, tags: { name: 'First Only', amenity: 'cafe' } }]
                : [{ type: 'node', id: 2, lat: 12.98, lon: 77.60, tags: { name: 'Wider Only', amenity: 'cafe' } }];
            return { ok: true, json: async () => ({ elements }) };
        }
    });
    assert.deepEqual(merged.places.map(p => p.name).sort(), ['First Only', 'Wider Only']);

    clearPlacesCache();
    calls = 0;
    const kept = await fetchNearbyPlaces({
        placeRequest: request, origin: ORIGIN, now: NOW,
        fetchFn: async () => {
            calls++;
            if (calls === 2) throw new Error('widen down');
            return { ok: true, json: async () => ({ elements: [{ type: 'node', id: 1, lat: 12.9725, lon: 77.5955, tags: { name: 'First Only', amenity: 'cafe' } }] }) };
        }
    });
    assert.equal(kept.status, 'ok');
    assert.equal(kept.places[0].name, 'First Only');
    assert.equal(kept.widened, false);
});

test('batch4: opening hours overnight spill and Sunday off', async () => {
    const { evaluateOpeningHours } = await import('../api/_lib/places.js');
    const sundayEarly = new Date('2026-12-27T01:00:00'); // Sunday (24th is Thursday)
    assert.equal(evaluateOpeningHours('Sa 18:00-02:00', sundayEarly).openNow, true);
    // Batch7 (26): Su off closes Sunday's own sessions, not Saturday's spill.
    assert.equal(evaluateOpeningHours('Sa 18:00-02:00; Su off', sundayEarly).openNow, true);
    assert.equal(evaluateOpeningHours('Mo-Su 09:00-22:00; Su off', new Date('2026-12-27T13:00:00')).openNow, false);
    assert.equal(evaluateOpeningHours('PH off', sundayEarly).openNow, null);
    assert.equal(evaluateOpeningHours('18:00-02:00', new Date('2026-12-24T23:00:00')).openTill, '2:00 am');
});

test('batch4: coordinates never leak into search query or answer; null coords are not 0,0', async () => {
    clearPlacesCache();
    let searched = '';
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: { latitude: 12.972, longitude: 77.595, label: '12.9720, 77.5950' },
        fetchFn: async () => ({ ok: true, json: async () => overpassFixture() }),
        searchFn: async q => { searched = q; return { sources: [], ragText: '' }; },
        now: NOW
    });
    assert.doesNotMatch(searched, /12\.97|77\.59/);
    assert.doesNotMatch(result.response, /12\.9720|77\.5950/);
    assert.doesNotMatch(result.spokenSummary, /12\.97|77\.59/);

    const nullOrigin = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: { latitude: null, longitude: null, label: '' },
        fetchFn: async () => { throw new Error('must not fetch 0,0'); },
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: NOW
    });
    assert.equal(nullOrigin.action, 'needs_location');
    const ctx = sanitizePlacesContext({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'cafe', constraints: [], area: '' },
        places: [{ name: 'Nowhere', latitude: null, longitude: null, distanceMeters: null }],
        origin: { latitude: null, longitude: null },
        areaLabel: '12.9720, 77.5950',
        savedAt: NOW.getTime()
    });
    assert.deepEqual(ctx.places, []);
    assert.equal(ctx.origin, null);
    assert.equal(ctx.areaLabel, '');
});

test('batch4: follow-up preserves full cache and does not re-trigger search', async () => {
    const previous = sanitizePlacesContext({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '' },
        areaLabel: 'Bengaluru',
        origin: ORIGIN,
        places: parseOverpassElements(overpassFixture().elements, ORIGIN, { category: 'restaurant' }, NOW),
        savedAt: NOW.getTime()
    });
    const first = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], area: '', followUpOfPreviousPlaces: true },
        userLocation: null, previousContext: previous,
        fetchFn: async () => { throw new Error('must not fetch'); },
        searchFn: async () => { throw new Error('must not search'); },
        now: NOW
    });
    assert.equal(first.fromCache, true);
    assert.ok(first.placesContext.places.length > first.places.length
        || first.placesContext.places.length === previous.places.length,
        'full cached set preserved for the next refinement');
    const second = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['closer'], area: '', followUpOfPreviousPlaces: true },
        userLocation: null, previousContext: first.placesContext,
        fetchFn: async () => { throw new Error('must not fetch'); },
        searchFn: async () => { throw new Error('must not search'); },
        now: NOW
    });
    assert.equal(second.fromCache, true);

    // Router validation: cached follow-up does not force retrieval.
    const checked = validateRoutingDecision(routerDecision(
        { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['cheaper'], area: '', followUpOfPreviousPlaces: true }
    ), 'cheaper', { placesContext: previous });
    assert.equal(checked.decision.retrievalRequired, false);
});

test('batch4: chat/legacy wiring - router honored, multi-intent, verified, resume, TTL, history', async () => {
    const chat = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.doesNotMatch(chat, /search_only|modelUsed: 'semantic_router'/);
    assert.match(chat, /multiIntentPlaces/);
    assert.match(chat, /withPlacesPayload/);
    assert.match(chat, /placesResumePlaceRequest/);
    assert.match(chat, /verified: false,\s*\n\s*verificationScope: 'none',\s*\n\s*sourceType: placesResult\.places/);
    assert.doesNotMatch(chat, /routerProbeOnly/);
    assert.match(chat, /selfLocationWins/);

    const legacy = await readFile(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.match(legacy, /source: 'places_resume'/);
    assert.match(legacy, /__expiresAt: Date\.now\(\) \+ 120000/);
    assert.doesNotMatch(legacy, /label = `\$\{lat\.toFixed\(4\)\}, \$\{lon\.toFixed\(4\)\}`/);
    assert.doesNotMatch(legacy, /<span>OpenStreetMap<\/span>/);

    const controller = await readFile(new URL('../app/location-controller.js', import.meta.url), 'utf8');
    assert.match(controller, /maximumAge: 0/);
    assert.match(controller, /saveToHistory\?\.\(query \|\| 'Where am I\?', value\.place/);
    assert.doesNotMatch(controller, /saveToHistory\?\.\(query \|\| 'Where am I\?', text\)/);
});

test('batch5: web-off cached follow-up executes without lookup; fresh lookup is honestly refused', async () => {
    const previous = sanitizePlacesContext({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '' },
        areaLabel: 'Bengaluru',
        origin: ORIGIN,
        places: parseOverpassElements(overpassFixture().elements, ORIGIN, { category: 'restaurant' }, NOW),
        savedAt: NOW.getTime()
    });
    assert.equal(decidePlacesAction(
        { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '', followUpOfPreviousPlaces: true },
        { webOff: true, hasLocation: false, hasPrevious: true }
    ), 'execute', 'cached refinement needs no external lookup');
    const cached = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], area: '', followUpOfPreviousPlaces: true },
        userLocation: null, previousContext: previous, webOff: true,
        fetchFn: async () => { throw new Error('must not fetch with web off'); },
        searchFn: async () => { throw new Error('must not search with web off'); },
        now: NOW
    });
    assert.equal(cached.fromCache, true);
    assert.ok(cached.places.length > 0);

    // Cache cannot satisfy the refinement -> fresh lookup would be
    // external retrieval, so web off refuses honestly instead.
    const refused = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['sushi'], area: '', followUpOfPreviousPlaces: true },
        userLocation: ORIGIN, previousContext: previous, webOff: true,
        fetchFn: async () => { throw new Error('must not fetch with web off'); },
        searchFn: async () => { throw new Error('must not search with web off'); },
        now: NOW
    });
    assert.equal(refused.action, 'web_off');
    assert.match(refused.response, /Web search is off/);
    assert.deepEqual(refused.places, []);
});

test('batch5: places search receives the turn AbortSignal so timeouts cancel work', async () => {
    clearPlacesCache();
    const controller = new AbortController();
    let seenSignal = null;
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: ORIGIN,
        signal: controller.signal,
        fetchFn: async () => ({ ok: true, json: async () => overpassFixture() }),
        searchFn: async (_query, options) => { seenSignal = options?.signal; return { sources: [], ragText: '' }; },
        now: NOW
    });
    assert.equal(result.action, 'execute');
    assert.equal(seenSignal, controller.signal);
    const chat = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.match(chat, /places_search_timeout/);
    assert.match(chat, /runWithSignal\(searchAbort\.signal/);
    assert.doesNotMatch(chat, /routerProbeOnly && userWebOff/, 'semantic router probe runs with web off');
});

test('audit batch2 bug2: fresh search never inherits previous area label, query or origin', async () => {
    const previous = sanitizePlacesContext({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: 'Indiranagar' },
        areaLabel: 'Indiranagar, Bengaluru',
        origin: { latitude: 12.978, longitude: 77.64 },
        places: parseOverpassElements(overpassFixture().elements, ORIGIN, { category: 'restaurant' }, NOW),
        savedAt: NOW.getTime()
    });
    const whitefield = { latitude: 12.969, longitude: 77.75, label: 'Whitefield, Bengaluru', city: 'Bengaluru', state: 'Karnataka' };
    const overpassUrls = [];
    const fetchFn = async url => {
        overpassUrls.push(String(url));
        if (String(url).includes('nominatim')) {
            const q = decodeURIComponent(String(url).split('q=')[1] || '');
            assert.match(q, /Whitefield/, 'geocode the new area, not the previous one');
            return { ok: true, json: async () => [{ lat: '12.969', lon: '77.750', display_name: 'Whitefield, Bengaluru' }] };
        }
        return { ok: true, json: async () => ({ elements: [
            { type: 'node', id: 9, lat: 12.969, lon: 77.75, tags: { name: 'Whitefield Eats', amenity: 'restaurant' } }
        ] }) };
    };

    // Fresh near-me search at Whitefield after an Indiranagar list:
    // label, rating-search anchor and saved context are Whitefield.
    clearPlacesCache();
    let searched = '';
    const fresh = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '', followUpOfPreviousPlaces: false },
        userLocation: whitefield, previousContext: previous, fetchFn,
        searchFn: async q => { searched = q; return { sources: [], ragText: '' }; },
        now: NOW
    });
    assert.match(searched, /Whitefield/);
    assert.doesNotMatch(searched, /Indiranagar/);
    assert.match(fresh.response, /near Whitefield/);
    assert.doesNotMatch(fresh.response, /Indiranagar/);
    assert.equal(fresh.placesContext.areaLabel, 'Whitefield, Bengaluru');
    assert.equal(fresh.placesContext.origin.longitude, 77.75);

    // Fresh named-area search wins over the previous label too.
    clearPlacesCache();
    const named = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: 'Whitefield', followUpOfPreviousPlaces: false },
        userLocation: null, previousContext: previous, fetchFn,
        searchFn: async q => { searched = q; return { sources: [], ragText: '' }; },
        now: NOW
    });
    assert.match(named.response, /near Whitefield/);
    assert.doesNotMatch(searched, /Indiranagar/);
    // Validated geocode label (with city) is used, not discarded.
    assert.equal(named.placesContext.areaLabel, 'Whitefield, Bengaluru');

    // Fresh search with nowhere to anchor asks; it does not silently
    // search the previous origin, and it clears the stale context.
    const unanchored = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '', followUpOfPreviousPlaces: false },
        userLocation: null, previousContext: previous,
        fetchFn: async () => { throw new Error('must not search previous origin'); },
        searchFn: async () => { throw new Error('must not search'); },
        now: NOW
    });
    assert.equal(unanchored.action, 'needs_location');
    assert.equal(unanchored.placesContext, null);

    // A follow-up flag with a different category or a different area
    // is not a true follow-up: no cached list, no previous label.
    clearPlacesCache();
    const categoryShift = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'coffee', constraints: [], area: '', followUpOfPreviousPlaces: true },
        userLocation: whitefield, previousContext: previous, fetchFn,
        searchFn: async q => { searched = q; return { sources: [], ragText: '' }; },
        now: NOW
    });
    assert.notEqual(categoryShift.fromCache, true);
    assert.match(categoryShift.response, /near Whitefield/);
    assert.doesNotMatch(searched, /Indiranagar/);

    clearPlacesCache();
    const areaShift = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['cheaper'], area: 'Whitefield', followUpOfPreviousPlaces: true },
        userLocation: null, previousContext: previous, fetchFn,
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: NOW
    });
    assert.notEqual(areaShift.fromCache, true);
    assert.match(areaShift.response, /near Whitefield/);
    assert.doesNotMatch(areaShift.response, /Indiranagar/);

    // Stale context (>30 min) is not a follow-up anchor either.
    const stale = { ...previous, savedAt: NOW.getTime() - 31 * 60 * 1000 };
    const staleTurn = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['cheaper'], area: '', followUpOfPreviousPlaces: true },
        userLocation: null, previousContext: stale,
        fetchFn: async () => { throw new Error('must not use stale origin'); },
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: NOW
    });
    assert.equal(staleTurn.action, 'needs_location');
    assert.equal(staleTurn.placesContext, null);

    // True follow-up matching area/category still refines the cache
    // and keeps its label ("Indiranagar" matches the stored label).
    const followUp = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], area: 'Indiranagar', followUpOfPreviousPlaces: true },
        userLocation: whitefield, previousContext: previous,
        fetchFn: async () => { throw new Error('must not fetch'); },
        searchFn: async () => { throw new Error('must not search'); },
        now: NOW
    });
    assert.equal(followUp.fromCache, true);
    assert.match(followUp.response, /near Indiranagar, Bengaluru/);
    assert.equal(followUp.placesContext.areaLabel, 'Indiranagar, Bengaluru');

    // Frontend: null placesContext clears, expiry drops, new/restored
    // chat clears; non-places payloads leave the context alone.
    const legacy = await readFile(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.match(legacy, /'placesContext' in payload/);
    // Per-chat context map: no single global list leaking across chats.
    assert.match(legacy, /__jarvisPlacesContextByChat/);
    assert.doesNotMatch(legacy, /__jarvisLastPlacesContext/);
    assert.match(legacy, /function currentPlacesContext\(\)/);
    assert.match(legacy, /30 \* 60 \* 1000/);
});

test('audit batch2 bug3: bare decimals and neighbour ratings are not rating evidence', () => {
    const src = description => [{ title: 'list', description, url: 'https://reviews.example.com/list', domain: 'reviews.example.com' }];

    // Distance / charge / price decimals carry no rating context.
    const bare = [{ name: 'Alpha' }, { name: 'Gamma' }, { name: 'Delta' }];
    attachRatingEvidence(bare, src('Alpha is 2.5 km away. Gamma adds a 3.5% service charge. Delta costs 4.5 hundred rupees.'));
    assert.deepEqual(bare.map(p => p.rating), [undefined, undefined, undefined]);

    // A neighbour's rating in the same list is not copied backwards,
    // whether comma-joined or sentence-separated.
    const neighbours = [{ name: 'Alpha' }, { name: 'Beta' }];
    attachRatingEvidence(neighbours, src('Alpha, Beta rated 4.9/5 by diners'));
    assert.equal(neighbours[0].rating, undefined);
    assert.equal(neighbours[1].rating, 4.9);
    const separated = [{ name: 'Alpha' }, { name: 'Beta' }];
    attachRatingEvidence(separated, src('Alpha is a quiet spot. Beta is rated 4.9/5.'));
    assert.equal(separated[0].rating, undefined);
    assert.equal(separated[1].rating, 4.9);
    const listed = [{ name: 'Alpha' }, { name: 'Beta' }];
    attachRatingEvidence(listed, src('1. Alpha - cosy corner; 2. Beta - 4.9 stars'));
    assert.equal(listed[0].rating, undefined);
    assert.equal(listed[1].rating, 4.9);

    // Explicit rating context bound to the named place still attaches,
    // in each common form, and review counts stay in-segment.
    const forms = [
        ['Dosa House is rated 4.6 by diners', 4.6],
        ['Dosa House 4.6/5', 4.6],
        ['Dosa House - 4.6 stars', 4.6],
        ['Dosa House ★4.6', 4.6],
        ['★ 4.6 Dosa House', 4.6],
        ['Dosa House rating: 4.6', 4.6],
        ['Dosa House 4.6 rating', 4.6],
        ['Dosa House 4.6 (1,234 reviews)', 4.6],
        ['Dosa House · 4.6 · 200 reviews', 4.6]
    ];
    for (const [text, expected] of forms) {
        const places = [{ name: 'Dosa House' }];
        attachRatingEvidence(places, src(text));
        assert.equal(places[0].rating, expected, text);
    }
    const counted = [{ name: 'Alpha' }, { name: 'Beta' }];
    attachRatingEvidence(counted, src('Alpha rated 4.2/5. Beta rated 4.9/5 (900 reviews)'));
    assert.equal(counted[0].rating, 4.2);
    assert.equal(counted[0].reviewCount, undefined, 'neighbour review count must not cross items');
    assert.equal(counted[1].reviewCount, 900);

    // Other scales and hotel class are not ratings.
    const rejected = [{ name: 'Grand Hotel' }, { name: 'Scored Place' }];
    attachRatingEvidence(rejected, src('Grand Hotel, a 5 star hotel. Scored Place is rated 4.6/10 by critics.'));
    assert.deepEqual(rejected.map(p => p.rating), [undefined, undefined]);

    // Verified ratings still order highest-rated first.
    const ranked = rankPlaces([
        { name: 'Alpha', rating: null, distanceMeters: 100, openNow: true, _haystack: 'alpha' },
        { name: 'Beta', rating: 4.9, distanceMeters: 900, openNow: true, _haystack: 'beta' }
    ], { category: 'restaurant', constraints: [] });
    assert.equal(ranked[0].name, 'Beta');
});

test('audit batch5 bug11: widen keys off usable places, not raw total', async () => {
    clearPlacesCache();
    // 5 places close by, but all closed / none vegetarian: 0 usable.
    const closedNonVeg = [1, 2, 3, 4, 5].map(i => ({
        type: 'node', id: i, lat: 12.972 + i * 0.001, lon: 77.595,
        tags: { name: `Closed Meat ${i}`, amenity: 'restaurant', cuisine: 'biryani', opening_hours: 'Mo-Su 18:00-02:00' }
    }));
    const request = { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], openNow: true, area: '' };
    assert.equal(countUsablePlaces(
        parseOverpassElements(closedNonVeg, ORIGIN, request, NOW), request), 0);
    let calls = 0;
    const result = await fetchNearbyPlaces({
        placeRequest: request, origin: ORIGIN, now: NOW,
        fetchFn: async () => {
            calls++;
            const elements = calls === 1 ? closedNonVeg : [
                ...closedNonVeg,
                { type: 'node', id: 9, lat: 12.985, lon: 77.60, tags: { name: 'Open Veg', amenity: 'restaurant', cuisine: 'vegetarian', opening_hours: '24/7' } }
            ];
            return { ok: true, json: async () => ({ elements }) };
        }
    });
    assert.equal(calls, 2, 'widened despite 5 raw results');
    assert.equal(result.widened, true);
    assert.ok(result.places.some(pl => pl.name === 'Open Veg'));
});

test('audit batch5 bug12: follow-up recomputes distances, no sliding freshness, origin ages, moved-far re-queries', async () => {
    const savedAt = NOW.getTime() - 10 * 60 * 1000;
    const previous = sanitizePlacesContext({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: [], area: '' },
        areaLabel: 'Bengaluru',
        origin: { ...ORIGIN, source: 'browser_geolocation' },
        originAt: savedAt,
        places: parseOverpassElements(overpassFixture().elements, ORIGIN, { category: 'restaurant' }, NOW),
        savedAt
    });
    const moved = { latitude: 12.981, longitude: 77.595, label: 'Bengaluru, Karnataka', city: 'Bengaluru', state: 'Karnataka' };
    const followUp = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], area: '', followUpOfPreviousPlaces: true },
        userLocation: moved, previousContext: previous,
        fetchFn: async () => { throw new Error('must not fetch'); },
        searchFn: async () => { throw new Error('must not search'); },
        now: NOW
    });
    assert.equal(followUp.fromCache, true);
    const dosa = followUp.places.find(pl => pl.name === 'Dosa House');
    assert.equal(dosa.distanceMeters,
        haversineMeters(moved.latitude, moved.longitude, dosa.latitude, dosa.longitude),
        'distance recomputed from current location, not stale origin');
    assert.ok(dosa.distanceMeters > 800, 'was <200m from the old origin');
    assert.equal(followUp.placesContext.savedAt, savedAt, 'freshness does not slide');
    assert.equal(followUp.placesContext.origin.latitude, moved.latitude);
    assert.equal(followUp.placesContext.originAt, NOW.getTime());

    // 31 min after the ORIGINAL search the refined context is stale,
    // even though it was refined 21 min ago.
    const staleTurn = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['closer'], area: '', followUpOfPreviousPlaces: true },
        userLocation: null, previousContext: followUp.placesContext,
        fetchFn: async () => { throw new Error('must not use stale list'); },
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: new Date(savedAt + 31 * 60 * 1000)
    });
    assert.equal(staleTurn.action, 'needs_location');

    // Fresh savedAt but an old origin does not anchor either.
    const oldOrigin = { ...previous, savedAt: NOW.getTime(), originAt: NOW.getTime() - 31 * 60 * 1000 };
    const oldOriginTurn = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['closer'], area: '', followUpOfPreviousPlaces: true },
        userLocation: null, previousContext: oldOrigin,
        fetchFn: async () => { throw new Error('must not use stale origin'); },
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: NOW
    });
    assert.equal(oldOriginTurn.action, 'needs_location');

    // Moved far from a device-anchored list: fresh query near the
    // current location instead of refining places left behind.
    clearPlacesCache();
    const whitefield = { latitude: 12.969, longitude: 77.75, label: 'Whitefield, Bengaluru', city: 'Bengaluru', state: 'Karnataka' };
    const requieried = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.9, category: 'restaurant', constraints: ['vegetarian'], area: '', followUpOfPreviousPlaces: true },
        userLocation: whitefield, previousContext: previous,
        fetchFn: async url => {
            assert.doesNotMatch(String(url), /nominatim/, 'device label is never geocoded');
            if (String(url).includes('open-meteo')) return { ok: true, json: async () => ({ timezone: 'Asia/Kolkata' }) };
            return { ok: true, json: async () => ({ elements: [
                { type: 'node', id: 21, lat: 12.969, lon: 77.75, tags: { name: 'Whitefield Veg', amenity: 'restaurant', cuisine: 'vegetarian' } }
            ] }) };
        },
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: NOW, timeZone: 'Asia/Kolkata'
    });
    assert.notEqual(requieried.fromCache, true);
    assert.match(requieried.response, /Whitefield Veg/);
    assert.equal(requieried.placesContext.origin.longitude, 77.75);
});

test('audit batch5 bug13: geocode failure falls back to known coords or asks with the chip', async () => {
    clearPlacesCache();
    const fetchFn = async url => {
        if (String(url).includes('nominatim')) return { ok: true, json: async () => [] };
        if (String(url).includes('open-meteo')) return { ok: true, json: async () => ({ timezone: 'Asia/Kolkata' }) };
        return { ok: true, json: async () => overpassFixture() };
    };
    const withDevice = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: 'Nowhereville' },
        userLocation: ORIGIN, fetchFn,
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: NOW, timeZone: 'Asia/Kolkata'
    });
    assert.ok(withDevice.places.length >= 1, 'searched around known device coords');
    assert.match(withDevice.response, /could not find "Nowhereville"[^.]*searched near you instead/);
    assert.equal(withDevice.placesContext.placeRequest.area, '');

    const noDevice = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: 'Nowhereville' },
        userLocation: null, fetchFn,
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: NOW
    });
    assert.equal(noDevice.action, 'needs_location');
    assert.equal(noDevice.needsLocation, true, 'location chip must render');
    assert.match(noDevice.response, /Use my location/);
    assert.equal(noDevice.placesContext, null);
});

test('audit batch5 bug14: geocode is proximity-biased and city-validated', async () => {
    let seenUrl = '';
    const candidates = [
        { lat: '19.076', lon: '72.877', display_name: 'Indiranagar, Mumbai, Maharashtra', address: { city: 'Mumbai', state: 'Maharashtra' } },
        { lat: '12.978', lon: '77.640', display_name: 'Indiranagar, Bengaluru, Karnataka', address: { city: 'Bengaluru', state: 'Karnataka' } }
    ];
    const geocoded = await geocodeArea('Indiranagar', {
        biasOrigin: ORIGIN, knownCity: 'Bengaluru',
        fetchFn: async url => { seenUrl = String(url); return { ok: true, json: async () => candidates }; }
    });
    assert.match(seenUrl, /limit=5/);
    assert.match(seenUrl, /viewbox=/);
    assert.equal(geocoded.longitude, 77.64, 'Bengaluru candidate wins over same-named Mumbai one');
    assert.equal(geocoded.label, 'Indiranagar, Bengaluru, Karnataka');
    assert.equal(geocoded.city, 'Bengaluru');

    // A single far wrong-city hit is rejected, not searched.
    const rejected = await geocodeArea('Indiranagar', {
        biasOrigin: ORIGIN, knownCity: 'Bengaluru',
        fetchFn: async () => ({ ok: true, json: async () => [candidates[0]] })
    });
    assert.equal(rejected, null);

    // An explicit city in the query is honoured even when far away.
    const explicit = await geocodeArea('Indiranagar, Mumbai', {
        biasOrigin: ORIGIN, knownCity: 'Bengaluru',
        fetchFn: async () => ({ ok: true, json: async () => [candidates[0]] })
    });
    assert.equal(explicit.city, 'Mumbai');
});

test('audit batch5 bug15: Overpass cap raised; closest and highest-rated survive ranking', async () => {
    assert.match(buildOverpassQuery('restaurant', 12.972, 77.595, 3000), /out center 200;/);
    clearPlacesCache();
    const many = Array.from({ length: 20 }, (_, i) => ({
        type: 'node', id: i + 1, lat: 12.972 + (i + 1) * 0.001, lon: 77.595,
        tags: { name: `Place${String(i + 1).padStart(2, '0')}`, amenity: 'restaurant', opening_hours: '24/7' }
    }));
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: ORIGIN,
        fetchFn: async url => {
            if (String(url).includes('open-meteo')) return { ok: true, json: async () => ({ timezone: 'Asia/Kolkata' }) };
            // Closest place arrives last in arbitrary Overpass order.
            return { ok: true, json: async () => ({ elements: [...many].reverse() }) };
        },
        searchFn: async () => ({
            sources: [{ title: 'reviews', description: 'Place15 rated 4.9/5 by diners', url: 'https://reviews.example.com/x', domain: 'reviews.example.com' }],
            ragText: ''
        }),
        now: NOW, timeZone: 'Asia/Kolkata'
    });
    assert.equal(result.places[0].name, 'Place15', 'verified highest-rated first, beyond the old nearest-12 slice');
    assert.equal(result.places[0].rating, 4.9);
    assert.ok(result.placesContext.places.some(pl => pl.name === 'Place01'), 'closest kept in context set');
});

test('audit batch5 bug16: open-now uses the exact place timezone', async () => {
    clearPlacesCache();
    // 13:00 UTC = 13:00 London (open 09-17) but 18:30 IST (closed).
    const instant = new Date('2026-12-24T13:00:00Z');
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'cafe', constraints: [], area: 'Camden', openNow: true },
        userLocation: null,
        fetchFn: async url => {
            const u = String(url);
            if (u.includes('nominatim')) return { ok: true, json: async () => [{ lat: '51.539', lon: '-0.143', display_name: 'Camden, London, England', address: { city: 'London' } }] };
            if (u.includes('open-meteo')) return { ok: true, json: async () => ({ timezone: 'Europe/London' }) };
            return { ok: true, json: async () => ({ elements: [
                { type: 'node', id: 31, lat: 51.539, lon: -0.143, tags: { name: 'Camden Cafe', amenity: 'cafe', opening_hours: 'Mo-Su 09:00-17:00' } }
            ] }) };
        },
        searchFn: async () => ({ sources: [], ragText: '' }),
        now: instant, timeZone: 'Asia/Kolkata'
    });
    assert.equal(result.timeZoneInfo.timeZone, 'Europe/London');
    assert.equal(result.timeZoneInfo.approximate, false);
    assert.equal(result.places[0].openNow, true, 'evaluated in place time, not asker time');

    // Half-hour zone with no client zone: exact, not whole-hour approx.
    clearPlacesCache();
    const exact = await resolvePlacesTimeZoneAccurate({
        origin: ORIGIN,
        fetchFn: async () => ({ ok: true, json: async () => ({ timezone: 'Asia/Kolkata' }) }),
        now: NOW
    });
    assert.match(exact.timeZone, /^Asia\/(Kolkata|Calcutta)$/); // Intl canonical form
    assert.equal(exact.approximate, false);
});

test('audit batch5 bug17: library/vet/police/school/parking/bookstore etc are real categories', () => {
    const cases = {
        library: /"amenity"~"\^\(library\)\$"/,
        veterinary: /veterinary/,
        police: /"amenity"~"\^\(police\)\$"/,
        school: /school\|kindergarten/,
        parking: /"amenity"~"\^\(parking\)\$"/,
        bookstore: /"shop"~"\^\(books\)\$"/,
        university: /university\|college/,
        post_office: /post_office/,
        transit: /bus_station/,
        playground: /playground/,
        swimming_pool: /swimming_pool/,
        laundry: /laundry\|dry_cleaning/,
        car_repair: /car_repair/,
        pet_store: /"shop"~"\^\(pet\)\$"/,
        florist: /florist/,
        optician: /optician/,
        childcare: /childcare\|kindergarten/,
        fire_station: /fire_station/,
        government: /government/,
        doctor: /healthcare/
    };
    for (const [category, pattern] of Object.entries(cases)) {
        assert.equal(normalizePlaceCategory(category), category, category);
        assert.match(buildOverpassQuery(category, 12.972, 77.595, 3000), pattern, category);
    }
    assert.equal(normalizePlaceCategory('vet'), 'veterinary');
    assert.equal(normalizePlaceCategory('police station'), 'police');
    assert.equal(normalizePlaceCategory('book store'), 'bookstore');
    assert.equal(normalizePlaceCategory('car park'), 'parking');
    assert.notEqual(normalizePlaceCategory('library'), 'generic');
    assert.match(buildRouterSystemPrompt(), /library\|veterinary\|police\|school\|university\|parking\|bookstore/);
    const answer = buildPlacesAnswer({
        places: [{ name: 'Central Library', kind: 'library', distanceMeters: 400, openNow: true }],
        placeRequest: { category: 'library', constraints: [] }, areaLabel: 'Bengaluru'
    });
    assert.match(answer.response, /libraries near Bengaluru/);
});

test('bughunt H5: highest-rated place beyond the old 24-place pre-rating pool survives', async () => {
    clearPlacesCache();
    const many = Array.from({ length: 40 }, (_, i) => ({
        type: 'node', id: i + 1, lat: 12.972 + (i + 1) * 0.001, lon: 77.595,
        tags: { name: `Place${String(i + 1).padStart(2, '0')}`, amenity: 'restaurant', opening_hours: '24/7' }
    }));
    const result = await resolvePlacesTurn({
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '' },
        userLocation: ORIGIN,
        fetchFn: async url => {
            if (String(url).includes('open-meteo')) return { ok: true, json: async () => ({ timezone: 'Asia/Kolkata' }) };
            return { ok: true, json: async () => ({ elements: many }) };
        },
        searchFn: async () => ({
            sources: [{ title: 'reviews', description: 'Place40 rated 4.9/5 by diners', url: 'https://reviews.example.com/x', domain: 'reviews.example.com' }],
            ragText: ''
        }),
        now: NOW, timeZone: 'Asia/Kolkata'
    });
    assert.equal(result.places[0].name, 'Place40',
        'farthest place was outside the old nearest-24 pool, so its rating never attached');
    assert.equal(result.places[0].rating, 4.9);
});


test('in-area enumeration: category promotion, locality, dedupe, names and count integrity', async () => {
    const promoted = sanitizePlaceRequest({
        isLocalPlaceRequest: true, confidence: 0.95, category: 'generic',
        constraints: ['theaters'], area: 'Exampletown', scope: 'in_area', exhaustive: true
    });
    assert.equal(promoted.category, 'cinema');
    assert.deepEqual(promoted.constraints, []);
    assert.equal(promoted.scope, 'in_area');
    assert.equal(promoted.exhaustive, true);
    assert.match(buildRouterSystemPrompt(), /scope \(in_area/);
    assert.match(buildRouterSystemPrompt(), /never repeat the venue type itself as a constraint/);

    const origin = { latitude: 11.4, longitude: 79.7, locality: 'Exampletown', localityRadiusMeters: 6000 };
    const elements = [
        { type: 'node', id: 1, lat: 11.396, lon: 79.6995, tags: { name: 'Lena Theater', amenity: 'cinema', 'addr:town': 'Exampletown' } },
        { type: 'node', id: 2, lat: 11.3955, lon: 79.6988, tags: { name: 'Vadugunathan theatre', amenity: 'theatre' } },
        { type: 'node', id: 3, lat: 11.396, lon: 79.699, tags: { name: 'Vaduganathan Teater', amenity: 'cinema', 'addr:town': 'Exampletown' } },
        { type: 'node', id: 4, lat: 11.396, lon: 79.6992, tags: { name: 'Example Restaurant', amenity: 'restaurant', 'addr:town': 'Exampletown' } },
        { type: 'node', id: 5, lat: 11.43, lon: 79.72, tags: { name: 'Faraway Cinema', amenity: 'cinema', 'addr:town': 'Othertown' } }
    ];
    const parsed = parseOverpassElements(elements, origin, promoted, NOW);
    const filtered = filterPlacesForRequest(dedupePlaces(parsed), promoted, { locality: 'Exampletown' });
    assert.deepEqual(filtered.map(p => p.name).sort(), ['Lena Theater', 'Vaduganathan Teater']);

    let overpassCalls = 0;
    const fetched = await fetchNearbyPlaces({
        placeRequest: promoted, origin, now: NOW,
        fetchFn: async () => { overpassCalls++; return { ok: true, json: async () => ({ elements }) }; }
    });
    assert.equal(overpassCalls, 1, 'in-area enumeration must not auto-widen into another locality');
    assert.equal(fetched.widened, false);
    assert.deepEqual(fetched.places.map(p => p.name).sort(), ['Lena Theater', 'Vaduganathan Teater']);

    const sources = [
        { title: 'Theatres in Exampletown', url: 'https://example.com/list', snippet: 'Exampletown has 4 cinemas. Mariyappa Theatre, Exampletown. Lena Cinemas, Exampletown.' },
        { title: 'Exampletown cinema halls', url: 'https://example.com/pin', snippet: '3 cinemas in Exampletown: Lena Cinemas, Mariyappa Theatre and Vaduganathan Cinemas. Also listed unverified: Ghost Theatre, Exampletown.' }
    ];
    const webCandidates = extractWebPlaceCandidates(sources, promoted, { locality: 'Exampletown', existing: fetched.places });
    assert.deepEqual(webCandidates.map(c => c.name), ['Mariyappa Theatre']);
    assert.deepEqual(detectPlaceCountConflicts(sources, promoted, { locality: 'Exampletown' }), [3, 4]);
    const answer = buildPlacesAnswer({
        places: fetched.places, placeRequest: promoted, areaLabel: 'Exampletown',
        webCandidates, countConflicts: [3, 4], totalFound: fetched.places.length + webCandidates.length
    });
    assert.match(answer.response, /I found 3 named cinemas and theatres in Exampletown:/);
    assert.match(answer.response, /1\. \*\*Lena Theater\*\*/);
    assert.match(answer.response, /Mariyappa Theatre/);
    assert.doesNotMatch(answer.response, /Faraway Cinema|Example Restaurant|Ghost Theatre/);
    assert.match(answer.response, /sources disagree on the total \(3 vs 4\)/);
});

test('nearby widening separates farther places from the primary count; geocode prefers locality', async () => {
    const request = { isLocalPlaceRequest: true, confidence: 0.9, category: 'cinema', constraints: [], area: 'Exampletown', scope: 'nearby' };
    let calls = 0;
    const fetched = await fetchNearbyPlaces({
        placeRequest: request, origin: { latitude: 11.4, longitude: 79.7 }, now: NOW,
        fetchFn: async () => {
            calls++;
            const elements = calls === 1
                ? [{ type: 'node', id: 1, lat: 11.401, lon: 79.701, tags: { name: 'Near Cinema', amenity: 'cinema' } }]
                : [
                    { type: 'node', id: 1, lat: 11.401, lon: 79.701, tags: { name: 'Near Cinema', amenity: 'cinema' } },
                    { type: 'node', id: 2, lat: 11.49, lon: 79.79, tags: { name: 'Distant Cinema', amenity: 'cinema', 'addr:town': 'Othertown' } }
                ];
            return { ok: true, json: async () => ({ elements }) };
        }
    });
    assert.equal(fetched.widened, true);
    assert.deepEqual(fetched.places.map(p => p.name), ['Near Cinema']);
    assert.deepEqual(fetched.fartherPlaces.map(p => p.name), ['Distant Cinema']);
    const answer = buildPlacesAnswer({ places: fetched.places, fartherPlaces: fetched.fartherPlaces, placeRequest: request, areaLabel: 'Exampletown' });
    assert.match(answer.response, /Here are 1 cinemas and theatres near Exampletown/);
    assert.match(answer.response, /Farther away, not counted above:[\s\S]*Distant Cinema/);

    const geocoded = await geocodeArea('Exampletown', {
        fetchFn: async () => ({ ok: true, json: async () => ([
            { lat: '11.392', lon: '79.703', name: 'Exampletown', display_name: 'Exampletown, Railway Road, Exampletown', class: 'railway', type: 'station', osm_type: 'node', osm_id: 1, address: { town: 'Exampletown' } },
            { lat: '11.4', lon: '79.7', name: 'Exampletown', display_name: 'Exampletown, Tamil Nadu', class: 'place', type: 'town', osm_type: 'node', osm_id: 2, boundingbox: ['11.36', '11.44', '79.65', '79.73'], address: { town: 'Exampletown' } }
        ]) })
    });
    assert.equal(geocoded.placeType, 'town');
    assert.equal(geocoded.locality, 'Exampletown');
    assert.ok(geocoded.localityRadiusMeters > 4000);
});
