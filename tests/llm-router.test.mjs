import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
    REGISTERED_TOOLS,
    buildRouteCacheKey,
    buildRouterSystemPrompt, buildCompactRouterSystemPrompt,
    clearLlmRouterState,
    compareRouterVsLegacy,
    isAuthorizedTool,
    minimalDeterministicFallbackRoute,
    noteRouterProviderFailure,
    resolveRouterProviderState,
    routeWithLlm,
    sanitizeRequiredTools,
    shouldBypassRouter,
    validateRoutingDecision
} from '../api/_lib/llm-router.js';
import { answerEvidencePolicy } from '../api/_lib/factual-answer.js';
import { runResearch } from '../api/_lib/research-engine.js';
import { rewriteSearchPrompt } from '../api/_lib/query-rewriter.js';
import { classifyRetrievalDecision } from '../api/search.js';
import visionHandler from '../api/vision.js';
import { decideFrontendRoute } from '../app/frontend-routing.js';
import { classifyDocumentQueryMode } from '../app/document-rag.js';

function createMockRes() {
    return Object.assign(new EventEmitter(), {
        headers: {},
        chunks: [],
        statusCode: 200,
        writableEnded: false,
        setHeader(k, v) { this.headers[k] = v; },
        status(code) { this.statusCode = code; return this; },
        json(data) { this.data = data; this.writableEnded = true; return this; },
        write(chunk) { this.chunks.push(chunk); },
        end() { this.writableEnded = true; }
    });
}

test('Centralized LLM router validates strict JSON schema and rejects unregistered tools', async () => {
    clearLlmRouterState();
    assert.ok(REGISTERED_TOOLS.includes('web_search'));
    assert.equal(isAuthorizedTool('web_search'), true);
    assert.equal(isAuthorizedTool('exec_shell'), false);
    assert.deepEqual(
        sanitizeRequiredTools(['web_search', 'rm_rf', 'code_interpreter', 'web_search', 'eval']),
        ['web_search', 'code_interpreter']
    );

    const invalid = validateRoutingDecision(null, 'test');
    assert.equal(invalid.valid, false);

    const missingIntent = validateRoutingDecision({ strategy: 'live_web' }, 'test');
    assert.equal(missingIntent.valid, false);

    const checked = validateRoutingDecision({
        intent: 'compare current EV prices and generate summary python script',
        intents: ['market comparison', 'python scripting'],
        strategy: 'hybrid_live_llm',
        answerScope: 'comparison',
        entities: [{ name: 'BYD Seal', type: 'product', roleOrContext: 'EV sedan' }],
        requiredTools: ['web_search', 'shell_exec', 'code_interpreter', 'eval'],
        retrievalRequired: true,
        freshness: 'current',
        temporalWindow: 'month',
        verticalHint: 'vehicles',
        slots: { location: 'India', make: 'BYD', model: 'Seal' },
        documentScope: 'none',
        visionLane: 'none',
        complexity: 'deep',
        standaloneQuery: 'Compare BYD Seal price in India and write a Python table script',
        searchQueries: ['BYD Seal price India 2026', 'BYD Seal specs review']
    }, 'compare byd seal and write python script');

    assert.equal(checked.valid, true);
    assert.equal(checked.decision.strategy, 'hybrid_live_llm');
    assert.deepEqual(checked.decision.requiredTools, ['web_search', 'code_interpreter']);
    assert.equal(checked.decision.slots.make, 'BYD');
    assert.equal(checked.decision.slots.model, 'Seal');
});

test('semantic incumbent routing keeps historical scope and redacts private prior turns', async () => {
    clearLlmRouterState();
    const contact = 'synthetic.person@example.net';
    const adapter = async ({ prompt }) => {
        assert.doesNotMatch(prompt, /synthetic\.person@example\.net/u);
        assert.match(prompt, /Harbor Robotics/u);
        const historical = /2010/.test(JSON.parse(prompt).query || '');
        return historical
            ? { intent: 'identify past role holder', strategy: 'direct_chat', freshness: 'historical', answerScope: 'narrow_fact',
                slots: { office: { role: 'CTO', jurisdiction: 'Harbor Robotics' } },
                temporal: { anchorYear: 2010 }, standaloneQuery: 'Who was the CTO of Harbor Robotics in 2010?' }
            : { intent: 'identify role holder', strategy: 'live_web', freshness: 'current', answerScope: 'narrow_fact',
                retrievalRequired: true, requiredTools: ['web_search'],
                evidence: { required: true, mode: 'retrieved_passages', claim: 'current CTO', facets: ['current CTO'], sourcePolicy: 'official' },
                slots: { office: { role: 'CTO', jurisdiction: 'Harbor Robotics' } },
                standaloneQuery: 'Who is the current CTO of Harbor Robotics?', searchQueries: ['current CTO Harbor Robotics'] };
    };
    const options = { adapter, webMode: 'auto', context: [{ user: `Harbor Robotics, contact ${contact}`, ai: 'Thanks.' }] };
    const current = await routeWithLlm('Who leads the engineering organization there?', options);
    assert.equal(current.strategy, 'live_web');
    const historical = await routeWithLlm('Who led engineering there in 2010?', options);
    assert.equal(historical.strategy, 'direct_chat');
});

