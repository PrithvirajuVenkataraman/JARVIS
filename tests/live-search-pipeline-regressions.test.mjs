// Regressions for the live-search pipeline audit fixes (A2-A7, A9, B1, B3).
// All providers are mocked through globalThis.fetch; no network, no entity
// answer fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import handler, {
    LIVE_SEARCH_BUDGET,
    generalStageBudgetMs,
    isLiveSearchEnabled,
    searchResearchSources,
    searchPublicSources,
    runVerifiedWebSearch,
    crawlArticleBody
} from '../api/search.js';
import {
    RESEARCH_PROVIDER_MS,
    researchDepthLimits,
    cachedResearchSearch,
    researchSearchCacheKey,
    extractVerifiedPassagesFallback,
    composeFluentGroundedResponse,
    selectReadPageCandidates,
    runResearch
} from '../api/_lib/research-engine.js';
import { callResearchModel, clearResearchModelHealth } from '../api/_lib/research-model.js';
import { resetTokenBudgetState } from '../api/_lib/token-budget.js';
import { searchSearXNGRacer } from '../api/_lib/free-live/providers.js';
import { searchBlueskyPosts, clearBlueskySessionCache, isBlueskyConfigured } from '../api/_lib/bluesky-client.js';
import { crawlArticleResilient, isDomainTemporarilyBlocked, clearExtractorCaches as clearArticleExtractorCaches } from '../api/_lib/article-extractor.js';
import { extractWithTinyFish, clearTinyFishState } from '../api/_lib/tinyfish-client.js';
import { extractWithJinaReader, clearJinaReaderState } from '../api/_lib/jina-reader.js';
import {
    buildSearchCacheKey,
    getSearchResponseCache,
    setSearchResponseCache,
    clearSearchResponseCache
} from '../api/_lib/search-response-cache.js';
import { clearDdgCooldown } from '../api/_lib/free-live/providers.js';
import { clearExtractorCaches } from '../api/_lib/article-extractor.js';

const ENV_KEYS = [
    'SEARXNG_URL', 'SEARX_URL', 'SEARCH_CIRCUIT_BREAKER', 'SERPER_API_KEY', 'EXA_API_KEY',
    'JINA_API_KEY', 'JINA_READER_DISABLED', 'TINYFISH_API_KEY', 'TINYFISH_DISABLED',
    'CRAWL4AI_URL', 'CRAWL4AI_PUBLIC_EGRESS_VERIFIED', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
    'SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE', 'WEB_SEARCH_ENABLED', 'LIVE_RETRIEVAL_ENABLED'
];

