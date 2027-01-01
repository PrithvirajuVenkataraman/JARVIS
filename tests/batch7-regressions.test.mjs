import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    buildPlacesAnswer,
    constraintMatchScore,
    countUsablePlaces,
    evaluateOpeningHours,
    priceTier,
    rankPlaces
} from '../api/_lib/places.js';
import { createConverseTtsPlayer } from '../app/converse-tts-player.js';
import { readBoundedProviderJson } from '../api/_lib/provider-transport.js';
import { createMemoryQuotaStore } from '../api/_lib/quota-store.js';
import { groqApiKeys } from '../api/_lib/groq-keys.js';
import { resolveRouterProviders } from '../api/_lib/llm-router.js';
import { researchModelProviders } from '../api/_lib/research-model.js';

// Batch 7 (audit low bugs 25-31). Bug 24 (Node/CI workflow: engines
// require Node >=26.15.1 while quality.yml pins setup-node v4 /
// Node 22.23.4) is workflow-file-blocked for the connector push and
// is documented in docs/source-code-audit.md instead of fixed here.

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const place = (name, extra = {}) => ({
    id: name, name, kind: 'restaurant', cuisine: '', distanceMeters: 500,
    priceLevel: '', rating: null, openNow: true, website: '',
    _haystack: `${name.toLowerCase()} restaurant`, ...extra
});

test('25: constraint fit outranks closer/cheaper; copy agrees', () => {
    const nearMeat = place('Near Meat', { distanceMeters: 100, priceLevel: '$', _haystack: 'near meat restaurant biryani' });
    const farVeg = place('Far Veg', { distanceMeters: 900, priceLevel: '$$$', _haystack: 'far veg restaurant vegetarian' });
    const closer = rankPlaces([nearMeat, farVeg], { category: 'restaurant', constraints: ['closer', 'vegetarian'] });
    assert.equal(closer[0].name, 'Far Veg', 'closer vegetarian must not lead with non-vegetarian');
    const cheaper = rankPlaces([nearMeat, farVeg], { category: 'restaurant', constraints: ['cheaper', 'vegetarian'] });
    assert.equal(cheaper[0].name, 'Far Veg', 'cheaper vegetarian must not lead with non-vegetarian');
    const answer = buildPlacesAnswer({
        places: closer,
        placeRequest: { category: 'restaurant', constraints: ['closer', 'vegetarian'] },
        areaLabel: 'Bengaluru'
    });
    assert.match(answer.response, /best-matching first, then closest/);
    assert.doesNotMatch(answer.spokenSummary, /Closest is Far Veg/);
});

test('25: partial multi-word token match is not a match', () => {
    const northOnly = place('North Star', { _haystack: 'north star restaurant continental' });
    assert.equal(constraintMatchScore(northOnly, ['north indian']), 0);
    assert.equal(countUsablePlaces([northOnly], { constraints: ['north indian'] }), 0,
        'partial match must not stop widening');
    const both = place('North Indian House', { _haystack: 'north indian house restaurant' });
    assert.equal(constraintMatchScore(both, ['north indian']), 1);
    assert.equal(constraintMatchScore(both, ['north indian', 'vegetarian']), 0.5);
    const answer = buildPlacesAnswer({
        places: [northOnly],
        placeRequest: { category: 'restaurant', constraints: ['north indian'] },
        areaLabel: 'Bengaluru'
    });
    assert.doesNotMatch(answer.response, /matching north indian/);
});

test('25: cheaper uses price tiers; unknown price is never cheapest', () => {
    assert.equal(priceTier({ priceLevel: '$$' }), 2);
    assert.equal(priceTier({ priceLevel: '₹' }), 1);
    assert.equal(priceTier({ priceLevel: 'cheap' }), 1);
    assert.equal(priceTier({ priceLevel: 'expensive' }), 3);
    assert.equal(priceTier({ priceLevel: '$$-$$$' }), null);
    assert.equal(priceTier({ priceLevel: '' }), null);
    const cheapWord = place('Cheap Word', { priceLevel: 'cheap' });
    const expensiveWord = place('Expensive Word', { priceLevel: 'expensive' });
    const unknown = place('Unknown Price', { priceLevel: '' });
    const ranked = rankPlaces([unknown, expensiveWord, cheapWord],
        { category: 'restaurant', constraints: ['cheaper'] });
    assert.deepEqual(ranked.map(p => p.name), ['Cheap Word', 'Expensive Word', 'Unknown Price']);
    const noPrices = buildPlacesAnswer({
        places: [unknown],
        placeRequest: { category: 'restaurant', constraints: ['cheaper'] },
        areaLabel: 'Bengaluru'
    });
    assert.doesNotMatch(noPrices.response, /cheapest first/);
    assert.doesNotMatch(noPrices.spokenSummary, /Cheapest is/);
    assert.match(noPrices.response, /could not verify prices/);
});