test('routeWithLlm routes via mocked provider adapter, enforces webMode controls, and passes history + attachment metadata', async () => {
    clearLlmRouterState();
    const seenPayloads = [];
    const adapter = async ({ prompt }) => {
        const parsedPrompt = JSON.parse(prompt);
        seenPayloads.push(parsedPrompt);
        const wantsSummary = /summary|summarize|contract|pdf/i.test(parsedPrompt.query || '');
        return {
            intent: wantsSummary ? 'exhaustive document summary' : 'follow-up latest news on that company',
            intents: wantsSummary ? ['document summarization'] : ['entity resolution', 'latest news'],
            strategy: wantsSummary ? 'document_rag' : 'live_web',
            answerScope: 'overview',
            entities: wantsSummary ? [] : [{ name: 'OpenAI', type: 'company', roleOrContext: 'from history' }],
            requiredTools: wantsSummary ? ['document_qa'] : ['web_search', 'web_fetch'],
            retrievalRequired: !wantsSummary,
            freshness: wantsSummary ? 'none' : 'recent',
            temporalWindow: wantsSummary ? 'none' : 'week',
            verticalHint: wantsSummary ? 'other' : 'technology',
            slots: { location: '' },
            documentScope: wantsSummary && parsedPrompt.attachments?.length ? 'exhaustive' : 'none',
            visionLane: 'none',
            complexity: 'standard',
            standaloneQuery: wantsSummary ? 'Summarize q3-report.pdf' : 'OpenAI latest announcements this week',
            searchQueries: wantsSummary ? [] : ['OpenAI latest announcements', 'OpenAI news this week']
        };
    };

    const route = await routeWithLlm('what happened with them this week?', {
        adapter,
        sessionId: 'sess-alpha',
        context: [
            { role: 'user', content: 'Tell me about OpenAI' },
            { role: 'assistant', content: 'OpenAI is an AI research organization.' }
        ],
        attachments: [{ name: 'q3-report.pdf', mimeType: 'application/pdf', charCount: 4200, kind: 'document' }]
    });

    assert.equal(route.source, 'llm_router');
    assert.equal(route.strategy, 'live_web');
    assert.equal(route.retrievalRequired, true);
    assert.equal(route.documentScope, 'pinpoint');
    assert.equal(route.apiCalls, 1);
    assert.equal(seenPayloads[0].history.length, 2);
    assert.equal(seenPayloads[0].attachments[0].name, 'q3-report.pdf');

    const docRoute = await routeWithLlm('Summarize the attached pdf contract', {
        adapter,
        sessionId: 'sess-alpha',
        attachments: [{ name: 'contract.pdf', mimeType: 'application/pdf', charCount: 14200, kind: 'document' }]
    });
    assert.equal(docRoute.strategy, 'document_rag');
    assert.equal(docRoute.documentScope, 'exhaustive');

    // Realtime policy: same session + history routes fresh, never a cache hit
    const cached = await routeWithLlm('what happened with them this week?', {
        adapter,
        sessionId: 'sess-alpha',
        context: [
            { role: 'user', content: 'Tell me about OpenAI' },
            { role: 'assistant', content: 'OpenAI is an AI research organization.' }
        ],
        attachments: [{ name: 'q3-report.pdf', mimeType: 'application/pdf', charCount: 4200, kind: 'document' }]
    });
    assert.equal(cached.cacheHit, undefined);
    assert.equal(cached.apiCalls, 1);

    // Different session MUST NOT reuse context-bound cache if history differs (cache isolation)
    const otherSession = await routeWithLlm('what happened with them this week?', {
        adapter,
        sessionId: 'sess-beta',
        context: [{ role: 'user', content: 'Tell me about Anthropic' }],
        attachments: []
    });
    assert.equal(otherSession.cacheHit, undefined);
    assert.equal(otherSession.apiCalls, 1);

    // Deterministic webMode=off control overrides retrievalRequired without breaking valid schema
    const offlineRoute = await routeWithLlm('latest announcements for OpenAI', {
        adapter,
        webMode: 'off',
        bypassCache: true
    });
    assert.equal(offlineRoute.retrievalRequired, false);
    assert.equal(offlineRoute.strategy, 'direct_chat');
    assert.equal(offlineRoute.webDisabled, true);
    assert.ok(!offlineRoute.requiredTools.includes('web_search'));
});

test('routeWithLlm handles slash command bypass, configurable timeouts, Groq->Gemini failover, invalid schema, and 429 exhaustion', async () => {
    clearLlmRouterState();

    // Explicit slash commands skip LLM classification completely (0 API calls)
    const slash = await routeWithLlm('/clear', {
        adapter: async () => assert.fail('Slash command must bypass LLM router')
    });
    assert.equal(slash.apiCalls, 0);
    assert.equal(slash.bypassReason, 'explicit_slash_command');
    assert.equal(shouldBypassRouter('/help').bypass, true);

    // Timeout on slow primary provider fails over to fast secondary provider
    const callOrder = [];
    const recovered = await routeWithLlm('Current weather in Tokyo', {
        bypassCache: true,
        timeoutMs: 250,
        providers: [
            { name: 'groq', key: 'g-test', model: 'openai/gpt-oss-20b' },
            { name: 'gemini', key: 'm-test', model: 'gemini-2.5-flash-lite' }
        ],
        adapter: async ({ provider, signal }) => {
            callOrder.push(provider.name);
            if (provider.name === 'groq') {
                return await new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => {
                        const err = new Error('timeout');
                        err.name = 'AbortError';
                        reject(err);
                    }, { once: true });
                });
            }
            return {
                intent: 'live weather forecast lookup',
                intents: ['weather'],
                strategy: 'live_web',
                answerScope: 'narrow_fact',
                entities: [{ name: 'Tokyo', type: 'place', roleOrContext: 'city' }],
                requiredTools: ['weather', 'web_search'],
                retrievalRequired: true,
                freshness: 'current',
                temporalWindow: 'day',
                verticalHint: 'weather',
                slots: { location: 'Tokyo' },
                documentScope: 'none',
                visionLane: 'none',
                complexity: 'instant',
                standaloneQuery: 'Tokyo current weather',
                searchQueries: ['Tokyo weather today']
            };
        }
    });
    assert.deepEqual(callOrder, ['groq', 'gemini']);
    assert.equal(recovered.source, 'llm_router');
    assert.equal(recovered.provider, 'gemini');
    assert.equal(recovered.slots.location, 'Tokyo');

    // Rate-limit (429) exhaustion + invalid schema fall back gracefully to minimal deterministic fallback
    const exhausted = await routeWithLlm('Summarize quarterly earnings PDF', {
        bypassCache: true,
        attachments: [{ name: 'earnings.pdf', mimeType: 'application/pdf', charCount: 9000 }],
        providers: [
            { name: 'groq', key: 'g-429', model: 'openai/gpt-oss-20b' },
            { name: 'gemini', key: 'm-bad', model: 'gemini-2.5-flash-lite' }
        ],
        adapter: async ({ provider }) => {
            if (provider.name === 'groq') {
                const err = new Error('rate limited');
                err.status = 429;
                throw err;
            }
            return { broken: 'missing_required_fields' };
        }
    });
    assert.equal(exhausted.source, 'minimal_fallback');
    assert.equal(exhausted.strategy, 'document_rag');
    assert.equal(exhausted.apiCalls, 3, 'primary providers plus one compact semantic retry inside the total budget');

    const minFallback = minimalDeterministicFallbackRoute('Analyze photo', { images: ['abc'], webMode: 'force' });
    assert.equal(minFallback.strategy, 'vision_qa');
    assert.ok(minFallback.requiredTools.includes('vision_qa'));
});