async function withMockedProviders(fetcher, env, run) {
    const originalFetch = globalThis.fetch;
    const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, env || {});
    globalThis.fetch = fetcher;
    clearDdgCooldown();
    clearExtractorCaches();
    try {
        return await run();
    } finally {
        globalThis.fetch = originalFetch;
        clearDdgCooldown();
        clearExtractorCaches();
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

const emptyJson = () => Response.json({});
const emptyRss = () => new Response('<rss><channel></channel></rss>', { status: 200 });

function ddgLiteHtml(items) {
    return items.map(item =>
        `<a class="result-link" href="${item.url}">${item.title}</a>` +
        `<td class="result-snippet">${item.snippet || item.title}</td>`).join('\n');
}

test('A5 budget constants: provider budget and general-stage share fit the deadlines', () => {
    assert.equal(RESEARCH_PROVIDER_MS, 6000);
    assert.equal(LIVE_SEARCH_BUDGET.providerMs, 6000);
    assert.equal(LIVE_SEARCH_BUDGET.generalStageShare, 0.8);
    // The measured production latencies that the old 2275ms stage killed.
    assert.ok(generalStageBudgetMs(6000) >= 3606, 'general stage must outlive a 3.6s Wikipedia response');
    assert.ok(generalStageBudgetMs(6000) >= 2551, 'general stage must outlive a 2.55s Bing News response');
    assert.equal(generalStageBudgetMs(6000), 4800);
    assert.equal(generalStageBudgetMs(6000, true), 5280);
    // Supplementary stages keep the remainder of the per-query budget.
    assert.ok(generalStageBudgetMs(6000) < 6000);
    // Deadline nesting: research total < lifecycle < platform ceiling.
    assert.ok(LIVE_SEARCH_BUDGET.researchTotalMs < LIVE_SEARCH_BUDGET.lifecycleMs);
    assert.ok(LIVE_SEARCH_BUDGET.lifecycleMs < LIVE_SEARCH_BUDGET.platformMs);
    // Even several sequential provider budgets fit inside the research total.
    assert.ok(RESEARCH_PROVIDER_MS * 3 < LIVE_SEARCH_BUDGET.researchTotalMs);
});

test('A2/A6/B3 refined official-docs query re-runs providers; Bing/SearXNG run in general stage', async () => {
    const ddgQueries = [];
    const seen = [];
    const diagnostics = [];
    const item = {
        title: 'Frobnicate widget documentation',
        url: 'https://docs.example.test/frobnicate-widget',
        snippet: 'Frobnicate widget documentation explains configuration and usage.'
    };
    await withMockedProviders(async (url, init) => {
        const href = String(url);
        seen.push(href);
        if (href.includes('lite.duckduckgo.com')) {
            ddgQueries.push(new URLSearchParams(String(init?.body || '')).get('q'));
            return new Response(ddgLiteHtml([item]), { status: 200 });
        }
        if (href.includes('duckduckgo.com')) return new Response('', { status: 404 });
        if (href.includes('bing.com/news/search')) return emptyRss();
        if (href.includes('format=json')) {
            // Public SearXNG serving HTML because JSON is disabled.
            return new Response('<html><head><title>Search</title></head><body>results</body></html>', { status: 200 });
        }
        return emptyJson();
    }, {}, async () => {
        const results = await searchResearchSources('frobnicate widget documentation', {
            timeoutMs: 3000,
            onDiagnostic: entry => diagnostics.push(entry)
        });
        assert.ok(results.some(result => result.url === item.url));
        // Same provider, different (refined) query: both executions happen.
        assert.ok(ddgQueries.includes('frobnicate widget documentation'), `general DDG query missing: ${ddgQueries}`);
        assert.ok(ddgQueries.some(q => q && q.includes('official documentation')), `refined DDG query missing: ${ddgQueries}`);
        // Bing News RSS and public SearXNG are general-stage providers now.
        assert.ok(seen.some(href => href.includes('bing.com/news/search')), 'Bing News must run in the general stage');
        assert.ok(seen.some(href => href.includes('format=json')), 'public SearXNG must run in the general stage');
        // Non-JSON SearXNG is reported distinctly, not as no_results.
        assert.ok(diagnostics.some(entry => entry.provider === 'searxng' && entry.reason === 'format_disabled'),
            `expected format_disabled diagnostic, got ${JSON.stringify(diagnostics)}`);
    });
});

test('A2/B3 identical provider+query runs once; DDG 202 reports bot_blocked', async () => {
    let googleNewsCalls = 0;
    const diagnostics = [];
    await withMockedProviders(async url => {
        const href = String(url);
        if (href.includes('news.google.com/rss/search')) { googleNewsCalls++; return emptyRss(); }
        if (href.includes('duckduckgo.com')) return new Response('', { status: 202 });
        if (href.includes('bing.com/news/search')) return emptyRss();
        if (href.includes('format=json')) return Response.json({ results: [] });
        return emptyJson();
    }, {}, async () => {
        await searchResearchSources('latest frobnicate widget release', {
            timeoutMs: 3000,
            onDiagnostic: entry => diagnostics.push(entry)
        });
        assert.equal(googleNewsCalls, 1, 'supplementary stage must not repeat an identical provider+query');
        assert.ok(diagnostics.some(entry => entry.provider === 'duckduckgo' && entry.reason === 'bot_blocked'),
            `expected bot_blocked diagnostic, got ${JSON.stringify(diagnostics)}`);
    });
});

test('A3 realtime policy: response cache never serves, even when explicitly enabled', () => {
    clearSearchResponseCache();
    const options = { responseCache: true };
    const key = buildSearchCacheKey('frobnicate widget', options);
    setSearchResponseCache(key, { results: [1] }, options, 'frobnicate widget');
    assert.equal(getSearchResponseCache(key, 'frobnicate widget', options), null, 'realtime policy: normal read never hits');
    assert.equal(getSearchResponseCache(key, 'frobnicate widget', { ...options, skipCache: true }), null);
    assert.equal(getSearchResponseCache(key, 'frobnicate widget', { ...options, forceLive: true }), null);
    const located = buildSearchCacheKey('frobnicate widget', { ...options, userLocation: { city: 'Exampletown', country: 'Exampleland' } });
    assert.notEqual(located, key, 'location must be part of the cache key');
    clearSearchResponseCache();
});

test('A3 realtime research: every call re-runs retrieval live', async () => {
    let calls = 0;
    const search = async () => { calls++; return [{ title: 'Frobnicate widget', url: 'https://example.test/widget', snippet: 'Frobnicate widget reference.' }]; };
    const query = `frobnicate widget cache probe ${Date.now()}`;
    await cachedResearchSearch(query, { timeoutMs: 1000 }, search);
    await cachedResearchSearch(query, { timeoutMs: 1000 }, search);
    assert.equal(calls, 2, 'second identical call re-runs live, never cached');
    await cachedResearchSearch(query, { timeoutMs: 1000, forceLive: true }, search);
    assert.equal(calls, 3, 'forceLive re-runs live');
    await cachedResearchSearch(query, { timeoutMs: 1000, skipCache: true }, search);
    assert.equal(calls, 4, 'skipCache re-runs live');
    await cachedResearchSearch(query, { timeoutMs: 1000, userLocation: { city: 'Exampletown', country: 'Exampleland' } }, search);
    assert.equal(calls, 5, 'a different location re-runs live');
});

test('B8 realtime research re-runs for identical and changed context alike', async () => {
    let calls = 0;
    const search = async () => { calls++; return [{ title: `result ${calls}`, url: 'https://example.test/widget', snippet: 'Frobnicate widget reference.' }]; };
    const query = `frobnicate widget context probe ${Date.now()}`;
    const base = {
        timeoutMs: 1000,
        entities: [{ name: 'Alpha Person', type: 'person', roleOrContext: 'actor' }],
        originalQuery: 'who is Alpha Person',
        precomputedRoute: {
            answerScope: 'person_bio',
            entities: [{ name: 'Alpha Person', type: 'person' }],
            verticalHint: 'general',
            slots: { location: 'Alpha City', assetOrTicker: '', league: '', make: '', model: '' }
        }
    };
    await cachedResearchSearch(query, base, search);
    await cachedResearchSearch(query, base, search);
    assert.equal(calls, 2, 'identical context re-runs live, never cached');
    // Equivalent call: different key order, irrelevant route wording, and a
    // non-exhausted grounding budget must not fragment the entry.
    await cachedResearchSearch(query, {
        precomputedRoute: { ...base.precomputedRoute, intent: 'differently worded intent' },
        groundingBudget: { remaining: 2 },
        originalQuery: base.originalQuery,
        entities: base.entities,
        timeoutMs: 1000
    }, search);
    assert.equal(calls, 3, 'equivalent context re-runs live, never cached');

    const variants = [
        ['entities', { ...base, entities: [{ name: 'Beta Person', type: 'person', roleOrContext: 'actor' }] }],
        ['originalQuery', { ...base, originalQuery: 'who is Beta Person' }],
        ['verticalHint', { ...base, precomputedRoute: { ...base.precomputedRoute, verticalHint: 'weather' } }],
        ['slots', { ...base, precomputedRoute: { ...base.precomputedRoute, slots: { ...base.precomputedRoute.slots, location: 'Beta City' } } }],
        ['route entities', { ...base, precomputedRoute: { ...base.precomputedRoute, entities: [{ name: 'Beta Person', type: 'person' }] } }],
        ['route answerScope', { ...base, precomputedRoute: { ...base.precomputedRoute, answerScope: 'narrow_fact' } }],
        ['limit', { ...base, limit: 3 }],
        ['disablePaidSearch', { ...base, disablePaidSearch: true }],
        ['exhausted grounding budget', { ...base, groundingBudget: { remaining: 0 } }],
        ['custom Gemini key', { ...base, customGeminiKey: 'caller-supplied-key-alpha' }]
    ];
    for (const [label, options] of variants) {
        const before = calls;
        await cachedResearchSearch(query, options, search);
        assert.equal(calls, before + 1, `changing ${label} re-runs live`);
    }

    // Queries diverging only past the old 500-char clean() truncation are
    // different retrievals too.
    const longPrefix = `${query} ${'padding '.repeat(80)}`;
    await cachedResearchSearch(`${longPrefix}Alpha`, { timeoutMs: 1000 }, search);
    const beforeLong = calls;
    await cachedResearchSearch(`${longPrefix}Beta`, { timeoutMs: 1000 }, search);
    assert.equal(calls, beforeLong + 1, 'long queries diverging past 500 chars do not collide');

    // The key is a bare digest: no entity, location or credential plaintext.
    const key = researchSearchCacheKey(query, {
        ...base,
        userLocation: { city: 'Secretville', country: 'Secretland' },
        customGeminiKey: 'caller-supplied-key-alpha'
    });
    assert.match(key, /^[0-9a-f]{64}$/);
    for (const secret of ['Alpha Person', 'Secretville', 'caller-supplied-key-alpha']) {
        assert.ok(!key.includes(secret), `cache key must not contain ${secret} in plaintext`);
    }
    assert.notEqual(key, researchSearchCacheKey(query, { ...base, customGeminiKey: 'caller-supplied-key-beta' }));
});

test('A4 deep research limits are real and bounded; streaming forwards the flags', async () => {
    const normal = researchDepthLimits({});
    const deep = researchDepthLimits({ deepResearch: true });
    const forced = researchDepthLimits({ forceReasoning: true });
    assert.equal(normal.deep, false);
    assert.equal(deep.deep, true);
    assert.equal(forced.deep, true, 'forceReasoning counts as deep for retrieval');
    assert.ok(deep.maxQueries > normal.maxQueries);
    assert.ok(deep.pagesPerRead > normal.pagesPerRead);
    assert.ok(deep.maxQueries <= normal.maxQueries + 2, 'deep query growth stays bounded');

    // Behavioural effect: with answer=false, normal mode skips page reads
    // once it has sources; deep mode still reads pages.
    const paragraph = 'The frobnicate widget calibration uses a reference gauge to measure response. '
        + 'Researchers repeat the widget calibration before each observation to reduce uncertainty.';
    const sources = [1, 2, 3].map(i => ({
        title: `Frobnicate widget calibration reference ${i}`,
        url: `https://science${i}.example.test/calibration`,
        snippet: 'Frobnicate widget calibration measures reference gauges and instrument response.',
        sourceType: 'live_web'
    }));
    const run = async options => {
        let extracts = 0;
        await runResearch('frobnicate widget calibration', { answer: false, timeoutMs: 20000, ...options }, {
            plan: async () => ({ query: 'frobnicate widget calibration', queries: ['frobnicate widget calibration'], facets: [], ambiguous: false }),
            search: async () => sources,
            extract: async url => { extracts++; return { bodyText: paragraph, url }; }
        });
        return extracts;
    };
    assert.equal(await run({}), 0, 'normal retrieval-only run does not read pages');
    assert.ok(await run({ deepResearch: true }) > 0, 'deep run reads source pages');

    // The streaming handler forwards both flags to runWebResearch.
    const source = fs.readFileSync(new URL('../api/search.js', import.meta.url), 'utf8');
    const streaming = source.slice(source.indexOf('export async function handleStreamingWebRag'));
    const call = streaming.slice(streaming.indexOf('await runWebResearch'), streaming.indexOf('await runWebResearch') + 1200);
    assert.match(call, /deepResearch: req\.body\?\.deepResearch === true/);
    assert.match(call, /forceReasoning: req\.body\?\.forceReasoning === true/);
});

test('A6 keyed providers join searchPublicSources when configured', async () => {
    let serperCalls = 0;
    await withMockedProviders(async url => {
        const href = String(url);
        if (href.includes('google.serper.dev')) {
            serperCalls++;
            return Response.json({ organic: [{ title: 'Frobnicate widget reference', link: 'https://reference.example.test/widget', snippet: 'Frobnicate widget reference and calibration notes.' }] });
        }
        if (href.includes('duckduckgo.com')) return new Response('', { status: 202 });
        if (href.includes('format=json')) return new Response('<html>no json</html>', { status: 200 });
        if (href.includes('rss') || href.includes('bing.com/news')) return emptyRss();
        return emptyJson();
    }, { SERPER_API_KEY: 'test-key' }, async () => {
        const results = await searchPublicSources('frobnicate widget calibration', {
            limit: 8, timeoutMs: 3000, skipAutoDeepCrawl: true, allowDeepCrawl: false
        });
        assert.equal(serperCalls, 1);
        assert.ok(results.some(result => result.url === 'https://reference.example.test/widget'),
            `keyed result missing from public sources: ${JSON.stringify(results.map(r => r.url))}`);
    });
});

test('B1 Gemini grounding runs in research retrieval when the flag is enabled, bounded', async () => {
    let groundingCalls = 0;
    const budget = { remaining: 1 };
    await withMockedProviders(async url => {
        const href = String(url);
        if (href.includes('generativelanguage.googleapis.com')) {
            groundingCalls++;
            return Response.json({
                candidates: [{
                    content: { parts: [{ text: 'Frobnicate widget calibration reference summary.' }] },
                    groundingMetadata: {
                        webSearchQueries: ['frobnicate widget calibration'],
                        groundingChunks: [{ web: { uri: 'https://grounded.example.test/widget', title: 'Frobnicate widget calibration' } }]
                    }
                }]
            });
        }
        if (href.includes('duckduckgo.com')) return new Response('', { status: 202 });
        if (href.includes('bing.com/news/search')) return emptyRss();
        if (href.includes('format=json')) return Response.json({ results: [] });
        return emptyJson();
    }, { SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE: 'true', GEMINI_API_KEY: 'test-key' }, async () => {
        const results = await searchResearchSources('frobnicate widget calibration', {
            timeoutMs: 3000, retrievalOnly: true, groundingBudget: budget
        });
        assert.equal(groundingCalls, 1, 'grounding must run even for retrievalOnly research');
        assert.ok(results.some(result => result.url === 'https://grounded.example.test/widget'));
        assert.equal(budget.remaining, 0);
        await searchResearchSources('frobnicate widget calibration', {
            timeoutMs: 3000, retrievalOnly: true, groundingBudget: budget
        });
        assert.equal(groundingCalls, 1, 'exhausted grounding budget blocks further attempts');
    });
});

test('A7 Crawl4AI failure falls through to TinyFish extraction', async () => {
    const target = 'https://spa.example.test/widget-calibration';
    const seen = [];
    await withMockedProviders(async url => {
        const href = String(url);
        seen.push(href);
        if (href === target) {
            return new Response('<html><body><div id="root"></div></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
        }
        if (href.includes('crawler.example.test')) {
            return Response.json({ results: [{ markdown: '', text: '' }] });
        }
        if (href === 'https://api.fetch.tinyfish.ai') {
            return Response.json({
                results: [{
                    url: target,
                    title: 'Frobnicate widget calibration',
                    text: 'Frobnicate widget calibration aligns the reference gauge against known standards to remove drift and preserve measurement accuracy during repeated laboratory observations.'
                }]
            });
        }
        return new Response('', { status: 404 });
    }, {
        CRAWL4AI_URL: 'https://crawler.example.test',
        CRAWL4AI_PUBLIC_EGRESS_VERIFIED: 'true',
        TINYFISH_API_KEY: 'test-key',
        JINA_READER_DISABLED: 'true'
    }, async () => {
        const article = await crawlArticleBody(target, {
            query: 'frobnicate widget calibration', timeoutMs: 8000, skipCache: true
        });
        assert.ok(seen.some(href => href.includes('crawler.example.test')), 'Crawl4AI is attempted first');
        assert.ok(article, 'fallback extraction must produce an article');
        assert.equal(article.extractor, 'tinyfish_fetch');
        assert.match(article.bodyText, /reference gauge/);
    });
});

function mockExchange(body) {
    const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/api/search',
        headers: { host: 'localhost', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
        body
    });
    const res = {
        statusCode: 200, body: null, headers: {}, chunks: [], writableEnded: false,
        setHeader(name, value) { this.headers[name] = value; return this; },
        writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}); return this; },
        flushHeaders() { return this; },
        write(chunk) { this.chunks.push(String(chunk)); return true; },
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; this.writableEnded = true; return this; },
        end() { this.writableEnded = true; return this; }
    };
    return { req, res };
}

test('A9 env gating: unset enables, explicit false/0/off disables JSON and SSE cleanly', async () => {
    assert.equal(isLiveSearchEnabled({}), true);
    assert.equal(isLiveSearchEnabled({ WEB_SEARCH_ENABLED: 'true', LIVE_RETRIEVAL_ENABLED: 'true' }), true);
    for (const value of ['false', '0', 'off', 'no', ' FALSE ']) {
        assert.equal(isLiveSearchEnabled({ WEB_SEARCH_ENABLED: value }), false, value);
        assert.equal(isLiveSearchEnabled({ LIVE_RETRIEVAL_ENABLED: value }), false, value);
    }

    let fetchCalls = 0;
    await withMockedProviders(async () => { fetchCalls++; return emptyJson(); },
        { WEB_SEARCH_ENABLED: 'false' }, async () => {
            const { req, res } = mockExchange({ query: 'frobnicate widget calibration', mode: 'rag' });
            await handler(req, res);
            assert.equal(res.body?.success, false);
            assert.equal(res.body?.disabled, true);
            assert.equal(res.body?.error?.code, 'feature_disabled');
            assert.deepEqual(res.body?.results, []);

            const stream = mockExchange({ query: 'frobnicate widget calibration', stream: true });
            await handler(stream.req, stream.res);
            const sse = stream.res.chunks.join('');
            assert.match(sse, /event: done/);
            assert.match(sse, /feature_disabled/);
            assert.equal(fetchCalls, 0, 'disabled search must not contact providers');
        });
});

import {
    MODEL_KNOWLEDGE_FALLBACK_LABEL,
    isStrictSourceOnlyRequest
} from '../api/_lib/research-engine.js';

