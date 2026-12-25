import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_KNOWLEDGE_CUTOFF,
    MODEL_CAPABILITIES,
    extractQueryTimeframe,
    evaluateKnowledgeCutoff,
    getModelCapabilities,
    getModelKnowledgeCutoff,
    isValidYearMonth
} from '../app/model-capabilities.js';
import { classifyLiveVsNormal } from '../app/frontend-routing.js';
import { clearLlmRouterState, routeWithLlm } from '../api/_lib/llm-router.js';
import {
    extractWikimediaFileInfo,
    fetchCommonsImageMetadata,
    fetchWikidataInstanceClasses,
    verifyCommonsMetadataAlignment,
    verifyEntityMedia,
    verifyThumbnailWithOptionalVlm,
    verifyWikidataTypeAlignment
} from '../api/_lib/media-verifier.js';
import { clearL1CacheForTesting as clearCache } from '../api/_lib/distributed-cache.js';

const FIXED_NOW = new Date('2026-12-20T12:00:00Z');

test('every model capability defines a valid YYYY-MM knowledgeCutoff with conservative fallback and env overrides', () => {
    for (const [model, caps] of Object.entries(MODEL_CAPABILITIES)) {
        assert.equal(isValidYearMonth(caps.knowledgeCutoff), true, `Missing/invalid knowledgeCutoff on ${model}`);
    }
    assert.equal(getModelKnowledgeCutoff('gpt-oss-120b'), '2024-06');
    assert.equal(getModelKnowledgeCutoff('openai/gpt-oss-120b'), '2024-06');
    assert.equal(getModelKnowledgeCutoff('gemini-3.5-flash'), '2025-03');
    assert.equal(getModelKnowledgeCutoff('unknown-custom-model'), DEFAULT_KNOWLEDGE_CUTOFF);
    assert.equal(getModelCapabilities('unknown-custom-model').knowledgeCutoff, DEFAULT_KNOWLEDGE_CUTOFF);

    const prev = process.env.JARVIS_MODEL_CUTOFF_OVERRIDES;
    process.env.JARVIS_MODEL_CUTOFF_OVERRIDES = JSON.stringify({ 'openai/gpt-oss-120b': '2025-09' });
    try {
        assert.equal(getModelKnowledgeCutoff('openai/gpt-oss-120b'), '2025-09');
    } finally {
        if (prev === undefined) delete process.env.JARVIS_MODEL_CUTOFF_OVERRIDES;
        else process.env.JARVIS_MODEL_CUTOFF_OVERRIDES = prev;
    }
});

test('extractQueryTimeframe & evaluateKnowledgeCutoff handle all date formats, typos, boundaries, and non-date traps', () => {
    // Non-date traps must NOT trigger post-cutoff!
    for (const safe of [
        'Explain the 26/11 attack in Mumbai',
        'What happened on 9/11?',
        'Use 3/4 cup of flour',
        'Rate this 10/10 movie',
        'I paid $2026 for a laptop',
        'Set width to 2026px and delay 2026ms',
        'Most recent common ancestor of humans and chimps',
        'Explain alternating current and direct current',
        'What does the new keyword do in JavaScript?',
        'Events 20 years ago',
        'History of the 2008 Mumbai attacks',
        'Explain photosynthesis',
        'Quicksort in Python'
    ]) {
        const res = evaluateKnowledgeCutoff(safe, '2025-03', { now: FIXED_NOW });
        assert.equal(res.postCutoff, false, `False positive post-cutoff on: "${safe}" (${res.reason}, ${res.detectedYearMonth})`);
    }

    // Explicit date formats & typos after cutoff
    for (const live of [
        'What happened on 2026-03-14?',
        'Summary for 2025-04',
        'Events of 14/02/2026',
        'Events of 03/15/2026',
        'March 2026 market crash',
        'februry 2026 updates',
        'septmber 2025 release',
        'mrac 2026 budget',
        '14 novembr 2025 verdict',
        'Q1 2026 earnings',
        'Q4\'25 results',
        'H2 2025 outlook',
        'early 2026 forecast',
        'mid-2025 report',
        'late 2025 elections',
        'FY2026 revenue',
        '2025-26 budget',
        'compare 2020 and 2026 GDP',
        'yestrday cricket match',
        'Vijay latst movie',
        'curently trending news',
        'upcomming release',
        'tomorow weather',
        'this week headlines',
        'last month inflation',
        'past 3 months sales'
    ]) {
        const res = evaluateKnowledgeCutoff(live, '2025-03', { now: FIXED_NOW });
        assert.equal(res.postCutoff, true, `Missed post-cutoff on: "${live}"`);
    }

    // Exact boundary behavior for cutoff 2025-03
    assert.equal(evaluateKnowledgeCutoff('Events in February 2025', '2025-03', { now: FIXED_NOW }).postCutoff, false);
    assert.equal(evaluateKnowledgeCutoff('Events in March 2025', '2025-03', { now: FIXED_NOW }).postCutoff, true);
    assert.equal(evaluateKnowledgeCutoff('Events in April 2025', '2025-03', { now: FIXED_NOW }).postCutoff, true);
    assert.equal(evaluateKnowledgeCutoff('Events in 2024', '2025-03', { now: FIXED_NOW }).postCutoff, false);
    assert.equal(evaluateKnowledgeCutoff('Events in 2025', '2025-03', { now: FIXED_NOW }).postCutoff, true);
    assert.equal(evaluateKnowledgeCutoff('Events in 2026', '2025-03', { now: FIXED_NOW }).postCutoff, true);

    // Numeric ambiguity in DD/MM/YYYY vs MM/DD/YYYY
    const numeric = extractQueryTimeframe('Report dated 04/02/2025', { now: FIXED_NOW });
    assert.equal(numeric.latestDate.ym, '2025-04');
});