test('26: today off does not kill yesterday overnight spill', () => {
    // 2026-12-26 is a Saturday, 2026-12-27 a Sunday (local dates).
    const sundayEarly = new Date(2026, 11, 27, 1, 0);
    const spill = evaluateOpeningHours('Mo-Sa 18:00-02:00; Su off', sundayEarly);
    assert.equal(spill.openNow, true, 'Saturday session spills into Sunday 01:00 despite Su off');
    const sundayDay = evaluateOpeningHours('Mo-Sa 18:00-02:00; Su off', new Date(2026, 11, 27, 19, 0));
    assert.equal(sundayDay.openNow, false, 'Sunday own session stays closed');
    const saturdayOff = evaluateOpeningHours('Mo-Su 18:00-02:00; Sa off', sundayEarly);
    assert.equal(saturdayOff.openNow, false, 'a day that was off starts no overnight session');
    const saturdayEarly = evaluateOpeningHours('Mo-Su 18:00-02:00; Sa off', new Date(2026, 11, 26, 1, 0));
    assert.equal(saturdayEarly.openNow, true, 'Friday spill survives Saturday off');
});

test('27: self-location is never blank/silent; disclosure and disconnect', () => {
    const chat = read('../api/chat-groq.js');
    assert.match(chat, /response: 'Let me check your device location\.', spokenSummary: 'Let me check your device location\.', needsDeviceLocation: true/);
    assert.doesNotMatch(chat, /response: '', spokenSummary: '', needsDeviceLocation: true/);
    // Empty-result disclosure is appended, not gated on places existing.
    assert.match(chat, /else if \(placesResult\.disclosure && !responseText\.includes\(placesResult\.disclosure\)\)/);
    assert.doesNotMatch(chat, /placesResult\.disclosure && placesResult\.places\?\.length/);
    // Places search wait ends on client disconnect.
    assert.match(chat, /parentSignal\?\.addEventListener\('abort', onParentAbort/);
    const legacy = read('../app/legacy-runtime.js');
    assert.doesNotMatch(legacy, /needsDeviceLocation === true && !doneResponse && !donePayload\.places\?\.length\) \{\s*void window\.JarvisLocation/);
    assert.match(legacy, /requestOptions\?\.stream !== true && data\?\.needsDeviceLocation === true/);
    const location = read('../app/location-controller.js');
    assert.match(location, /speakConverseReply\?\.\(value\.place/);
});

test('28: empty/punctuation Enter neither stops generation nor erases draft', () => {
    const legacy = read('../app/legacy-runtime.js');
    const emptyCheck = legacy.indexOf('Empty / punctuation-only Enter is a no-op');
    const supersede = legacy.indexOf("stopActiveGeneration('superseded')", emptyCheck);
    assert.ok(emptyCheck > 0 && supersede > emptyCheck, 'empty check runs before supersede-stop');
    const block = legacy.slice(emptyCheck, supersede);
    assert.doesNotMatch(block, /stopActiveGeneration\(\)/);
    assert.doesNotMatch(block, /input\.value = ''/);
});

test('29: TTS prefetch cache key includes voice', async () => {
    const fetches = [];
    class MockAudioContext {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
        resume() { return Promise.resolve(); }
        createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 512, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
        async decodeAudioData() { return { duration: 0.1 }; }
        createBufferSource() { return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} }; }
    }
    const player = createConverseTtsPlayer({
        AudioContext: MockAudioContext,
        respectPreference: false,
        fetch: async (_url, init) => {
            fetches.push(JSON.parse(init.body));
            return new Response(new Uint8Array(100), { status: 200, headers: { 'content-type': 'audio/wav' } });
        }
    });
    player.prefetch('Hello there.', 'en-US', 'voice-a');
    player.prefetch('Hello there.', 'en-US', 'voice-b');
    player.prefetch('Hello there.', 'en-US', 'voice-a');
    assert.equal(fetches.length, 2, 'same text in another voice is a different synthesis');
    assert.deepEqual(fetches.map(f => f.voice), ['voice-a', 'voice-b']);
    player.stop('test_done');
});

test('30: superseded research cancels the logo-expansion hold', () => {
    const legacy = read('../app/legacy-runtime.js');
    assert.match(legacy, /cancelResearchSourcesExpand\(previous\.__assistantMessageId\)/);
    assert.match(legacy, /controller\.__assistantMessageId = assistantMessageId/);
    assert.ok((legacy.match(/cancelSupersededLogoHold\(\)/g) || []).length >= 4,
        'aborted/complete/settled superseded paths all cancel the hold');
});