test('A8 zero qualifying facts degrade to a labelled model-knowledge answer', async () => {
    let synthesizeCalls = 0;
    const result = await runResearch('frobnicate widget calibration', {
        timeoutMs: 20000,
        allowModelKnowledgeFallback: true, // production mode enables this implicitly
        forceLive: true // forces the live attempt; does not forbid labelled fallback
    }, {
        plan: async () => ({ query: 'frobnicate widget calibration', queries: ['frobnicate widget calibration'], facets: [], ambiguous: false }),
        search: async () => [],
        extract: async () => null,
        synthesizeText: async ({ system }) => {
            synthesizeCalls++;
            assert.match(system, /Live web verification/);
            return 'Frobnicate widget calibration generally means aligning the widget against a known reference gauge, recording the offset, and repeating the check until readings stay within tolerance. Exact procedures vary by model. [1]';
        }
    });
    assert.equal(synthesizeCalls, 1);
    assert.ok(result.content.startsWith(MODEL_KNOWLEDGE_FALLBACK_LABEL), result.content);
    assert.match(result.content, /reference gauge/);
    assert.doesNotMatch(result.content, /\[1\]/, 'fabricated citation markers are stripped');
    assert.equal(result.answerStatus, 'partial');
    assert.equal(result.verified, false);
    assert.equal(result.provenance, 'model_knowledge_fallback');
    assert.equal(result.research.modelKnowledgeFallback, true);
    assert.ok(result.research.warnings.includes('model_knowledge_fallback'));
});

test('A8 source-only / strict requests stay fail-closed with no model fallback', async () => {
    assert.equal(isStrictSourceOnlyRequest('answer with verified sources only'), true);
    assert.equal(isStrictSourceOnlyRequest('do not answer without sources'), true);
    assert.equal(isStrictSourceOnlyRequest('frobnicate widget calibration', { strictNoFallback: true }), true);
    assert.equal(isStrictSourceOnlyRequest('frobnicate widget calibration', { forceLive: true }), false);

    for (const [query, options] of [
        ['frobnicate widget calibration, verified sources only', {}],
        ['frobnicate widget calibration', { strictNoFallback: true }]
    ]) {
        let synthesizeCalls = 0;
        const result = await runResearch(query, { timeoutMs: 20000, allowModelKnowledgeFallback: true, ...options }, {
            plan: async () => ({ query, queries: [query], facets: [], ambiguous: false }),
            search: async () => [],
            extract: async () => null,
            synthesizeText: async () => { synthesizeCalls++; return 'This must never be used as a fallback answer for a strict request.'; }
        });
        assert.equal(synthesizeCalls, 0, `strict request must not call the fallback model: ${query}`);
        assert.equal(result.answerStatus, 'unavailable');
        assert.equal(result.verified, false);
        assert.equal(result.provenance, 'no_sources');
        assert.ok(!result.content.startsWith(MODEL_KNOWLEDGE_FALLBACK_LABEL));
        assert.equal(result.research.modelKnowledgeFallback, false);
    }
});

test('runVerifiedWebSearch forwards timeZone and abort signal to public retrieval', async () => {
    const requestedUrls = [];
    await withMockedProviders(async url => {
        requestedUrls.push(String(url));
        if (String(url).includes('news.google.com/rss')) return emptyRss();
        if (String(url).includes('bing.com/news/search')) return emptyRss();
        return emptyJson();
    }, {}, async () => {
        await runVerifiedWebSearch('regional science briefing', {
            retrievalOnly: true,
            skipAutoDeepCrawl: true,
            skipCache: true,
            timeZone: 'Asia/Kolkata'
        });
        assert.ok(requestedUrls.some(href => href.includes('news.google.com/rss') && href.includes('gl=IN')), `Expected India RSS region for Asia/Kolkata, got: ${requestedUrls.filter(u => u.includes('news.google.com')).join(', ')}`);

        const controller = new AbortController();
        controller.abort();
        let callsAfterAbort = 0;
        const origFetch = globalThis.fetch;
        globalThis.fetch = async (...args) => { callsAfterAbort++; return origFetch(...args); };
        const aborted = await runVerifiedWebSearch('aborted briefing query', {
            retrievalOnly: true,
            skipAutoDeepCrawl: true,
            skipCache: true,
            signal: controller.signal
        });
        assert.equal(aborted.results.length, 0);
        assert.equal(callsAfterAbort, 0, 'aborted signal must prevent outbound fetches');
    });
});

test('buildVerifiedSearchSummary never fabricates a "Recent 2026" date for undated or inferred results', () => {
    const src = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.ok(!src.includes("Recent 2026"), 'legacy-runtime.js must not fabricate "Recent 2026" dates');
    assert.match(src, /Publication date unknown/);
});

test('callResearchModel skips remaining Groq models after request_too_large and recovers on Gemini', async () => {
    clearResearchModelHealth();
    const called = [];
    await withMockedProviders(async (url, init) => {
        const href = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        called.push({ href, model: body.model || href.match(/models\/([^:]+)/)?.[1] || '' });
        if (href.includes('api.groq.com')) {
            return new Response(JSON.stringify({ error: { message: 'Request too large for model on tokens per minute (TPM): Limit 8000, Used 1000, Requested 12000' } }), {
                status: 429,
                headers: { 'content-type': 'application/json' }
            });
        }
        if (href.includes('gemini-3.8-flash')) {
            return new Response(JSON.stringify({ error: { message: 'Service unavailable' } }), {
                status: 503,
                headers: { 'content-type': 'application/json', 'x-jarvis-error-category': 'model_failure' }
            });
        }
        if (href.includes('gemini-3.6-flash')) {
            return Response.json({
                candidates: [{ content: { parts: [{ text: JSON.stringify({ facts: [{ id: 'f1', value: 'Recovered fact' }] }) }] }, finishReason: 'STOP' }]
            });
        }
        return emptyJson();
    }, { GROQ_API_KEY: 'gsk-fixture-1', GEMINI_API_KEY: 'gem-fixture-1' }, async () => {
        const ledger = { calls: 0, maxCalls: 6, attempts: [] };
        const result = await callResearchModel({
            system: 'Extract facts as JSON.',
            prompt: 'x'.repeat(12000),
            json: true,
            stage: 'initial_answer',
            budget: ledger,
            maxAttempts: 2,
            timeoutMs: 12000
        });
        assert.deepEqual(result, { facts: [{ id: 'f1', value: 'Recovered fact' }] });
        const groqCalls = called.filter(c => c.href.includes('api.groq.com'));
        assert.ok(groqCalls.length >= 1 && groqCalls.every(c => c.model === 'openai/gpt-oss-120b'), `Expected no fallback to secondary Groq models after request_too_large, got ${groqCalls.map(c => c.model).join(', ')}`);
        assert.ok(called.some(c => c.href.includes('gemini-3.6-flash')), 'Expected recovery on gemini-3.6-flash');
    });
    clearResearchModelHealth();
});

test('extractVerifiedPassagesFallback prefers canonical overview leads and demotes dangling or stale news snippets', () => {
    const historicalSources = [
        {
            id: 1,
            url: 'https://news.example.org/mumbai-column',
            title: 'Remembering the attacks',
            fullArticleText: 'The veteran politician faced severe public backlash as home minister in 2008 when he appeared in three outfits during the Mumbai attacks.'
        },
        {
            id: 2,
            url: 'https://en.wikipedia.org/wiki/2008_Mumbai_attacks',
            title: '2008 Mumbai attacks',
            fullArticleText: 'The 2008 Mumbai attacks were a series of twelve coordinated terrorist attacks carried out by ten members of Lashkar-e-Taiba in November 2008. The siege lasted four days across major landmarks in Mumbai.'
        }
    ];
    const histFacts = extractVerifiedPassagesFallback('Explain the 2008 Mumbai attacks in detail', historicalSources, [], [], 4);
    assert.ok(histFacts.length >= 2);
    assert.match(histFacts[0].value, /twelve coordinated terrorist attacks/i, `Expected canonical Wikipedia lead first, got: ${histFacts[0].value}`);

    const currentYear = new Date().getUTCFullYear();
    const newsSources = [
        {
            id: 3,
            url: 'https://blog.example.org/ai-weekly',
            title: 'AI weekly roundup',
            fullArticleText: `This week we sensed that AI companies too are thinking about it and forming a strategy. In 2022, this was the first proper AI model that marked a major shift in research. OpenAI unveiled a new reasoning benchmark update in ${currentYear} for enterprise developers.`
        }
    ];
    const newsFacts = extractVerifiedPassagesFallback('Latest AI news this week', newsSources, [], [], 3);
    assert.ok(newsFacts.length >= 1);
    assert.match(newsFacts[0].value, new RegExp(String(currentYear)), `Expected current-year news fact first, got: ${newsFacts[0].value}`);
    assert.ok(!/we sensed/i.test(newsFacts[0].value), 'Editorial first-person filler must not lead');
});

test('health-aware Gemini fast-path selects flash-lite for fluent rewrite after heavy Gemini 503/timeout', async () => {
    clearResearchModelHealth();
    const models = [];
    await withMockedProviders(async (url) => {
        const match = String(url).match(/models\/([^:]+)/);
        if (match) models.push(match[1]);
        return Response.json({
            candidates: [{ content: { parts: [{ text: 'Verified update summary. [1]' }] }, finishReason: 'STOP' }]
        });
    }, { GEMINI_API_KEY: 'gem-fastpath-fixture' }, async () => {
        const ledger = {
            calls: 1,
            maxCalls: 4,
            attempts: [{ stage: 'initial_answer', provider: 'gemini', model: 'gemini-3.8-flash', outcome: 'model_failure', durationMs: 900 }]
        };
        const out = await composeFluentGroundedResponse(
            'Latest science update',
            { facts: [{ id: 'f1', sourceId: 1, value: 'Verified update summary with newly published benchmark details.', quote: 'Verified update summary with newly published benchmark details.' }], gaps: [] },
            [{ id: 1, url: 'https://science.example.org/update', title: 'Update', date: new Date().toISOString(), dateOrigin: 'published' }],
            { ledger, timeLeftMs: 18000 }
        );
        assert.match(out || '', /Verified update summary/);
        assert.equal(models[0], 'gemini-3.5-flash-lite', `Expected flash-lite fast-path after heavy Gemini failure, got ${models.join(', ')}`);
    });
    clearResearchModelHealth();
});

test('SearXNG pool prioritizes verified node and passes language=en query parameter', async () => {
    const pool = JSON.parse(fs.readFileSync(new URL('../app/search/searxng-pool.json', import.meta.url), 'utf8'));
    assert.equal(pool.instances[0].url, 'https://searxng.world/search');
    const requested = [];
    const results = await searchSearXNGRacer('example research topic', {
        endpoints: ['https://searxng.world/search'],
        circuitBreaker: false,
        fetchFn: async url => {
            requested.push(String(url));
            return Response.json({
                results: [{ title: 'Example Research', url: 'https://research.example.org/doc', content: 'Detailed summary of example research topic.', engine: 'wikipedia' }]
            });
        }
    });
    assert.equal(results.length, 1);
    assert.ok(requested[0].includes('language=en'), `Expected language=en in ${requested[0]}`);
    assert.ok(requested[0].includes('format=json'));
});

