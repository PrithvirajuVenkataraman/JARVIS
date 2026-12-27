import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { searchStructuredVerticals, structuredEntityQuery } from '../api/_lib/structured-verticals.js';
import { temporalPlanFromRoute, planTemporalSearchQueries } from '../api/_lib/temporal-query-planner.js';
import { rewriteSearchPrompt } from '../api/_lib/query-rewriter.js';
import { routerResearchPlan, deterministicResearchPlan, planResearch, resolveResearchAmbiguity } from '../api/_lib/research-engine.js';
import { shouldCorroborate } from '../api/_lib/multi-source-corroboration.js';
import { runFreeLiveSearch, resolveDateFilter } from '../api/_lib/free-live/providers.js';
import { resolveRetrievalRoute, planDynamicSearchQueries } from '../api/search.js';

// Conflict tests: router decision vs keyword wording. The router is
// the single authority downstream; keywords must never override it.

const route = (overrides = {}) => ({
    source: 'llm_router',
    intent: 'test intent',
    strategy: 'live_web',
    answerScope: 'narrow_fact',
    entities: [],
    requiredTools: ['web_search'],
    retrievalRequired: true,
    freshness: 'none',
    temporalWindow: 'none',
    verticalHint: 'general',
    structuredVerticals: [],
    evidence: { required: true, mode: 'retrieved_passages', claim: '', facets: [], sourcePolicy: 'none' },
    temporal: { anchorDate: '', anchorYear: null, rangeStart: '', rangeEnd: '', timeZone: '', freshness: 'none', window: 'none' },
    slots: { location: '', assetOrTicker: '', league: '', make: '', model: '', office: { role: '', jurisdiction: '' }, work: { kind: '', facet: '' } },
    standaloneQuery: 'standalone query',
    searchQueries: ['router query one'],
    clarification: '',
    clarificationOptions: [],
    ...overrides
});

test('structured verticals are route-only: empty list and no route fetch nothing, keywords ignored', async () => {
    let fetches = 0;
    const fetchFn = async () => { fetches += 1; return Response.json([1]); };
    const keywordQuery = "What is today's top Hacker News story? latest album movie study";
    assert.deepEqual(await searchStructuredVerticals(keywordQuery, { route: route({ structuredVerticals: [] }), fetchFn }), []);
    assert.deepEqual(await searchStructuredVerticals(keywordQuery, { fetchFn }), []);
    assert.equal(fetches, 0);
});

test('structured verticals execute only route verticals, entity from route entities/work slots', async () => {
    const urls = [];
    const fetchFn = async (url) => {
        urls.push(String(url));
        if (String(url).includes('musicbrainz.org')) {
            return Response.json({ 'release-groups': [{ id: 'mb-9', title: 'Echoes', 'first-release-date': '2020-01-01', 'primary-type': 'Album', 'artist-credit': [{ name: 'Sample Artist' }] }] });
        }
        return Response.json({ results: [] });
    };
    const r = route({
        structuredVerticals: ['music_catalog'],
        entities: [{ name: 'Echoes', type: 'other', roleOrContext: 'Sample Artist' }],
        slots: { location: '', assetOrTicker: '', league: '', make: '', model: '', office: { role: '', jurisdiction: '' }, work: { kind: 'album', facet: 'lyricist' } },
        standaloneQuery: 'Who wrote the lyrics for Echoes?'
    });
    const results = await searchStructuredVerticals('latest movie study weather price', { route: r, fetchFn });
    assert.ok(results.some(item => item.source === 'musicbrainz'));
    assert.ok(urls.every(url => url.includes('musicbrainz.org') || url.includes('itunes.apple.com')), urls.join(','));
    assert.ok(urls.some(url => url.includes('release-group') && decodeURIComponent(url).includes('Echoes Sample Artist')), urls.join(','));
    assert.equal(structuredEntityQuery(r, 'ignored', ['other']).query, 'Echoes Sample Artist');
});

