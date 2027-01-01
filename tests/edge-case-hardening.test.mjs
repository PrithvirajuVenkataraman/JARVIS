import test from 'node:test';
import assert from 'node:assert/strict';

import {
    extractQueryTimeframe,
    evaluateKnowledgeCutoff,
    getModelKnowledgeCutoff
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
import { resolveEntityVisuals } from '../api/_lib/visual-answer-engine.js';
import { clearL1CacheForTesting } from '../api/_lib/distributed-cache.js';
import {
    assessSourceRelevance,
    rankResearchEvidence
} from '../api/_lib/research-evidence.js';
import {
    detectExplicitBrevityRequest,
    deterministicResearchPlan
} from '../api/_lib/research-engine.js';
import { callResearchModel, clearResearchModelHealth } from '../api/_lib/research-model.js';
import { extractArticleFromHtml } from '../api/_lib/article-extractor.js';

const NOW = new Date('2026-12-20T12:00:00Z');

// Case 1: Reversed YYYY + month typo + ordinal
test('Case 1: reversed YYYY + month typo + ordinal dates parse accurately', () => {
    const rev1 = extractQueryTimeframe('2026 feb 3rd report', { now: NOW });
    assert.equal(rev1.latestDate?.ym, '2026-02', `Expected 2026-02, got ${rev1.latestDate?.ym}`);
    assert.equal(evaluateKnowledgeCutoff('2026 feb 3rd report', '2025-03', { now: NOW }).postCutoff, true);

    const rev2 = extractQueryTimeframe('3rd februry, 2026 summary', { now: NOW });
    assert.equal(rev2.latestDate?.ym, '2026-02', `Expected 2026-02, got ${rev2.latestDate?.ym}`);

    const rev3 = extractQueryTimeframe('2024 janury 15th archive', { now: NOW });
    assert.equal(rev3.latestDate?.ym, '2024-01', `Expected 2024-01, got ${rev3.latestDate?.ym}`);
    assert.equal(evaluateKnowledgeCutoff('2024 janury 15th archive', '2025-03', { now: NOW }).postCutoff, false);
});

// Case 2: Written decades, centuries, and word years
test('Case 2: decades, centuries, and word years evaluate cutoff accurately', () => {
    assert.equal(evaluateKnowledgeCutoff('1990s grunge bands', '2025-03', { now: NOW }).postCutoff, false);
    assert.equal(evaluateKnowledgeCutoff('early 20th century physics', '2025-03', { now: NOW }).postCutoff, false);
    assert.equal(evaluateKnowledgeCutoff('twenty twenty six AI predictions', '2025-03', { now: NOW }).postCutoff, true);
    assert.equal(evaluateKnowledgeCutoff('twenty twenty three highlights', '2025-03', { now: NOW }).postCutoff, false);
    assert.equal(evaluateKnowledgeCutoff('2020s tech trends', '2025-03', { now: NOW }).postCutoff, true);
});

// Case 3: Invalid/unambiguous numeric slash dates
test('Case 3: invalid numeric month does not crash and valid DD/MM vs MM/DD resolve cleanly', () => {
    const invalid = extractQueryTimeframe('Code 25/13/2026 logged', { now: NOW });
    assert.ok(invalid.latestDate?.ym !== '2026-13', 'Must never emit invalid month 13');

    const dmy = extractQueryTimeframe('Deadline 31/01/2026', { now: NOW });
    assert.equal(dmy.latestDate?.ym, '2026-01');
    assert.equal(evaluateKnowledgeCutoff('Deadline 31/01/2026', '2025-03', { now: NOW }).postCutoff, true);

    const mdy = extractQueryTimeframe('Filing 01/31/2025', { now: NOW });
    assert.equal(mdy.latestDate?.ym, '2025-01');
    assert.equal(evaluateKnowledgeCutoff('Filing 01/31/2025', '2025-03', { now: NOW }).postCutoff, false);
});

// Case 4: Ancient BC/BCE/AD/CE years
test('Case 4: BC/BCE/AD/CE ancient years are never post-cutoff', () => {
    for (const q of ['44 BCE Julius Caesar', '2026 BCE Mesopotamian trade', '1200 AD Chola dynasty', '79 CE Pompeii eruption', '1999 BC Bronze Age']) {
        assert.equal(evaluateKnowledgeCutoff(q, '2025-03', { now: NOW }).postCutoff, false, `False post-cutoff on: ${q}`);
    }
});

// Case 5: ISO date-times with Z and timezone offsets
test('Case 5: ISO-8601 timestamps extract month precision correctly', () => {
    assert.equal(extractQueryTimeframe('logs from 2026-04-12T08:30:00Z', { now: NOW }).latestDate?.ym, '2026-04');
    assert.equal(evaluateKnowledgeCutoff('logs from 2026-04-12T08:30:00Z', '2025-03', { now: NOW }).postCutoff, true);
    assert.equal(extractQueryTimeframe('incident at 2025-01-10T23:59:59+05:30', { now: NOW }).latestDate?.ym, '2025-01');
    assert.equal(evaluateKnowledgeCutoff('incident at 2025-01-10T23:59:59+05:30', '2025-03', { now: NOW }).postCutoff, false);
});

// Case 6: Multi-date ranges & open-ended "since YYYY"
test('Case 6: year ranges and open-ended "since YYYY" evaluate cutoff correctly', () => {
    assert.equal(evaluateKnowledgeCutoff('growth from 2018 to 2026', '2025-03', { now: NOW }).postCutoff, true);
    assert.equal(evaluateKnowledgeCutoff('events from 2015 to 2023', '2025-03', { now: NOW }).postCutoff, false);
    assert.equal(evaluateKnowledgeCutoff('changes since April 2025', '2025-03', { now: NOW }).postCutoff, true);
    assert.equal(evaluateKnowledgeCutoff('GDP growth since 2010', '2025-03', { now: NOW }).postCutoff, true);
});

// Case 7: Extra spelling errors & shorthand abbreviations in relative time
test('Case 7: misspelled and abbreviated relative time cues still trigger post-cutoff', () => {
    for (const q of ['currrently viral topic', 'yesturday match', 'todaay headlines', 'recnetly released game', 'this mnth sales', 'next qrtr plan', 'last wk news']) {
        assert.equal(evaluateKnowledgeCutoff(q, '2025-03', { now: NOW }).postCutoff, true, `Missed post-cutoff on: ${q}`);
    }
});

// Case 8: Non-year 4-digit technical identifiers
test('Case 8: ports, RFCs, HTTP codes, versions, ISOs, and room numbers never trigger post-cutoff', () => {
    for (const q of ['HTTP 2026 error', 'RFC 2026 summary', 'connect to localhost:2026', 'open port 2026', 'upgrade v2.2026', 'ISO 2026 standard', 'meet in room 2026']) {
        assert.equal(evaluateKnowledgeCutoff(q, '2025-03', { now: NOW }).postCutoff, false, `False post-cutoff on: ${q}`);
    }
});

// Case 9: Vague 2-word mutable queries
test('Case 9: vague 2-word mutable queries route to live_required', () => {
    for (const q of ['BTC price', 'weather Chennai', 'PM India', 'stock AAPL', 'gold rate', 'cricket score']) {
        const res = classifyLiveVsNormal(q, { modelKnowledgeCutoff: '2025-03', now: NOW });
        assert.equal(res.route, 'live_required', `Expected live_required for "${q}", got ${res.route} (${res.reason})`);
    }
});

// Case 10: Vague 2-word timeless conceptual queries (including "stock market", "price elasticity")
test('Case 10: vague 2-word timeless concepts stay on normal_llm without false live routing', () => {
    for (const q of ['quantum entanglement', 'binary search', 'Ohm law', 'DNA helix', 'stock market', 'price elasticity', 'rate limit']) {
        const res = classifyLiveVsNormal(q, { modelKnowledgeCutoff: '2025-03', now: NOW });
        assert.equal(res.route, 'normal_llm', `Expected normal_llm for "${q}", got ${res.route} (${res.reason})`);
    }
});

// Case 11: Multi-turn switch from static concept -> post-cutoff live event
test('Case 11: follow-up switching from static topic to post-cutoff date forces live_web', async () => {
    clearLlmRouterState();
    const res = await routeWithLlm('And what happened in June 2026?', {
        adapter: async () => ({
            intent: 'june 2026 events',
            strategy: 'direct_chat',
            answerScope: 'overview',
            retrievalRequired: false,
            topicShift: 'new',
            needsWebReason: 'static_knowledge',
            freshness: 'historical',
            standaloneQuery: 'What happened in June 2026?'
        }),
        activeModel: 'gemini-3.5-flash',
        cacheScope: 'case11',
        context: [{ role: 'user', content: 'What is gravity?' }, { role: 'assistant', content: 'Gravity is the force of attraction between masses.' }],
        now: NOW
    });
    assert.equal(res.strategy, 'live_web');
    assert.equal(res.retrievalRequired, true);
    assert.equal(res.needsWebReason, 'post_cutoff');
    assert.equal(res.topicShift, 'new');
});

// Case 12: Multi-turn switch from live topic -> creative transform stays direct_chat
test('Case 12: follow-up creative transform stays direct_chat after a live topic', async () => {
    clearLlmRouterState();
    const res = await routeWithLlm('Translate that into a haiku', {
        adapter: async () => ({
            intent: 'creative haiku transformation',
            strategy: 'direct_chat',
            answerScope: 'creative',
            retrievalRequired: false,
            topicShift: 'same',
            needsWebReason: 'transform',
            freshness: 'none',
            standaloneQuery: 'Write a haiku summarizing the 2008 Mumbai attacks'
        }),
        activeModel: 'openai/gpt-oss-120b',
        cacheScope: 'case12',
        context: [{ role: 'user', content: '26/11 attack Mumbai' }, { role: 'assistant', content: 'The 2008 Mumbai attacks occurred in November 2008.' }],
        now: NOW
    });
    assert.equal(res.strategy, 'direct_chat');
    assert.equal(res.retrievalRequired, false);
    assert.equal(res.needsWebReason, 'transform');
});

// Case 13: Router 429/failure preserves modelKnowledgeCutoff awareness in fallback
test('Case 13: router failure on a post-cutoff query still triggers live_web in fallback', async () => {
    clearLlmRouterState();
    const res = await routeWithLlm('Summarize the March 2026 budget changes', {
        adapter: async () => { throw Object.assign(new Error('rate_limited'), { status: 429 }); },
        activeModel: 'gemini-3.5-flash',
        cacheScope: 'case13',
        webMode: 'auto',
        now: NOW
    });
    assert.equal(res.source, 'minimal_fallback');
    assert.equal(res.strategy, 'live_web', `Expected live_web fallback on post-cutoff query, got ${res.strategy}`);
    assert.equal(res.retrievalRequired, true);
    assert.equal(res.needsWebReason, 'post_cutoff');
});

// Case 14: Router cache isolation across webMode & modelKnowledgeCutoff
test('Case 14: route cache isolates webMode=off, webMode=auto, and distinct model cutoffs', async () => {
    clearLlmRouterState();
    let calls = 0;
    const adapter = async ({ prompt }) => {
        calls++;
        const p = JSON.parse(prompt);
        return { intent: 'recap', strategy: 'direct_chat', answerScope: 'overview', retrievalRequired: false, freshness: 'historical', standaloneQuery: p.query };
    };
    const rOff = await routeWithLlm('Events in November 2024', { adapter, webMode: 'off', activeModel: 'openai/gpt-oss-120b', cacheScope: 'case14', now: NOW });
    const rAutoOld = await routeWithLlm('Events in November 2024', { adapter, webMode: 'auto', activeModel: 'openai/gpt-oss-120b', cacheScope: 'case14', now: NOW });
    const rAutoNew = await routeWithLlm('Events in November 2024', { adapter, webMode: 'auto', activeModel: 'gemini-3.5-flash', cacheScope: 'case14', now: NOW });
    assert.equal(rOff.retrievalRequired, false);
    assert.equal(rAutoOld.retrievalRequired, true);
    assert.equal(rAutoNew.retrievalRequired, false);
    assert.equal(calls, 3);
});

// Case 15: Router system prompt stays byte-for-byte invariant for KV prompt caching
test('Case 15: router system prompt is invariant across models and cutoffs', async () => {
    clearLlmRouterState();
    const systems = [];
    const adapter = async ({ system }) => {
        systems.push(system);
        return { intent: 'general query', strategy: 'direct_chat', answerScope: 'overview', retrievalRequired: false, freshness: 'none', standaloneQuery: 'Explain gravity' };
    };
    await routeWithLlm('Explain gravity', { adapter, activeModel: 'openai/gpt-oss-120b', cacheScope: 'case15a', bypassCache: true });
    await routeWithLlm('Explain gravity', { adapter, activeModel: 'gemini-4-hydrogen', cacheScope: 'case15b', bypassCache: true });
    assert.equal(systems.length, 2);
    assert.equal(systems[0], systems[1], 'System prompt must stay byte-identical for KV caching');
    assert.doesNotMatch(systems[0], /\b202[4-9]-\d{2}\b/, 'Volatile cutoff/date dates must live in user JSON, never system prompt');
});

// Case 16: Multi-P31 dual-class Wikidata entities
test('Case 16: multi-P31 dual-class entities align accurately and still block incompatible types', () => {
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'place', actualTypes: ['place', 'landmark'] }).aligned, true);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'movie', actualTypes: ['movie', 'event'] }).aligned, true);
    // An entity that is BOTH a movie AND a book adaptation is NOT a valid real-world event!
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'event', actualTypes: ['movie', 'book'] }).aligned, false);
    assert.equal(verifyWikidataTypeAlignment({ expectedType: 'person', actualTypes: ['company', 'product'] }).aligned, false);
});