test('31: provider bodies are byte-bounded', async () => {
    const big = new Response(JSON.stringify({ text: 'x'.repeat(5000) }),
        { headers: { 'content-type': 'application/json' } });
    await assert.rejects(readBoundedProviderJson(big, undefined, 1024),
        error => error.code === 'provider_body_too_large');
    const small = new Response(JSON.stringify({ ok: true }),
        { headers: { 'content-type': 'application/json' } });
    assert.deepEqual(await readBoundedProviderJson(small, undefined, 1024), { ok: true });
    const places = read('../api/_lib/places.js');
    assert.match(places, /MAX_PLACES_JSON_BYTES/);
});

test('31: public diagnostics do not echo raw errors', () => {
    for (const path of ['../api/diagnostics.js', '../api/_lib/current-facts.js', '../api/_lib/rank-texts.js']) {
        assert.doesNotMatch(read(path), /message: (?:String\()?(?:err|error)\?\.message/, path);
    }
});

test('31: SSE backpressure drops only coalescible events', () => {
    const chat = read('../api/chat-groq.js');
    assert.match(chat, /writableLength\) \|\| 0;\s*\n\s*if \(buffered > 1024 \* 1024 && \['thinking', 'delta', 'status', 'ping'\]/);
    const search = read('../api/search.js');
    assert.match(search, /\['token', 'delta', 'status', 'ping', 'thinking'\]\.includes\(event\)/);
    // MCP tools get the lifecycle disconnect signal, not req.signal.
    assert.match(search, /executeMcpToolCall\(toolName, cappedArgs, \{ signal: currentRequestSignal\(\), webMode \}\)/);
    assert.match(search, /runVerifiedWebSearch\(dlpCheck\.text, \{[^}]*signal: currentRequestSignal\(\) \}\)/);
});

test('31: quota-store fill evicts idle LRU, never live reservations', async () => {
    const store = createMemoryQuotaStore({ maxEntries: 3 });
    const put = (key, state) => store.transact(key, () => ({ state, value: true }));
    await put('platform', { updatedAt: Date.now(), active: {} });
    await put('byok-1', { updatedAt: Date.now(), active: {} });
    await put('byok-2', { updatedAt: Date.now(), active: {} });
    await put('platform', { updatedAt: Date.now(), active: {} }); // refresh recency
    await put('byok-3', { updatedAt: Date.now(), active: {} }); // evicts byok-1, not platform
    assert.deepEqual(await store.read('byok-1'), {});
    assert.notDeepEqual(await store.read('platform'), {});
    const live = createMemoryQuotaStore({ maxEntries: 1 });
    await live.transact('busy', () => ({
        state: { updatedAt: Date.now(), active: { r1: { leaseUntil: Date.now() + 60000 } } },
        value: true
    }));
    await assert.rejects(live.transact('other', () => ({ state: {}, value: true })),
        error => error.code === 'quota_coordination_unavailable');
});

test('31: BYOK Groq fallback order is consistent across paths', () => {
    const names = ['GROQ_API_KEYS', 'GROQ_API_KEY', 'GROQ_KEY',
        'GROQ_API_KEY_SECONDARY', 'GROQ_API_KEY_FALLBACK',
        'GEMINI_API_KEY', 'GOOGLE_API_KEY'];
    const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
    try {
        for (const name of names) delete process.env[name];
        process.env.GROQ_API_KEY = 'platform-one';
        process.env.GROQ_API_KEY_FALLBACK = 'platform-two';
        assert.deepEqual(groqApiKeys('byok-key'), ['byok-key', 'platform-one', 'platform-two']);
        assert.deepEqual(groqApiKeys('platform-one'), ['platform-one', 'platform-two']);
        const routerKeys = resolveRouterProviders({ customGroqKey: 'byok-key' })
            .filter(p => p.name === 'groq' && p.model === 'openai/gpt-oss-20b').map(p => p.key);
        assert.deepEqual(routerKeys, ['byok-key', 'platform-one', 'platform-two']);
        const researchKeys = researchModelProviders({ customGroqKey: 'byok-key' })
            .filter(p => p.name === 'groq').map(p => p.key);
        assert.deepEqual(researchKeys, ['byok-key', 'platform-one', 'platform-two']);
    } finally {
        for (const name of names) {
            if (saved[name] === undefined) delete process.env[name];
            else process.env[name] = saved[name];
        }
    }
});