test('Downstream pipeline (search, research-engine, query-rewriter, factual-answer, vision, doc-rag, frontend) consumes centralized route cleanly', async () => {
    const precomputedRoute = {
        source: 'llm_router',
        intent: 'company overview and recent developments',
        intents: ['company research', 'latest news'],
        strategy: 'live_web',
        answerScope: 'overview',
        entities: [{ name: 'Stripe', type: 'company', roleOrContext: 'payments company' }],
        requiredTools: ['web_search'],
        retrievalRequired: true,
        freshness: 'recent',
        temporalWindow: 'month',
        verticalHint: 'finance',
        slots: { location: '', assetOrTicker: '' },
        documentScope: 'exhaustive',
        visionLane: 'math_diagram',
        complexity: 'standard',
        standaloneQuery: 'Stripe company overview and recent news 2026',
        searchQueries: ['Stripe company overview', 'Stripe recent news 2026']
    };

    // factual-answer honors precomputedRoute without running legacy regex
    const ev = answerEvidencePolicy({ message: 'tell me about Stripe', webMode: 'auto', precomputedRoute });
    assert.equal(ev.required, true);
    assert.equal(ev.mode, 'retrieved_passages');

    // query-rewriter reuses router searchQueries with 0 extra LLM calls
    const rw = await rewriteSearchPrompt('tell me about them', { precomputedRoute });
    assert.equal(rw.rewrittenBy, 'centralized_llm_router');
    assert.deepEqual(rw.searchQueries.map(q => q.query), ['Stripe company overview', 'Stripe recent news 2026']);

    // research-engine honors precomputedRoute searchQueries instead of invoking duplicate planResearch LLM call
    const seenCandidates = [];
    const seenOpts = [];
    const passage1 = 'Stripe is a payments company that processes online payments globally and provides treasury features to businesses.';
    const passage2 = 'Recent Stripe company news in 2026 includes expanded treasury services and strong payment volume growth.';
    const researchResult = await runResearch(
        'tell me about them',
        {
            context: [{ role: 'user', content: 'How does Stripe make money?' }],
            precomputedRoute
        },
        {
            search: async (candidate, opts) => {
                seenCandidates.push(candidate);
                seenOpts.push(opts);
                return [
                    { title: 'Stripe company overview', url: 'https://example.com/stripe', snippet: passage1, extract: passage1, pageFetched: true, source: 'web', publishedAt: '2026-10-01' },
                    { title: 'Stripe company recent news 2026', url: 'https://news.example.com/stripe', snippet: passage2, extract: passage2, pageFetched: true, source: 'web', publishedAt: '2026-11-01' }
                ];
            },
            extract: async (url) => ({ url, bodyText: `${passage1} ${passage2}`, extractor: 'mock' }),
            generate: async ({ requirements, sources, onAttempt }) => {
                const reqId = requirements[0]?.id || 'r1';
                onAttempt?.({ outcome: 'success', model: 'mock-model', provider: 'groq' });
                return {
                    facts: [
                        { id: 'f1', requirementId: reqId, value: passage1, sourceId: sources.find(source => source.url === 'https://example.com/stripe')?.id, quote: passage1 },
                        { id: 'f2', requirementId: requirements[1]?.id || 'r2', value: passage2, sourceId: sources.find(source => source.url === 'https://news.example.com/stripe')?.id, quote: passage2 }
                    ],
                    gaps: []
                };
            }
        }
    );
    assert.ok(seenCandidates.includes('Stripe company overview'), `Expected router search query to execute, got ${JSON.stringify(seenCandidates)}`);
    assert.equal(seenOpts[0].query, 'Stripe company overview and recent news 2026');
    assert.equal(seenOpts[0].precomputedRoute.source, 'llm_router');
    assert.ok(researchResult.facts.some(fact => fact.value.includes('Stripe')), JSON.stringify({ content: researchResult.content, facts: researchResult.facts, coverage: researchResult.research.coverage }));
    assert.ok(researchResult.content.includes('Stripe'));

    // search.js classifyRetrievalDecision uses centralized LLM router when adapter is passed
    const searchDecision = await classifyRetrievalDecision('why was it late?', {
        context: [{ role: 'user', content: 'Caltrain schedule today' }],
        adapter: async () => ({
            intent: 'transit delay check',
            strategy: 'live_web',
            answerScope: 'narrow_fact',
            retrievalRequired: true,
            freshness: 'current',
            verticalHint: 'places',
            slots: { location: 'San Francisco' },
            standaloneQuery: 'Caltrain delays today',
            searchQueries: ['Caltrain delays today']
        })
    });
    assert.equal(searchDecision.decision, 'needs_live_search');
    assert.equal(searchDecision.llmRoute.standaloneQuery, 'Caltrain delays today');

    // app/document-rag.js & app/frontend-routing.js respect router contracts
    assert.equal(classifyDocumentQueryMode('Summarize the risks', { llmRoute: precomputedRoute }), 'exhaustive');
    const feDeferred = decideFrontendRoute('any natural language query', { deferSemanticRoutingToBackend: true });
    assert.equal(feDeferred.route, 'chat_direct');
    assert.equal(feDeferred.reason, 'backend_llm_router');

    // shadow comparison utility
    const diff = compareRouterVsLegacy(precomputedRoute, { strategy: 'direct' });
    assert.equal(diff.agreedLiveDecision, false);
    assert.equal(diff.llmStrategy, 'live_web');

    // api/vision.js honors precomputed visionLane hint from centralized router cleanly
    const origVisionEnv = { GROQ_API_KEY: process.env.GROQ_API_KEY, GEMINI_API_KEY: process.env.GEMINI_API_KEY };
    delete process.env.GROQ_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
        const req = Object.assign(new EventEmitter(), {
            method: 'POST',
            headers: { host: 'localhost', 'content-type': 'application/json' },
            socket: { remoteAddress: '127.0.0.1' },
            body: {
                task: 'describe',
                visionLane: 'math_diagram',
                prompt: 'check this',
                mimeType: 'image/png',
                imageBase64: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1sAAAAASUVORK5CYII=', 'base64').toString('base64')
            }
        });
        const res = createMockRes();
        await visionHandler(req, res);
        // Without credentials returns structured error (not 500 crash), confirming visionLane parsing stayed safe
        assert.ok([200, 400, 503].includes(res.statusCode));
    } finally {
        if (origVisionEnv.GROQ_API_KEY) process.env.GROQ_API_KEY = origVisionEnv.GROQ_API_KEY;
        if (origVisionEnv.GEMINI_API_KEY) process.env.GEMINI_API_KEY = origVisionEnv.GEMINI_API_KEY;
    }
});