test('frontend-routing cutoff backstop triggers live_required for post-cutoff dates and vague 2-3 word live prompts', () => {
    // Even without words like "latest" or "today", a post-cutoff date triggers live_required!
    const post = classifyLiveVsNormal('Summarize the budget of March 2026', { modelKnowledgeCutoff: '2025-03', now: FIXED_NOW });
    assert.equal(post.route, 'live_required');
    assert.match(post.reason, /post_cutoff/);

    // Different cutoff flips the decision for October 2024
    const olderModel = classifyLiveVsNormal('Major announcements in October 2024', { modelKnowledgeCutoff: '2024-06', now: FIXED_NOW });
    const newerModel = classifyLiveVsNormal('Major announcements in October 2024', { modelKnowledgeCutoff: '2025-03', now: FIXED_NOW });
    assert.equal(olderModel.route, 'live_required');
    assert.equal(newerModel.route, 'normal_llm');

    // Vague 2-3 word queries & typos
    assert.equal(classifyLiveVsNormal('Vijay latst', { modelKnowledgeCutoff: '2025-03', now: FIXED_NOW }).route, 'live_required');
    assert.equal(classifyLiveVsNormal('gold rate', { modelKnowledgeCutoff: '2025-03', now: FIXED_NOW }).route, 'live_required');
    assert.equal(classifyLiveVsNormal('26/11 Mumbai', { modelKnowledgeCutoff: '2025-03', now: FIXED_NOW }).route, 'normal_llm');
    assert.equal(classifyLiveVsNormal('Explain photosynthesis', { modelKnowledgeCutoff: '2025-03', now: FIXED_NOW }).route, 'normal_llm');
});

test('routeWithLlm sends modelKnowledgeCutoff, isolates cache by cutoff, and supports follow-up topicShift', async () => {
    clearLlmRouterState();
    const seenPrompts = [];
    const adapter = async ({ prompt }) => {
        const p = JSON.parse(prompt);
        seenPrompts.push(p);
        if (/explain that/i.test(p.query)) {
            return {
                intent: 'simplify prior concept',
                strategy: 'direct_chat',
                answerScope: 'overview',
                retrievalRequired: false,
                topicShift: 'same',
                needsWebReason: 'static_knowledge',
                freshness: 'none',
                standaloneQuery: 'Explain that concept simply'
            };
        }
        return {
            intent: 'october 2024 recap',
            strategy: 'direct_chat',
            answerScope: 'overview',
            retrievalRequired: false,
            topicShift: 'new',
            needsWebReason: 'static_knowledge',
            freshness: 'historical',
            standaloneQuery: p.query
        };
    };

    // Newer model (2025-03): Oct 2024 is pre-cutoff -> stays direct_chat
    const newer = await routeWithLlm('Events in October 2024', { adapter, activeModel: 'gemini-3.5-flash', cacheScope: 's1', now: FIXED_NOW });
    assert.equal(newer.modelKnowledgeCutoff, '2025-03');
    assert.equal(newer.strategy, 'direct_chat');
    assert.equal(newer.postCutoffTriggered, false);
    assert.equal(seenPrompts[0].modelKnowledgeCutoff, '2025-03');

    // Older model (2024-06): same query must NOT reuse cache -> forced live_web!
    const older = await routeWithLlm('Events in October 2024', { adapter, activeModel: 'openai/gpt-oss-120b', cacheScope: 's1', now: FIXED_NOW });
    assert.equal(older.modelKnowledgeCutoff, '2024-06');
    assert.equal(older.strategy, 'live_web');
    assert.equal(older.retrievalRequired, true);
    assert.equal(older.postCutoffTriggered, true);
    assert.equal(older.needsWebReason, 'post_cutoff');
    assert.equal(seenPrompts.length, 2, 'Cache must be isolated by modelKnowledgeCutoff');

    // Follow-up asking to explain stays direct_chat with topicShift='same'
    const followUp = await routeWithLlm('Explain that simply', {
        adapter,
        activeModel: 'openai/gpt-oss-120b',
        cacheScope: 's1',
        context: [{ role: 'user', content: 'What is entropy?' }, { role: 'assistant', content: 'Entropy measures disorder.' }],
        now: FIXED_NOW
    });
    assert.equal(followUp.strategy, 'direct_chat');
    assert.equal(followUp.topicShift, 'same');
    assert.equal(followUp.needsWebReason, 'static_knowledge');
});

