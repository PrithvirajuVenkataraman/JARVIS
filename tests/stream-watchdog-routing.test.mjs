// Regression tests for the 2026-12-24 routing fixes:
//  - settled historical/overview explainers answer from model knowledge in
//    Auto mode (client route, server semantic bucket, evidence policy);
//  - plain-language explicit search commands and fresh requests trigger
//    search in text and in Converse Auto;
//  - uniform web-mode policy: Web Off toggle and prompt opt-out are hard
//    boundaries in both directions;
//  - MCP datetime_context resolves "City, Country" place forms.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyLookupIntent,
    decideFrontendRoute,
    isSettledHistoricalExplainerQuery,
    parseWebSearchDirective,
    requiresTurnSearch,
    resolveConverseWebMode
} from '../app/frontend-routing.js';
import { classifyQueryIntent, classifySemanticWebRoute } from '../api/_lib/intent-separator.js';
import { answerEvidencePolicy } from '../api/_lib/factual-answer.js';
import { clearMcpToolCaches, executeDatetimeContextTool } from '../api/_lib/mcp-tools.js';

const SETTLED = [
    'What is the Pearl Harbor incident?',
    'Explain the causes of the French Revolution',
    'What happened during the Cuban Missile Crisis?',
    'Describe the fall of the Berlin Wall',
    'What was the Great Depression?',
    'How did World War II start?',
    'Tell me about the Apollo 11 moon landing',
    'What is the Boston Tea Party?',
    'What is the Chernobyl disaster?',
    'What is the Watergate scandal?',
    'Who won World War II?'
];

const LIVE = [
    'Look up lithium batteries',
    'Can you look up lithium batteries for me?',
    'Google lithium batteries',
    'Search for the Webb telescope',
    "Today's top stories in India",
    'Will it rain in Bengaluru tomorrow?',
    'India vs Australia live score',
    'What is the weather in Chennai?',
    'Who won the match yesterday?',
    "What's happening with OpenAI?",
    'Search the web for the Pearl Harbor incident',
    'Look up the Pearl Harbor incident',
    'Latest news about Pearl Harbor memorial',
    'What are the opening hours of the Pearl Harbor memorial today?',
    'Who is the current prime minister of India?',
    'What is the price of bitcoin today?'
];

test('settled historical explainers route to the model in Auto (client and server)', () => {
    for (const q of SETTLED) {
        assert.equal(isSettledHistoricalExplainerQuery(q), true, q);
        const route = decideFrontendRoute(q, { webMode: 'auto' });
        assert.equal(route.requiresSources, false, `${q} -> ${route.route}/${route.reason}`);
        assert.notEqual(route.route, 'live_required', q);
        assert.equal(resolveConverseWebMode(q, 'auto'), 'off', q);
        assert.equal(classifySemanticWebRoute(q, { webMode: 'auto' }).bucket, 'NO_SEARCH', q);
        assert.equal(classifyQueryIntent(q).requiresLiveGrounding, false, q);
        const policy = answerEvidencePolicy({ message: q, webMode: 'auto' });
        assert.equal(policy.mode, 'model_knowledge', q);
        assert.equal(policy.required, false, q);
    }
    // Force mode still retrieves for the same settled subject.
    assert.equal(decideFrontendRoute(SETTLED[0], { webMode: 'force' }).route, 'live_required');
    assert.equal(answerEvidencePolicy({ message: SETTLED[0], webMode: 'force' }).required, true);
});

test('explicit and fresh requests trigger search in text and Converse Auto', () => {
    for (const q of LIVE) {
        assert.equal(isSettledHistoricalExplainerQuery(q), false, q);
        const lookup = classifyLookupIntent(q);
        assert.ok(['explicit', 'fresh'].includes(lookup), `${q} -> ${lookup}`);
        assert.equal(requiresTurnSearch(q, 'auto'), true, q);
        assert.equal(resolveConverseWebMode(q, 'auto'), 'force', q);
        const route = decideFrontendRoute(q, { webMode: 'auto' });
        assert.equal(route.requiresSources, true, `${q} -> ${route.route}/${route.reason}`);
    }
    assert.equal(parseWebSearchDirective('Look up lithium batteries')?.query, 'lithium batteries');
    assert.equal(parseWebSearchDirective('Can you look up lithium batteries for me?')?.query, 'lithium batteries');
    assert.equal(parseWebSearchDirective('Google lithium batteries')?.query, 'lithium batteries');
    assert.equal(parseWebSearchDirective('Search for the Webb telescope')?.query, 'the Webb telescope');
    // Idioms are not search commands.
    assert.notEqual(classifyLookupIntent('Look up at the sky'), 'explicit');
    assert.notEqual(classifyLookupIntent('What does search the web mean?'), 'explicit');
});

test('uniform web-mode policy: Off toggle and prompt opt-out are hard boundaries', () => {
    for (const q of LIVE) {
        assert.equal(requiresTurnSearch(q, 'off'), false, q);
        assert.equal(resolveConverseWebMode(q, 'off'), 'off', q);
        assert.notEqual(decideFrontendRoute(q, { webMode: 'off' }).route, 'live_required', q);
    }
    const optOut = 'Do not search the web. What is the Pearl Harbor incident?';
    assert.equal(classifyLookupIntent(optOut), 'offline');
    assert.equal(requiresTurnSearch(optOut, 'force'), false);
    assert.equal(resolveConverseWebMode(optOut, 'force'), 'off');
    assert.equal(decideFrontendRoute(optOut, { webMode: 'force' }).route, 'chat_direct');
    assert.equal(decideFrontendRoute('Explain eclipses without using the web.', { webMode: 'force' }).requiresSources, false);
});

test('conversational statements do not trigger search', () => {
    for (const q of ['Weather is lovely today.', 'What happened today?', 'What do you think about the weather today?', 'Web search is slow today.']) {
        assert.equal(classifyLookupIntent(q), 'conversation', q);
        assert.equal(decideFrontendRoute(q, { webMode: 'auto' }).requiresSources, false, q);
        assert.equal(resolveConverseWebMode(q, 'auto'), 'off', q);
    }
});

test('datetime_context resolves City, Country place forms', async () => {
    clearMcpToolCaches();
    const mockGeoFetch = async (url) => {
        if (String(url).includes('geocoding-api.open-meteo.com')) {
            return new Response(JSON.stringify({
                results: [{
                    name: 'Kathmandu', admin1: 'Bagmati Province', country: 'Nepal', country_code: 'NP',
                    population: 1442271, latitude: 27.70169, longitude: 85.3206, timezone: 'Asia/Kathmandu'
                }]
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('[]', { status: 200 });
    };
    const res = await executeDatetimeContextTool(
        { location: 'Kathmandu, Nepal' },
        { now: new Date('2026-12-07T12:00:00.000Z'), fetchFn: mockGeoFetch }
    );
    assert.equal(res.isError, false);
    assert.match(res.clock.timezone, /^Asia\/Katmandu$/); // Intl canonical spelling
    assert.match(res.clock.resolvedPlace, /Kathmandu/);
    clearMcpToolCaches();
});