test('batch5: router timeout is a total cap across providers, not per-provider stacking', async () => {
    clearLlmRouterState();
    const attemptTimeouts = [];
    const hangUntilAbort = ({ signal, timeoutMs }) => new Promise((_, reject) => {
        attemptTimeouts.push(timeoutMs);
        signal.addEventListener('abort', () => {
            const err = new Error('timeout');
            err.name = 'AbortError';
            reject(err);
        }, { once: true });
    });
    const result = await routeWithLlm('Current weather in Tokyo', {
        bypassCache: true,
        timeoutMs: 300,
        providers: [
            { name: 'groq', key: 'g-slow', model: 'openai/gpt-oss-20b' },
            { name: 'gemini', key: 'm-slow', model: 'gemini-2.5-flash-lite' }
        ],
        adapter: hangUntilAbort
    });
    assert.equal(result.apiCalls, 2, 'both providers still get a share of the budget');
    assert.ok(attemptTimeouts[0] > 150 && attemptTimeouts[0] <= 180,
        `first provider gets 60% of the total 300ms budget (got ${attemptTimeouts[0]}ms)`);
    assert.ok(attemptTimeouts[1] > 0 && attemptTimeouts[1] < attemptTimeouts[0],
        `second provider gets only the remaining share, not a fresh 300ms (got ${attemptTimeouts[1]}ms)`);
    assert.ok(attemptTimeouts[0] + attemptTimeouts[1] <= 301,
        `provider shares stay inside the total 300ms cap allowing 1ms timer granularity (got ${attemptTimeouts.join('+')}ms)`);
    assert.equal(result.source, 'minimal_fallback');
});

test('batch5: web-off validation keeps places/self-location signal, strips execution tools', () => {
    const checked = validateRoutingDecision({
        intent: 'nearby coffee',
        intents: ['nearby coffee'],
        strategy: 'live_web',
        answerScope: 'overview',
        entities: [],
        requiredTools: ['nearby_places', 'web_search'],
        retrievalRequired: true,
        freshness: 'current',
        verticalHint: 'general',
        slots: { location: '' },
        standaloneQuery: 'coffee near me',
        searchQueries: ['coffee near me'],
        selfLocationRequest: { isSelfLocationRequest: false, confidence: 0 },
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'coffee', constraints: [], area: '', openNow: false, followUpOfPreviousPlaces: false }
    }, 'coffee near me', { webMode: 'off' });
    assert.equal(checked.valid, true);
    assert.equal(checked.decision.verticalHint, 'places', 'semantic places signal survives web off');
    assert.equal(checked.decision.placeRequest.isLocalPlaceRequest, true);
    assert.ok(!checked.decision.requiredTools.includes('nearby_places'));
    assert.ok(!checked.decision.requiredTools.includes('web_search'));
    assert.equal(checked.decision.retrievalRequired, false);
    assert.equal(checked.decision.webDisabled, true);
});

test('B9 realtime routing re-routes identical and diverging messages every turn', async () => {
    clearLlmRouterState();
    let calls = 0;
    const adapter = async ({ prompt }) => {
        calls++;
        const query = JSON.parse(prompt).query || '';
        return {
            intent: query.includes('stock') ? 'stock lookup' : 'weather lookup',
            strategy: 'live_web',
            freshness: 'current',
            standaloneQuery: query.slice(-40)
        };
    };
    // Anonymous stateless requests share the cache, so two long messages
    // identical for the first 1200+ chars but diverging afterwards must
    // not collide (the old key truncated the message at 1200 chars).
    const prefix = 'context '.repeat(200);
    const weather = await routeWithLlm(`${prefix}what is the weather in Tokyo?`, { adapter });
    const stock = await routeWithLlm(`${prefix}what is the stock price today?`, { adapter });
    assert.equal(calls, 2, 'messages diverging past the old 1200-char truncation re-route');
    assert.equal(weather.intent, 'weather lookup');
    assert.equal(stock.intent, 'stock lookup');
    const weatherAgain = await routeWithLlm(`${prefix}what is the weather in Tokyo?`, { adapter });
    assert.equal(calls, 3, 'identical full message re-routes live, never a cache hit');
    assert.equal(weatherAgain.cacheHit, undefined);

    // Same for context: turns were truncated to 160 chars in the old key
    // (and 900 in the prompt summary), so a scoped session whose history
    // diverges only after that must re-route.
    const historyPrefix = 'history '.repeat(150);
    const scoped = suffix => ({
        adapter,
        cacheScope: 'sess-b9',
        context: [{ role: 'user', content: `${historyPrefix}${suffix}` }]
    });
    await routeWithLlm('what about them?', scoped('Alpha Corporation'));
    await routeWithLlm('what about them?', scoped('Beta Corporation'));
    assert.equal(calls, 5, 'context diverging past the old 160-char truncation re-routes');
    await routeWithLlm('what about them?', scoped('Alpha Corporation'));
    assert.equal(calls, 6, 'identical full context re-routes live, never a cache hit');

    // The stored key is a bare digest: no message/context plaintext.
    const emptyInfo = { turns: [], attachmentMeta: [], imageCount: 0 };
    const keyA = buildRouteCacheKey(`${prefix}SecretSuffixAlpha`, emptyInfo, {});
    const keyB = buildRouteCacheKey(`${prefix}SecretSuffixBeta`, emptyInfo, {});
    assert.match(keyA, /^[0-9a-f]{64}$/);
    assert.notEqual(keyA, keyB);
    assert.ok(!keyA.includes('SecretSuffix'));
    assert.equal(keyA, buildRouteCacheKey(`${prefix}SecretSuffixAlpha`, emptyInfo, {}));
});