// Case 17: Wikidata P31 unknown Q-ID label inference for compound labels
test('Case 17: fetchWikidataInstanceClasses infers classes from compound P31 English labels', async () => {
    clearL1CacheForTesting();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.includes('Q777001')) return Response.json({ entities: { Q777001: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q991001' } } } }] } } } });
        if (href.includes('Q991001')) return Response.json({ entities: { Q991001: { labels: { en: { value: 'public limited company' } } } } });
        if (href.includes('Q777002')) return Response.json({ entities: { Q777002: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q991002' } } } }] } } } });
        if (href.includes('Q991002')) return Response.json({ entities: { Q991002: { labels: { en: { value: 'open-source software' } } } } });
        if (href.includes('Q777003')) return Response.json({ entities: { Q777003: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q991003' } } } }] } } } });
        if (href.includes('Q991003')) return Response.json({ entities: { Q991003: { labels: { en: { value: 'armed conflict' } } } } });
        return new Response('', { status: 404 });
    };
    try {
        assert.ok((await fetchWikidataInstanceClasses('Q777001', { skipCache: true })).types.includes('company'));
        assert.ok((await fetchWikidataInstanceClasses('Q777002', { skipCache: true })).types.includes('product'));
        assert.ok((await fetchWikidataInstanceClasses('Q777003', { skipCache: true })).types.includes('event'));
    } finally {
        globalThis.fetch = prevFetch;
        clearL1CacheForTesting();
    }
});

// Case 18: Commons extmetadata strips HTML & decodes Unicode filenames
test('Case 18: fetchCommonsImageMetadata decodes Unicode filenames and strips HTML tags', async () => {
    clearL1CacheForTesting();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        if (String(url).includes('commons.wikimedia.org')) {
            return Response.json({
                query: {
                    pages: {
                        1: {
                            imageinfo: [{
                                mime: 'image/jpeg',
                                width: 640,
                                height: 900,
                                extmetadata: {
                                    ObjectName: { value: '<b>Caf&eacute; Poster</b>' },
                                    ImageDescription: { value: '<a href="https://example.org">2013 <b>film poster</b></a>' },
                                    Categories: { value: 'Film posters|2013' }
                                }
                            }]
                        }
                    }
                }
            });
        }
        return new Response('', { status: 404 });
    };
    try {
        const meta = await fetchCommonsImageMetadata('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Caf%C3%A9_de_Flore.jpg/320px-Caf%C3%A9_de_Flore.jpg', { skipCache: true });
        assert.equal(meta.filename, 'Café_de_Flore.jpg');
        assert.equal(meta.isPoster, true);
        assert.doesNotMatch(meta.description, /<[^>]+>/);
        assert.doesNotMatch(meta.objectName, /<[^>]+>/);
    } finally {
        globalThis.fetch = prevFetch;
        clearL1CacheForTesting();
    }
});

// Case 19: Logo allowed on company, blocked on person & event
test('Case 19: brand logos are allowed on companies and blocked on people and events', () => {
    const logoMeta = { mime: 'image/svg+xml', width: 400, height: 150, aspectRatio: 2.67, isLogo: true, description: 'Company logo', categories: 'Logos' };
    assert.equal(verifyCommonsMetadataAlignment({ metadata: logoMeta, expectedType: 'company' }).aligned, true);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: logoMeta, expectedType: 'person' }).aligned, false);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: logoMeta, expectedType: 'event' }).aligned, false);
});

// Case 20: Maps and flags allowed on places, blocked on people/movies/albums
test('Case 20: maps and flags align with places and are blocked on people, movies, and albums', () => {
    const mapMeta = { mime: 'image/png', width: 500, height: 400, aspectRatio: 1.25, isMap: true, description: 'Location map', categories: 'Maps' };
    const flagMeta = { mime: 'image/svg+xml', width: 600, height: 400, aspectRatio: 1.5, isFlagOrEmblem: true, description: 'National flag', categories: 'Flags' };
    assert.equal(verifyCommonsMetadataAlignment({ metadata: mapMeta, expectedType: 'place' }).aligned, true);
    assert.equal(verifyCommonsMetadataAlignment({ metadata: flagMeta, expectedType: 'place' }).aligned, true);
    for (const bad of ['person', 'movie', 'album']) {
        assert.equal(verifyCommonsMetadataAlignment({ metadata: mapMeta, expectedType: bad }).aligned, false);
        assert.equal(verifyCommonsMetadataAlignment({ metadata: flagMeta, expectedType: bad }).aligned, false);
    }
});

// Case 21: SSRF and spoofed host rejection in media verifier
test('Case 21: extractWikimediaFileInfo and VLM gate strictly reject untrusted/spoofed/HTTP URLs', async () => {
    const prevFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = async () => { fetched++; return new Response('', { status: 200 }); };
    try {
        for (const bad of [
            'https://evil.example/upload.wikimedia.org/wikipedia/commons/a/ab/x.jpg',
            'http://upload.wikimedia.org/wikipedia/commons/a/ab/x.jpg',
            'https://127.0.0.1/wikipedia/commons/a/ab/x.jpg',
            'https://upload.wikimedia.org.evil.com/wikipedia/commons/a/ab/x.jpg',
            'javascript:alert(1)'
        ]) {
            assert.equal(extractWikimediaFileInfo(bad), null, `Should reject ${bad}`);
            const vlm = await verifyThumbnailWithOptionalVlm({ imageUrl: bad, entityTitle: 'Test', forceVlm: true });
            assert.equal(vlm.checked, false, `VLM should refuse ${bad}`);
        }
        assert.equal(fetched, 0, 'Must never fetch untrusted URLs');
    } finally {
        globalThis.fetch = prevFetch;
    }
});

// Case 22: VLM malformed/fenced JSON, 429, and empty body fail open-safe
test('Case 22: VLM gate handles fenced JSON, malformed JSON, 429, and empty responses safely', async () => {
    clearL1CacheForTesting();
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-key';
    let mode = 'fenced';
    globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.includes('upload.wikimedia.org')) return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { status: 200, headers: { 'Content-Type': 'image/png' } });
        if (mode === '429') return new Response('rate limit', { status: 429 });
        if (mode === 'badjson') return Response.json({ candidates: [{ content: { parts: [{ text: '{broken json' }] } }] });
        if (mode === 'empty') return Response.json({ candidates: [] });
        return Response.json({ candidates: [{ content: { parts: [{ text: '```json\n{"matches": false, "reason": "wrong photo"}\n```' }] } }] });
    };
    try {
        const base = { imageUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Test22.png', entityTitle: 'Subject', forceVlm: true };
        const fenced = await verifyThumbnailWithOptionalVlm({ ...base, expectedType: 'event' });
        assert.equal(fenced.checked, true);
        assert.equal(fenced.aligned, false);

        mode = '429';
        assert.equal((await verifyThumbnailWithOptionalVlm({ ...base, expectedType: 'person' })).aligned, true);
        mode = 'badjson';
        assert.equal((await verifyThumbnailWithOptionalVlm({ ...base, expectedType: 'place' })).aligned, true);
        mode = 'empty';
        assert.equal((await verifyThumbnailWithOptionalVlm({ ...base, expectedType: 'company' })).aligned, true);
    } finally {
        globalThis.fetch = prevFetch;
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
        clearL1CacheForTesting();
    }
});

// Case 23: End-to-end resolveEntityVisuals rejects Wikidata P31 mismatch even with vague Wikipedia description
test('Case 23: resolveEntityVisuals drops Wikidata P31=movie entity even when description omits "film"', async () => {
    clearL1CacheForTesting();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.includes('en.wikipedia.org/api/rest_v1/page/summary')) {
            return Response.json({
                pageid: 4242,
                title: 'Sample Incident',
                description: '2019 work', // deliberately vague — no "film" / "movie" keyword!
                extract: 'Sample Incident is a 2019 work directed by someone famous.',
                wikibase_item: 'Q555001',
                thumbnail: { source: 'https://upload.wikimedia.org/wikipedia/en/a/ab/Sample_Poster.jpg', width: 300, height: 420 }
            });
        }
        if (href.includes('wikidata.org') && href.includes('Q555001')) {
            return Response.json({ entities: { Q555001: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q11424' } } } }] } } } });
        }
        return new Response('', { status: 404 });
    };
    try {
        // Without expectedType='company'/'person' we pass expectedType='company' so regexes can't even cheat!
        const dropped = await resolveEntityVisuals('Sample Incident', { expectedType: 'company', includeNotableWorks: false });
        assert.equal(dropped, null, 'Wikidata P31=movie must be dropped for expectedType=company even with vague Wikipedia description');
    } finally {
        globalThis.fetch = prevFetch;
        clearL1CacheForTesting();
    }
});

// Case 24: Explicit creative queries on real events still rank movie/documentary sources highly
test('Case 24: explicit movie/documentary intent on an event does NOT over-block creative sources', () => {
    const ranked = rankResearchEvidence(
        { query: 'documentary about the 2008 Mumbai attacks', entities: [{ name: '2008 Mumbai attacks', type: 'movie' }] },
        [
            { title: 'Terror in Mumbai (2009 film)', url: 'https://en.wikipedia.org/wiki/Terror_in_Mumbai', domain: 'en.wikipedia.org', description: '2009 documentary film', snippet: 'Terror in Mumbai is a 2009 HBO documentary film about the 2008 Mumbai attacks.', relevance: 0.9 },
            { title: 'Generic city page', url: 'https://example.org/city', domain: 'example.org', description: 'City overview', snippet: 'Mumbai is a city in India.', relevance: 0.5 }
        ],
        2
    );
    assert.equal(ranked[0].title, 'Terror in Mumbai (2009 film)');
});

// Case 25: Universal adaptation demotion across international disasters (zero event-name hardcoding)
test('Case 25: non-Mumbai historical disasters universally demote TV miniseries, IMDb, Netflix, and YouTube', () => {
    const ranked = rankResearchEvidence(
        { query: 'Chernobyl nuclear disaster', entities: [{ name: 'Chernobyl disaster', type: 'event' }] },
        [
            { title: 'Chernobyl (miniseries)', url: 'https://en.wikipedia.org/wiki/Chernobyl_(miniseries)', domain: 'en.wikipedia.org', description: '2019 historical drama television miniseries', snippet: 'Chernobyl is a 2019 historical drama television miniseries created by Craig Mazin.', relevance: 0.9 },
            { title: 'Chernobyl - IMDb', url: 'https://www.imdb.com/title/tt7366338/', domain: 'imdb.com', description: 'TV Mini Series 2019', snippet: 'Dramatization of the 1986 nuclear accident.', relevance: 0.9 },
            { title: 'Chernobyl disaster explained', url: 'https://www.youtube.com/watch?v=abc', domain: 'youtube.com', description: 'YouTube video', snippet: 'Video essay about the Chernobyl nuclear disaster.', relevance: 0.9 },
            { title: 'Chernobyl disaster', url: 'https://en.wikipedia.org/wiki/Chernobyl_disaster', domain: 'en.wikipedia.org', description: '1986 nuclear accident in Soviet Ukraine', snippet: 'The Chernobyl disaster was a nuclear accident that occurred on 26 April 1986.', relevance: 0.9 }
        ],
        4
    );
    assert.equal(ranked[0].title, 'Chernobyl disaster');
    assert.ok(ranked[0].retrievalScore > ranked[1].retrievalScore + 0.4);
});

// Case 26: Multi-turn follow-up pronoun with markdown bold, quoted, and possessive titles
test('Case 26: follow-up pronoun resolves bolded, quoted, and possessive titles instead of the person', () => {
    const boldPlan = deterministicResearchPlan('What was its budget?', [
        { role: 'user', content: 'Tell me about Christopher Nolan' },
        { role: 'assistant', content: "Christopher Nolan's **Oppenheimer** won Best Picture." }
    ]);
    assert.match(boldPlan.query, /Oppenheimer/i);
    assert.doesNotMatch(boldPlan.query, /Christopher Nolan/i);

    const quotedPlan = deterministicResearchPlan('Who produced it?', [
        { role: 'user', content: 'Tell me about Daft Punk' },
        { role: 'assistant', content: 'The album "Random Access Memories" was released in 2013.' }
    ]);
    assert.match(quotedPlan.query, /Random Access Memories/i);
    assert.doesNotMatch(quotedPlan.query, /Daft Punk/i);
});

// Case 27: Explicit brevity detection including shorthand and typos
test('Case 27: detectExplicitBrevityRequest handles shorthand/typos and keeps detailed queries long', () => {
    for (const brief of ['tldr', 'tl dr of Pulwama', 'explain brifly', 'short ans please', 'in 3 lines', 'one liner summary', 'quick summary']) {
        assert.equal(detectExplicitBrevityRequest(brief), true, `Expected brevity=true for "${brief}"`);
    }
    for (const detailed of ['Explain in detail', 'Give me a thorough breakdown', 'Complete timeline of the attack']) {
        assert.equal(detectExplicitBrevityRequest(detailed), false, `Expected brevity=false for "${detailed}"`);
    }
});

// Case 28: HTML scraper strips noise tags and falls back to JSON-LD NewsArticle with datePublished
test('Case 28: extractArticleFromHtml strips nav/script/footer and recovers JSON-LD NewsArticle metadata', () => {
    const html = `<html><head><title>Sample News</title>
        <script type="application/ld+json">${JSON.stringify({
            '@type': 'NewsArticle',
            headline: 'Sample Event Report',
            datePublished: '2026-04-10T10:00:00Z',
            articleBody: 'Investigators released the full timeline of the coordinated response on April 10, 2026, confirming forty-two witnesses testified and safety protocols were updated nationwide. Officials noted key lessons learned across emergency services and municipal transit agencies.'
        })}</script>
        <style>.ads{display:none}</style></head>
        <body><nav>Home | Sports | Politics</nav><script>window.adInit()</script>
        <main><p>Loading...</p></main><footer>Copyright 2026 Example</footer></body></html>`;
    const article = extractArticleFromHtml(html, 'https://news.example.org/report', 'Sample Event');
    assert.ok(article.bodyText.includes('Investigators released the full timeline'));
    assert.doesNotMatch(article.bodyText, /window\.adInit|Copyright 2026|Home \| Sports/);
    assert.ok(String(article.pubDate || '').includes('2026-04-10'));
});

// Case 29: callResearchModel does not burn attempt slots on local quota rejections
test('Case 29: local TPM rejections skip through Groq models and still reach Gemini', async () => {
    clearResearchModelHealth();
    const prevFetch = globalThis.fetch;
    const prevGroq = process.env.GROQ_API_KEY;
    const prevGem = process.env.GEMINI_API_KEY;
    process.env.GROQ_API_KEY = 'test-groq-key';
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    const seen = [];
    globalThis.fetch = async (url, init) => {
        const href = String(url);
        if (href.includes('api.groq.com')) {
            seen.push(`groq:${JSON.parse(init.body).model}`);
            return new Response('local_tpm', { status: 429, headers: { 'x-jarvis-local-rejection': 'true', 'x-jarvis-error-category': 'token_quota_exhausted' } });
        }
        seen.push('gemini');
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ facts: [], gaps: [] }) }] } }] });
    };
    try {
        const out = await callResearchModel({
            system: 'sys',
            prompt: 'prompt',
            json: true,
            maxAttempts: 2,
            budget: { calls: 0, maxCalls: 4, attempts: [] }
        });
        assert.deepEqual(out, { facts: [], gaps: [] });
        assert.ok(seen.includes('gemini'), `Expected Gemini failover after local rejection, saw: ${seen.join(', ')}`);
    } finally {
        globalThis.fetch = prevFetch;
        if (prevGroq === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevGroq;
        if (prevGem === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevGem;
        clearResearchModelHealth();
    }
});