test('Bluesky client no-ops without credentials and returns normalized social_discussion posts when configured', async () => {
    clearBlueskySessionCache();
    let fetchCount = 0;
    await withMockedProviders(async () => {
        fetchCount++;
        return emptyJson();
    }, {}, async () => {
        delete process.env.BSKY_IDENTIFIER;
        delete process.env.BSKY_APP_PASSWORD;
        assert.equal(isBlueskyConfigured(), false);
        const empty = await searchBlueskyPosts('breaking AI news');
        assert.deepEqual(empty, []);
        assert.equal(fetchCount, 0, 'Unconfigured Bluesky client must make zero network calls');
    });

    const calls = [];
    await withMockedProviders(async (url, init) => {
        calls.push({ url: String(url), auth: init?.headers?.Authorization || '' });
        if (String(url).includes('createSession')) {
            return Response.json({ accessJwt: 'jwt-fixture-token' });
        }
        if (String(url).includes('searchPosts')) {
            return Response.json({
                posts: [{
                    uri: 'at://did:plc:abc/app.bsky.feed.post/3ktestpost',
                    author: { handle: 'alice.bsky.social', displayName: 'Alice' },
                    record: { text: 'Breaking benchmark results were just published for the open model release.', createdAt: '2026-12-27T10:00:00Z' }
                }]
            });
        }
        return emptyJson();
    }, { BSKY_IDENTIFIER: 'bot.bsky.social', BSKY_APP_PASSWORD: 'app-password-fixture' }, async () => {
        assert.equal(isBlueskyConfigured(), true);
        const first = await searchBlueskyPosts('open model release', { limit: 4 });
        const second = await searchBlueskyPosts('open model benchmark', { limit: 4 });
        assert.equal(first.length, 1);
        assert.equal(first[0].url, 'https://bsky.app/profile/alice.bsky.social/post/3ktestpost');
        assert.equal(first[0].sourceType, 'social_discussion');
        assert.equal(first[0].trusted, false);
        assert.equal(first[0].dateOrigin, 'published');
        assert.equal(second.length, 1);
        assert.equal(calls.filter(c => c.url.includes('createSession')).length, 1, 'JWT session should be cached across calls');
        assert.equal(calls.filter(c => c.auth === 'Bearer jwt-fixture-token').length, 2);
    });
    clearBlueskySessionCache();
});

test('readPages removes each read logo via readUrl/readingUrls updates as pages finish reading', async () => {
    const readingEvents = [];
    const results = await runResearch('Compare orbital telescope designs', {
        timeoutMs: 12000,
        answer: false,
        deepResearch: true,
        onEvent: (ev, data) => {
            if (ev === 'status' && data?.status === 'reading' && Array.isArray(data.readingUrls)) {
                readingEvents.push({ readUrl: data.readUrl || null, count: data.readingUrls.length });
            }
        }
    }, {
        plan: async () => ({ query: 'Compare orbital telescope designs', queries: ['Compare orbital telescope designs'], facets: [], ambiguous: false }),
        search: async () => [
            { title: 'Alpha telescope', url: 'https://alpha.example.org/telescope', snippet: 'Alpha orbital telescope mirrors and optics overview.' },
            { title: 'Beta telescope', url: 'https://beta.example.org/telescope', snippet: 'Beta orbital telescope thermal shield overview.' }
        ],
        extract: async url => ({ url, title: 'Telescope', bodyText: 'Detailed telescope optics and mirror calibration design covering orbital thermal shielding and focal alignment.' })
    });
    assert.ok(results.sources.length >= 2);
    assert.ok(readingEvents.length >= 2, `Expected incremental reading updates, got ${JSON.stringify(readingEvents)}`);
    assert.equal(readingEvents[0].readUrl, null);
    assert.ok(readingEvents.some(e => e.readUrl && e.count < readingEvents[0].count), `Expected remaining readingUrls count to shrink after readUrl: ${JSON.stringify(readingEvents)}`);
    assert.equal(readingEvents[readingEvents.length - 1].count, 0, 'All read logos should clear once reading finishes');
});

test('selectReadPageCandidates caps duplicate domains so JS shells cannot starve diverse hosts', () => {
    const candidates = [
        { url: 'https://www.msn.com/news/story-1', title: 'MSN 1', relevance: 0.9 },
        { url: 'https://www.msn.com/news/story-2', title: 'MSN 2', relevance: 0.89 },
        { url: 'https://www.msn.com/news/story-3', title: 'MSN 3', relevance: 0.88 },
        { url: 'https://www.bbc.com/news/story-4', title: 'BBC 4', relevance: 0.8 },
        { url: 'https://news.yahoo.com/story-5', title: 'Yahoo 5', relevance: 0.79 }
    ];
    const picked = selectReadPageCandidates(candidates, 'latest world news', 3);
    assert.equal(picked.length, 3);
    const hosts = picked.map(p => new URL(p.url).hostname.replace(/^www\./, ''));
    assert.deepEqual(hosts, ['msn.com', 'bbc.com', 'news.yahoo.com']);
});