test('named-business facts always live-search before model, never nearby list unless asked', async () => {
    const prompt = buildRouterSystemPrompt();
    assert.match(prompt, /Named-business facts ALWAYS live-search first/);
    assert.match(prompt, /businessFactRequest/);
    assert.match(prompt, /what should I order there/);
    assert.match(prompt, /NOT a nearby-places list/);

    // Semantic paraphrases (router output simulated): even if the router
    // model wrongly picks direct_chat, validation must force live_web.
    const cases = [
        ['It is not Mangnaask, it is Megna. What is Megna Foods famous for serving?', 'signature'],
        ['What should I order at Megna Foods?', 'menu'],
        ['How much is a meal at Megna Foods?', 'price'],
        ['When does Megna Foods shut?', 'hours'],
        ['Is Megna Foods worth going to, what do people say?', 'reviews']
    ];
    for (const [message, factType] of cases) {
        const checked = validateRoutingDecision({
            intent: 'named business fact', intents: ['named business fact'],
            strategy: 'direct_chat', answerScope: 'overview', entities: [{ name: 'Megna Foods', type: 'company', roleOrContext: 'restaurant in Bangalore' }],
            requiredTools: ['nearby_places'], retrievalRequired: false, freshness: 'none', verticalHint: 'general',
            slots: { location: 'Bangalore' }, standaloneQuery: message,
            searchQueries: [`Megna Foods Bangalore ${factType}`],
            selfLocationRequest: { isSelfLocationRequest: false, confidence: 0 },
            businessFactRequest: { isNamedBusinessFactRequest: true, confidence: 0.93, businessName: 'Megna Foods', factType },
            placeRequest: { isLocalPlaceRequest: true, confidence: 0.5, category: 'restaurant', constraints: [], area: '', openNow: false, followUpOfPreviousPlaces: false }
        }, message, {});
        assert.equal(checked.valid, true, message);
        assert.equal(checked.decision.strategy, 'live_web', message);
        assert.equal(checked.decision.retrievalRequired, true, message);
        assert.equal(checked.decision.evidenceRequired, true, message);
        assert.equal(checked.decision.needsWebReason, 'mutable_fact', message);
        assert.ok(checked.decision.requiredTools.includes('web_search'), message);
        assert.ok(!checked.decision.requiredTools.includes('nearby_places'), `no nearby list: ${message}`);
        assert.equal(checked.decision.businessFactRequest.businessName, 'Megna Foods');
    }

    // Genuine both-intent: places signal at least as confident keeps nearby.
    const both = validateRoutingDecision({
        intent: 'nearby restaurants and Megna signature', intents: ['nearby restaurants', 'named business fact'],
        strategy: 'direct_chat', answerScope: 'narrow_fact', entities: [],
        requiredTools: [], retrievalRequired: false, freshness: 'current', verticalHint: 'places',
        slots: { location: '' }, standaloneQuery: 'restaurants near me and Megna Foods signature dish',
        searchQueries: ['Megna Foods signature dish'],
        businessFactRequest: { isNamedBusinessFactRequest: true, confidence: 0.8, businessName: 'Megna Foods', factType: 'signature' },
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.92, category: 'restaurant', constraints: [], area: '', openNow: false, followUpOfPreviousPlaces: false }
    }, 'restaurants near me and what is Megna Foods famous for?', {});
    assert.equal(both.decision.strategy, 'live_web');
    assert.ok(both.decision.requiredTools.includes('nearby_places'));
    assert.ok(both.decision.requiredTools.includes('web_search'));

    // Explicit web-off still wins: signal kept, execution stripped.
    const off = validateRoutingDecision({
        intent: 'named business fact', intents: ['named business fact'], strategy: 'live_web',
        answerScope: 'narrow_fact', entities: [], requiredTools: ['web_search'], retrievalRequired: true,
        freshness: 'current', verticalHint: 'places', slots: { location: '' },
        standaloneQuery: 'Megna Foods signature dish', searchQueries: ['Megna Foods signature dish'],
        businessFactRequest: { isNamedBusinessFactRequest: true, confidence: 0.93, businessName: 'Megna Foods', factType: 'signature' },
        placeRequest: { isLocalPlaceRequest: false, confidence: 0.1, category: 'restaurant', constraints: [], area: '', openNow: false, followUpOfPreviousPlaces: false }
    }, 'What is Megna Foods famous for?', { webMode: 'off' });
    assert.equal(off.decision.businessFactRequest.isNamedBusinessFactRequest, true);
    assert.equal(off.decision.retrievalRequired, false);
    assert.ok(!off.decision.requiredTools.includes('web_search'));

    // Voice/conversational turns retain the business-fact route
    // because the router decision is honored in full (Megna in Converse).
    const { readFile } = await import('node:fs/promises');
    const chat = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.match(chat, /businessFactSignal/);
    // No probe-only discard: conversational/voice router decisions are
    // honored in full, business facts included.
    assert.doesNotMatch(chat, /routerProbeOnly|probeRestore/);
    assert.match(chat, /businessFactActionable\s*\n?\s*\|\| \(Array\.isArray\(llmRoute\?\.intents\)/);
});