// Case 30: Anchor relevance prevents same-year/different-city event collisions & keeps acronyms
test('Case 30: assessSourceRelevance blocks different-city same-year collisions and preserves acronym matches', () => {
    const colomboOnPulwama = assessSourceRelevance('2019 Pulwama attack', {
        title: '2019 Sri Lanka Easter bombings in Colombo',
        snippet: 'Coordinated suicide bombings struck churches and hotels in Colombo in April 2019.'
    });
    assert.equal(colomboOnPulwama.relevant, false, 'Must reject Colombo bombings on Pulwama query');

    const altPulwama = assessSourceRelevance('2019 Pulwama attack', {
        title: 'Pulwama terror attack 2019: CRPF convoy hit',
        snippet: 'Forty CRPF personnel were killed in the 14 February 2019 suicide attack.'
    });
    assert.equal(altPulwama.relevant, true);

    const acronymHit = assessSourceRelevance('CSMT station 26/11 timeline', {
        title: 'Chhatrapati Shivaji Maharaj Terminus (CSMT) attack timeline',
        snippet: 'Details of the 26/11 shooting at CSMT railway station.'
    });
    assert.equal(acronymHit.relevant, true);
});


test('Edge 31: explicit "Latest" and equivalents automatically trigger web search across all routing layers while respecting webMode=off and idioms', async () => {
    const { isExplicitLatestOrFreshnessRequest, classifyLookupIntent, resolveConverseWebMode, classifyLiveVsNormal } = await import('../app/frontend-routing.js');
    const { minimalDeterministicFallbackRoute, validateRoutingDecision } = await import('../api/_lib/llm-router.js');

    const positiveQueries = [
        'Latest',
        'latest?',
        "What's the latest?",
        'Give me the latest updates',
        'newest',
        'up to date',
        'any updates?',
        "what's new?",
        'just announced',
        'fresh news',
        'latst',
        'lastest'
    ];
    for (const q of positiveQueries) {
        assert.equal(isExplicitLatestOrFreshnessRequest(q), true, `isExplicitLatest failed for: ${q}`);
        assert.equal(classifyLookupIntent(q), 'fresh', `classifyLookupIntent failed for: ${q}`);
        assert.equal(classifyLiveVsNormal(q, { webMode: 'auto' }).route, 'live_required', `classifyLiveVsNormal failed for: ${q}`);
        // Router-down minimal fallback never keyword-classifies: no
        // specialized/live route from wording alone.
        const fb = minimalDeterministicFallbackRoute(q, { webMode: 'auto' });
        assert.equal(fb.strategy, 'direct_chat', `fallback strategy failed for: ${q}`);
        assert.equal(fb.retrievalRequired, false, `fallback retrievalRequired failed for: ${q}`);
        assert.deepEqual(fb.requiredTools, []);
    }

    // Router-vs-keyword conflict: wording says latest, router says
    // clarify/creative direct. The router wins.
    const normalizedClarify = validateRoutingDecision(
        { intent: 'clarify_latest', strategy: 'clarify', retrievalRequired: false, answerScope: 'overview', clarification: 'Latest what?', searchQueries: [] },
        'Latest',
        { webMode: 'auto', activeModel: 'openai/gpt-oss-120b' }
    );
    assert.equal(normalizedClarify.decision.strategy, 'clarify');
    assert.equal(normalizedClarify.decision.retrievalRequired, false);

    const normalizedCreative = validateRoutingDecision(
        { intent: 'latest_query', strategy: 'direct_chat', retrievalRequired: false, answerScope: 'creative', searchQueries: [] },
        "What's the latest?",
        { webMode: 'auto', activeModel: 'openai/gpt-oss-120b' }
    );
    assert.equal(normalizedCreative.decision.strategy, 'direct_chat');
    assert.equal(normalizedCreative.decision.retrievalRequired, false);

    // The semantic explicit-search directive is what forces live.
    const explicit = validateRoutingDecision(
        { intent: 'latest_query', strategy: 'direct_chat', retrievalRequired: false, answerScope: 'overview', userDirective: 'explicit_search', searchQueries: [] },
        'Latest',
        { webMode: 'auto', activeModel: 'openai/gpt-oss-120b' }
    );
    assert.equal(explicit.decision.strategy, 'live_web');
    assert.equal(explicit.decision.retrievalRequired, true);
    assert.ok(explicit.decision.searchQueries.length > 0);

    // Idioms, quoted titles, and explicit webMode='off' / "without the web" MUST stay off web search
    assert.equal(isExplicitLatestOrFreshnessRequest('Explain latest common ancestor in biology'), false);
    assert.equal(isExplicitLatestOrFreshnessRequest('Do not search the web. Give me the latest.'), false);
    assert.equal(isExplicitLatestOrFreshnessRequest('Find the film called "Latest News"'), false);
    assert.equal(resolveConverseWebMode('Latest', 'auto'), 'force');
    assert.equal(resolveConverseWebMode('Latest', 'force'), 'force');
    assert.equal(resolveConverseWebMode('Latest', 'off'), 'off');
    assert.equal(minimalDeterministicFallbackRoute('Latest', { webMode: 'off' }).retrievalRequired, false);
});


test('Edge 32: Offline Photo Reader is removed and mobile image decoder hardening pass', async () => {
    const fs = await import('node:fs');
    assert.equal(fs.existsSync('app/local-vision-engine.js'), false);
    assert.equal(fs.existsSync('app/vision-worker.js'), false);
    const { highlightTokensInText, hybridSearchConversations } = await import('../app/conversation-search.js');
    // Word-boundary highlighting must NOT match "in" inside "find" or "main"
    const highlighted = highlightTokensInText('find main topic in Chennai', ['in']);
    assert.equal(highlighted, 'find main topic <mark class="chat-search-snippet-mark">in</mark> Chennai');

    // Exact cached vector recall finds matching chat even among 25+ chats
    const sessions = Array.from({ length: 25 }, (_, i) => ({
        id: `chat_${i}`,
        title: i === 19 ? 'Quantum entanglement notes' : `Random chat topic ${i}`,
        updatedAt: new Date(Date.now() - i * 60000).toISOString(),
        pinned: false,
        messages: [{ id: `m_${i}`, text: i === 19 ? 'Bell inequality experiment details' : `Unrelated content alpha ${i}` }]
    }));
    const hits = hybridSearchConversations(sessions, 'Bell inequality');
    assert.equal(hits[0]?.session?.id, 'chat_19');

    // Mobile decoder limits stay safe for low-RAM phones
    const { configureDecoderLimits } = await import('../app/image-decoder-core.js');
    const mobileLimits = {};
    const desktopLimits = {};
    configureDecoderLimits({ ResourceLimits: mobileLimits }, { mobile: true });
    configureDecoderLimits({ ResourceLimits: desktopLimits }, { mobile: false });
    assert.equal(mobileLimits.memory, 128n * 1024n * 1024n);
    assert.equal(mobileLimits.width, 20000n);
    assert.equal(desktopLimits.memory, 512n * 1024n * 1024n);
    assert.equal(desktopLimits.width, 40000n);
});


test('Edge 33: personal recall detects phrasings, builds 3-tier grounded bundle, respects privacy toggle, and Settings stay plain-English', async () => {
    const fs = await import('node:fs');
    const { isPersonalRecallQuery, extractRecallTopicQuery, buildRecallBundle } = await import('../app/frontend-routing.js');
    const { hybridSearchConversations } = await import('../app/conversation-search.js');

    for (const q of [
        'Do you remember me saying something like that?',
        'Do you remember what I told you about my Chennai trip?',
        'Did I mention Python before?',
        'What did we talk about earlier?',
        'Earlier I mentioned my laptop battery issue',
        'Can you recall what I said about exams?',
        'Remind me what I told you about my dog',
        'Do you remmeber me saying that?'
    ]) {
        assert.equal(isPersonalRecallQuery(q), true, `Expected recall intent for: ${q}`);
    }
    for (const q of ['Remember the Alamo', 'How do I remember formulas faster?', 'Tips to remember vocabulary']) {
        assert.equal(isPersonalRecallQuery(q), false, `False positive recall intent for: ${q}`);
    }

    assert.equal(extractRecallTopicQuery('Do you remember me saying something about my Chennai trip?'), 'my Chennai trip');
    assert.equal(extractRecallTopicQuery('Do you remember me saying something like that?'), '');

    // Full 3-tier recall with personalization ON
    const bundle = buildRecallBundle({
        query: 'Do you remember me saying something about Chennai trip?',
        currentTurns: [{ role: 'user', text: 'I am planning a Chennai trip next weekend' }],
        savedMemories: [{ text: 'Prefers window seats for Chennai flights', enabled: true, updatedAt: '2026-12-01T00:00:00Z' }],
        pastConversations: [{
            id: 'old_chat_1',
            title: 'South India travel',
            updatedAt: '2026-11-20T00:00:00Z',
            messages: [{ role: 'user', text: 'For the Chennai trip I want good filter coffee spots.' }]
        }],
        activeSessionId: 'current_chat',
        personalizationActive: true,
        searchConversationsFn: hybridSearchConversations
    });
    assert.equal(bundle.matched, true);
    assert.ok(bundle.steps[0].includes('Recalling what you said'));
    assert.ok(bundle.sources.some(s => s.sourceType === 'current_chat'));
    assert.ok(bundle.sources.some(s => s.sourceType === 'saved_memory'));
    assert.ok(bundle.sources.some(s => s.sourceType === 'past_chat'));
    assert.match(bundle.systemBlock, /Briefly summarize what the user actually said/);

    // Privacy: personalization OFF checks current chat only and skips saved memories & past chats
    const privateBundle = buildRecallBundle({
        query: 'Do you remember me saying something about Chennai trip?',
        currentTurns: [],
        savedMemories: [{ text: 'Prefers window seats for Chennai flights', enabled: true }],
        pastConversations: [{ id: 'old_chat_1', title: 'South India travel', messages: [{ role: 'user', text: 'Chennai trip coffee' }] }],
        activeSessionId: 'current_chat',
        personalizationActive: false,
        searchConversationsFn: hybridSearchConversations
    });
    assert.equal(privateBundle.matched, false);
    assert.equal(privateBundle.sources.length, 0);
    assert.match(privateBundle.systemBlock, /do not have a record/);

    // Plain-English Settings verification
    const settingsCtrl = fs.readFileSync('app/settings-controller.js', 'utf8');
    const settingsRuntime = fs.readFileSync('app/features/settings-runtime.js', 'utf8');
    assert.ok(!/semantic boost/i.test(settingsCtrl), 'Settings controller must avoid "semantic boost" jargon');
    assert.ok(settingsRuntime.includes('System Status') && !settingsRuntime.includes('Diagnostics Status'), 'Settings must use "System Status" instead of "Diagnostics Status"');
    assert.ok(settingsRuntime.includes('Recent Safety Checks') && !settingsRuntime.includes('Recent Activity Log'));
});


