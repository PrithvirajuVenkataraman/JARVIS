import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    REALTIME_DOMAINS, REALTIME_DOMAIN_IDS, realtimeDomainOf, planRealtimeRequest,
    rankRealtimeEvidence, isSnippetDump, realtimeEvalMetrics
} from '../api/_lib/realtime-engine.js';
import { buildLocalCurrentSearchQueries } from '../api/_lib/local-events.js';
import { sanitizeLocalCurrentRequest } from '../api/_lib/llm-router.js';

const routeFor = (domain, place = 'Bengaluru') => ({
    source: 'llm_router',
    localCurrentRequest: {
        isLocalCurrentRequest: true, confidence: 0.95, domain,
        subject: `${domain.replace(/_/g, ' ')} status`, place, userArea: false, timeScope: 'today'
    },
    slots: { location: place }
});

test('registry covers every Tier-1 domain with providers, freshness and answer schema', () => {
    for (const id of ['weather', 'air_quality', 'earthquake', 'hazard', 'traffic', 'outage',
        'local_news', 'events', 'prices', 'opening_hours', 'sports', 'finance', 'transport', 'other']) {
        const config = REALTIME_DOMAINS[id];
        assert.ok(config, id);
        assert.ok(config.providers.length >= 2, id);
        assert.ok(config.freshnessMs > 0 && config.maxEvidenceAgeMs >= config.freshnessMs, id);
        assert.ok(config.answerFields.includes('source'), id);
        // Structured/feed providers precede search gap-fill where present.
        const kinds = config.providers.map(p => p.kind);
        const searchAt = kinds.indexOf('search');
        if (searchAt > 0) assert.ok(kinds.slice(0, searchAt).every(k => k !== 'search'), id);
    }
    assert.equal(REALTIME_DOMAIN_IDS.length, 14);
});

test('semantic router fields select domain; wording alone never does', () => {
    assert.equal(realtimeDomainOf(routeFor('traffic')), 'traffic');
    assert.equal(realtimeDomainOf({ verticalHint: 'sports' }), 'sports');
    assert.equal(realtimeDomainOf({ verticalHint: 'finance' }), 'finance');
    assert.equal(realtimeDomainOf({ integration: { categories: ['earthquakes'] } }), 'earthquake');
    assert.equal(realtimeDomainOf({}), null);
    for (const domain of ['sports', 'finance', 'transport']) {
        const sanitized = sanitizeLocalCurrentRequest({
            isLocalCurrentRequest: true, confidence: 0.9, domain,
            subject: 'live status', place: 'Bengaluru', userArea: false, timeScope: 'now'
        });
        assert.equal(sanitized.domain, domain);
    }
});

test('plan orders structured providers first and scopes search queries by registry suffix', () => {
    const plan = planRealtimeRequest(routeFor('hazard'), { placeLabel: 'Bengaluru', hasCoords: true });
    assert.equal(plan.providerOrder[0], 'nasa_eonet');
    assert.equal(plan.searchIsGapFill, true);
    const queries = buildLocalCurrentSearchQueries(routeFor('transport').localCurrentRequest, 'Bengaluru', { route: routeFor('transport') });
    assert.ok(queries.some(q => q.includes('Bengaluru') && q.includes('latest update')));
    assert.ok(queries.every(q => !/near me/i.test(q)));
});

test('ranking rejects stale, worldwide and other-place evidence; fresh official wins', () => {
    const nowMs = Date.parse('2026-12-31T12:00:00Z');
    const plan = planRealtimeRequest(routeFor('hazard'), { placeLabel: 'Bengaluru', hasCoords: true });
    const ranked = rankRealtimeEvidence([
        { title: 'Bengaluru flooding latest update', snippet: 'Bengaluru hazard status today', domain: 'example.gov', source: 'reliefweb', publishedAt: '2026-12-31T10:00:00Z', trusted: true },
        { title: 'Worldwide flooding statistics', snippet: 'Global totals worldwide', domain: 'example.com', publishedAt: '2026-12-31T11:00:00Z' },
        { title: 'Mumbai flooding update', snippet: 'Mumbai hazard today', domain: 'example.com', publishedAt: '2026-12-31T11:00:00Z' },
        { title: 'Bengaluru flooding old report', snippet: 'Bengaluru hazard', domain: 'example.com', publishedAt: '2026-12-01T11:00:00Z' },
        { title: 'Bengaluru hazard advisory', snippet: 'Bengaluru status', domain: 'news.example', source: 'google_news_rss', publishedAt: '2026-12-31T08:00:00Z' }
    ], plan, { nowMs });
    assert.equal(ranked.length, 2);
    assert.match(ranked[0].title, /latest update/);
    assert.ok(ranked[0].realtimeScore > ranked[1].realtimeScore);
});