test('expanded router schema sanitizes strictly and derives legacy fields', () => {
    const checked = validateRoutingDecision({
        intent: 'weather and markets', strategy: 'live_web', answerScope: 'narrow_fact',
        retrievalRequired: true, freshness: 'current', temporalWindow: 'day', verticalHint: 'weather',
        evidence: { required: true, mode: 'retrieved_passages', claim: 'conditions now', facets: ['temperature', 'temperature', 'alerts'], sourcePolicy: 'official' },
        structuredVerticals: ['weather', 'finance', 'bogus', 'weather'],
        toolRequests: [
            { name: 'weather', args: { location: 'Fixture City', evil: { nested: true } }, terminal: true },
            { name: 'markets', args: { assetOrTicker: 'FIX' }, terminal: false },
            { name: 'shell_exec', args: {}, terminal: true }
        ],
        integration: { categories: ['weather', 'economics', 'bogus'], providerHint: 'Fixture-Provider', geography: { countries: ['in', 'IND', 'us'], regions: ['in-tn', 'bad region'], source: 'query' } },
        temporal: { anchorDate: '2026-02-30', anchorYear: 2026, rangeStart: '2026-12-10', rangeEnd: '2026-12-01', timeZone: 'Not/AZone' },
        userDirective: 'none', sourceOnly: false, locationDependent: false, escalationAllowed: false,
        personProfile: true, workAttribution: true,
        slots: { location: 'Fixture City', office: { role: 'CTO', jurisdiction: 'Fixture Org' }, work: { kind: 'song', facet: 'lyricist' } },
        standaloneQuery: 'weather and markets', searchQueries: ['fixture weather']
    }, 'near me latest weather and price', { webMode: 'auto' });
    const d = checked.decision;
    assert.deepEqual(d.structuredVerticals, ['weather', 'finance']);
    assert.deepEqual(d.requiredTools, ['web_search', 'weather', 'markets']);
    assert.equal(d.localCurrentRequest?.domain, 'weather');
    assert.equal(d.localCurrentRequest?.place, 'Fixture City');
    assert.equal(d.toolRequests[0].terminal, true);
    assert.deepEqual(d.toolRequests[0].args, { location: 'Fixture City' });
    assert.deepEqual(d.integration.categories, ['weather', 'economics']);
    assert.equal(d.integration.providerHint, 'fixture-provider');
    assert.deepEqual(d.integration.geography, { countries: ['IN', 'US'], regions: ['IN-TN'], source: 'query' });
    assert.equal(d.temporal.anchorDate, '');
    assert.equal(d.temporal.rangeStart, '2026-12-01');
    assert.equal(d.temporal.rangeEnd, '2026-12-10');
    assert.equal(d.temporal.timeZone, '');
    // Router-vs-keyword conflict: wording is location/latest flavoured,
    // router said not location-dependent and no escalation. Router wins.
    assert.equal(d.locationDependent, false);
    assert.equal(d.escalationAllowed, false);
    assert.equal(d.personProfile, true);
    assert.equal(d.workAttribution, true);
    assert.deepEqual(d.slots.office, { role: 'CTO', jurisdiction: 'Fixture Org' });
    assert.deepEqual(d.slots.work, { kind: 'song', facet: 'lyricist' });
    assert.deepEqual(d.evidence.facets, ['temperature', 'alerts']);

    const optOut = validateRoutingDecision({
        intent: 'explain', strategy: 'live_web', retrievalRequired: true, requiredTools: ['web_search', 'weather', 'music_theory'],
        userDirective: 'opt_out', standaloneQuery: 'explain', searchQueries: ['explain']
    }, 'search the web for this', { webMode: 'auto' }).decision;
    assert.equal(optOut.strategy, 'direct_chat');
    assert.equal(optOut.retrievalRequired, false);
    assert.deepEqual(optOut.requiredTools, ['music_theory']);
    assert.equal(optOut.webDisabled, true);

    const sourceOnly = validateRoutingDecision({
        intent: 'verify claim', strategy: 'direct_chat', retrievalRequired: false,
        evidence: { required: false, mode: 'model_knowledge', claim: 'fixture claim', facets: [], sourcePolicy: 'source_only' },
        standaloneQuery: 'fixture claim', searchQueries: []
    }, 'just answer from memory', { webMode: 'auto' }).decision;
    assert.equal(sourceOnly.sourceOnly, true);
    assert.equal(sourceOnly.retrievalRequired, true);
    assert.equal(sourceOnly.evidence.mode, 'retrieved_passages');
    assert.ok(sourceOnly.requiredTools.includes('web_search'));

    const fallback = minimalDeterministicFallbackRoute('latest weather near me, who is the president?', { webMode: 'auto' });
    assert.deepEqual(fallback.requiredTools, []);
    assert.deepEqual(fallback.toolRequests, []);
    assert.equal(fallback.locationDependent, false);
    assert.equal(fallback.escalationAllowed, false);
    assert.deepEqual(fallback.slots.office, { role: '', jurisdiction: '' });
    const prompt = buildRouterSystemPrompt();
    for (const field of ['evidence', 'structuredVerticals', 'toolRequests', 'integration', 'temporal', 'userDirective', 'sourceOnly', 'locationDependent', 'escalationAllowed', 'personProfile', 'workAttribution', 'integration_lookup', 'weather', 'markets', 'verify', 'music_theory']) {
        assert.match(prompt, new RegExp(field), field);
    }
});

test('trivial social greetings bypass routeWithLlm only when webMode is explicitly off and ungrounded', () => {
    for (const msg of ['hi', 'Hello!', 'Thanks JARVIS', 'good morning', 'Say hello in one sentence.']) {
        const res = shouldBypassRouter(msg, { webMode: 'off' });
        assert.equal(res.bypass, true, `Expected bypass for "${msg}" with webMode=off`);
        assert.equal(res.reason, 'trivial_social_web_off');
    }
    assert.equal(shouldBypassRouter('Say hello in one sentence.', { webMode: 'auto' }).bypass, false);
    assert.equal(shouldBypassRouter('hello', { webMode: 'off', isWebForced: true }).bypass, false);
    assert.equal(shouldBypassRouter('hello', { webMode: 'off', images: [{ data: 'x' }] }).bypass, false);
    assert.equal(shouldBypassRouter('hello', { webMode: 'off', attachments: [{ name: 'a.pdf' }] }).bypass, false);
    assert.equal(shouldBypassRouter('hello', { webMode: 'off', pendingClarification: { id: 'c1' } }).bypass, false);
    assert.equal(shouldBypassRouter('coffee near me', { webMode: 'off' }).bypass, false);
    assert.equal(shouldBypassRouter('where am I', { webMode: 'off' }).bypass, false);
    assert.equal(shouldBypassRouter('latest news', { webMode: 'off' }).bypass, false);
});