test('Edge 34: in-prompt selective data cleanup parser handles remove/keep choices and compact responsive modal styles exist', async () => {
    const fs = await import('node:fs');
    const { parseDataCleanupRequest } = await import('../app/frontend-routing.js');

    assert.deepEqual(parseDataCleanupRequest('delete my chat history')?.selection, {
        chats: true, memories: false, preferences: false, searchData: false
    });
    assert.deepEqual(parseDataCleanupRequest('forget my saved memories')?.selection, {
        chats: false, memories: true, preferences: false, searchData: false
    });
    assert.deepEqual(parseDataCleanupRequest('clear my chats and memories, keep my settings')?.selection, {
        chats: true, memories: true, preferences: false, searchData: false
    });
    assert.deepEqual(parseDataCleanupRequest('delete all my saved data except my memories')?.selection, {
        chats: true, memories: false, preferences: true, searchData: true
    });
    assert.deepEqual(parseDataCleanupRequest('clear my search data')?.selection, {
        chats: false, memories: false, preferences: false, searchData: true
    });
    assert.equal(parseDataCleanupRequest('How do I delete my chat history?'), null);
    assert.equal(parseDataCleanupRequest('Forget about that movie, tell me about Mars'), null);

    const css = fs.readFileSync('app/core-ux.css', 'utf8');
    assert.ok(css.includes('custom-confirm-checklist') && css.includes('custom-confirm-check-row'));
    assert.ok(css.includes('body #custom-confirm-modal .custom-confirm-cancel-btn'));
    assert.ok(css.includes('body #help-modal .settings-danger-btn { min-height:34px;'));
    const settingsRuntime = fs.readFileSync('app/features/settings-runtime.js', 'utf8');
    assert.ok(settingsRuntime.includes('settings-remove-data-title">Remove Data</span>'), 'Remove Data must be a calm detail row, not a pill in the Saved Chats row');
});

