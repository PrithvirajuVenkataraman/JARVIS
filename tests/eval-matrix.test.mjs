import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildPlacesAnswer,
    dedupePlaces,
    detectPlaceCountConflicts,
    extractWebPlaceCandidates,
    filterPlacesForRequest,
    parseOverpassElements,
    sanitizePlaceRequest
} from '../api/_lib/places.js';
import { isBroadNewsRoundup, isSubjectNews, LIVE_SEARCH_ANSWER_RULES } from '../api/_lib/live-search-answer.js';
import { REALTIME_DOMAIN_IDS, planRealtimeRequest } from '../api/_lib/realtime-engine.js';
import { validateResearchAnswer, formatPublicResearchGaps, stripModelLiveSourceNotes } from '../api/_lib/research-evidence.js';
import { researchModelProviders } from '../api/_lib/research-model.js';

// Broad class matrix: one failure names its class, so a regression is
// triaged by behaviour (places/locality, entities/news, local-current,
// notes, model routing) instead of by one spotted query at a time.
const results = [];
function check(cls, name, fn) {
    try {
        fn();
        results.push({ cls, name, ok: true });
    } catch (error) {
        results.push({ cls, name, ok: false, error: error.message });
    }
}

test('eval matrix: places, entities/news, local, notes, model routing', () => {
    const origin = { latitude: 11.4, longitude: 79.7, locality: 'Exampletown' };
    const inArea = sanitizePlaceRequest({
        isLocalPlaceRequest: true, confidence: 0.95, category: 'generic',
        constraints: ['theaters'], area: 'Exampletown', scope: 'in_area', exhaustive: true
    });
    const elements = [
        { type: 'node', id: 1, lat: 11.396, lon: 79.6995, tags: { name: 'Alpha Theater', amenity: 'cinema', 'addr:town': 'Exampletown' } },
        { type: 'node', id: 2, lat: 11.3955, lon: 79.6988, tags: { name: 'Beta theatre', amenity: 'theatre' } },
        { type: 'node', id: 3, lat: 11.396, lon: 79.699, tags: { name: 'Beta Teater', amenity: 'cinema', 'addr:town': 'Exampletown' } },
        { type: 'node', id: 4, lat: 11.43, lon: 79.72, tags: { name: 'Gamma Cinema', amenity: 'cinema', 'addr:town': 'Othertown' } },
        { type: 'node', id: 5, lat: 11.396, lon: 79.6992, tags: { name: 'Delta Restaurant', amenity: 'restaurant', 'addr:town': 'Exampletown' } }
    ];
    const places = filterPlacesForRequest(
        dedupePlaces(parseOverpassElements(elements, origin, inArea)), inArea, { locality: 'Exampletown' });

    check('places', 'venue-type constraint promotes category', () => {
        assert.equal(inArea.category, 'cinema');
        assert.deepEqual(inArea.constraints, []);
    });
    check('places', 'in-area dedupe + locality + kind filter', () => {
        assert.deepEqual(places.map(p => p.name).sort(), ['Alpha Theater', 'Beta Teater']);
    });
    check('places', 'nearby scope stays nearby, near-me stays near-me', () => {
        assert.equal(sanitizePlaceRequest({ category: 'cafe', area: 'Exampletown', scope: 'nearby' }).scope, 'nearby');
        assert.equal(sanitizePlaceRequest({ category: 'cafe', area: '', scope: 'near_me' }).scope, 'near_me');
    });
    check('places', 'web candidate + count conflict + names-first answer', () => {
        const sources = [
            { title: 'Theatres in Exampletown', url: 'https://example.com/a', snippet: 'Exampletown has 4 cinemas. Epsilon Theatre, Exampletown.' },
            { title: 'Exampletown halls', url: 'https://example.com/b', snippet: '3 cinemas in Exampletown. Epsilon Theatre, Exampletown.' }
        ];
        const web = extractWebPlaceCandidates(sources, inArea, { locality: 'Exampletown', existing: places });
        assert.deepEqual(web.map(c => c.name), ['Epsilon Theatre']);
        assert.deepEqual(detectPlaceCountConflicts(sources, inArea, { locality: 'Exampletown' }), [3, 4]);
        const answer = buildPlacesAnswer({
            places, placeRequest: inArea, areaLabel: 'Exampletown', webCandidates: web,
            countConflicts: [3, 4], totalFound: places.length + web.length
        });
        assert.match(answer.response, /I found 3 named/);
        assert.doesNotMatch(answer.response, /Gamma Cinema|Delta Restaurant/);
    });

    check('entities/news', 'shorthand subject news vs broad roundup', () => {
        const entities = [
            { name: 'Venkat Prabhu', type: 'person' },
            { name: 'A. R. Rahman', type: 'person' }
        ];
        assert.equal(isSubjectNews('Director VP - ARR combo news', entities), true);
        assert.equal(isBroadNewsRoundup('Latest India news today', [{ name: 'India', type: 'place' }]), true);
        assert.match(LIVE_SEARCH_ANSWER_RULES, /Never substitute a namesake/);
        assert.match(LIVE_SEARCH_ANSWER_RULES, /Enumeration integrity/);
    });

    for (const domain of REALTIME_DOMAIN_IDS) {
        check('local-current', `domain ${domain} plans scoped`, () => {
            const plan = planRealtimeRequest({
                source: 'llm_router',
                localCurrentRequest: {
                    isLocalCurrentRequest: true, confidence: 1, domain,
                    subject: `${domain} update`, place: 'Exampletown', userArea: false, timeScope: 'today'
                }
            }, { placeLabel: 'Exampletown', hasCoords: true });
            assert.ok(plan, domain);
            assert.equal(plan.domain, domain);
        });
    }

    check('notes', 'unasked sub-detail gap suppressed, asked gap named', () => {
        const sources = [{ id: 1, title: 'List', url: 'https://example.com/list', snippet: 'Alpha Theatre is in Exampletown.' }];
        const unasked = validateResearchAnswer({
            facts: [{ id: 'f1', requirementId: 'r1', value: 'Alpha Theatre is in Exampletown.', sourceId: 1, quote: 'Alpha Theatre is in Exampletown.' }],
            gaps: [{ requirementId: 'r1', detail: 'exact ownership or management entities of each cinema hall' }]
        }, [{ id: 'r1', type: 'explanation', query: 'theatres in Exampletown', description: 'List theatres' }], sources);
        assert.doesNotMatch(unasked.content, /ownership|management/);
    });

    check('model-routing', 'summarizer never leads with 2.5, Qwen leads fluent Groq', () => {
        const providers = researchModelProviders({
            stage: 'fluent_answer', selectedModel: 'gemini-2.5-flash',
            customGeminiKey: 'test-gemini-key', customGroqKey: 'test-groq-key', promptChars: 9000
        });
        assert.ok(providers.length >= 1);
        assert.notEqual(providers[0].model, 'gemini-2.5-flash');
        const groq = providers.find(p => p.name === 'groq');
        if (groq) assert.equal(groq.model, 'qwen/qwen3.8-27b');
    });

    const byClass = {};
    for (const row of results) {
        byClass[row.cls] ||= { pass: 0, fail: 0 };
        byClass[row.cls][row.ok ? 'pass' : 'fail']++;
    }
    console.log('eval-matrix classes', JSON.stringify(byClass));
    assert.deepEqual(results.filter(r => !r.ok), [], JSON.stringify(results.filter(r => !r.ok), null, 2));
});


test('eval matrix: fluent Note relevance', () => {
    assert.equal(
        stripModelLiveSourceNotes('Alpha Theatre is in Exampletown [1].\n\n*Note: Live sources did not confirm opening dates of each cinema hall.*'),
        'Alpha Theatre is in Exampletown [1].');
    const gaps = [{ publicDetail: 'opening dates of each cinema hall', publicDetailSource: 'proposed' },
        { publicDetail: 'the lyricist for the song', publicDetailSource: 'proposed' }];
    assert.equal(formatPublicResearchGaps(gaps, 'theatres in Exampletown'), '');
    assert.equal(formatPublicResearchGaps(gaps, 'who wrote lyrics, the lyricist for the song'), 'the lyricist for the song');
});