test('Wikidata P31 ontology alignment blocks cross-domain collisions universally', () => {
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'event', actualTypes: ['movie'] }).aligned, false);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'event', actualTypes: ['tv_series'] }).aligned, false);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'person', actualTypes: ['book'] }).aligned, false);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'company', actualTypes: ['person'] }).aligned, false);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'place', actualTypes: ['album'] }).aligned, false);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'landmark', actualTypes: ['movie'] }).aligned, false);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'movie', actualTypes: ['event'] }).aligned, false);

    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'event', actualTypes: ['event'] }).aligned, true);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'actor', actualTypes: ['person'] }).aligned, true);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'director', actualTypes: ['person'] }).aligned, true);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'movie', actualTypes: ['movie'] }).aligned, true);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'event', actualTypes: [] }).aligned, true); // fails open when missing
});

test('Commons extmetadata parsing & alignment reject film posters, maps, flags, logos, and bad dimensions', () => {
    const thumb = extractWikimediaFileInfo('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Taj_Mahal_Hotel.jpg/320px-Taj_Mahal_Hotel.jpg');
    assert.deepEqual(thumb, { wiki: 'commons', filename: 'Taj_Mahal_Hotel.jpg' });
    const enDirect = extractWikimediaFileInfo('https://upload.wikimedia.org/wikipedia/en/b/bc/Film_Poster.jpg');
    assert.deepEqual(enDirect, { wiki: 'en', filename: 'Film_Poster.jpg' });

    assert.equal(verifyCommonsMetadataAlignment({ metadata: { mime: 'image/jpeg', width: 400, height: 600, aspectRatio: 0.67, isPoster: true, description: 'Theatrical film poster', categories: 'Film posters' }, expectedType: 'event' }).aligned, false);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: { mime: 'image/jpeg', width: 400, height: 600, aspectRatio: 0.67, isPoster: true, description: 'Theatrical film poster', categories: 'Film posters' }, expectedType: 'movie', allowCreative: true }).aligned, true);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: { mime: 'image/png', width: 400, height: 400, aspectRatio: 1, isMap: true, description: 'Locator map of city', categories: 'Maps' }, expectedType: 'person' }).aligned, false);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: { mime: 'image/png', width: 40, height: 40, aspectRatio: 1, description: 'Tiny icon', categories: 'Icons' }, expectedType: 'place' }).aligned, false);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: { mime: 'image/jpeg', width: 1200, height: 100, aspectRatio: 12, description: 'Wide banner', categories: 'Banners' }, expectedType: 'place' }).aligned, false);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: { mime: 'image/jpeg', width: 800, height: 533, aspectRatio: 1.5, isPoster: false, description: 'Taj Mahal Palace Hotel in Mumbai', categories: 'Buildings in Mumbai' }, expectedType: 'event' }).aligned, true);
});