test('crawlArticleResilient skips mobile retry on cf-mitigated challenge and cools down 401 and empty shells', async () => {
    clearArticleExtractorCaches();
    let cfCalls = 0;
    const diags = [];
    await withMockedProviders(async (url) => {
        const href = String(url);
        if (href.includes('cf-host.example.org')) {
            cfCalls++;
            return new Response('<html><title>Just a moment...</title></html>', { status: 403, headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' } });
        }
        if (href.includes('auth-host.example.org')) {
            return new Response('<html><head><title>Unauthorized</title></head></html>', { status: 401, headers: { 'content-type': 'text/html' } });
        }
        if (href.includes('shell-host.example.org')) {
            return new Response(`<html><head><title>App</title></head><body><div id="root">${' '.repeat(1200)}</div></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return emptyJson();
    }, {}, async () => {
        await crawlArticleResilient('https://cf-host.example.org/article', 'test query', { onDiagnostic: d => diags.push(d) });
        assert.equal(cfCalls, 1, 'cf-mitigated challenge must skip wasted mobile retry');
        assert.equal(isDomainTemporarilyBlocked('cf-host.example.org'), true);
        assert.ok(diags.some(d => d.reason === 'cf_challenge'));

        await crawlArticleResilient('https://auth-host.example.org/article', 'test query', { onDiagnostic: d => diags.push(d) });
        assert.equal(isDomainTemporarilyBlocked('auth-host.example.org'), true, '401 DataDome/bot wall must enter cooldown');
        assert.ok(diags.some(d => d.reason === 'http_401'));

        await crawlArticleResilient('https://shell-host.example.org/article', 'test query', { onDiagnostic: d => diags.push(d) });
        assert.equal(isDomainTemporarilyBlocked('shell-host.example.org'), true, 'Empty JS shell must enter short cooldown');
        assert.ok(diags.some(d => d.reason === 'empty_extracted_text'));
    });
    clearArticleExtractorCaches();
});

test('TinyFish and Jina readers emit specific failure diagnostics and Jina rounds X-Timeout up', async () => {
    clearTinyFishState();
    clearJinaReaderState();
    const tfDiags = [];
    const jinaDiags = [];
    let jinaTimeoutHeader = '';
    const tfOut = await extractWithTinyFish({
        url: 'https://news.example.org/story',
        apiKey: 'tf-test-key',
        timeoutMs: 2500,
        fetchFn: async () => new Response(JSON.stringify({ results: [{ title: 'Just a moment...', text: 'Checking your browser...'.repeat(20) }] }), { status: 200, headers: { 'content-type': 'application/json' } }),
        onDiagnostic: d => tfDiags.push(d.reason)
    });
    assert.equal(tfOut, null);
    assert.deepEqual(tfDiags, ['blocked_challenge']);

    const jinaOut = await extractWithJinaReader({
        url: 'https://news.example.org/story',
        timeoutMs: 1700,
        fetchFn: async (_url, init) => {
            jinaTimeoutHeader = init?.headers?.['X-Timeout'] || '';
            return new Response('Too Many Requests', { status: 429 });
        },
        onDiagnostic: d => jinaDiags.push(d.reason)
    });
    assert.equal(jinaOut, null);
    assert.equal(jinaTimeoutHeader, '2', 'X-Timeout should ceil 1700ms to 2s instead of flooring to 1s');
    assert.deepEqual(jinaDiags, ['rate_limited']);
    clearTinyFishState();
    clearJinaReaderState();
});

test('fast quota_exhausted and Groq request_too_large do not starve healthy gemini-3.5-flash fallback', async () => {
    clearResearchModelHealth();
    resetTokenBudgetState();
    const original = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        const model = u.includes('googleapis.com')
            ? (/\/models\/([^:]+):/.exec(u)?.[1] || 'gemini')
            : JSON.parse(init.body).model;
        seen.push(model);
        if (model === 'gemini-3.8-flash' || model === 'gemini-3.6-flash') {
            return new Response(JSON.stringify({ error: { code: 'quota_exhausted', status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for metric: generate_content_free_tier_requests' } }), {
                status: 429,
                headers: { 'content-type': 'application/json' }
            });
        }
        if (model === 'openai/gpt-oss-120b' || model === 'qwen/qwen3.8-27b') {
            return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'tokens', message: 'Request too large for model on tokens per minute (TPM): Limit 8000, Requested 10500.' } }), {
                status: 413,
                headers: { 'content-type': 'application/json' }
            });
        }
        return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ facts: [], gaps: [] }) }] } }]
        });
    };
    const budget = { calls: 0, maxCalls: 4 };
    try {
        const result = await callResearchModel({
            system: 'Extract facts JSON.',
            prompt: 'Status update',
            json: true,
            stage: 'initial_answer',
            reserveAttempts: 2,
            maxAttempts: 2,
            budget,
            customGeminiKey: 'gem-quota-key',
            customGroqKey: 'groq-tpm-key'
        });
        assert.deepEqual(result, { facts: [], gaps: [] });
        assert.ok(seen.includes('gemini-3.8-flash'));
        assert.ok(seen.includes('gemini-3.6-flash'));
        assert.ok(seen.includes('gemini-3.5-flash'), `Expected gemini-3.5-flash fallback before Lite/2.5, got ${seen.join(', ')}`);
        assert.equal(budget.calls, 1, 'Only the succeeding call should consume MAX_MODEL_CALLS');
    } finally {
        globalThis.fetch = original;
        clearResearchModelHealth();
        resetTokenBudgetState();
    }
});

test('research model cooldowns persist to and hydrate from Upstash KV across cold starts', async () => {
    clearResearchModelHealth();
    resetTokenBudgetState();
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://kv.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'kv-test-token';
    const kvStore = new Map();
    const original = globalThis.fetch;
    const calledModels = [];
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.startsWith('https://kv.example.test/set/')) {
            const parts = u.slice('https://kv.example.test/set/'.length).split('/');
            kvStore.set(decodeURIComponent(parts[0]), parts[1]);
            return Response.json({ result: 'OK' });
        }
        if (u.startsWith('https://kv.example.test/mget/')) {
            const keys = u.slice('https://kv.example.test/mget/'.length).split('/').map(decodeURIComponent);
            return Response.json({ result: keys.map(k => kvStore.get(k) ?? null) });
        }
        const model = u.includes('googleapis.com')
            ? (/\/models\/([^:]+):/.exec(u)?.[1] || 'gemini')
            : JSON.parse(init.body).model;
        calledModels.push(model);
        if (model === 'gemini-3.8-flash') {
            return new Response(JSON.stringify({ error: { code: 'quota_exhausted', status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for metric: generate_content_free_tier_requests' } }), {
                status: 429,
                headers: { 'content-type': 'application/json' }
            });
        }
        return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ facts: [], gaps: [] }) }] } }]
        });
    };
    try {
        await callResearchModel({
            system: 'Extract facts JSON.',
            prompt: 'Status update',
            json: true,
            stage: 'initial_answer',
            selectedModel: 'gemini-3.8-flash',
            budget: { calls: 0, maxCalls: 4 },
            customGeminiKey: 'gem-kv-key'
        });
        await new Promise(r => setTimeout(r, 20));
        assert.ok(kvStore.size >= 1, 'Expected quota_exhausted cooldown persisted to KV');

        // Simulate fresh serverless cold start: wipe in-memory map only
        clearResearchModelHealth();
        calledModels.length = 0;
        await callResearchModel({
            system: 'Extract facts JSON.',
            prompt: 'Status update',
            json: true,
            stage: 'initial_answer',
            selectedModel: 'gemini-3.8-flash',
            budget: { calls: 0, maxCalls: 4 },
            customGeminiKey: 'gem-kv-key'
        });
        assert.ok(!calledModels.includes('gemini-3.8-flash'), `Cold start should skip hydrated cooled-down model, called: ${calledModels.join(', ')}`);
        assert.ok(calledModels.includes('gemini-3.6-flash') || calledModels.includes('gemini-3.5-flash-lite'));
    } finally {
        globalThis.fetch = original;
        if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
        else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
        if (savedToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
        else process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
        clearResearchModelHealth();
        resetTokenBudgetState();
    }
});

test('Groq request_too_large skips remaining Groq models immediately without wasting calls on qwen/gpt-oss-20b', async () => {
    clearResearchModelHealth();
    resetTokenBudgetState();
    const original = globalThis.fetch;
    const calledModels = [];
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        const model = u.includes('googleapis.com')
            ? (/\/models\/([^:]+):/.exec(u)?.[1] || 'gemini')
            : JSON.parse(init.body).model;
        calledModels.push(model);
        if (u.includes('groq.com')) {
            return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'tokens', message: 'Request too large for model on tokens per minute (TPM): Limit 8000, Requested 10500.' } }), {
                status: 413,
                headers: { 'content-type': 'application/json' }
            });
        }
        return Response.json({
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ facts: [], gaps: [] }) }] } }]
        });
    };
    try {
        const result = await callResearchModel({
            system: 'Extract facts JSON.',
            prompt: 'Status update',
            json: true,
            stage: 'initial_answer',
            budget: { calls: 0, maxCalls: 4 },
            customGroqKey: 'groq-skip-key',
            customGeminiKey: 'gem-fallback-key'
        });
        assert.deepEqual(result, { facts: [], gaps: [] });
        assert.ok(!calledModels.includes('qwen/qwen3.8-27b'), `Must skip qwen after Groq request_too_large, got: ${calledModels.join(', ')}`);
        assert.ok(!calledModels.includes('openai/gpt-oss-20b'), `Must skip gpt-oss-20b after Groq request_too_large, got: ${calledModels.join(', ')}`);
        assert.ok(calledModels.includes('gemini-3.8-flash'));
    } finally {
        globalThis.fetch = original;
        clearResearchModelHealth();
        resetTokenBudgetState();
    }
});

test('auto web escalation triggers on explicit LLM insufficiency without em dashes and bypasses late-status drop', () => {
    const chatSource = fs.readFileSync(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    const uiSource = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.match(chatSource, /stage:\s*'auto_escalation'/);
    assert.match(chatSource, /autoEscalation:\s*true/);
    assert.match(chatSource, /label:\s*"I don't have that info, checking the web for you…"/);
    assert.doesNotMatch(chatSource, /I don't have that info[^"\n]*—/);
    assert.match(chatSource, /my\\s\+knowledge\\s\+cutoff/);
    assert.match(chatSource, /options\?\.llmRoute\?\.userDirective !== 'opt_out'/);
    assert.match(uiSource, /isAutoEscalation\s*=\s*event\.data\?\.autoEscalation === true/);
    assert.match(uiSource, /overrideLabel:\s*statusOverrideLabel/);
});

test('extractive fallback rejects zero-overlap meme quotes and prefers fresher dated articles on recent news queries', () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const older = new Date(Date.now() - 22 * 86_400_000).toISOString();
    const picked = extractVerifiedPassagesFallback('Latest AI news today', [
        {
            id: 1,
            url: 'https://blog.example.org/meme',
            publishedAt: yesterday,
            fullArticleText: '"I saw a meme on Instagram that said tarot is cheaper than therapy and I think that pretty much sums it up," a commentator told reporters during the cultural discussion.'
        },
        {
            id: 2,
            url: 'https://news.example.org/old-ai',
            publishedAt: older,
            fullArticleText: 'Major AI laboratories announced updated benchmark scores for enterprise reasoning deployments across regional cloud data centers earlier this month.'
        },
        {
            id: 3,
            url: 'https://news.example.org/fresh-ai',
            publishedAt: yesterday,
            fullArticleText: 'Leading AI companies released new open-weight reasoning models today with faster inference speeds and expanded multimodal safety evaluations.'
        }
    ]);
    assert.ok(picked.length >= 1);
    assert.ok(!/tarot is cheaper than therapy/i.test(picked[0].value), 'Zero-overlap meme quote must never lead recent news');
    assert.match(picked[0].value, /open-weight reasoning models today/i, 'Fresh article must outrank 22-day-old article');
});

test('news roundup pipeline raises RSS limits, evidence cap to 18, and synthesis prompt to 10-15 dated items', () => {
    const searchSrc = fs.readFileSync(new URL('../api/search.js', import.meta.url), 'utf8');
    const engineSrc = fs.readFileSync(new URL('../api/_lib/research-engine.js', import.meta.url), 'utf8');
    const answerSrc = fs.readFileSync(new URL('../api/_lib/live-search-answer.js', import.meta.url), 'utf8');
    assert.match(searchSrc, /rssGoogleLimit = isNewsRoundupQuery \? Math\.max\(limit, 16\)/);
    assert.match(searchSrc, /rssOtherLimit = isNewsRoundupQuery \? Math\.max\(limit, 10\)/);
    assert.match(searchSrc, /rssBingLimit = isNewsRoundupQuery \? Math\.max\(limit, 10\)/);
    assert.match(engineSrc, /const maxEvidenceSources = isNewsRoundup \? Math\.min\(18, RESEARCH_LIMITS\.MAX_ANSWER_SOURCES\)/);
    assert.match(engineSrc, /const rescueMaxPassages = localScope \? 4 : isNewsRoundupRescue \? 16 : 12;/);
    assert.match(answerSrc, /10 to 15 distinct dated items/);
    assert.match(answerSrc, /3 to 5 items, newest first/);

    // Simulate 14 distinct dated news stories; fallback must return 12+ distinct items.
    const todayIso = new Date().toISOString();
    const stories = [
        'India unveiled a revised coastal shipping tariff framework aimed at lowering freight costs across major ports today.',
        'Parliament cleared amendments to the national digital broadcasting oversight bill following debate in New Delhi.',
        'Indian space engineers completed thermal testing on an upcoming weather satellite scheduled for launch next quarter.',
        'Railways introduced semi-high-speed sleeper coaches along the Western corridor connecting Mumbai and Ahmedabad.',
        'Monsoon forecasting offices released updated district rainfall models covering southern agrarian regions this week.',
        'Domestic automakers reported stronger electric scooter registrations across tier-two urban centers during December.',
        'The central bank published liquidity guidance for small cooperative lenders expanding rural credit access.',
        'Cricket selectors named a fresh bowling rotation ahead of next month white-ball series in Visakhapatnam.',
        'Health officials launched an expanded cervical cancer screening initiative across municipal clinics in Tamil Nadu.',
        'Renewable energy developers commissioned a utility-scale solar storage plant in Rajasthan desert grid zones.',
        'Aviation regulators approved winter schedule additions at Bengaluru and Hyderabad international terminals.',
        'Supreme Court adjourned hearings on interstate river water allocations pending updated hydrology affidavits.',
        'Semiconductor packaging partners broke ground on a cleanroom testing facility near Noida electronics hub.',
        'Education boards released revised practical examination timetables for secondary students nationwide today.'
    ];
    const sources = stories.map((story, i) => ({
        id: i + 1,
        url: `https://news${i + 1}.example.org/story-${i + 1}`,
        publishedAt: todayIso,
        fullArticleText: `${story} Officials confirmed follow-up briefings will continue through the week.`
    }));
    const picked = extractVerifiedPassagesFallback('Latest India news today', sources, [], [], 16);
    assert.ok(picked.length >= 12, `Expected at least 12 distinct news items, got ${picked.length}`);
    assert.ok(new Set(picked.map(p => p.sourceId)).size >= 12, 'Must span at least 12 distinct sources');
});

test('systemic answer hygiene: strips invisible joiners, blocks aggregator meta-spam, and prevents contradictory source-date suffixes', async () => {
    const { normalizeReplyText } = await import('../app/reply-style.js');
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');

    assert.equal(normalizeReplyText('in \u2060the model \u200bon\uFEFF line'), 'in the model on line');

    const meta = extractVerifiedPassagesFallback('Latest cricket news today', [
        {
            id: 1,
            url: 'https://sports.example.org/hub',
            publishedAt: new Date().toISOString(),
            fullArticleText: 'The latest cricket news - 40 stories updated automatically from trusted sources worldwide every single minute. India sealed a 17-run victory over Sri Lanka in the third T20I match in Pune yesterday.'
        }
    ]);
    assert.ok(meta.length >= 1);
    assert.ok(meta.every(p => !/updated automatically from trusted sources/i.test(p.value)), 'Aggregator meta-spam must be filtered out');
    assert.match(meta[0].value, /17-run victory over Sri Lanka/i);

    const formatted = formatVerifiedFactsMarkdown(
        {
            facts: [
                { sourceId: 1, value: 'On 8 December 2026, a special NIA court declared eight suspects proclaimed offenders.' },
                { sourceId: 1, value: 'Twelve coordinated attacks lasted four days across Mumbai landmarks.' }
            ],
            gaps: []
        },
        'Explain the 2008 Mumbai attacks in detail',
        [{ id: 1, url: 'https://en.wikipedia.org/wiki/2008_Mumbai_attacks', publishedAt: '2008-11-26T00:00:00Z' }]
    );
    assert.doesNotMatch(formatted, /8 December 2026[^\n]*\(Nov 26, 2008\)/i, 'Must not stamp conflicting 2008 date onto a 2026 court update');

    const jsWall = extractVerifiedPassagesFallback('Who is Sundar Pichai', [
        {
            id: 2,
            url: 'https://x.com/sundarpichai',
            fullArticleText: "We’ve detected that JavaScript is disabled in this browser. You can see a list of supported browsers in our Help Center. Sundar Pichai is the chief executive officer of Alphabet Inc. and its subsidiary Google."
        }
    ]);
    assert.ok(jsWall.length >= 1);
    assert.ok(jsWall.every(p => !/javascript is disabled|supported browsers/i.test(p.value)), 'X/Twitter noscript wall must be stripped from facts');
    assert.match(jsWall[0].value, /chief executive officer of Alphabet/i);
});

test('crawlArticleResilient extracts X/Twitter status URLs via fxtwitter and falls back to official oEmbed', async () => {
    const fx = await crawlArticleResilient('https://x.com/jack/status/20', 'twitter first post', {
        fetchFn: async url => {
            assert.match(String(url), /api\.fxtwitter\.com\/jack\/status\/20/);
            return Response.json({
                tweet: {
                    text: 'just setting up my twttr',
                    created_at: 'Tue Mar 21 20:50:14 +0000 2006',
                    author: { name: 'jack', screen_name: 'jack' }
                }
            });
        }
    });
    assert.ok(fx);
    assert.equal(fx.extractor, 'x_fxtwitter');
    assert.match(fx.bodyText, /just setting up my twttr/);
    assert.equal(fx.publishedAt, '2006-03-21T20:50:14.000Z');

    const oe = await crawlArticleResilient('https://twitter.com/jack/status/20', 'twitter first post', {
        fetchFn: async url => {
            if (String(url).includes('fxtwitter')) return new Response('', { status: 503 });
            assert.match(String(url), /publish\.twitter\.com\/oembed/);
            return Response.json({
                author_name: 'jack',
                html: '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">just setting up my twttr</p>&mdash; jack</blockquote>'
            });
        }
    });
    assert.ok(oe);
    assert.equal(oe.extractor, 'x_oembed');
    assert.match(oe.bodyText, /just setting up my twttr/);
});

test('runResearch never returns a dead unavailable wall when 12 live sources exist and the AI writer is rate limited', async () => {
    const todayIso = new Date().toISOString();
    const topics = [
        'railways corridor', 'coastal shipping', 'solar storage', 'aviation schedule',
        'cricket series', 'river allocation', 'digital broadcast', 'weather satellite',
        'cleanroom facility', 'municipal clinics', 'cooperative lenders', 'board exams'
    ];
    const mockSources = topics.map((topic, i) => ({
        title: `India announces major ${topic} milestone across participating state agencies today`,
        url: `https://outlet${i + 1}.example.org/news-${i + 1}`,
        publishedAt: todayIso,
        snippet: `India announces major ${topic} milestone across participating state agencies today`
    }));
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('Rate limited', { status: 429 });
    try {
        const result = await runResearch('Latest India news today', {
            allowExtractiveFallback: true,
            customGroqKey: 'gsk_dummy',
            customGeminiKey: 'AIza_dummy',
            precomputedRoute: {
                source: 'llm_router',
                strategy: 'live_web',
                answerScope: 'narrow_fact',
                retrievalRequired: true,
                searchQueries: ['Latest India news today']
            }
        }, {
            search: async () => mockSources,
            readPage: async () => null
        });
        assert.doesNotMatch(result.content || '', /answer service is temporarily unavailable/i, 'Must surface retrieved headlines instead of dead unavailable wall');
        assert.ok((result.sources || []).length >= 2, `Expected live sources preserved, got ${(result.sources || []).length}`);
        assert.ok((result.content || '').length >= 80, 'Expected real headline digest text');
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('non-numeric comparison facts accept grounded paraphrases while numeric comparisons stay strict', async () => {
    const { validateResearchAnswer } = await import('../api/_lib/research-evidence.js');
    const src = {
        id: 1,
        url: 'https://nextjs.org/docs/app',
        title: 'Next.js App Router vs Pages Router',
        snippet: 'The App Router allows you to use React Server Components and nested layouts by default, whereas the Pages Router uses traditional file-system routing.'
    };
    const ok = validateResearchAnswer({
        facts: [{
            id: 'f1',
            requirementId: 'r1',
            sourceId: 1,
            value: 'App Router uses React Server Components and nested layouts by default.',
            quote: src.snippet
        }]
    }, [{ id: 'r1', type: 'comparison', query: 'Compare Next.js App Router vs Pages Router', attribute: 'routing model' }], [src]);
    assert.equal(ok.facts.length, 1, 'Grounded non-numeric comparison paraphrase must pass validation');

    const numericRejected = validateResearchAnswer({
        facts: [{
            id: 'f2',
            requirementId: 'r2',
            sourceId: 1,
            value: 'App Router latency is faster than Pages Router.',
            quote: src.snippet
        }]
    }, [{ id: 'r2', type: 'comparison', query: 'Compare latency of App Router vs Pages Router', attribute: 'latency' }], [src]);
    assert.equal(numericRejected.facts.length, 0, 'Numeric comparison without figures must still be rejected');
});

test('near-duplicate headline deduplication merges paraphrased duplicates of the same news story', () => {
    const facts = extractVerifiedPassagesFallback('Sundar Pichai latest news', [
        {
            id: 1,
            url: 'https://outlet-a.example.org/story-1',
            publishedAt: new Date().toISOString(),
            fullArticleText: "Hope you're enjoying some quiet time: Sundar Pichai rings in Christmas with special message and Google's 2026 Doodle. The festive artwork appeared on Google Search homepages across multiple regions."
        },
        {
            id: 2,
            url: 'https://outlet-b.example.org/story-2',
            publishedAt: new Date().toISOString(),
            fullArticleText: "Sundar Pichai says Hope you're enjoying some quiet time as he highlights the 2026 Christmas Doodle. Readers shared the holiday greeting widely across social platforms today."
        },
        {
            id: 3,
            url: 'https://outlet-c.example.org/story-3',
            publishedAt: new Date().toISOString(),
            fullArticleText: 'Google CEO Sundar Pichai announced new Gemini agent workflows during the developer keynote. Developers can connect enterprise tools directly inside the updated workspace platform.'
        }
    ]);
    const doodleHits = facts.filter(f => /christmas|doodle/i.test(f.value));
    assert.equal(doodleHits.length, 1, `Expected paraphrased duplicate Doodle story merged to 1, got ${doodleHits.length}`);
});

test('searchResearchSources queries wikidata and google_news RSS even when routerRoute is absent on latest news', async () => {
    const { searchResearchSources } = await import('../api/search.js');
    const seenUrls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const href = String(url);
        seenUrls.push(href);
        if (href.includes('news.google.com/rss')) {
            return new Response(`<?xml version="1.0"?><rss><channel><item><title>India expands rail freight network - Reuters</title><link>https://reuters.example/rail</link><pubDate>${new Date().toUTCString()}</pubDate><source url="https://reuters.example">Reuters</source></item></channel></rss>`, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
        }
        if (href.includes('www.wikidata.org/w/api.php')) {
            return Response.json({ search: [{ id: 'Q3503829', label: 'Sundar Pichai', description: 'CEO of Alphabet and Google', concepturi: 'http://www.wikidata.org/entity/Q3503829' }] });
        }
        return Response.json({ results: [] });
    };
    try {
        const newsDiagnostics = [];
        await searchResearchSources('Latest India news updates', {
            timeoutMs: 3000,
            disablePaidSearch: true,
            onDiagnostic: d => newsDiagnostics.push(d.provider)
        });
        assert.ok(seenUrls.some(u => u.includes('news.google.com/rss')), 'google_news RSS must run for latest news even without routerRoute');

        const entityDiagnostics = [];
        await searchResearchSources('Sundar Pichai biography', {
            timeoutMs: 3000,
            disablePaidSearch: true,
            onDiagnostic: d => entityDiagnostics.push(d.provider)
        });
        const wdUrl = seenUrls.find(u => u.includes('www.wikidata.org/w/api.php'));
        assert.ok(wdUrl, 'wikidata must run inside searchResearchSources for entity queries');
        assert.equal(new URL(wdUrl).searchParams.get('search'), 'Sundar Pichai', 'wikidata must receive clean entity name without biography/news suffix');
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('extractor and fallback strip publisher promo/disclaimer tails and deduplicate lead sentences across varying lengths', async () => {
    const { extractArticleFromHtml } = await import('../api/_lib/article-extractor.js');
    const html = `<html><head><title>Sundar Pichai Christmas Doodle</title></head><body><article>
        <p>Google CEO Sundar Pichai wished people a Merry Christmas and highlighted Google's 2026 Christmas Doodle featuring handcrafted artwork collected from around the world.</p>
        <p>Obtain Personal Finance insights, tax queries, and expert opinions on the portal or download the Finance App to stay updated!</p>
        <p>It has come to our attention that certain individuals are representing themselves as affiliates of the site and soliciting funds on the false promise of assured returns on their investments.</p>
        <p>Copyright © 2026 Example Publishing India Pvt. Ltd.</p>
    </article></body></html>`;
    const extracted = extractArticleFromHtml(html, 'https://finance.example.org/pichai-doodle', 'Sundar Pichai');
    assert.ok(extracted?.bodyText);
    assert.match(extracted.bodyText, /Christmas Doodle/i);
    assert.doesNotMatch(extracted.bodyText, /download the Finance App|assured returns on their investments|representing themselves as affiliates|Copyright © 2026/i);

    const facts = extractVerifiedPassagesFallback('Sundar Pichai latest news', [
        {
            id: 1,
            url: 'https://outlet-a.example.org/story-1',
            publishedAt: new Date().toISOString(),
            fullArticleText: "Google CEO Sundar Pichai wished people a Merry Christmas and highlighted Google's 2026 Christmas Doodle, describing handcrafted artwork. * IT Sector Investing Playbook 2027: Large Caps or Midcaps? Obtain Personal Finance insights, tax queries, and expert opinions or download the Finance App to stay updated!"
        },
        {
            id: 2,
            url: 'https://outlet-b.example.org/story-2',
            publishedAt: new Date().toISOString(),
            fullArticleText: "Sundar Pichai highlights Google's 2026 Christmas Doodle in his holiday message to users worldwide. Readers widely shared the festive artwork today."
        }
    ]);
    assert.ok(facts.every(f => !/IT Sector Investing Playbook|download the Finance App/i.test(f.value)));
    const doodleHits = facts.filter(f => /doodle/i.test(f.value));
    assert.equal(doodleHits.length, 1, `Expected lead-sentence dedup to collapse duplicate Doodle bullets to 1, got ${doodleHits.length}`);
});

test('callResearchModel trims oversized prompts for Groq free-tier TPM while leaving Gemini prompts untrimmed', async () => {
    clearResearchModelHealth();
    resetTokenBudgetState();
    const original = globalThis.fetch;
    const seen = [];
    const hugePrompt = `HEADER_QUESTION\n${'Evidence line about Next.js App Router performance and layouts.\n'.repeat(420)}FOOTER_SCHEMA_RULE`;
    assert.ok(hugePrompt.length > 24000);
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        const body = JSON.parse(init.body);
        if (u.includes('groq.com')) {
            seen.push({ provider: 'groq', len: body.messages[1].content.length, text: body.messages[1].content });
            return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ facts: [] }) } }] }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            });
        }
        seen.push({ provider: 'gemini', len: body.contents[0].parts[0].text.length, text: body.contents[0].parts[0].text });
        return new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ facts: [] }) }] } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
        });
    };
    try {
        await callResearchModel({
            system: 'Return JSON.',
            prompt: hugePrompt,
            json: true,
            stage: 'initial_answer',
            selectedModel: 'openai/gpt-oss-120b',
            customGroqKey: 'gsk_trim_test',
            customGeminiKey: 'AIza_trim_test'
        });
        const groqCall = seen.find(s => s.provider === 'groq');
        assert.ok(groqCall, 'Expected Groq call');
        assert.ok(groqCall.len <= 14000, `Groq prompt must be trimmed <= 14000 chars, got ${groqCall.len}`);
        assert.ok(groqCall.text.includes('HEADER_QUESTION'), 'Must preserve prompt head');
        assert.ok(groqCall.text.includes('FOOTER_SCHEMA_RULE'), 'Must preserve prompt tail');
    } finally {
        globalThis.fetch = original;
        clearResearchModelHealth();
        resetTokenBudgetState();
    }
});