test('Edge 35: live web search preserves extraction budgets and uses a direct answer with dated items', async () => {
    const fs = await import('node:fs');
    const { composeFluentGroundedResponse, verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const modelSrc = fs.readFileSync('api/_lib/research-model.js', 'utf8');
    const engineSrc = fs.readFileSync('api/_lib/research-engine.js', 'utf8');

    // 1. research-model.js must NOT let an incoming small router targetOutputTokens shrink JSON extraction below requested tokens
    assert.match(
        modelSrc,
        /Math\.max\(floorTarget,\s*requestedTarget\)/,
        'research-model.js must preserve the full extraction token floor instead of letting router hints shrink it'
    );

    // 2. Presentation uses the requested concise source-based format, while extraction retains its budget.
    const capturedPrompts = [];
    const facts = [
        { sourceId: 1, value: 'The project launched in 2024 as an open-source initiative for distributed telemetry.', quote: 'The project launched in 2024 as an open-source initiative for distributed telemetry.' },
        { sourceId: 1, value: 'Version 2.0 added streaming compression and reduced memory usage by 38%.', quote: 'Version 2.0 added streaming compression and reduced memory usage by 38%.' },
        { sourceId: 2, value: 'Over 12,000 organizations adopted the toolkit across cloud and edge deployments in 2025.', quote: 'Over 12,000 organizations adopted the toolkit across cloud and edge deployments in 2025.' },
        { sourceId: 2, value: 'A 2026 security audit resolved three privilege-escalation issues and introduced signed releases.', quote: 'A 2026 security audit resolved three privilege-escalation issues and introduced signed releases.' }
    ];
    await composeFluentGroundedResponse(
        'What is the latest update on the telemetry toolkit?',
        { facts, gaps: [] },
        [],
        {
            answerScope: 'narrow_fact',
            synthesizeText: async ({ system }) => {
                capturedPrompts.push(system);
                return 'The telemetry toolkit launched in 2024 as an open-source project and expanded with Version 2.0, which added streaming compression and reduced memory usage by 38% [1]. By 2025, over 12,000 organizations adopted it across cloud and edge deployments, and a 2026 security audit resolved three privilege-escalation issues while introducing signed releases [2].';
            }
        }
    );
    assert.equal(capturedPrompts.length, 1);
    assert.ok(!/1[–-]2 sentences/i.test(capturedPrompts[0]), 'Non-brevity live search prompt must not cap answers at 1-2 sentences');
    assert.match(capturedPrompts[0], /one-sentence direct answer/i);
    assert.match(capturedPrompts[0], /3 to 5 items, newest first/i);

    // 3. verifyFluentProseAgainstFacts must reject a lazy ~30-word ultra-short rewrite when rich multi-fact evidence exists (unless brevity requested)
    const tiny30WordDraft = 'The toolkit launched in 2024 [1]. Version 2.0 cut memory by 38% [1]. Over 12,000 groups use it [2].';
    assert.equal(
        verifyFluentProseAgainstFacts(tiny30WordDraft, facts, 'Tell me about the telemetry toolkit', { answerScope: 'narrow_fact' }),
        false,
        'Lazy ~18-word narrow_fact prose must be rejected when rich multi-fact evidence is available'
    );
    assert.equal(
        verifyFluentProseAgainstFacts(tiny30WordDraft, facts, 'Brief summary of the telemetry toolkit', { answerScope: 'narrow_fact', wantsBrevity: true }),
        true,
        'Explicit brevity request must still accept concise verified prose'
    );

    // 4. research-engine.js shallowOverview must NOT skip enrichment solely because requirements include non-explanation types
    assert.ok(
        !engineSrc.includes('const isExplanatoryOverview = requirements.length > 0 && requirements.every(r => r.type === \'explanation\');\r\n            const initialDone = generations === 0 && options.answer !== false ? await generate(false) : false;\r\n            const shallowOverview = !focusedLookup && isProductionRetrieval\r\n                && round === 0\r\n                && isExplanatoryOverview'),
        'shallowOverview must also deepen sparse non-explanation live searches (not only explanation-only queries)'
    );
});

test('Edge 36: verifyFluentProseAgainstFacts parses comma-formatted numbers accurately (blocks partial-comma hallucinations and avoids false rejections)', async () => {
    const { verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const facts = [
        { sourceId: 1, value: 'The observatory recorded 12,500 transit events across 2500 sky fields.', quote: 'The observatory recorded 12,500 transit events across 2500 sky fields.' }
    ];
    // Hallucination: "12" and "500" must NOT pass just because "12,500" contains a comma
    assert.equal(
        verifyFluentProseAgainstFacts('The observatory recorded 12 transit events in total [1].', facts, 'How many transit events?'),
        false,
        'Must reject partial token "12" extracted from comma-formatted "12,500"'
    );
    assert.equal(
        verifyFluentProseAgainstFacts('The observatory recorded 500 transit events in total [1].', facts, 'How many transit events?'),
        false,
        'Must reject partial token "500" extracted from comma-formatted "12,500"'
    );
    // Formatting equivalence: "2,500" <-> "2500" and "12500" <-> "12,500" MUST pass
    assert.equal(
        verifyFluentProseAgainstFacts('The observatory recorded 12500 transit events across 2,500 sky fields [1].', facts, 'How many transit events?'),
        true,
        'Must accept comma-equivalent numbers so detailed answers are never falsely discarded'
    );
});

test('Edge 37: verifyFluentProseAgainstFacts handles Indian-grouped numbers (1,25,000) without splitting or accepting partial hallucinations', async () => {
    const { verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const facts = [
        { sourceId: 1, value: 'The state disbursed 1,25,000 grants totaling 12,34,567 units.', quote: 'The state disbursed 1,25,000 grants totaling 12,34,567 units.' }
    ];
    assert.equal(
        verifyFluentProseAgainstFacts('The state disbursed 125000 grants totaling 1,234,567 units [1].', facts, 'How many grants were disbursed?'),
        true,
        'Must accept equivalent Indian and international digit groupings'
    );
    assert.equal(
        verifyFluentProseAgainstFacts('The state disbursed 25 grants in total [1].', facts, 'How many grants were disbursed?'),
        false,
        'Must reject partial token "25" split from "1,25,000"'
    );
    assert.equal(
        verifyFluentProseAgainstFacts('The state disbursed 34 grants in total [1].', facts, 'How many grants were disbursed?'),
        false,
        'Must reject partial token "34" split from "12,34,567"'
    );
});

test('Edge 38: validateResearchAnswer does not drop distinct people whose names share a substring (e.g. Raj vs Rajesh Kumar)', async () => {
    const { validateResearchAnswer, buildResearchRequirements, normalizeEvidence } = await import('../api/_lib/research-evidence.js');
    const sources = [
        {
            ...normalizeEvidence({
                url: 'https://example.org/team',
                title: 'Committee Members',
                fullArticleText: 'The committee members named in the report are Raj and Rajesh Kumar, along with Ann and Ananya Rao.',
                pageFetched: true
            }, 'Name the people on the committee'),
            id: 1
        }
    ];
    const reqs = buildResearchRequirements('Name the people on the committee');
    const rId = reqs[0].id;
    const result = validateResearchAnswer({
        facts: [
            { id: 'f1', requirementId: rId, sourceId: 1, value: 'Raj', quote: 'The committee members named in the report are Raj and Rajesh Kumar, along with Ann and Ananya Rao.' },
            { id: 'f2', requirementId: rId, sourceId: 1, value: 'Rajesh Kumar', quote: 'The committee members named in the report are Raj and Rajesh Kumar, along with Ann and Ananya Rao.' },
            { id: 'f3', requirementId: rId, sourceId: 1, value: 'Ann', quote: 'The committee members named in the report are Raj and Rajesh Kumar, along with Ann and Ananya Rao.' },
            { id: 'f4', requirementId: rId, sourceId: 1, value: 'Ananya Rao', quote: 'The committee members named in the report are Raj and Rajesh Kumar, along with Ann and Ananya Rao.' }
        ],
        gaps: []
    }, reqs, sources);
    const names = result.facts.map(f => f.value);
    assert.ok(names.includes('Raj') && names.includes('Rajesh Kumar'), `Expected both Raj and Rajesh Kumar, got ${JSON.stringify(names)}`);
    assert.ok(names.includes('Ann') && names.includes('Ananya Rao'), `Expected both Ann and Ananya Rao, got ${JSON.stringify(names)}`);
});

test('Edge 39: selectResearchExcerpt trims at a clean sentence or word boundary instead of chopping numbers/words mid-token', async () => {
    const { selectResearchExcerpt } = await import('../api/_lib/research-evidence.js');
    const para1 = 'The initiative began with a broad regional coalition in 2021 to coordinate satellite calibration and public weather data sharing across coastal stations. '.repeat(2).trim();
    const para2 = 'By late 2025 the program expanded its network significantly and committed funding of 14500000 dollars to deploy upgraded ocean buoys across the basin.';
    const para3 = 'Engineers confirmed that real-time telemetry latency dropped from 42 seconds to under 9 seconds following the firmware rollout across all active stations.';
    const article = [para1, para2, para3].join('\n\n');
    const excerpt = selectResearchExcerpt(article, 'satellite funding ocean buoys', 360);
    assert.ok(excerpt.length <= 360, `Expected <= 360 chars, got ${excerpt.length}`);
    assert.ok(!/\b145000\b|\b145\b/.test(excerpt), `Excerpt must not chop number mid-token: ${excerpt}`);
    const lastWord = excerpt.match(/(\S+)$/)?.[1] || '';
    if (lastWord && !/[.!?]$/.test(lastWord)) {
        assert.ok(article.includes(`${lastWord} `) || article.endsWith(lastWord), `Excerpt chopped word "${lastWord}" in half`);
    }
});

test('Edge 40: verifyFluentProseAgainstFacts blocks negation-flip hallucinations on concise verified facts', async () => {
    const { verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const negFacts = [
        { sourceId: 1, value: 'The agency has not confirmed a launch date for the mission.', quote: 'The agency has not confirmed a launch date for the mission.' }
    ];
    // Hallucination: dropped "not" -> opposite meaning!
    assert.equal(
        verifyFluentProseAgainstFacts('The agency confirmed a launch date for the mission [1].', negFacts, 'Did the agency confirm a launch date?'),
        false,
        'Must reject fluent prose that drops the negation from a verified negative fact'
    );
    // Preserved negation -> MUST pass!
    assert.equal(
        verifyFluentProseAgainstFacts('The agency has not confirmed a launch date for the mission yet [1].', negFacts, 'Did the agency confirm a launch date?'),
        true,
        'Must accept fluent prose that preserves the negation'
    );
    // Contraction / synonym negation ("hasn't" / "no") -> MUST pass!
    assert.equal(
        verifyFluentProseAgainstFacts('No launch date has been confirmed by the agency [1].', negFacts, 'Did the agency confirm a launch date?'),
        true,
        'Must accept equivalent negation phrasing ("No ... confirmed")'
    );
});

test('Edge 41: researchUrlDedupKey deduplicates www. and apex URLs while canonicalResearchUrl preserves www. for fetching', async () => {
    const { canonicalResearchUrl, researchUrlDedupKey } = await import('../api/_lib/research-evidence.js');
    assert.equal(
        canonicalResearchUrl('https://www.example.gov/leader?utm_source=test#top'),
        'https://www.example.gov/leader',
        'canonicalResearchUrl must preserve www. so hosts requiring www. continue to match and fetch cleanly'
    );
    const a = researchUrlDedupKey('https://www.thehindu.com/news/national/article71745324.ece?utm_source=google#top');
    const b = researchUrlDedupKey('https://thehindu.com/news/national/article71745324.ece/');
    assert.equal(a, b, `Expected www and apex dedup keys to match: ${a} vs ${b}`);
    assert.equal(
        researchUrlDedupKey('https://m.wikipedia.org/wiki/2008_Mumbai_attacks'),
        'https://m.wikipedia.org/wiki/2008_Mumbai_attacks',
        'Must preserve non-www subdomains like m.wikipedia.org distinctly from unrelated subdomains'
    );
});

test('Edge 42: formatResearchEvidence redistributes unused excerpt budget from short stubs to rich articles', async () => {
    const { formatResearchEvidence, normalizeEvidence } = await import('../api/_lib/research-evidence.js');
    const longParagraphs = Array.from({ length: 40 }, (_, i) =>
        `Paragraph ${i + 1}: Investigators documented coordinated operations, communication logs, witness statements, timelines, forensic findings, and judicial proceedings across multiple distinct sites during phase ${i + 1}.`
    );
    const longArticle = longParagraphs.join('\n\n');
    assert.ok(longArticle.length > 6000, `Expected longArticle > 6000 chars, got ${longArticle.length}`);

    const sources = [
        normalizeEvidence({
            id: 1,
            title: 'Comprehensive Historical Report',
            url: 'https://en.wikipedia.org/wiki/Historical_event_report',
            snippet: 'Detailed overview of the event.',
            fullArticleText: longArticle,
            pageFetched: true
        }, 'Explain the historical event in detail'),
        ...Array.from({ length: 7 }, (_, i) => normalizeEvidence({
            id: i + 2,
            title: `Stub source ${i + 1}`,
            url: `https://example${i + 1}.org/stub`,
            snippet: `Brief ${i + 1} summary mentioning the historical event in one short line.`,
            pageFetched: false
        }, 'Explain the historical event in detail'))
    ];

    const formatted = formatResearchEvidence(sources, 'Explain the historical event in detail');
    const firstBlock = formatted.split('\n\n[2]')[0];
    assert.ok(
        firstBlock.length >= 5000,
        `Expected rich article to receive redistributed budget >= 5000 chars when 7 other sources are short stubs, got ${firstBlock.length}`
    );
    assert.ok(
        formatted.length <= 18500,
        `Expected total formatted evidence to remain bounded within TPM budget, got ${formatted.length}`
    );
});

test('Edge 43: selectReadPageCandidates prioritizes canonical Wikipedia/Britannica main articles over Timeline_of_/study-guide pages', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    assert.equal(typeof engine.selectReadPageCandidates, 'function', 'Expected selectReadPageCandidates to be exported');

    const candidates = [
        { url: 'https://fiveable.me/study-guides/event-overview', title: '2008 Mumbai attacks study guide', relevance: 0.78 },
        { url: 'https://en.wikipedia.org/wiki/Timeline_of_the_2008_Mumbai_attacks', title: 'Timeline of the 2008 Mumbai attacks', relevance: 0.76 },
        { url: 'https://www.rusi.org/explore-our-research/publications/event-brief', title: 'Brief on 2008 Mumbai attacks', relevance: 0.72 },
        { url: 'https://www.congress.gov/crs-report/R40123', title: 'Congressional Report on Mumbai', relevance: 0.70 },
        { url: 'https://example.org/blog/summary', title: 'Blog summary of attacks', relevance: 0.68 },
        { url: 'https://www.britannica.com/event/Mumbai-terrorist-attacks-of-2008', title: 'Mumbai terrorist attacks of 2008 | Britannica', relevance: 0.62 },
        { url: 'https://en.wikipedia.org/wiki/2008_Mumbai_attacks', title: '2008 Mumbai attacks - Wikipedia', relevance: 0.60 }
    ];

    const picked = engine.selectReadPageCandidates(candidates, 'Explain the 2008 Mumbai attacks in detail', 5);
    const urls = picked.map(c => c.url);
    assert.equal(picked.length, 5, `Expected 5 candidates, got ${picked.length}`);
    assert.ok(urls.includes('https://en.wikipedia.org/wiki/2008_Mumbai_attacks'), `Expected canonical Wikipedia main article to be picked, got: ${urls.join(', ')}`);
    assert.ok(urls.includes('https://www.britannica.com/event/Mumbai-terrorist-attacks-of-2008'), `Expected canonical Britannica article to be picked, got: ${urls.join(', ')}`);
    const wikiIdx = urls.indexOf('https://en.wikipedia.org/wiki/2008_Mumbai_attacks');
    const timelineIdx = urls.indexOf('https://en.wikipedia.org/wiki/Timeline_of_the_2008_Mumbai_attacks');
    assert.ok(
        wikiIdx !== -1 && (timelineIdx === -1 || wikiIdx < timelineIdx),
        'Canonical main Wikipedia article must rank ahead of Timeline_of_ sub-article when query does not ask for a timeline'
    );

    // Conversely, if the user EXPLICITLY asks for a timeline, the Timeline_of_ sub-article must remain eligible and preferred!
    const timelinePicked = engine.selectReadPageCandidates(candidates, 'Give me a timeline of the 2008 Mumbai attacks', 5);
    assert.ok(
        timelinePicked.some(c => c.url.includes('Timeline_of_the_2008_Mumbai_attacks')),
        'Must keep Timeline_of_ sub-article when user explicitly asks for a timeline'
    );
});

test('Edge 44: runWebResearch enables productionMode + fluentSynthesis so live web search never bypasses structured Markdown synthesis or deepening', async () => {
    const fs = await import('node:fs');
    const searchSrc = fs.readFileSync(new URL('../api/search.js', import.meta.url), 'utf8');
    const fnStart = searchSrc.indexOf('export async function runWebResearch');
    assert.ok(fnStart !== -1, 'Expected runWebResearch in api/search.js');
    const fnSnippet = searchSrc.slice(fnStart, fnStart + 420);
    assert.ok(
        /productionMode\s*:\s*true/.test(fnSnippet) && /fluentSynthesis\s*:\s*true/.test(fnSnippet),
        `runWebResearch must pass productionMode: true and fluentSynthesis: true so injected search/extract deps do not disable fluent synthesis and shallow-overview deepening. Got:\n${fnSnippet}`
    );

    const engine = await import('../api/_lib/research-engine.js');
    let synthCalled = false;
    const body = 'The 2008 Mumbai attacks were a series of coordinated terrorist attacks in November 2008 carried out by Lashkar-e-Taiba. Ten attackers arrived by sea on 26 November 2008 and targeted the Taj Mahal Palace Hotel, Oberoi Trident, Chhatrapati Shivaji Terminus, and Nariman House. In total, 166 people were killed and more than 300 were wounded during the 60-hour siege. National Security Guard commandos ended the siege on 29 November 2008.';
    const res = await engine.runResearch(
        'Explain the 2008 Mumbai attacks in detail',
        { productionMode: true, finalOnly: true, timeoutMs: 8000 },
        {
            search: async () => [{
                title: '2008 Mumbai attacks - Wikipedia',
                url: 'https://en.wikipedia.org/wiki/2008_Mumbai_attacks',
                snippet: body,
                fullArticleText: body,
                pageFetched: true
            }],
            extract: async () => ({ url: 'https://en.wikipedia.org/wiki/2008_Mumbai_attacks', bodyText: body, extractor: 'html' }),
            generate: async () => ({
                facts: [
                    { id: 'f1', requirementId: 'r1', value: 'The 2008 Mumbai attacks were a series of coordinated terrorist attacks in November 2008 carried out by Lashkar-e-Taiba.', sourceId: 1, quote: 'The 2008 Mumbai attacks were a series of coordinated terrorist attacks in November 2008 carried out by Lashkar-e-Taiba.' },
                    { id: 'f2', requirementId: 'r1', value: 'Ten attackers arrived by sea on 26 November 2008 and targeted the Taj Mahal Palace Hotel, Oberoi Trident, Chhatrapati Shivaji Terminus, and Nariman House.', sourceId: 1, quote: 'Ten attackers arrived by sea on 26 November 2008 and targeted the Taj Mahal Palace Hotel, Oberoi Trident, Chhatrapati Shivaji Terminus, and Nariman House.' },
                    { id: 'f3', requirementId: 'r1', value: 'In total, 166 people were killed and more than 300 were wounded during the 60-hour siege.', sourceId: 1, quote: 'In total, 166 people were killed and more than 300 were wounded during the 60-hour siege.' }
                ],
                gaps: []
            }),
            synthesizeText: async () => {
                synthCalled = true;
                return 'The 2008 Mumbai attacks were coordinated terrorist attacks carried out in November 2008 by Lashkar-e-Taiba [1].\n\n## Key Events\n- Ten attackers arrived by sea on 26 November 2008 and targeted the Taj Mahal Palace Hotel, Oberoi Trident, Chhatrapati Shivaji Terminus, and Nariman House [1].\n\n## Casualties\n- In total, 166 people were killed and more than 300 were wounded during the 60-hour siege [1].';
            }
        }
    );
    assert.equal(synthCalled, true, 'productionMode: true must invoke fluent Markdown synthesis even when search/extract/generate deps are injected');
    assert.ok(res.content.includes('## Key Events'), `Expected structured Markdown heading in result, got:\n${res.content}`);
});

test('Edge 45: buildResearchRequirements does not force "current status latest news" on purely historical events without recency cues', async () => {
    const { buildResearchRequirements } = await import('../api/_lib/research-evidence.js');
    const histReqs = buildResearchRequirements(
        'Explain the 2008 Mumbai attacks in detail',
        [],
        {
            answerScope: 'overview',
            entities: [{ name: '2008 Mumbai attacks', type: 'event' }],
            llmRouted: true
        }
    );
    assert.ok(histReqs.length >= 2, `Expected >= 2 requirements for detailed historical overview, got ${histReqs.length}`);
    const combinedDesc = histReqs.map(r => `${r.description} ${r.searchQuery || ''}`).join(' ');
    assert.ok(
        !/current status latest news updates/i.test(combinedDesc),
        `Historical event without recency cues must not search for "current status latest news updates":\n${combinedDesc}`
    );
    assert.ok(
        /timeline|aftermath|impact|investigation|causes/i.test(combinedDesc),
        `Historical event requirements should ask for timeline/causes/impact/aftermath:\n${combinedDesc}`
    );

    // When user explicitly asks for latest updates on the same historical event, current/latest MUST be preserved!
    const latestReqs = buildResearchRequirements(
        'What are the latest updates on the 2008 Mumbai attacks trial?',
        [],
        {
            answerScope: 'overview',
            entities: [{ name: '2008 Mumbai attacks', type: 'event' }],
            llmRouted: true
        }
    );
    const latestDesc = latestReqs.map(r => `${r.description} ${r.searchQuery || ''}`).join(' ');
    assert.ok(
        /current|latest|recent/i.test(latestDesc),
        `Historical event WITH explicit recency cue must still ask for current/latest updates:\n${latestDesc}`
    );
});

test('Edge 46: generate() instructs extraction of 10-25 distinct facts on detailed non-brevity queries and skips cap when user asks for brevity', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    const body = 'The 2008 Mumbai attacks occurred in November 2008 across Mumbai, India. Ten attackers arrived by sea on 26 November 2008. Multiple major landmarks were targeted across the city. Security forces conducted a 60-hour response operation. Official tallies recorded 166 killed and more than 300 wounded. Investigations later traced communications and logistics networks.';
    const seenSystems = [];
    const mockDeps = {
        search: async () => [{
            title: 'Detailed Event Report',
            url: 'https://en.wikipedia.org/wiki/Detailed_Event_Report',
            snippet: body,
            fullArticleText: body,
            pageFetched: true
        }],
        extract: async () => ({ url: 'https://en.wikipedia.org/wiki/Detailed_Event_Report', bodyText: body, extractor: 'html' }),
        generate: async ({ system }) => {
            seenSystems.push(system);
            return {
                facts: [{ id: 'f1', requirementId: 'r1', value: 'Official tallies recorded 166 killed and more than 300 wounded.', sourceId: 1, quote: 'Official tallies recorded 166 killed and more than 300 wounded.' }],
                gaps: []
            };
        },
        synthesizeText: async () => 'Official tallies recorded 166 killed and more than 300 wounded [1].'
    };

    await engine.runResearch('Explain the 2008 Mumbai attacks in detail', { productionMode: true, finalOnly: true, timeoutMs: 8000 }, mockDeps);
    assert.ok(seenSystems.length >= 1, 'Expected generate() to be called for detailed query');
    assert.ok(
        /\b10\s+(?:to|–|-)\s+25\b/.test(seenSystems[0]),
        `Expected detailed non-brevity extraction prompt to target 10-25 distinct facts, got:\n${seenSystems[0].slice(-400)}`
    );

    seenSystems.length = 0;
    await engine.runResearch('Explain the 2008 Mumbai attacks briefly in one sentence', { productionMode: true, finalOnly: true, timeoutMs: 8000 }, mockDeps);
    assert.ok(seenSystems.length >= 1, 'Expected generate() to be called for brevity query');
    assert.ok(
        !/\b10\s+(?:to|–|-)\s+25\b/.test(seenSystems[0]),
        'Must NOT inject 10-25 fact extraction directive when user explicitly requests brevity'
    );
});

test('Edge 47: verifyFluentProseAgainstFacts rejects scale-unit hallucinations (e.g. million -> billion, lakh -> crore)', async () => {
    const { verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const facts = [{
        id: 'f1',
        requirementId: 'r1',
        sourceId: 1,
        value: 'The startup raised $2.5 million in funding in 2025.',
        quote: 'The startup raised $2.5 million in funding in 2025.'
    }];
    assert.equal(
        verifyFluentProseAgainstFacts('The startup raised $2.5 billion in funding in 2025 [1].', facts, 'How much funding did the startup raise?'),
        false,
        'Must reject fluent prose that inflates million to billion'
    );
    assert.equal(
        verifyFluentProseAgainstFacts('The startup raised $2.5 million in funding in 2025 [1].', facts, 'How much funding did the startup raise?'),
        true,
        'Must accept fluent prose preserving exact $2.5 million scale'
    );
    // Also test Indian scale units (lakh -> crore)
    const indianFacts = [{
        id: 'f2',
        requirementId: 'r1',
        sourceId: 2,
        value: 'The budget allocation was 45 lakh rupees.',
        quote: 'The budget allocation was 45 lakh rupees.'
    }];
    assert.equal(
        verifyFluentProseAgainstFacts('The budget allocation was 45 crore rupees [2].', indianFacts, 'What was the budget allocation?'),
        false,
        'Must reject fluent prose that inflates lakh to crore'
    );
});

test('Edge 48: verifyFluentProseAgainstFacts rejects ungrounded percentage conversions (e.g. "5 million" -> "5%")', async () => {
    const { verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const facts = [{
        id: 'f1',
        requirementId: 'r1',
        sourceId: 1,
        value: 'The product reached 15 million active users across 12 countries in 2025.',
        quote: 'The product reached 15 million active users across 12 countries in 2025.'
    }];
    assert.equal(
        verifyFluentProseAgainstFacts('Usage grew by 15% across 12 countries in 2025 [1].', facts, 'How many users did the product reach?'),
        false,
        'Must reject prose converting bare count 15 into 15%'
    );
    const pctFacts = [{
        id: 'f2',
        requirementId: 'r1',
        sourceId: 1,
        value: 'Inflation cooled to 3.4 percent in 2025.',
        quote: 'Inflation cooled to 3.4 percent in 2025.'
    }];
    assert.equal(
        verifyFluentProseAgainstFacts('Inflation cooled to 3.4% in 2025 [1].', pctFacts, 'What was inflation in 2025?'),
        true,
        'Must accept equivalent "3.4 percent" <-> "3.4%"'
    );
});

test('Edge 49: researchModelProviders routes large (>=10k char) research payloads to Gemini first to avoid Groq 8k TPM exhaustion', async () => {
    const { researchModelProviders, clearResearchModelHealth } = await import('../api/_lib/research-model.js');
    clearResearchModelHealth();
    const keys = { customGroqKey: 'gsk_test_key', customGeminiKey: 'AIza_test_key' };

    const large = researchModelProviders({ ...keys, selectedModel: 'auto', promptChars: 14500, stage: 'initial_answer' });
    assert.equal(large[0]?.name, 'gemini', `Expected Gemini first for 14.5k char payload to avoid Groq 8k TPM exhaustion, got ${large[0]?.name}`);

    const explicitGroq = researchModelProviders({ ...keys, selectedModel: 'openai/gpt-oss-120b', promptChars: 14500, stage: 'initial_answer' });
    assert.equal(explicitGroq[0]?.name, 'groq', 'Must still honor explicit user Groq model selection');

    const small = researchModelProviders({ ...keys, selectedModel: 'auto', promptChars: 800, stage: 'plan' });
    assert.equal(small[0]?.name, 'groq', 'Small prompts keep Groq first by default');
});

test('Edge 50: researchModelProviders routes fluent_answer >=4k chars to Gemini first to prevent Groq request_too_large waste', async () => {
    const { researchModelProviders, clearResearchModelHealth } = await import('../api/_lib/research-model.js');
    clearResearchModelHealth();
    const keys = { customGroqKey: 'gsk_test_key', customGeminiKey: 'AIza_test_key' };

    const fluentLarge = researchModelProviders({ ...keys, selectedModel: 'auto', promptChars: 5500, stage: 'fluent_answer' });
    assert.equal(fluentLarge[0]?.name, 'gemini', `Expected Gemini first for 5.5k char fluent_answer, got ${fluentLarge[0]?.name}`);

    const fluentSmall = researchModelProviders({ ...keys, selectedModel: 'auto', promptChars: 1200, stage: 'fluent_answer' });
    assert.equal(fluentSmall[0]?.name, 'groq', 'Compact fluent_answer stays Groq-first by default');

    const explicitGroq = researchModelProviders({ ...keys, selectedModel: 'openai/gpt-oss-120b', promptChars: 5500, stage: 'fluent_answer' });
    assert.equal(explicitGroq[0]?.name, 'groq', 'Must still honor explicit user Groq model selection on fluent_answer');
});

test('Edge 51: composeFluentGroundedResponse starts directly and honors explicit formats', async () => {
    const { composeFluentGroundedResponse } = await import('../api/_lib/research-engine.js');
    const validation = {
        facts: [
            { id: 'f1', requirementId: 'r1', sourceId: 1, value: 'The mission launched on 12 May 2025 carrying three climate sensors.', quote: 'The mission launched on 12 May 2025 carrying three climate sensors.' },
            { id: 'f2', requirementId: 'r1', sourceId: 2, value: 'Engineers confirmed nominal orbit within 40 minutes of liftoff.', quote: 'Engineers confirmed nominal orbit within 40 minutes of liftoff.' },
            { id: 'f3', requirementId: 'r1', sourceId: 2, value: 'Global data broadcasts are scheduled to begin in August 2025.', quote: 'Global data broadcasts are scheduled to begin in August 2025.' }
        ],
        gaps: []
    };
    const seenSystems = [];
    const synth = async ({ system }) => {
        seenSystems.push(system);
        return 'The mission reached orbit after launching on 12 May 2025. [1, 2]\n\n- Three climate sensors launched on the mission. [1]\n- Engineers confirmed nominal orbit within 40 minutes of liftoff. [2]\n- Global data broadcasts are scheduled to begin in August 2025. [2]';
    };

    await composeFluentGroundedResponse('Explain the 2025 climate mission', validation, [], { synthesizeText: synth });
    assert.ok(seenSystems.length === 1);
    assert.match(seenSystems[0], /one-sentence direct answer/i);
    assert.match(seenSystems[0], /3 to 5 items, newest first/i);
    assert.doesNotMatch(seenSystems[0], /newspaper|# Headline/i);

    seenSystems.length = 0;
    await composeFluentGroundedResponse('Give me the 2025 climate mission facts in bullet points only', validation, [], { synthesizeText: synth });
    assert.ok(seenSystems.length === 1);
    assert.doesNotMatch(seenSystems[0], /avoid bullet walls|narrative paragraphs instead of/i, 'Must honor explicit user request for bullet points');
});

test('Edge 52: formatVerifiedFactsMarkdown starts directly and groups verified facts by source', async () => {
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const facts = Array.from({ length: 8 }, (_, i) => ({
        sourceId: (i % 3) + 1,
        value: `Verified detail number ${i + 1} explains an important aspect of the reported event.`,
        quote: `Verified detail number ${i + 1} explains an important aspect of the reported event.`
    }));
    const rendered = formatVerifiedFactsMarkdown({ facts, gaps: [] }, 'What happened in the 2019 Pulwama attack?');
    assert.ok(rendered.startsWith(facts[0].value));
    assert.doesNotMatch(rendered, /^#/m);
    assert.equal((rendered.match(/^- /gm) || []).length, 0, 'default final answer is flowing prose, not bullet blocks');
    for (const fact of facts) assert.ok(rendered.includes(`${fact.value} [${fact.sourceId}]`));

    const bulleted = formatVerifiedFactsMarkdown({ facts, gaps: [] }, 'List the 2019 Pulwama attack facts in bullet points');
    assert.ok(/^-\s/m.test(bulleted), 'Must still use bullets when user explicitly asks for bullet points');
});

test('Edge 53: researchModelProviders never downgrades full research extraction/synthesis to lite models on router complexity="instant"', async () => {
    const { researchModelProviders, clearResearchModelHealth } = await import('../api/_lib/research-model.js');
    clearResearchModelHealth();
    const keys = { customGroqKey: 'gsk_test_key', customGeminiKey: 'AIza_test_key' };

    const extraction = researchModelProviders({ ...keys, complexity: 'instant', stage: 'initial_answer', promptChars: 14000 });
    assert.equal(extraction[0]?.model, 'gemini-3.8-flash', `Full research extraction must use strong Gemini model even when router tags instant, got ${extraction[0]?.model}`);
    const groqExt = extraction.find(p => p.name === 'groq');
    assert.equal(groqExt?.model, 'openai/gpt-oss-120b', `Full research extraction must use strong Groq model, got ${groqExt?.model}`);

    const fluent = researchModelProviders({ ...keys, complexity: 'instant', stage: 'fluent_answer', promptChars: 5500 });
    assert.equal(fluent[0]?.model, 'gemini-3.8-flash', `Full fluent synthesis must use strong Gemini model, got ${fluent[0]?.model}`);

    // Planning stage still keeps fast lite model for low latency
    const plan = researchModelProviders({ ...keys, complexity: 'instant', stage: 'plan', promptChars: 800 });
    assert.equal(plan.find(p => p.name === 'gemini')?.model, 'gemini-3.5-flash-lite', 'Plan stage stays on fast lite model');
});

test('Edge 54: callResearchModel reserves fallback time on attempt 1 even when only one provider is configured so model 2 is not starved', async () => {
    const { callResearchModel, clearResearchModelHealth } = await import('../api/_lib/research-model.js');
    clearResearchModelHealth();
    const origFetch = globalThis.fetch;
    const callStarts = [];
    let callCount = 0;
    globalThis.fetch = async (url, init = {}) => {
        callCount++;
        const start = Date.now();
        callStarts.push(start);
        if (callCount === 1) {
            // Simulate a hung first Gemini model that never answers until aborted
            return new Promise((_, reject) => {
                init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
            });
        }
        return Response.json({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ facts: [], gaps: [] }) }] }, finishReason: 'STOP' }]
        });
    };
    try {
        const ledger = { calls: 0, maxCalls: 4, attempts: [] };
        const res = await callResearchModel({
            system: 'Extract facts JSON.',
            prompt: '{"question":"test"}',
            json: true,
            budget: ledger,
            stage: 'final_answer',
            maxAttempts: 2,
            timeoutMs: 10000,
            customGeminiKey: 'AIza_only_gemini',
            customGroqKey: ''
        });
        assert.ok(res && typeof res === 'object', 'Expected fallback Gemini model to succeed after first model hung');
        assert.equal(callCount, 2, 'Expected second Gemini model to be invoked');
        const elapsedFirst = callStarts[1] - callStarts[0];
        assert.ok(elapsedFirst <= 6800, `First attempt should yield before starving fallback on a 10s budget, waited ${elapsedFirst}ms`);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('Edge 55: extractVerifiedPassagesFallback rescues sparse (<4 facts) or failed LLM extraction with rich verbatim passages from fetched articles', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    assert.equal(typeof engine.extractVerifiedPassagesFallback, 'function', 'Expected extractVerifiedPassagesFallback to be exported');

    const wikiBody = [
        'Subscribe to our newsletter for daily updates and sign in to comment.',
        'The 2008 Mumbai attacks were a series of coordinated terrorist assaults carried out in November 2008 across Mumbai, India, by ten gunmen from Lashkar-e-Taiba.',
        'The attackers arrived by sea on 26 November 2008 after hijacking an Indian fishing trawler and travelling from Karachi, Pakistan.',
        'They split into pairs and struck multiple prominent landmarks including Chhatrapati Shivaji Terminus, the Taj Mahal Palace Hotel, the Oberoi Trident, Leopold Cafe, and Nariman House.',
        'During the 60-hour siege, 166 people were killed and more than 300 others were wounded, including foreign nationals from several countries.',
        'Indian National Security Guard commandos launched Operation Black Tornado to secure the hotels and ended the final standoff on 29 November 2008.',
        'Nine attackers were killed during the operations, and Ajmal Amir Kasab was the sole gunman captured alive by Mumbai police.',
        'Kasab was convicted by a special Indian court in 2010 and executed in November 2012 after exhausting appeals.'
    ].join(' ');
    const newsBody = [
        'All rights reserved. Privacy policy. Cookie preferences apply to all visitors.',
        'The 2008 Mumbai attacks led India to overhaul coastal security, establish regional National Security Guard hubs, and strengthen counterterrorism intelligence sharing.',
        'International investigators in the United States and India later traced reconnaissance planning and communications linked to the Mumbai attacks plot.'
    ].join(' ');

    const sources = [
        { id: 1, url: 'https://en.wikipedia.org/wiki/2008_Mumbai_attacks', title: '2008 Mumbai attacks', domain: 'en.wikipedia.org', pageFetched: true, fullArticleText: wikiBody },
        { id: 2, url: 'https://www.thehindu.com/news/mumbai-attacks', title: 'Mumbai attacks aftermath', domain: 'thehindu.com', pageFetched: true, fullArticleText: newsBody }
    ];
    const reqs = [{ id: 'r1', type: 'explanation', query: 'Explain the 2008 Mumbai attacks in detail', description: 'Detailed overview' }];
    const extracted = engine.extractVerifiedPassagesFallback('Explain the 2008 Mumbai attacks in detail', sources, reqs);

    assert.ok(extracted.length >= 6, `Expected >= 6 verbatim passages extracted, got ${extracted.length}`);
    assert.ok(extracted.some(f => f.sourceId === 1) && extracted.some(f => f.sourceId === 2), 'Expected diverse passages from both sources');
    assert.ok(!extracted.some(f => /newsletter|cookie|all rights reserved|privacy policy/i.test(f.value)), 'Must skip boilerplate sentences');
    assert.ok(extracted.every(f => f.value === f.quote && (f.sourceId === 1 ? wikiBody : newsBody).includes(f.quote)), 'Every rescued passage must be 100% verbatim from its cited source');

    // End-to-end check inside runResearch when generate() returns null (all models failed!)
    const res = await engine.runResearch(
        'Explain the 2008 Mumbai attacks in detail',
        { productionMode: true, finalOnly: true, timeoutMs: 8000 },
        {
            search: async () => sources.map(s => ({ ...s, snippet: s.fullArticleText })),
            extract: async url => ({ url, bodyText: url.includes('wikipedia') ? wikiBody : newsBody, extractor: 'html' }),
            generate: async () => null,
            synthesizeText: async ({ prompt }) => JSON.parse(prompt).verifiedFacts.map(fact => `${fact.value.replace(/\.$/, '')} [${fact.sourceId}].`).join(' ')
        }
    );
    const words = res.content.split(/\s+/).filter(Boolean).length;
    assert.ok(words >= 120, `Expected supported extractive rescue (>=120 words) when LLM fails, got ${words} words:\n${res.content}`);
    assert.ok(res.content.startsWith(res.facts[0].value.replace(/\.$/, '')));
    assert.doesNotMatch(res.content, /^#/m);
    assert.doesNotMatch(res.content, /Coverage was limited/);
});

test('Edge 56: sparse verified facts start directly and report limited coverage', async () => {
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const twoFacts = [
        { sourceId: 1, value: 'The 2019 Pulwama attack occurred on 14 February 2019 on the Jammu-Srinagar highway.', quote: 'The 2019 Pulwama attack occurred on 14 February 2019 on the Jammu-Srinagar highway.' },
        { sourceId: 1, value: 'Forty CRPF personnel were killed in the suicide bombing.', quote: 'Forty CRPF personnel were killed in the suicide bombing.' }
    ];
    const article = formatVerifiedFactsMarkdown({ facts: twoFacts, gaps: [] }, 'What happened in the 2019 Pulwama attack?');
    assert.ok(article.startsWith(twoFacts[0].value));
    assert.match(article, /Coverage was limited/);
    assert.equal((article.match(/^- /gm) || []).length, 0, 'sparse facts render as flowing prose, not bullet blocks');
    assert.ok(article.includes(twoFacts[1].value));

    const brief = formatVerifiedFactsMarkdown({ facts: twoFacts, gaps: [] }, 'Explain the 2019 Pulwama attack briefly');
    assert.doesNotMatch(brief, /^# /m, 'Must omit headline when user explicitly requests brevity');
});

test('Edge 57: deterministic presentation never invents a headline or facts from the question', async () => {
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const facts = [{
        sourceId: 1,
        value: 'CRISPR uses a guide RNA and Cas9 enzyme to make targeted edits in DNA sequences.',
        quote: 'CRISPR uses a guide RNA and Cas9 enzyme to make targeted edits in DNA sequences.'
    }];
    const h1 = formatVerifiedFactsMarkdown({ facts, gaps: [] }, 'Explaining how CRISPR gene editing works in detail');
    assert.ok(h1.startsWith(facts[0].value));
    assert.doesNotMatch(h1, /^#|Explaining/m);

    const h2 = formatVerifiedFactsMarkdown({ facts, gaps: [] }, 'Describing the 2008 Mumbai attacks in full');
    assert.ok(h2.startsWith(facts[0].value));
    assert.doesNotMatch(h2, /Mumbai|Describing/);
});

test('Edge 58: absent search results never invoke model knowledge, regardless of requested format', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    for (const query of ['Explain the 2008 Mumbai attacks in detail', 'Explain the 2008 Mumbai attacks briefly in one sentence', 'Give the 2008 Mumbai attacks timeline as a table']) {
        const result = await engine.runResearch(query, { productionMode: true, finalOnly: true, timeoutMs: 8000 }, {
            search: async () => [], extract: async () => null,
            generate: async () => assert.fail('Extraction needs source evidence'),
            synthesizeText: async () => assert.fail('No model knowledge fallback is allowed')
        });
        assert.equal(result.provenance, 'no_sources');
        assert.match(result.content, /No qualifying search results/);
    }
});

test('Edge 59: web presentation retains follow-up history without adding model-knowledge background', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    const seen = [];
    const context = [
        { role: 'user', content: 'Explain the 2008 Mumbai attacks in detail' },
        { role: 'assistant', content: 'The 2008 Mumbai attacks were coordinated assaults across Mumbai in November 2008 carried out by Lashkar-e-Taiba.' }
    ];
    const body = 'Following the 2008 Mumbai attacks, India strengthened coastal security coordination across maritime agencies.';
    const res = await engine.runResearch(
        'How did the 2008 Mumbai attacks change coastal security in India?',
        { productionMode: true, finalOnly: true, timeoutMs: 10000, context, precomputedRoute: { freshness: 'historical', standaloneQuery: 'How did the 2008 Mumbai attacks change coastal security in India?' } },
        {
            search: async () => [{
                title: 'Coastal security reform after 2008 Mumbai attacks',
                url: 'https://www.thehindu.com/coastal-security-reform',
                snippet: body,
                fullArticleText: body,
                pageFetched: true
            }],
            extract: async url => ({ url, bodyText: body, extractor: 'html' }),
            generate: async () => ({
                facts: [{
                    id: 'f1',
                    requirementId: 'r1',
                    value: body,
                    sourceId: 1,
                    quote: body
                }],
                gaps: []
            }),
            synthesizeText: async ({ system, prompt }) => {
                seen.push({ system, prompt });
                if (prompt.includes('verifiedFacts')) {
                    return `${body} [1]`;
                }
                return 'India expanded coastal radar chains, created regional National Security Guard hubs, and clarified maritime command jurisdiction between the Navy, Coast Guard, and marine police.';
            }
        }
    );
    assert.ok(seen.some(c => c.prompt.includes('verifiedFacts') && c.prompt.includes('conversationHistory')), 'fluent_answer must receive sanitized conversationHistory for follow-up continuity');
    assert.ok(res.content.includes('[1]'), 'Verified live source fact and citation must remain intact');
    assert.equal(seen.length, 1, 'Only the grounded presentation call is allowed');
    assert.doesNotMatch(res.content, /General Knowledge|coastal radar chains/i);
    assert.doesNotMatch(res.content, /Coverage was limited/);
});

test('Edge 60: selectFollowUpHistoryWindow anchors root topic turn across N follow-ups (12+ turns) without losing Turn 1', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    assert.equal(typeof engine.selectFollowUpHistoryWindow, 'function', 'Expected selectFollowUpHistoryWindow to be exported');

    const turns = [];
    turns.push({ role: 'user', text: 'Explain the 2008 Mumbai attacks in detail' });
    turns.push({ role: 'assistant', text: 'The 2008 Mumbai attacks were coordinated assaults by Lashkar-e-Taiba in November 2008.' });
    for (let i = 2; i <= 12; i++) {
        turns.push({ role: 'user', text: `Follow-up question ${i}: how did aspect ${i} evolve?` });
        turns.push({ role: 'assistant', text: `Detailed follow-up answer ${i} explaining maritime and security aspect ${i}.` });
    }
    const windowed = engine.selectFollowUpHistoryWindow(turns, { maxTurns: 8, maxCharsPerTurn: 600 });
    assert.equal(windowed.length, 8, `Expected bounded window of 8 turns, got ${windowed.length}`);
    assert.ok(windowed[0].text.includes('2008 Mumbai attacks'), `Root topic Turn 1 must remain anchored on Turn 13, got: ${windowed[0].text}`);
    assert.ok(windowed[1].text.includes('Lashkar-e-Taiba'), 'Root topic assistant reply must remain anchored');
    assert.ok(windowed.at(-1).text.includes('answer 12'), 'Most recent assistant reply must remain at tail');
    assert.ok(windowed.at(-2).text.includes('question 12'), 'Most recent user turn must remain at tail');

    // Short conversations must remain intact without duplication
    const shortTurns = turns.slice(0, 4);
    const shortWindow = engine.selectFollowUpHistoryWindow(shortTurns, { maxTurns: 8, maxCharsPerTurn: 600 });
    assert.equal(shortWindow.length, 4, 'Short conversations must not duplicate or truncate turns');
});

test('Edge 61: multi-turn chained follow-ups using mid-sentence demonstratives ("that scheme", "those stations") stay anchored to the root topic', async () => {
    const { deterministicResearchPlan } = await import('../api/_lib/research-engine.js');
    const context = [
        { role: 'user', content: 'Explain the 2008 Mumbai attacks in detail' },
        { role: 'assistant', content: 'The 2008 Mumbai attacks were coordinated assaults across Mumbai in November 2008 carried out by Lashkar-e-Taiba.' },
        { role: 'user', content: 'How did it change coastal security in India?' },
        { role: 'assistant', content: 'India introduced a three-tier maritime security architecture and launched the Coastal Security Scheme.' },
        { role: 'user', content: 'Were radar stations added under that scheme?' },
        { role: 'assistant', content: 'Yes, coastal radar stations were approved in February 2009 to monitor maritime approaches.' }
    ];

    const turn4 = deterministicResearchPlan('How much did those stations cost?', context);
    assert.ok(
        /Mumbai|Coastal Security Scheme/i.test(turn4.query),
        `Expected Turn 4 to inject the resolved root topic ("Mumbai" / "Coastal Security Scheme"), got: ${turn4.query}`
    );
    assert.equal(turn4.ambiguous, false, 'Chained follow-up with rich context must never fall back to ambiguous clarification');

    const turn5 = deterministicResearchPlan('What happened after that verdict?', [
        ...context,
        { role: 'user', content: 'How much did those stations cost?' },
        { role: 'assistant', content: 'Multiple phases funded coastal radar chains and marine police stations.' },
        { role: 'user', content: 'Who was caught alive?' },
        { role: 'assistant', content: 'Ajmal Amir Kasab was captured alive and sentenced to death in 2010.' }
    ]);
    assert.ok(
        /Mumbai|Kasab/i.test(turn5.query),
        `Expected Turn 6 follow-up ("What happened after that verdict?") to inject Mumbai/Kasab context, got: ${turn5.query}`
    );
    assert.equal(turn5.ambiguous, false, 'Turn 6 chained follow-up must never trigger false clarification');

    // Standalone temporal demonstrative with NO prior context must NOT be flagged ambiguous as a follow-up!
    const standalone = deterministicResearchPlan('What happened in this year budget?', []);
    assert.equal(standalone.ambiguous, false, 'Temporal demonstrative "this year" must not be misclassified as an unresolved follow-up');
});

test('Edge 62: sparse (<100 words) non-brevity narrow_fact follow-up triggers extractive rescue so answers never stay at 26 words', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    const body = [
        'Ajmal Amir Kasab was sentenced to death by a special court in May 2010 for his role in the 2008 Mumbai attacks.',
        'The Bombay High Court upheld his death sentence in February 2011 after reviewing the trial evidence and witness testimony.',
        'The Supreme Court of India confirmed the death penalty in August 2012, dismissing his appeal against conviction.',
        'President Pranab Mukherjee rejected Kasab\'s mercy petition in November 2012, clearing the final legal hurdle.',
        'Kasab was executed by hanging on 21 November 2012 at 7:30 a.m. Indian Standard Time at Yerawada Central Jail in Pune.',
        'His execution was carried out in strict secrecy under Operation X before being publicly confirmed by Indian officials.'
    ].join(' ');
    const res = await engine.runResearch(
        'What happened after that verdict?',
        {
            productionMode: true,
            finalOnly: true,
            timeoutMs: 8000,
            precomputedRoute: {
                source: 'llm_router',
                standaloneQuery: 'What happened after the verdict against Ajmal Amir Kasab?',
                answerScope: 'narrow_fact',
                freshness: 'historical'
            }
        },
        {
            search: async () => [{
                title: 'Ajmal Kasab - Wikipedia',
                url: 'https://en.wikipedia.org/wiki/Ajmal_Kasab',
                snippet: body,
                fullArticleText: body,
                pageFetched: true
            }],
            extract: async url => ({ url, bodyText: body, extractor: 'html' }),
            generate: async () => ({
                facts: [{
                    id: 'f1',
                    requirementId: 'r1',
                    value: 'Kasab was executed by hanging on 21 November 2012 at 7:30 a.m. Indian Standard Time at Yerawada Central Jail in Pune.',
                    sourceId: 1,
                    quote: 'Kasab was executed by hanging on 21 November 2012 at 7:30 a.m. Indian Standard Time at Yerawada Central Jail in Pune.'
                }],
                gaps: []
            }),
            synthesizeText: async ({ prompt }) => 'Kasab was executed [1]. ' + JSON.parse(prompt).verifiedFacts.map(fact => `${fact.value.replace(/\.$/, '')} [${fact.sourceId}].`).join(' ')
        }
    );
    const words = res.content.split(/\s+/).filter(Boolean).length;
    assert.ok(words >= 100, `Expected terse narrow_fact follow-up to be enriched to >=100 words from fetched article, got ${words}:\n${res.content}`);
    assert.ok(res.facts.length >= 4, `Expected >=4 verified facts after extractive rescue, got ${res.facts.length}`);

    // Also rescue when generate() returns 0 facts on an explanation query mistakenly tagged narrow_fact
    const zeroFactRes = await engine.runResearch(
        'What happened after that verdict?',
        {
            productionMode: true,
            finalOnly: true,
            timeoutMs: 8000,
            precomputedRoute: {
                source: 'llm_router',
                standaloneQuery: 'What happened after the verdict against Ajmal Amir Kasab?',
                answerScope: 'narrow_fact',
                freshness: 'historical'
            }
        },
        {
            search: async () => [{
                title: 'Ajmal Kasab - Wikipedia',
                url: 'https://en.wikipedia.org/wiki/Ajmal_Kasab',
                snippet: body,
                fullArticleText: body,
                pageFetched: true
            }],
            extract: async url => ({ url, bodyText: body, extractor: 'html' }),
            generate: async () => null,
            synthesizeText: async ({ prompt }) => 'Kasab was executed [1]. ' + JSON.parse(prompt).verifiedFacts.map(fact => `${fact.value.replace(/\.$/, '')} [${fact.sourceId}].`).join(' ')
        }
    );
    const zeroWords = zeroFactRes.content.split(/\s+/).filter(Boolean).length;
    assert.ok(zeroWords >= 90, `Expected 0-fact narrow_fact explanation follow-up to be rescued to >=90 words without disclaimer padding, got ${zeroWords}:\n${zeroFactRes.content}`);
});