test('temporal plan derives interval/filter from route fields, not wording', () => {
    const historical = route({
        freshness: 'historical',
        temporal: { anchorDate: '', anchorYear: 2010, rangeStart: '', rangeEnd: '', timeZone: 'Asia/Kolkata', freshness: 'historical', window: 'none' }
    });
    const plan = temporalPlanFromRoute(historical, { referenceEpoch: new Date('2026-12-27T00:00:00Z') });
    assert.equal(plan.scope, 'HISTORICAL_ANCHORED');
    assert.equal(plan.isTimeSensitive, false);
    assert.equal(plan.filter, null);
    assert.deepEqual(plan.interval, { start: '2010-01-01', end: '2010-12-31', timeZone: 'Asia/Kolkata' });

    const current = route({
        freshness: 'current', temporalWindow: 'week',
        temporal: { anchorDate: '', anchorYear: null, rangeStart: '', rangeEnd: '', timeZone: 'Asia/Kolkata', freshness: 'current', window: 'week' }
    });
    const currentPlan = temporalPlanFromRoute(current, { referenceEpoch: new Date('2026-12-27T00:00:00Z') });
    assert.equal(currentPlan.scope, 'RECENT_WEEK');
    assert.deepEqual(currentPlan.filter, { ddg: 'w', searx: 'week', windowDays: 7 });
    assert.equal(currentPlan.interval.end, '2026-12-27');
    assert.equal(currentPlan.interval.start, '2026-12-21');

    // Keyword-laden query, historical route: queries verbatim, no date filter.
    const planned = planTemporalSearchQueries('latest today breaking news price', { route: historical });
    assert.deepEqual(planned.queries, ['router query one']);
    assert.equal(planned.filter, null);
    assert.equal(planned.source, 'llm_router');
    assert.equal(resolveDateFilter({ precomputedRoute: historical }, 'today latest'), null);
    assert.deepEqual(resolveDateFilter({ precomputedRoute: current }, 'history of Rome in 2010'), { ddg: 'w', searx: 'week' });
});

test('corroboration follows route freshness/window only', () => {
    const historical = route({ freshness: 'historical', temporal: { freshness: 'historical', window: 'none', anchorYear: 2010 } });
    assert.equal(shouldCorroborate('breaking news just in live update confirmed today', historical), false);
    const current = route({ freshness: 'current', temporalWindow: 'day', temporal: { freshness: 'current', window: 'day' } });
    assert.equal(shouldCorroborate('quiet archival question', current), true);
    const recentMonth = route({ freshness: 'recent', temporalWindow: 'month', temporal: { freshness: 'recent', window: 'month' } });
    assert.equal(shouldCorroborate('breaking today', recentMonth), false);
});

test('query rewriter is a no-op under route and never resurrects direct_chat', async () => {
    const direct = route({ strategy: 'direct_chat', retrievalRequired: false, searchQueries: [], standaloneQuery: 'explain recursion' });
    const rewritten = await rewriteSearchPrompt('latest price today search the web', { precomputedRoute: direct });
    assert.deepEqual(rewritten.searchQueries, []);
    assert.equal(rewritten.rewrittenBy, 'centralized_llm_router');

    const live = route({ searchQueries: ['exact router query'] });
    const liveRewritten = await rewriteSearchPrompt('something else entirely', { route: live });
    assert.deepEqual(liveRewritten.searchQueries.map(q => q.query), ['exact router query']);
    assert.deepEqual(await planDynamicSearchQueries('latest today', { route: live }), ['exact router query']);
});

test('research plan is route verbatim; deterministic/planResearch are labelled router-down fallback', async () => {
    const r = route({
        standaloneQuery: 'Who wrote the lyrics for Echoes?',
        searchQueries: ['Echoes lyricist credits'],
        evidence: { required: true, mode: 'retrieved_passages', claim: '', facets: ['lyricist credit'], sourcePolicy: 'none' },
        slots: { location: '', assetOrTicker: '', league: '', make: '', model: '', office: { role: '', jurisdiction: '' }, work: { kind: 'song', facet: 'lyricist' } },
        workAttribution: true
    });
    const plan = routerResearchPlan('who wrote it?', r);
    assert.equal(plan.query, 'Who wrote the lyrics for Echoes?');
    assert.deepEqual(plan.queries, ['Echoes lyricist credits']);
    assert.deepEqual(plan.facets, ['lyricist credit']);
    assert.equal(plan.planSource, 'llm_router');
    assert.deepEqual(await planResearch('who wrote it?', [], { precomputedRoute: r }), plan);

    const fallback = deterministicResearchPlan('Who is the current president of France?');
    assert.equal(fallback.planSource, 'router_down_fallback');
});

test('ambiguity/clarify is router-only: routed clarify is never un-clarified downstream', () => {
    const clarify = route({ strategy: 'clarify', retrievalRequired: false, searchQueries: [], clarification: 'Which Echoes do you mean?' });
    const plan = routerResearchPlan('Echoes?', clarify);
    assert.equal(plan.ambiguous, true);
    const resolved = resolveResearchAmbiguity(plan, 'Echoes latest news today', []);
    assert.equal(resolved.ambiguous, true);
    assert.equal(resolved.clarification, 'Which Echoes do you mean?');
});