test('verifyEntityMedia runs tiered Wikidata P31 -> Commons extmetadata -> optional realtime VLM gate', async () => {
    clearCache();
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    let vlmCalls = 0;

    globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.includes('wikidata.org') && href.includes('Q1001')) {
            return Response.json({ entities: { Q1001: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q11424' } } } }] } } } });
        }
        if (href.includes('wikidata.org') && href.includes('Q2002')) {
            return Response.json({ entities: { Q2002: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q2223653' } } } }] } } } });
        }
        if (href.includes('wikidata.org') && href.includes('Q999999')) {
            return Response.json({ entities: { Q999999: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q888888' } } } }] } } } });
        }
        if (href.includes('wikidata.org') && href.includes('Q888888')) {
            return Response.json({ entities: { Q888888: { labels: { en: { value: 'terrorist attack' } } } } });
        }
        if (href.includes('en.wikipedia.org/w/api.php') && href.includes('Poster_2611.jpg')) {
            return Response.json({ query: { pages: { 1: { imageinfo: [{ mime: 'image/jpeg', width: 300, height: 420, extmetadata: { ImageDescription: { value: 'Theatrical film poster' }, Categories: { value: 'Non-free posters' } } }] } } } });
        }
        if (href.includes('commons.wikimedia.org/w/api.php') && href.includes('Real_Event.jpg')) {
            return Response.json({ query: { pages: { 1: { imageinfo: [{ mime: 'image/jpeg', width: 800, height: 500, extmetadata: { ImageDescription: { value: 'Mumbai heritage building exterior' }, Categories: { value: 'Mumbai' } } }] } } } });
        }
        if (href.includes('upload.wikimedia.org')) {
            return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { status: 200, headers: { 'Content-Type': 'image/png' } });
        }
        if (href.includes('generativelanguage.googleapis.com')) {
            vlmCalls++;
            return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ matches: false, reason: 'Unrelated movie still' }) }] } }] });
        }
        return new Response('', { status: 404 });
    };

    try {
        // 1. Unknown Q-ID infers 'event' via Wikidata label lookup
        const inferred = await fetchWikidataInstanceClasses('Q999999', { skipCache: true });
        assert.ok(inferred.types.includes('event'));

        // 2. Movie entity on event query -> entity rejected completely
        const movieOnEvent = await verifyEntityMedia({
            entity: { name: 'Some Film', wikidataId: 'Q1001', image: { url: 'https://upload.wikimedia.org/wikipedia/en/a/ab/Poster_2611.jpg' } },
            expectedType: 'event',
            query: '26/11 attack'
        });
        assert.equal(movieOnEvent.entityAllowed, false);
        assert.match(movieOnEvent.reason, /wikidata_p31_mismatch:movie_vs_event/);

        // 3. Real event entity carrying a film poster -> keeps entity, strips wrong poster!
        const posterOnEvent = await verifyEntityMedia({
            entity: { name: 'Real Attack', wikidataId: 'Q2002', image: { url: 'https://upload.wikimedia.org/wikipedia/en/a/ab/Poster_2611.jpg' } },
            expectedType: 'event',
            query: '26/11 attack'
        });
        assert.equal(posterOnEvent.entityAllowed, true);
        assert.equal(posterOnEvent.imageAllowed, false);
        assert.equal(posterOnEvent.reason, 'poster_on_event');

        // 4. Real event entity with verified Commons photo -> allowed without VLM call
        const validEvent = await verifyEntityMedia({
            entity: { name: 'Real Attack', wikidataId: 'Q2002', image: { url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Real_Event.jpg' } },
            expectedType: 'event',
            query: '26/11 attack'
        });
        assert.equal(validEvent.entityAllowed, true);
        assert.equal(validEvent.imageAllowed, true);
        assert.equal(vlmCalls, 0);

        // 5. Optional VLM gate rejects mismatched image and re-verifies live
        const vlm1 = await verifyThumbnailWithOptionalVlm({ imageUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Real_Event.jpg', entityTitle: 'Real Attack', expectedType: 'event', query: '26/11 attack', forceVlm: true });
        const vlm2 = await verifyThumbnailWithOptionalVlm({ imageUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Real_Event.jpg', entityTitle: 'Real Attack', expectedType: 'event', query: '26/11 attack', forceVlm: true });
        assert.equal(vlm1.aligned, false);
        assert.equal(vlm2.aligned, false);
        assert.equal(vlm2.cacheHit, undefined);
        assert.equal(vlmCalls, 2);

        // 6. Commons metadata helper fetches live
        const meta = await fetchCommonsImageMetadata('https://upload.wikimedia.org/wikipedia/commons/a/ab/Real_Event.jpg');
        assert.equal(meta.width, 800);
    } finally {
        globalThis.fetch = prevFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        clearCache();
    }
});