test('Edge 63: exhausted extraction cannot trigger model knowledge and quota exhaustion cools down the model', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    const { callResearchModel, researchModelProviders, clearResearchModelHealth } = await import('../api/_lib/research-model.js');

    // Part A: quota_exhausted immediately cools down the exhausted model so the next stage skips it
    clearResearchModelHealth();
    const origFetch = globalThis.fetch;
    let firstModelHit = 0;
    globalThis.fetch = async url => {
        const href = String(url);
        if (href.includes('gemini-3.8-flash')) {
            firstModelHit++;
            return new Response('quota', {
                status: 429,
                headers: { 'x-jarvis-local-rejection': 'true', 'x-jarvis-error-category': 'quota_exhausted' }
            });
        }
        return Response.json({
            choices: [{ message: { content: JSON.stringify({ facts: [], gaps: [] }) }, finish_reason: 'stop' }]
        });
    };
    try {
        const ledger = { calls: 0, maxCalls: 4, attempts: [] };
        await callResearchModel({
            system: 'Extract facts JSON.',
            prompt: 'x'.repeat(12000),
            json: true,
            budget: ledger,
            stage: 'initial_answer',
            maxAttempts: 2,
            timeoutMs: 8000,
            customGeminiKey: 'AIza_quota_test',
            customGroqKey: 'gsk_backup_test'
        });
        assert.equal(firstModelHit, 1);
        const nextProviders = researchModelProviders({
            customGeminiKey: 'AIza_quota_test',
            customGroqKey: 'gsk_backup_test',
            stage: 'final_answer',
            promptChars: 12000
        });
        assert.notEqual(nextProviders.find(p => p.name === 'gemini')?.model, 'gemini-3.8-flash', 'quota_exhausted model must cool down immediately');
    } finally {
        globalThis.fetch = origFetch;
    }

    // Part B: exhaustion must not open an ungrounded model-knowledge generation path.
    let fallbackCalled = false;
    let extractionCalls = 0;
    const origFetchB = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        const body = String(init?.body || '');
        if (body.includes('Live sources did not establish the requested facts')) {
            fallbackCalled = true;
            return Response.json({
                choices: [{ message: { content: '# 2008 Mumbai Attacks: Coordinated Assault and Aftermath\n\nTen gunmen carried out coordinated assaults across Mumbai in November 2008.' }, finish_reason: 'stop' }]
            });
        }
        extractionCalls++;
        return new Response('temporary_failure', { status: 500 });
    };
    try {
        const res = await engine.runResearch(
            'Explain the 2008 Mumbai attacks in detail',
            { productionMode: true, finalOnly: true, maxModelCalls: 2, timeoutMs: 8000, customGroqKey: 'gsk_fb_test', customGeminiKey: '' },
            {
                search: async () => [{
                    title: 'Mumbai note',
                    url: 'https://example.org/mumbai',
                    snippet: '2008 Mumbai attacks coordinated assault summary fragment without ending punctuation for testing extraction ledger exhaustion',
                    fullArticleText: '2008 Mumbai attacks coordinated assault summary fragment without ending punctuation for testing extraction ledger exhaustion',
                    pageFetched: true
                }],
                extract: async () => ({ url: 'https://example.org/mumbai', bodyText: '2008 Mumbai attacks coordinated assault summary fragment without ending punctuation for testing extraction ledger exhaustion', extractor: 'html' })
            }
        );
        assert.ok(extractionCalls >= 1, `Expected extraction to exhaust ledger, got ${extractionCalls}`);
        assert.equal(fallbackCalled, false, 'Extraction exhaustion must never trigger an ungrounded fallback');
        assert.equal(res.answerStatus, 'unavailable');
        assert.doesNotMatch(res.content, /Coordinated Assault and Aftermath/);
    } finally {
        globalThis.fetch = origFetchB;
    }
});