test('pure self-contained math stays on direct_chat unless search is forced or verification is requested', () => {
    const math = validateRoutingDecision({
        intent: 'solve equation', strategy: 'live_web', answerScope: 'reasoning',
        retrievalRequired: true, requiredTools: ['web_search'],
        standaloneQuery: 'Solve for x: 3x + 7 = 22. Show the steps.',
        searchQueries: ['3x + 7 = 22']
    }, 'Solve for x: 3x + 7 = 22. Show the steps.', { webMode: 'auto' }).decision;
    assert.equal(math.strategy, 'direct_chat');
    assert.equal(math.retrievalRequired, false);
    assert.equal(math.evidenceRequired, false);
    assert.deepEqual(math.requiredTools, []);
    assert.deepEqual(math.searchQueries, []);

    const forced = validateRoutingDecision({
        intent: 'solve equation', strategy: 'direct_chat', retrievalRequired: false,
        standaloneQuery: 'Solve for x: 3x + 7 = 22.'
    }, 'Solve for x: 3x + 7 = 22.', { webMode: 'force', isWebForced: true }).decision;
    assert.equal(forced.retrievalRequired, true);
    assert.ok(forced.requiredTools.includes('web_search'));

    const directWithEvReq = validateRoutingDecision({
        intent: 'math', strategy: 'direct_chat', retrievalRequired: false,
        evidence: { required: true, mode: 'retrieved_passages', claim: '', facets: [], sourcePolicy: 'none' },
        standaloneQuery: 'Compute the derivative of sin(x^2) with respect to x.'
    }, 'Compute the derivative of sin(x^2) with respect to x.', { webMode: 'auto' }).decision;
    assert.equal(directWithEvReq.strategy, 'direct_chat');
    assert.equal(directWithEvReq.retrievalRequired, false);
    assert.equal(directWithEvReq.evidenceRequired, false);
    assert.equal(directWithEvReq.evidence.mode, 'model_knowledge');
});


test('claim audit request is a semantic router decision with exact claim text', () => {
    const prompt = buildRouterSystemPrompt();
    assert.match(prompt, /auditRequest/);
    assert.match(prompt, /claim by claim against evidence/);
    const checked = validateRoutingDecision({
        intent: 'claim audit', intents: ['claim audit'], strategy: 'live_web', answerScope: 'analytical',
        entities: [], requiredTools: ['web_search', 'verify'], retrievalRequired: true,
        evidence: { required: true, mode: 'retrieved_passages', claim: 'Tower height', facets: [], sourcePolicy: 'general' },
        freshness: 'none', verticalHint: 'general', slots: { location: '' },
        standaloneQuery: 'Tower completed height', searchQueries: ['Tower completed height'],
        auditRequest: { isAuditRequest: true, confidence: 0.95, claimText: 'The tower was completed in 1889 and is 450 metres tall.' }
    }, 'Check this claim by claim: The tower was completed in 1889 and is 450 metres tall.', {});
    assert.equal(checked.valid, true);
    assert.equal(checked.decision.auditRequest.isAuditRequest, true);
    assert.match(checked.decision.auditRequest.claimText, /450 metres/);
});

test('audit and entity-only local-current survive redundant router fields', () => {
    const audit = validateRoutingDecision({
        intent: 'check', strategy: 'direct_chat', standaloneQuery: 'check',
        auditRequest: { isAuditRequest: true, confidence: 0.95, claimText: '' },
        evidence: { required: false, mode: 'model_knowledge', claim: 'The tower is 450 metres tall.', facets: [], sourcePolicy: 'none' }
    }, 'Is this right?', {}).decision;
    assert.equal(audit.strategy, 'live_web');
    assert.equal(audit.retrievalRequired, true);
    assert.equal(audit.needsWebReason, 'verification');
    assert.ok(audit.requiredTools.includes('web_search') && audit.requiredTools.includes('verify'));
    assert.equal(audit.auditRequest.claimText, 'The tower is 450 metres tall.');

    for (const domain of ['sports', 'finance', 'opening_hours']) {
        const decision = validateRoutingDecision({
            intent: 'current fact', strategy: 'clarify', standaloneQuery: 'Named Entity status',
            freshness: 'current', slots: { location: '' },
            localCurrentRequest: { isLocalCurrentRequest: true, confidence: 0.9, domain,
                subject: 'Named Entity status', place: '', userArea: false, timeScope: 'now' }
        }, 'status?', {}).decision;
        assert.equal(decision.localCurrentRequest?.domain, domain, domain);
        assert.equal(decision.strategy, 'live_web', domain);
        assert.equal(decision.locationDependent, false, domain);
    }
    // Recovery from structured vertical + entity, no place.
    const recovered = validateRoutingDecision({
        intent: 'score', strategy: 'live_web', standaloneQuery: 'Named Team score',
        freshness: 'current', verticalHint: 'sports', slots: { location: '', league: 'Named League' },
        entities: [{ name: 'Named Team', type: 'other', roleOrContext: '' }]
    }, 'score?', {}).decision;
    assert.equal(recovered.localCurrentRequest?.domain, 'sports');
    assert.equal(recovered.localCurrentRequest?.place, '');
});

test('shorthand names are disambiguated semantically, never as company or job title', async () => {
    const { buildCompactRouterSystemPrompt } = await import('../api/_lib/llm-router.js');
    for (const prompt of [buildRouterSystemPrompt(), buildCompactRouterSystemPrompt()]) {
        assert.match(prompt, /Shorthand name|Shorthand names/);
        assert.match(prompt, /pairing, combo, collaboration/);
        assert.match(prompt, /never a company|not a company/);
        assert.match(prompt, /job title/);
        assert.match(prompt, /expand/i);
        assert.match(prompt, /never search (?:the )?bare shorthand/i);
    }
    // A router decision that resolved the shorthand to people keeps
    // both persons, narrow scope and live retrieval after validation.
    const checked = validateRoutingDecision({
        intent: 'pairing news', intents: ['pairing news'], strategy: 'live_web',
        answerScope: 'narrow_fact', freshness: 'recent', temporalWindow: 'month',
        entities: [
            { name: 'Venkat Prabhu', type: 'person', roleOrContext: 'VP, director' },
            { name: 'A. R. Rahman', type: 'person', roleOrContext: 'ARR, composer' }
        ],
        requiredTools: ['web_search'], retrievalRequired: true,
        standaloneQuery: 'Latest news about director Venkat Prabhu and composer A. R. Rahman working together',
        searchQueries: ['Venkat Prabhu A. R. Rahman new film collaboration latest news']
    }, 'Director VP - ARR combo news', {});
    assert.equal(checked.valid, true);
    assert.deepEqual(checked.decision.entities.map(e => e.name), ['Venkat Prabhu', 'A. R. Rahman']);
    assert.equal(checked.decision.answerScope, 'narrow_fact');
    assert.equal(checked.decision.retrievalRequired, true);
});