test('free-live never forces live over router direct; category is route-only provider selection', async () => {
    const direct = route({
        strategy: 'direct_chat', retrievalRequired: false, searchQueries: [],
        verticalHint: 'weather', structuredVerticals: ['weather']
    });
    const skipped = await runFreeLiveSearch('weather in Tokyo today price latest', { category: 'weather', route: 'live_required' }, { precomputedRoute: direct });
    assert.equal(skipped.searchSkipped, true);
    assert.deepEqual(skipped.results, []);

    const resolved = await resolveRetrievalRoute('weather in Tokyo today latest price', {
        route: 'live_required', category: 'weather', confidence: 0.99, reasons: ['weather_requires_live_source']
    }, { precomputedRoute: direct, forceDecision: { decision: 'stable_answer', confidence: 0.95, llmRoute: direct } });
    assert.equal(resolved.route, 'llm');
    assert.equal(resolved.decision, 'stable_answer');
    assert.equal(resolved.source, 'llm_router');
});

test('hygiene guard: no keyword intent classifiers or classification caches in routed paths', async () => {
    const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    // Arg parsers are allowlisted (slot/argument extraction, not intent
    // classification): parseCurrentOfficeholderQuery,
    // parseGovernmentRoleQuery, parseFxPair, extractLocation,
    // extractSportsLeague, structuredEntityQuery.
    const allowlistedArgParsers = [
        'parseCurrentOfficeholderQuery', 'parseGovernmentRoleQuery', 'parseFxPair',
        'extractLocation', 'extractSportsLeague', 'structuredEntityQuery'
    ];
    assert.ok(allowlistedArgParsers.length >= 5);

    const structured = await read('api/_lib/structured-verticals.js');
    for (const banned of ['HN_INTENT_RE', 'SCHOLARLY_INTENT_RE', 'BIOMED_INTENT_RE', 'MUSIC_INTENT_RE', 'MOVIE_INTENT_RE', 'classifyTemporalScope', 'inferCategory']) {
        assert.ok(!structured.includes(banned), `structured-verticals must not contain ${banned}`);
    }

    for (const path of ['api/_lib/intent-separator.js', 'app/frontend-routing.js', 'api/search.js', 'api/chat-groq.js']) {
        const text = await read(path);
        for (const banned of ['INTENT_CACHE', 'FRONTEND_ROUTE_CACHE', 'FRONTEND_UNIVERSAL_CACHE']) {
            assert.ok(!text.includes(banned), `${path} must not contain ${banned}`);
        }
    }

    const search = await read('api/search.js');
    assert.ok(!/import \{[^}]*\binferCategory\b/.test(search), 'search.js must not import inferCategory');
    assert.ok(!search.includes("routerRoute ? routerRoute.requiredTools?.includes('markets') : /\\bprice\\b/"),
        'price-regex provider addition must be removed');
    assert.ok(!/isCurrentOrExecutiveQuery = !docsQuery && \(routerRoute \?/.test(search),
        'executive-regex provider addition must be removed');
    assert.ok(search.includes("llmRoute ? {} : classifyFreeLiveIntent"),
        'free-live classification must be reachable only router-down');
    assert.ok(search.includes('route: options.precomputedRoute || null'),
        'structured verticals must receive { route }');

    const chat = await read('api/chat-groq.js');
    assert.ok(chat.includes("llmRoute?.source === 'llm_router' && !isLlmRouterShadowEnabled()"),
        'legacy classifyRoutingDecision must be reachable only router-down/shadow');

    const rewriter = await read('api/_lib/query-rewriter.js');
    assert.ok(rewriter.indexOf("pre?.source === 'llm_router'") < rewriter.indexOf('classifySearchIntent(query, options.contextTurns)'),
        'rewriter route no-op must precede keyword classification');

    const temporal = await read('api/_lib/temporal-query-planner.js');
    assert.ok(temporal.indexOf('temporalPlanFromRoute(options.route') < temporal.indexOf('classifyTemporalScope(cleanQ'),
        'temporal route plan must precede keyword classification');

    const instant = await read('api/_lib/instant-fact-layer.js');
    assert.ok(!/export async function resolveInstantFact/.test(instant), 'dead resolveInstantFact must be removed');

    const currentFacts = await read('api/_lib/current-facts.js');
    assert.ok(!currentFacts.includes('searchItems'), 'current-facts must not read cached items');
    assert.ok(currentFacts.includes('runFreeLiveSearch'), 'current-facts must route live/no-cache');
});