test('Edge 64: extractVerifiedPassagesFallback falls back to complete non-boilerplate snippets when all page reads fail (page_unavailable)', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    const sources = [
        {
            id: 1,
            url: 'https://www.thehindu.com/news/kasab-execution',
            title: 'Kasab execution report',
            snippet: 'Ajmal Amir Kasab was executed by hanging on 21 November 2012 at Yerawada Central Jail in Pune after his mercy petition was rejected.',
            pageFetched: false
        },
        {
            id: 2,
            url: 'https://www.britannica.com/event/Mumbai-terrorist-attacks-of-2008',
            title: 'Mumbai terrorist attacks of 2008',
            snippet: 'The Supreme Court of India confirmed the death penalty for Ajmal Amir Kasab in August 2012 following appeals over the 2008 Mumbai attacks.',
            pageFetched: false
        },
        {
            id: 3,
            url: 'https://example.org/truncated',
            title: 'Kasab report',
            snippet: 'Kasab was sentenced after a long trial in Mumbai involving multiple witnesses...',
            pageFetched: false
        },
        {
            id: 4,
            url: 'https://example.org/title-echo',
            title: 'Ajmal Amir Kasab mercy petition rejected in India',
            snippet: 'Ajmal Amir Kasab mercy petition rejected in India',
            pageFetched: false
        }
    ];
    const reqs = [{ id: 'r1', type: 'explanation', query: 'What happened after the verdict against Ajmal Amir Kasab?' }];
    const rescued = engine.extractVerifiedPassagesFallback('What happened after the verdict against Ajmal Amir Kasab?', sources, reqs);
    assert.ok(rescued.length >= 2, `Expected >=2 clean complete snippet passages when page reads failed, got ${rescued.length}`);
    assert.ok(!rescued.some(f => f.sourceId === 3), 'Must skip truncated ellipsis snippets');
    assert.ok(!rescued.some(f => f.sourceId === 4), 'Must skip bare title-echo snippets');
    assert.ok(rescued.every(f => f.snippetFallback === true), 'Rescued snippets must carry honest snippetFallback provenance');
});