test('entity news fallback blocks bare Bluesky author titles and off-topic headlines unrelated to the named person', async () => {
    const todayIso = new Date().toISOString();
    const sources = [
        {
            id: 1,
            title: 'Even Trump’s Friend Putin Is Trashing His Cuba Bombing',
            url: 'https://news.example.org/cuba-putin',
            publishedAt: todayIso,
            snippet: 'Analysts reacted sharply to the strike over Cuba today.'
        },
        {
            id: 2,
            title: 'LynnZ (@zizij.bsky.social) on Bluesky',
            url: 'https://bsky.app/profile/zizij.bsky.social/post/abc123',
            sourceType: 'social_discussion',
            publishedAt: todayIso,
            snippet: 'Enjoying sunny weather in the park this afternoon!'
        },
        {
            id: 3,
            title: 'PM Modi meets Sundar Pichai to discuss AI talent and cloud investments in India',
            url: 'https://news.example.org/modi-pichai',
            publishedAt: todayIso,
            snippet: 'PM Modi met Google CEO Sundar Pichai to expand AI developer programs across India.'
        }
    ];
    const rescued = extractVerifiedPassagesFallback('Who is Sundar Pichai and what is his latest news', sources);
    assert.ok(rescued.every(f => !/sunny weather in the park/i.test(f.value)), 'Off-topic Bluesky post must be dropped');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('Rate limited', { status: 429 });
    try {
        const result = await runResearch('Who is Sundar Pichai and what is his latest news', {
            allowExtractiveFallback: true,
            customGroqKey: 'gsk_dummy',
            customGeminiKey: 'AIza_dummy',
            precomputedRoute: {
                source: 'llm_router',
                strategy: 'live_web',
                answerScope: 'person_bio',
                retrievalRequired: true,
                entities: [{ name: 'Sundar Pichai', type: 'person' }],
                searchQueries: ['Sundar Pichai latest news']
            }
        }, {
            search: async () => sources,
            readPage: async () => null
        });
        assert.doesNotMatch(result.content || '', /on Bluesky/i, 'Bare Bluesky author label must never appear as a news headline');
        assert.doesNotMatch(result.content || '', /Cuba Bombing/i, 'Off-topic Cuba headline must not appear in Sundar Pichai news');
        assert.match(result.content || '', /Sundar Pichai/i, 'Relevant Sundar Pichai headline must be preserved');
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('person_bio does not return false partial when dated recent-news facts land in r1/r2 and awards were not asked', async () => {
    const { buildResearchRequirements, splitResearchQuestions, validateResearchAnswer } = await import('../api/_lib/research-evidence.js');
    assert.deepEqual(
        splitResearchQuestions('Who is Sundar Pichai and what is his latest news'),
        ['Who is Sundar Pichai and what is his latest news'],
        'Compound query with dependent pronoun ("his") must not split into a broken second requirement'
    );
    const reqs = buildResearchRequirements('Who is Sundar Pichai and what is his latest news', [], {
        answerScope: 'person_bio',
        entities: [{ name: 'Sundar Pichai', type: 'person' }]
    });
    assert.equal(reqs.length, 3, `Expected 3 cohesive person_bio requirements (no r4 split), got ${reqs.length}`);
    const todayIso = new Date().toISOString();
    const sources = [
        { id: 1, url: 'https://en.wikipedia.org/wiki/Sundar_Pichai', title: 'Sundar Pichai', snippet: 'Sundar Pichai is an Indian-American business executive and CEO of Alphabet Inc. and Google.' },
        { id: 2, url: 'https://news.example.org/pichai-2026', title: 'Sundar Pichai latest news keynote', publishedAt: todayIso, snippet: 'Sundar Pichai highlighted new Gemini agent updates during the 2026 keynote.' }
    ];
    const res = validateResearchAnswer({
        facts: [
            { id: 'f1', requirementId: 'r1', sourceId: 1, value: 'Sundar Pichai is an Indian-American business executive and CEO of Alphabet Inc. and Google.', quote: sources[0].snippet },
            { id: 'f2', requirementId: 'r2', sourceId: 2, value: 'Sundar Pichai highlighted new Gemini agent updates during the 2026 keynote.', quote: sources[1].snippet }
        ]
    }, reqs, sources);
    assert.equal(res.answerStatus, 'complete', `Expected complete when dated news facts are verified, got ${res.answerStatus} (gaps: ${JSON.stringify(res.coverage?.gaps)})`);
    assert.equal(res.verified, true);
    assert.equal(res.coverage.gaps.length, 0);

    const awardsReqs = buildResearchRequirements('What awards has Sundar Pichai won?', [], {
        answerScope: 'person_bio',
        entities: [{ name: 'Sundar Pichai', type: 'person' }]
    });
    const awardsRes = validateResearchAnswer({
        facts: [
            { id: 'f1', requirementId: 'r1', sourceId: 1, value: 'Sundar Pichai is CEO of Alphabet Inc. and Google.', quote: sources[0].snippet },
            { id: 'f2', requirementId: 'r2', sourceId: 2, value: 'Sundar Pichai highlighted new Gemini agent updates during the 2026 keynote.', quote: sources[1].snippet }
        ]
    }, awardsReqs, sources);
    assert.equal(awardsRes.answerStatus, 'partial', 'Explicit awards query must still report partial when r3 is missing');
});

test('SearXNG pool excludes dead 429/HTML-challenge nodes and providers.js loads 1+ verified node', () => {
    const pool = JSON.parse(fs.readFileSync(new URL('../app/search/searxng-pool.json', import.meta.url), 'utf8'));
    const providersSrc = fs.readFileSync(new URL('../api/_lib/free-live/providers.js', import.meta.url), 'utf8');
    const deadHosts = ['etsi.me', 'priv.au', 'baresearch.org', 'searx.be', 'searx.tiekoetter.com', 'search.disroot.org', 'paulgo.io', 'search.ononoki.org', 'searx.work'];
    assert.ok(Array.isArray(pool.instances) && pool.instances.length >= 1, 'Expected at least 1 verified SearXNG node');
    assert.equal(pool.minInstancesRequired, 1);
    for (const host of deadHosts) {
        assert.ok(!pool.instances.some(inst => String(inst.url || '').includes(host)), `Dead host ${host} should be pruned from searxng-pool.json`);
        assert.ok(!providersSrc.includes(host), `Dead host ${host} should be pruned from providers.js fallback pool`);
    }
    assert.ok(providersSrc.includes('parsed.instances.length >= 1'), 'providers.js must accept pruned 1+ node searxng-pool.json');
});

test('auto-escalation detects training-data refusals, forwards llmRoute, and blocks stale draft leaks', async () => {
    const chatGroqMod = await import('../api/chat-groq.js');
    const decide = chatGroqMod.__test?.getUnknownGeneralKnowledgeEscalationDecision;
    assert.equal(typeof decide, 'function', 'Expected getUnknownGeneralKnowledgeEscalationDecision helper');
    for (const msg of [
        "That information isn't available in my training data.",
        'Details about that launch are not available in my training data.',
        'Those 2026 announcements are beyond my training data.'
    ]) {
        const d = decide(msg);
        assert.equal(d.escalate, true, `Expected escalation for: ${msg}`);
        assert.equal(d.trigger, 'explicit_insufficiency', `Expected explicit_insufficiency trigger for: ${msg}`);
    }
    const chatSrc = fs.readFileSync(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.ok(
        chatSrc.includes('precomputedRoute: options?.llmRoute || options?.routeDecision?.llmRoute || null'),
        'Stream auto-escalation must forward options.llmRoute as precomputedRoute'
    );
    assert.ok(
        chatSrc.includes("writeSse(res, 'reset', { reason: 'auto_web_escalation_empty' })"),
        'Empty explicit_insufficiency auto-escalation must reset stale training-data draft'
    );
});

test('formatVerifiedFactsMarkdown ranks query-relevant action facts ahead of newer tangential stories across domains', async () => {
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const sources = [
        { id: 1, title: 'Former Pfizer and Moderna researchers allege trial review delays in 2026', date: '2026-12-29T10:00:00Z' },
        { id: 2, title: 'Pfizer and Moderna launched two combination vaccines in 2026', date: '2026-12-20T10:00:00Z' }
    ];
    const out = formatVerifiedFactsMarkdown({
        facts: [
            { id: 'f1', sourceId: 1, value: 'Former Pfizer and Moderna researchers alleged trial review delays in 2026 court filings.' },
            { id: 'f2', sourceId: 2, value: 'Pfizer and Moderna launched two combination respiratory vaccines in December 2026.' }
        ]
    }, 'What did Pfizer and Moderna launch in 2026?', sources);
    const firstLine = out.split('\n')[0];
    assert.match(firstLine, /launched two combination respiratory vaccines/i, `Expected launch fact first, got: ${firstLine}`);
    assert.match(firstLine, /\[2\]/);
});

test('factualAnswer forwards bounded timeoutMs and synthesis enforces tight initial/final reserves and fast keepalive', async () => {
    const { factualAnswer } = await import('../api/_lib/factual-answer.js');
    let seenTimeout = null;
    await factualAnswer('Latest space missions 2026', { timeoutMs: 42000 }, async (_q, opts) => {
        seenTimeout = opts.timeoutMs;
        return { success: true, content: 'ok', sources: [], facts: [], answerStatus: 'partial', verified: false };
    });
    assert.equal(seenTimeout, 42000);
    await factualAnswer('Latest space missions 2026', { timeoutMs: 999999 }, async (_q, opts) => {
        seenTimeout = opts.timeoutMs;
        return { success: true, content: 'ok', sources: [], facts: [], answerStatus: 'partial', verified: false };
    });
    assert.equal(seenTimeout, 45000, 'timeoutMs must be clamped to Vercel-safe 45s cap');

    const engineSrc = fs.readFileSync(new URL('../api/_lib/research-engine.js', import.meta.url), 'utf8');
    const modelSrc = fs.readFileSync(new URL('../api/_lib/research-model.js', import.meta.url), 'utf8');
    const chatSrc = fs.readFileSync(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.ok(engineSrc.includes('Math.min(10000, RESEARCH_LIMITS.SYNTHESIS_MS, workLeft())'), 'Initial extraction must cap timeout to avoid starving final synthesis');
    assert.ok(engineSrc.includes('const workLeft = () => Math.max(0, timeLeft() - finalizationReserveMs)'), 'Every generation must leave a separate finalization reserve');
    assert.ok(engineSrc.includes('Math.min(RESEARCH_LIMITS.SYNTHESIS_MS, workLeft() - reserveTail)'), 'Final extraction must preserve time for presentation when available');
    assert.ok(modelSrc.includes('fastServerErrors < 2'), 'Repeated fast 503s must be capped');
    assert.ok(chatSrc.includes('escKeepalive'), 'Stream auto-escalation must send SSE keepalives');
    assert.ok(chatSrc.includes('timeoutMs: 42000'), 'deliverFactualResponse must enforce 42s deadline below Vercel 60s kill');
});

test('validateResearchAnswer accepts title-scoped entity quotes and single-subject quotes on multi-entity requirements', async () => {
    const { validateResearchAnswer } = await import('../api/_lib/research-evidence.js');
    const sources = [
        { id: 1, url: 'https://rivian.example.com/r2', title: 'Rivian Introduces R2 Lineup for 2026', snippet: 'The R2 lineup starts at $45,000 with over 300 miles of EPA range.' },
        { id: 2, url: 'https://moderna.example.com/combo', title: 'Moderna and Pfizer 2026 Vaccine Updates', snippet: 'Moderna submitted its combination respiratory vaccine filing in December 2026.' }
    ];
    const reqs = [
        { id: 'r1', type: 'comparison', description: 'specs of Rivian', query: 'Compare Rivian R2 and Tesla Model Y', entities: ['Rivian'], attribute: 'specs' },
        { id: 'r2', type: 'explanation', description: 'launches for Pfizer and Moderna', query: 'What did Pfizer and Moderna launch in 2026?', entities: ['Pfizer', 'Moderna'] }
    ];
    const res = validateResearchAnswer({
        facts: [
            { id: 'f1', requirementId: 'r1', sourceId: 1, value: 'The R2 lineup starts at $45,000 with over 300 miles of EPA range.', quote: sources[0].snippet },
            { id: 'f2', requirementId: 'r2', sourceId: 2, value: 'Moderna submitted its combination respiratory vaccine filing in December 2026.', quote: sources[1].snippet }
        ]
    }, reqs, sources);
    assert.equal(res.rejectedFacts.length, 0, `Expected 0 rejections, got: ${JSON.stringify(res.rejectedFacts)}`);
    assert.equal(res.facts.length, 2);
});

test('readPages preserves rich Exa text and never downgrades existing body with a shorter paywall stub', () => {
    const engineSrc = fs.readFileSync(new URL('../api/_lib/research-engine.js', import.meta.url), 'utf8');
    const searchSrc = fs.readFileSync(new URL('../api/search.js', import.meta.url), 'utf8');
    assert.ok(engineSrc.includes("source.qualitySignals?.includes('exa_search') && preTextLen >= 1200"), 'readPages must skip redundant remote fetch for rich Exa text');
    assert.ok(engineSrc.includes('existingBody.length >= 300 && fetchedBody.length < existingBody.length'), 'readPages must not overwrite rich body with a shorter stub');
    assert.ok(searchSrc.includes('error?.upstreamStatus || error?.httpStatus'), 'stage diagnostics must surface HTTP error status from provider errors');
    assert.ok(searchSrc.includes("stage: 'keyed_search', provider, reason:"), 'taskKeyed must emit diagnostics for rejected keyed providers');
});

test('Tavily client sends Bearer auth, uses basic search_depth, filters private URLs, and handles cooldown/JSON errors', async () => {
    const { searchTavily, clearTavilyState, isTavilyCoolingDown, normalizeTavilyResults } = await import('../api/_lib/tavily-client.js');
    clearTavilyState();
    const prevKey = process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_API_KEY;
    try {
        assert.deepEqual(await searchTavily('latest EVs 2026'), []);
        const normalized = normalizeTavilyResults({
            results: [
                { title: 'Good result', url: 'https://example.org/ev-2026', content: 'New EV details for 2026.', published_date: '2026-12-20T00:00:00Z' },
                { title: 'Private blocked', url: 'http://127.0.0.1:8080/secret', content: 'nope' }
            ]
        }, 'latest EVs 2026', 8);
        assert.equal(normalized.length, 1);
        assert.equal(normalized[0].sourceType, 'tavily_web');
        assert.equal(normalized[0].dateOrigin, 'published');

        let seenUrl = '', seenAuth = '', seenBody = null;
        const hits = await searchTavily('latest EVs 2026', {
            apiKey: 'tvly-test-key',
            dateFilter: 'w',
            fetchFn: async (url, init) => {
                seenUrl = String(url);
                seenAuth = init.headers.Authorization;
                seenBody = JSON.parse(init.body);
                return Response.json({ results: [{ title: 'EV Launch', url: 'https://news.example.org/ev', content: 'BYD launched a new electric SUV in 2026.' }] });
            }
        });
        assert.equal(hits.length, 1);
        assert.ok(!seenUrl.includes('tvly-test-key'), 'Tavily API key must never be placed in query string');
        assert.equal(seenAuth, 'Bearer tvly-test-key');
        assert.equal(seenBody.search_depth, 'basic');
        assert.equal(seenBody.time_range, 'week');

        const diags = [];
        await searchTavily('rate limit check', {
            apiKey: 'tvly-test-key',
            onDiagnostic: d => diags.push(d.reason),
            fetchFn: async () => new Response('too many requests', { status: 429 })
        });
        assert.equal(isTavilyCoolingDown(), true);
        assert.deepEqual(diags, ['rate_limited']);

        clearTavilyState();
        const jsonDiags = [];
        const badJson = await searchTavily('bad json check', {
            apiKey: 'tvly-test-key',
            onDiagnostic: d => jsonDiags.push(d.reason),
            fetchFn: async () => new Response('{"results":[', { status: 200, headers: { 'Content-Type': 'application/json' } })
        });
        assert.deepEqual(badJson, []);
        assert.deepEqual(jsonDiags, ['invalid_json']);
    } finally {
        clearTavilyState();
        if (prevKey !== undefined) process.env.TAVILY_API_KEY = prevKey;
        else delete process.env.TAVILY_API_KEY;
    }
});

test('validator accepts stemmed paraphrases, comma-normalized numbers, and table-pipe quotes while rejecting invented numbers', async () => {
    const { validateResearchAnswer } = await import('../api/_lib/research-evidence.js');
    const sources = [
        { id: 1, url: 'https://auto.example.com/r2', title: 'Rivian Introduces R2 EV', snippet: 'Rivian introduces R2 vehicles starting at $45,000 in 2026.' },
        { id: 2, url: 'https://ai.example.com/table', title: 'AI Model Updates', snippet: 'Acme | Zylith 4 | December 2026 release for coding' }
    ];
    const reqs = [{ id: 'r1', type: 'explanation', description: 'EV launches', query: 'What EVs did Rivian launch in 2026?' }];
    const ok = validateResearchAnswer({
        facts: [
            { id: 'f1', requirementId: 'r1', sourceId: 1, value: 'Rivian introduced the R2 vehicle starting at $45000 in 2026.', quote: sources[0].snippet },
            { id: 'f2', requirementId: 'r1', sourceId: 1, value: 'Rivian introduced the R2 vehicle starting at $99000 in 2026.', quote: sources[0].snippet }
        ]
    }, reqs, sources);
    assert.equal(ok.facts.length, 1, 'Stemmed paraphrase + comma-normalized number must pass, invented $99000 must fail');
    assert.equal(ok.rejectedFacts.length, 1);

    const pipeReq = [{ id: 'r2', type: 'explanation', description: 'AI models', query: 'Acme Zylith 4 release' }];
    const pipeRes = validateResearchAnswer({
        facts: [{ id: 'f3', requirementId: 'r2', sourceId: 2, value: 'Acme Zylith 4 December 2026 release for coding', quote: 'Acme Zylith 4 December 2026 release for coding' }]
    }, pipeReq, sources);
    assert.equal(pipeRes.facts.length, 1, 'Quotes spanning Markdown table pipes must validate cleanly');
});

test('publicAnswer strips heavy raw article blobs from outbound sources while preserving metadata and facts', async () => {
    const { publicAnswer } = await import('../api/_lib/answer-visibility.js');
    const huge = 'x'.repeat(15000);
    const out = publicAnswer({
        response: 'Done [1]',
        sources: [{
            id: 1, title: 'Example Article', url: 'https://example.org/a', domain: 'example.org',
            snippet: 'Short summary snippet.', date: '2026-12-30', sourceType: 'news',
            fullArticleText: huge, fullArticleContent: huge, extract: huge, rawText: huge, rawHtml: '<html></html>', html: '<html></html>', text: huge
        }],
        results: [{
            id: 1, title: 'Example Article', url: 'https://example.org/a',
            snippet: 'Short summary snippet.', fullArticleText: huge, extract: huge
        }],
        facts: [{ id: 'f1', sourceId: 1, quote: 'Exact quote kept.', value: 'Exact quote kept.' }]
    });
    assert.equal(out.sources[0].title, 'Example Article');
    assert.equal(out.sources[0].snippet, 'Short summary snippet.');
    assert.equal(out.sources[0].date, '2026-12-30');
    assert.equal('fullArticleText' in out.sources[0], false);
    assert.equal('fullArticleContent' in out.sources[0], false);
    assert.equal('extract' in out.sources[0], false);
    assert.equal('rawHtml' in out.sources[0], false);
    assert.equal('html' in out.sources[0], false);
    assert.equal('fullArticleText' in out.results[0], false);
    assert.equal('extract' in out.results[0], false);
    assert.equal(out.sources[0].text.length, 400);
    assert.equal(out.facts[0].quote, 'Exact quote kept.');
});

test('searchGeminiGrounding uses per-model cooldown and includes gemini-3.5-flash-lite ahead of quota-limited models', () => {
    const src = fs.readFileSync(new URL('../api/search.js', import.meta.url), 'utf8');
    assert.ok(src.includes('geminiGroundingModelCooldowns'), 'Must track grounding cooldown per model, not globally');
    assert.ok(src.includes("'gemini-3.5-flash-lite'"), 'Must include gemini-3.5-flash-lite in candidateModels');
    assert.ok(src.includes("provider: 'gemini_grounding', model, reason: 'quota_exhausted'"), 'Must report failing model in diagnostic');
    assert.ok(src.includes("if (response.status === 429) break;"), '429 on a model must skip alternate tool variant for that model');
});

test('local-current research scopes subject+place+time and rejects worldwide synthesis', async () => {
    const route = {
        source: 'llm_router', intent: 'local flooding check', intents: ['local flooding check'],
        strategy: 'live_web', answerScope: 'narrow_fact', requiredTools: ['web_search'],
        retrievalRequired: true, freshness: 'current', temporalWindow: 'day',
        locationDependent: false, standaloneQuery: 'flooding near me today',
        searchQueries: ['flooding near me today'], slots: { location: 'Bengaluru, Karnataka, India' },
        localCurrentRequest: { isLocalCurrentRequest: true, confidence: 0.95, domain: 'hazard',
            subject: 'flooding', place: '', userArea: true, timeScope: 'today' },
        localCurrentResolved: { domain: 'hazard', subject: 'flooding',
            placeLabel: 'Bengaluru, Karnataka, India', temporalWindow: 'day' }
    };
    const searched = [];
    const localText = 'Flooding closed underpasses across Bengaluru in Karnataka after overnight rain on Thursday, the city corporation said. Waterlogging slowed traffic near Bengaluru junctions while crews cleared drains through the morning.';
    const globalText = 'Flooding affected 40 countries worldwide this year according to a global disaster statistics report covering every continent and ocean basin.';
    const result = await runResearch('Is it flooding near me today?', {
        timeoutMs: 20000, precomputedRoute: route, timeZone: 'Asia/Kolkata',
        userLocation: { latitude: 12.972, longitude: 77.594, city: 'Bengaluru', state: 'Karnataka', country: 'India', label: 'Bengaluru, Karnataka, India' }
    }, {
        search: async query => {
            searched.push(query);
            return [
                { title: 'Bengaluru flooding update', url: 'https://news.example.org/bengaluru-flooding',
                  snippet: localText, fullArticleText: localText, publishedAt: new Date().toISOString() },
                { title: 'Global flooding statistics', url: 'https://news.example.org/global-flooding',
                  snippet: globalText, fullArticleText: globalText, publishedAt: new Date().toISOString() }
            ];
        },
        extract: async url => ({ bodyText: url.includes('global') ? globalText : localText, url }),
        generate: async () => ({
            facts: [
                { id: 'f1', requirementId: 'r1', value: 'Flooding closed underpasses across Bengaluru in Karnataka after overnight rain on Thursday, the city corporation said.',
                  quote: 'Flooding closed underpasses across Bengaluru in Karnataka after overnight rain on Thursday, the city corporation said.', sourceId: 1 },
                { id: 'f2', requirementId: 'r1', value: 'Flooding affected 40 countries worldwide this year according to a global disaster statistics report.',
                  quote: 'Flooding affected 40 countries worldwide this year according to a global disaster statistics report covering every continent and ocean basin.', sourceId: 2 }
            ],
            gaps: []
        })
    });
    assert.ok(searched.length >= 1, 'scoped search ran');
    for (const q of searched) {
        assert.doesNotMatch(q, /near me|my location|nearby/i, q);
        assert.match(q, /bengaluru/i, q);
    }
    assert.match(result.content, /Bengaluru/);
    assert.doesNotMatch(result.content, /40 countries worldwide/);
    assert.ok((result.facts || []).every(f => !/worldwide/.test(f.value)), JSON.stringify(result.facts));

    // User-area with no location gates before any search.
    let gateSearched = false;
    const gated = await runResearch('Is it flooding near me today?', {
        timeoutMs: 5000, timeZone: 'Asia/Kolkata',
        precomputedRoute: { ...route, slots: { location: '' }, localCurrentResolved: undefined }
    }, {
        search: async () => { gateSearched = true; return []; },
        generate: async () => ({ facts: [], gaps: [] })
    });
    assert.equal(gateSearched, false);
    assert.equal(gated.answerStatus, 'needs_location');
    assert.match(gated.content, /need your location/);
});