test('100-query eval set covers all domains and metrics compute place/time, dump, latency', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/realtime-eval.json', import.meta.url), 'utf8'));
    assert.equal(fixture.cases.length, 100);
    assert.deepEqual([...new Set(fixture.cases.map(c => c.domain))].sort(), [...REALTIME_DOMAIN_IDS].sort());
    for (const testCase of fixture.cases) {
        assert.ok(testCase.query.includes(testCase.place), testCase.id);
        const plan = planRealtimeRequest(routeFor(testCase.domain, testCase.place), { placeLabel: testCase.place, hasCoords: true });
        assert.equal(plan.domain, testCase.domain);
        assert.ok(plan.providers.length >= 1);
    }
    const metrics = realtimeEvalMetrics(fixture.cases, fixture.cases.map((c, i) => ({
        id: c.id, placeOk: i < 90, timeOk: i < 95, snippetDump: i >= 98, latencyMs: 1000
    })));
    assert.equal(metrics.correctPlaceTimeRate, 0.9);
    assert.equal(metrics.snippetDumpRate, 0.02);
    assert.equal(metrics.meanLatencyMs, 1000);
});

test('snippet-dump detector catches page-copy dumps, accepts direct local answer', () => {
    const plan = planRealtimeRequest(routeFor('earthquake'), { placeLabel: 'Bengaluru', hasCoords: true });
    assert.equal(isSnippetDump('We show all earthquakes recorded within your chosen radius (25–500 km). ### Was there an earthquake near me today? - Check the timestamp of the most recent earthquake near your location.', plan), true);
    assert.equal(isSnippetDump('No — USGS recorded no M2.5+ earthquake within 300 km of Bengaluru today. [1]', plan), false);
});

test('entity-only domains need no place; place domains still do', async () => {
    const { resolveLocalCurrentTurn, isLocalCurrentFact } = await import('../api/_lib/local-events.js');
    for (const domain of ['sports', 'finance', 'opening_hours']) {
        const sanitized = sanitizeLocalCurrentRequest({
            isLocalCurrentRequest: true, confidence: 0.9, domain,
            subject: 'Named Entity status', place: '', userArea: false, timeScope: 'now'
        });
        assert.equal(sanitized?.domain, domain, domain);
        assert.equal(REALTIME_DOMAINS[domain].requiresPlace, false, domain);
        const resolved = await resolveLocalCurrentTurn({
            query: 'status',
            route: { source: 'llm_router', intents: ['x'], slots: { location: '' },
                localCurrentRequest: sanitized },
            userLocation: { latitude: 12.9, longitude: 77.6, label: 'Bengaluru' }
        });
        assert.equal(resolved.action, 'search', domain);
        assert.equal(resolved.placeLabel, '', domain);
        assert.ok(resolved.searchQueries.every(q => !q.includes('Bengaluru')), domain);
    }
    assert.equal(sanitizeLocalCurrentRequest({
        isLocalCurrentRequest: true, confidence: 0.9, domain: 'traffic',
        subject: 'traffic', place: '', userArea: false, timeScope: 'now'
    }), null);
    // Year boundary: 31 Dec fact is current on 1 Jan; undated is not proof.
    const scope = { domain: 'traffic', placeLabel: 'Bengaluru', temporalWindow: 'day' };
    assert.equal(isLocalCurrentFact(
        { value: 'Traffic in Bengaluru was slow on 31 Dec 2026.', quote: '' }, scope,
        { publishedAt: '2026-12-31T20:00:00Z' }, { nowMs: Date.parse('2027-01-01T02:00:00Z') }), true);
    assert.equal(isLocalCurrentFact(
        { value: 'Traffic in Bengaluru is slow.', quote: '' }, scope,
        { title: 'Bengaluru traffic page' }, { nowMs: Date.parse('2027-01-01T02:00:00Z') }), false);
});

test('ranking rejects undated and future-dated snippet copy', () => {
    const nowMs = Date.parse('2027-01-01T00:00:00Z');
    const plan = planRealtimeRequest(routeFor('traffic'), { placeLabel: 'Bengaluru' });
    const ranked = rankRealtimeEvidence([
        { title: 'Bengaluru traffic undated', snippet: 'Bengaluru traffic page copy' },
        { title: 'Bengaluru traffic future', snippet: 'Bengaluru traffic', publishedAt: '2027-06-01T00:00:00Z' },
        { title: 'Bengaluru traffic inferred', snippet: 'Bengaluru traffic', date: '2026-12-31', dateOrigin: 'inferred' },
        { title: 'Bengaluru traffic now', snippet: 'Bengaluru traffic moving', publishedAt: '2026-12-31T23:00:00Z' }
    ], plan, { nowMs });
    assert.deepEqual(ranked.map(s => s.title), ['Bengaluru traffic now']);
});