test('venue enumeration: router places tool selection wins over contradictory placeRequest', () => {
    assert.match(buildRouterSystemPrompt(), /bare venue-category enumeration anchored to a locality/);
    assert.match(buildRouterSystemPrompt(), /PRIORITY venue enumeration/);
    assert.match(buildCompactRouterSystemPrompt(), /Venue enumeration:/);
    const checked = validateRoutingDecision({
        intent: 'venue enumeration', intents: ['venue enumeration'], strategy: 'live_web',
        answerScope: 'overview', entities: [{ name: 'Exampletown', type: 'place', roleOrContext: '' }],
        requiredTools: ['nearby_places', 'web_search'], retrievalRequired: true, freshness: 'current',
        verticalHint: 'places', slots: { location: 'Exampletown' },
        standaloneQuery: 'theaters in Exampletown', searchQueries: ['theaters in Exampletown'],
        selfLocationRequest: { isSelfLocationRequest: false, confidence: 0 },
        placeRequest: { isLocalPlaceRequest: false, confidence: 0.2, category: 'cinema', constraints: [], area: 'Exampletown', scope: 'in_area', exhaustive: true }
    }, 'theaters in Exampletown', {});
    assert.equal(checked.valid, true);
    assert.equal(checked.decision.placeRequest.isLocalPlaceRequest, true);
    assert.ok(checked.decision.placeRequest.confidence >= 0.4);
    assert.equal(checked.decision.placeRequest.scope, 'in_area');
    assert.equal(checked.decision.placeRequest.exhaustive, true);
    assert.ok(checked.decision.requiredTools.includes('nearby_places'));
});


test('router cooldown: configured-but-cooling is not no_router_credentials; probe/retryable', async () => {
    const names = ['GROQ_API_KEYS','GROQ_API_KEY','GROQ_KEY','GROQ_API_KEY_SECONDARY','GROQ_API_KEY_FALLBACK','GEMINI_API_KEY','GOOGLE_API_KEY'];
    const saved = Object.fromEntries(names.map(n => [n, process.env[n]]));
    const decision = {
        intent: 'venue enumeration', intents: ['venue enumeration'], strategy: 'live_web',
        answerScope: 'overview', entities: [{ name: 'Exampletown', type: 'place', roleOrContext: '' }],
        requiredTools: ['nearby_places', 'web_search'], retrievalRequired: true, freshness: 'current',
        verticalHint: 'places', slots: { location: 'Exampletown' },
        standaloneQuery: 'theaters in Exampletown', searchQueries: ['theaters in Exampletown'],
        placeRequest: { isLocalPlaceRequest: true, confidence: 0.95, category: 'cinema', constraints: [], area: 'Exampletown', scope: 'in_area', exhaustive: true }
    };
    try {
        for (const n of names) delete process.env[n];
        process.env.GROQ_API_KEY = 'groq-cool-key';
        process.env.GEMINI_API_KEY = 'gemini-cool-key';
        clearLlmRouterState();
        for (const lane of resolveRouterProviderState({}).configured) noteRouterProviderFailure(lane, 429);
        const state = resolveRouterProviderState({});
        assert.equal(state.available.length, 0);
        assert.ok(state.configured.length >= 4 && state.cooling.length === state.configured.length);

        // Single semantic probe on earliest lane succeeds -> real route.
        let probes = 0;
        const probed = await routeWithLlm('theaters in Exampletown', {
            bypassCache: true, webMode: 'force', isWebForced: true,
            adapter: async () => { probes++; return decision; }
        });
        assert.equal(probed.source, 'llm_router');
        assert.equal(probed.placeRequest.scope, 'in_area');
        assert.equal(probes, 1);

        // Probe still rate-limited -> honest retryable, named cooldown.
        const down = await routeWithLlm('theaters in Exampletown', {
            bypassCache: true, webMode: 'force', isWebForced: true,
            adapter: async () => { const e = new Error('rate limited'); e.status = 429; throw e; }
        });
        assert.equal(down.source, 'minimal_fallback');
        assert.equal(down.fallbackReason, 'router_cooldown');
        assert.equal(down.retryable, true);
        assert.equal(down.apiCalls, 1, 'one probe, no compact second probe after 429');

        // Near-expiry cooldown: wait inside budget, then route normally.
        clearLlmRouterState();
        process.env.GROQ_API_KEY = 'groq-cool-key';
        process.env.GEMINI_API_KEY = 'gemini-cool-key';
        for (const lane of resolveRouterProviderState({}).configured) noteRouterProviderFailure(lane, 429, 40);
        const waited = await routeWithLlm('theaters in Exampletown', {
            bypassCache: true, webMode: 'force', isWebForced: true, timeoutMs: 2000,
            adapter: async () => decision
        });
        assert.equal(waited.source, 'llm_router');
        assert.ok(waited.latencyMs >= 35, `waited for cooldown expiry (${waited.latencyMs}ms)`);

        // No credentials at all stays honestly named, not retryable.
        clearLlmRouterState();
        delete process.env.GROQ_API_KEY; delete process.env.GEMINI_API_KEY;
        const none = await routeWithLlm('theaters in Exampletown', { bypassCache: true, webMode: 'force' });
        assert.equal(none.fallbackReason, 'no_router_credentials');
        assert.equal(none.retryable, false);
    } finally {
        clearLlmRouterState();
        for (const n of names) {
            if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n];
        }
    }
});
