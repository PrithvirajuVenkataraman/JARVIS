import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { resolveFuzzyEntities } from '../app/document-rag.js';
import { fuzzyTokenMatch, repairQueryFromEvidence } from '../api/_lib/query-spelling.js';
import {
    attachRatingEvidence, constraintMatchScore, dedupePlaces, geocodeArea, placeNamesFuzzyMatch
} from '../api/_lib/places.js';
import { forgetMemoryKey } from '../app/memory-quality.js';

const DOC = [{ text: 'Prithviraju Venkataraman helped. Prithvirajan Kumar led. JULIAN WANG authored. Megna Foods served. Café Aroma opened. Raj Kumar came.' }];

test('fuzzy audit: document names — caps, diacritics, split, transcription, ambiguity', () => {
    assert.deepEqual(resolveFuzzyEntities('What did Julian Wang do?', DOC).matchedNames, ['Julian', 'Wang']);
    assert.ok(resolveFuzzyEntities('What did Cafe Aroma do?', DOC).matchedNames.includes('Café'));
    // Speech split one name into two words.
    const split = resolveFuzzyEntities('What did Prithvi Raju do?', DOC);
    assert.deepEqual(split.matchedNames, ['Prithviraju']);
    assert.equal(split.ambiguous, false);
    // Aspirated-consonant transcription error.
    assert.deepEqual(resolveFuzzyEntities('What did Pritviraju do?', DOC).matchedNames, ['Prithviraju']);
    // Short name exact only.
    assert.deepEqual(resolveFuzzyEntities('What did Raj do?', DOC).matchedNames, ['Raj']);
    // Wrong-match guard: prefix fits two people -> ambiguous, never singular.
    const amb = resolveFuzzyEntities('What did Prithviraj do?', DOC);
    assert.equal(amb.ambiguous, true);
    assert.deepEqual(amb.matchedNames.sort(), ['Prithvirajan', 'Prithviraju']);
    const runtime = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.match(runtime, /ambiguous — do not attribute one person/);
});

test('fuzzy audit: search spelling — phonetic fold, ambiguity returns no repair', () => {
    assert.equal(fuzzyTokenMatch('wenkataraman', new Set(['venkataraman'])), 'venkataraman');
    assert.equal(fuzzyTokenMatch('bangaluru', new Set(['bengaluru'])), 'bengaluru');
    // Near-tied distinct candidates: no silent choice.
    assert.equal(fuzzyTokenMatch('megna', new Set(['magna', 'megha'])), '');
    const sources = [
        { title: 'Megna Foods menu', snippet: 'Megna Foods signature dish' },
        { title: 'Megna Foods reviews', snippet: 'Megna Foods rated highly' }
    ];
    assert.equal(repairQueryFromEvidence('Magna foods special', sources), 'Megna foods special');
});

test('fuzzy audit: places — rating variants, constraints, dedupe, geocode', async () => {
    const src = title => [{ title, snippet: '', url: 'https://reviews.example.com/x', domain: 'reviews.example.com' }];
    // Name variant + diacritic variant attach; neighbour guard intact.
    const places = [{ name: 'Megna Foods' }, { name: 'Café Aroma' }];
    attachRatingEvidence(places, src('Meghana Foods rated 4.6/5. Cafe Aroma rated 4.4/5'));
    assert.equal(places[0].rating, 4.6);
    assert.equal(places[1].rating, 4.4);
    // When both spellings are listed places, the fuzzy one must not steal it.
    const both = [{ name: 'Megna Foods' }, { name: 'Meghana Foods' }];
    attachRatingEvidence(both, src('Meghana Foods rated 4.6/5'));
    assert.equal(both[0].rating, undefined);
    assert.equal(both[1].rating, 4.6);

    assert.equal(placeNamesFuzzyMatch('Megna Foods', 'Meghana Foods'), true);
    assert.equal(placeNamesFuzzyMatch('Alpha', 'Beta'), false);
    assert.equal(constraintMatchScore({ name: 'X', cuisine: 'biryani vegetarian' }, ['biriyani']), 1);
    assert.equal(constraintMatchScore({ name: 'X', cuisine: 'biryani vegetarian' }, ['vegeterian']), 1);
    assert.equal(constraintMatchScore({ name: 'Barbecue Barn', cuisine: 'grill' }, ['bar']), 0);

    // Same place, spelling variant, same spot: one entry. Branch stays.
    const deduped = dedupePlaces([
        { name: 'Megna Foods', latitude: 1, longitude: 1, distanceMeters: 100 },
        { name: 'Meghana Foods', latitude: 1.0005, longitude: 1, distanceMeters: 120 },
        { name: 'Meghana Foods', latitude: 1.01, longitude: 1, distanceMeters: 2000 }
    ]);
    assert.equal(deduped.length, 2);

    // Misspelt area resolves to the known city, not the exact-spelling
    // same-named place elsewhere, when bias/known city are present.
    const fetchFn = async () => ({
        ok: true, headers: { get: () => null },
        json: async () => [
            { lat: '12.97', lon: '77.59', name: 'Bengaluru', display_name: 'Bengaluru, Karnataka', address: { city: 'Bengaluru' } },
            { lat: '28.6', lon: '77.2', name: 'Bangaluru Nagar', display_name: 'Bangaluru Nagar, Delhi', address: { city: 'Delhi' } }
        ]
    });
    const geo = await geocodeArea('Bangaluru', {
        fetchFn, biasOrigin: { latitude: 12.97, longitude: 77.59 }, knownCity: 'Bengaluru'
    });
    assert.equal(geo.city, 'Bengaluru');
});