test('Edge 65: eight truncated snippets still answer; no unavailable double excuse', async () => {
    const engine = await import('../api/_lib/research-engine.js');
    // Real search snippets: complete sentence(s) then an ellipsis tail.
    // Rejecting the whole snippet used to yield 8 sources, 0 facts and
    // "could not verify… service temporarily unavailable" with no answer.
    const topics = [
        'announced a new research centre in Bengaluru during 2026 and said hiring would begin this year',
        'reported revenue growth in 2026 as warehouse automation orders increased across Asia',
        'opened a robotics testing facility in Pune and expanded its engineering team there',
        'partnered with local universities on autonomous systems research and student internships',
        'launched a fleet management platform for logistics companies operating large warehouses',
        'raised additional funding in 2026 to expand manufacturing capacity for its robots',
        'appointed a new chief technology officer to lead its autonomy and perception teams',
        'began pilot deployments with retail customers and published early safety results'
    ];
    const sources = topics.map((topic, i) => ({
        id: i + 1,
        url: `https://example${i}.org/acme`,
        title: `Acme Robotics update ${i + 1}`,
        snippet: `Acme Robotics ${topic}. The company also described further plans for autonomous warehouse systems and partnerships...`,
        pageFetched: false
    }));
    const reqs = [{ id: 'r1', type: 'explanation', query: 'Tell me about Acme Robotics' }];
    const rescued = engine.extractVerifiedPassagesFallback('Tell me about Acme Robotics', sources, reqs);
    assert.ok(rescued.length >= 4, `complete sentences before ellipsis must rescue, got ${rescued.length}`);
    assert.ok(rescued.every(f => !/(\.\.\.|…)$/.test(f.value)), 'truncated tail not presented when complete sentences exist');

    const res = await engine.runResearch(
        'Tell me about Acme Robotics',
        { productionMode: true, finalOnly: true, timeoutMs: 8000 },
        { search: async () => sources, extract: async () => null, generate: async () => null, synthesizeText: async ({ prompt }) => JSON.parse(prompt).verifiedFacts.map(fact => `${fact.value.replace(/\.$/, '')} [${fact.sourceId}].`).join(' ') }
    );
    assert.equal(res.sources.length, 8);
    assert.ok(res.facts.length >= 1, 'answer generated from retrieved sources');
    assert.notEqual(res.answerStatus, 'unavailable');
    assert.doesNotMatch(res.content, /temporarily unavailable/);
    assert.doesNotMatch(res.content, /could not verify the background details/);
    assert.match(res.content, /Acme Robotics/);

    // Fragment-only snippets: last resort, ellipsis stays visible.
    const fragment = engine.extractVerifiedPassagesFallback('Tell me about Acme Robotics', [{
        id: 1, url: 'https://example.org/frag', title: 'Acme',
        snippet: 'Acme Robotics announced a new research centre in Bengaluru during 2026 and said hiring would begin...'
    }], reqs);
    assert.equal(fragment.length, 1);
    assert.match(fragment[0].value, /(\.\.\.|…)$/, 'fragment truncation stays visible');
});
