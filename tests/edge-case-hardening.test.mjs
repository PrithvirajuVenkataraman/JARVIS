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
        const fb = minimalDeterministicFallbackRoute(q, { webMode: 'auto' });
        assert.equal(fb.strategy, 'live_web', `fallback strategy failed for: ${q}`);
        assert.equal(fb.retrievalRequired, true, `fallback retrievalRequired failed for: ${q}`);
    }

    // LLM router returning clarify or creative must still force live_web on explicit "Latest"
    const normalizedClarify = validateRoutingDecision(
        { intent: 'clarify_latest', strategy: 'clarify', retrievalRequired: false, answerScope: 'overview', clarification: 'Latest what?', searchQueries: [] },
        'Latest',
        { webMode: 'auto', activeModel: 'openai/gpt-oss-120b' }
    );
    assert.equal(normalizedClarify.decision.strategy, 'live_web');
    assert.equal(normalizedClarify.decision.retrievalRequired, true);
    assert.ok(normalizedClarify.decision.searchQueries.length > 0);

    const normalizedCreative = validateRoutingDecision(
        { intent: 'latest_query', strategy: 'direct_chat', retrievalRequired: false, answerScope: 'creative', searchQueries: [] },
        "What's the latest?",
        { webMode: 'auto', activeModel: 'openai/gpt-oss-120b' }
    );
    assert.ok(['live_web', 'hybrid_live_llm'].includes(normalizedCreative.decision.strategy));
    assert.equal(normalizedCreative.decision.retrievalRequired, true);

    // Idioms, quoted titles, and explicit webMode='off' / "without the web" MUST stay off web search
    assert.equal(isExplicitLatestOrFreshnessRequest('Explain latest common ancestor in biology'), false);
    assert.equal(isExplicitLatestOrFreshnessRequest('Do not search the web. Give me the latest.'), false);
    assert.equal(isExplicitLatestOrFreshnessRequest('Find the film called "Latest News"'), false);
    assert.equal(resolveConverseWebMode('Latest', 'auto'), 'off');
    assert.equal(resolveConverseWebMode('Latest', 'force'), 'force');
    assert.equal(resolveConverseWebMode('Latest', 'off'), 'off');
    assert.equal(minimalDeterministicFallbackRoute('Latest', { webMode: 'off' }).retrievalRequired, false);
});


test('Edge 32: Offline Photo Reader is removed and Smart Chat Search / mobile image decoder hardening pass', async () => {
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
    assert.ok(settingsRuntime.includes('<span>Remove Data</span>'));
});