test('fuzzy audit: memory forget never deletes an ambiguous substring match', () => {
    const store = { password: 1, passport: 2, address: 3 };
    const amb = forgetMemoryKey(store, 'pass');
    assert.equal(amb.removed, false);
    assert.deepEqual(Object.keys(store).sort(), ['address', 'passport', 'password']);
    const unique = forgetMemoryKey(store, 'passwor');
    assert.equal(unique.removed, true);
    assert.equal(unique.key, 'password');
});

test('fuzzy audit: intent typo dictionary distance is not inflated', () => {
    const runtime = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    // Swapped-index Levenshtein made restarant->restaurants distance 4.
    assert.match(runtime, /const cost = b\[i - 1\] === a\[j - 1\]/);
    assert.match(runtime, /if \(tied\) return token;/);
});

test('bughunt H4: unicode and lowercase-written names resolve fuzzily', () => {
    const doc = [{ text: 'prithviraju venkataraman helped. Łukasz Żółwik authored. methodology section. தமிழ் செல்வன் wrote.' }];
    // Name written lowercase throughout + aspirated transcription error.
    assert.deepEqual(resolveFuzzyEntities('What did Pritviraju do?', doc).matchedNames, ['prithviraju']);
    // Diacritics folded both ways (ł/ż/ó have no NFKD decomposition).
    assert.deepEqual(resolveFuzzyEntities('What did Lukasz Zolwik do?', doc).matchedNames, ['Łukasz', 'Żółwik']);
    // Caseless script: exact name still anchors mandatory evidence.
    assert.ok(resolveFuzzyEntities('தமிழ் என்ன செய்தார்?', doc).matchedNames.includes('தமிழ்'));
    // Ordinary lowercase vocabulary is not promoted to an entity.
    assert.deepEqual(resolveFuzzyEntities('Explain methodology', doc).matchedNames, []);
});

test('bughunt M8: same-name branch rating needs locality evidence', () => {
    const src = title => [{ title, snippet: '', url: 'https://reviews.example.com/x', domain: 'reviews.example.com' }];
    const ambiguous = [
        { name: 'Meghana Foods', address: 'Indiranagar, Bengaluru' },
        { name: 'Meghana Foods', address: 'Koramangala, Bengaluru' }
    ];
    attachRatingEvidence(ambiguous, src('Meghana Foods rated 4.6/5'));
    assert.deepEqual(ambiguous.map(p => p.rating), [undefined, undefined],
        'one branch rating is not copied onto both branches');
    const localised = [
        { name: 'Meghana Foods', address: 'Indiranagar, Bengaluru' },
        { name: 'Meghana Foods', address: 'Koramangala, Bengaluru' }
    ];
    attachRatingEvidence(localised, src('Meghana Foods, Koramangala rated 4.6/5 by diners'));
    assert.deepEqual(localised.map(p => p.rating), [undefined, 4.6]);
});
