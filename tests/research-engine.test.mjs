import { resetTokenBudgetState } from '../api/_lib/token-budget.js';
import { beforeEach } from 'node:test';
beforeEach(() => resetTokenBudgetState());
import { readAppSource } from './read-app-source.mjs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import { publicCompletion } from '../app/response-completion.js';
import handler, {
    isDirectPrimarySource,
    isValidCitationSource,
    enrichSearchResultsWithDeepCrawl,
    buildDeterministicSearchQueries,
    searchGeminiGrounding,
    searchResearchSources,
    crawlArticleBody,
    recoverPublisherArticleUrl,
    isTechnicalDocumentationQuery
} from '../api/search.js';
import {
    runResearch,
    deterministicResearchPlan,
    cachedResearchSearch,
    planResearch,
    isResearchableClaim,
    resolveResearchAmbiguity
} from '../api/_lib/research-engine.js';
import {
    normalizeEvidence,
    assessSourceRelevance,
    evaluateResearchCoverage,
    rankResearchEvidence,
    selectResearchExcerpt,
    formatResearchEvidence,
    validateResearchAnswer,
    buildResearchRequirements,
    corroborateOfficeholder,
    mergeResearchValidation,
    normalizeResearchAliases,
    matchesProtectedEntities
} from '../api/_lib/research-evidence.js';
import { normalizeResearchSources, BoundedLiveResearchController } from '../app/bounded-live-research.js';
import { streamResearchRequest } from '../app/search/research-stream.mjs';
import { clearExtractorCaches, crawlArticleResilient, extractArticleFromHtml, isParagraphRelevant } from '../api/_lib/article-extractor.js';
import { normalizeCrawl4AiResult } from '../api/_lib/crawl4ai-client.js';
import { normalizeQueryCompoundSplits, expandCompoundSplitVariants, repairQueryFromEvidence } from '../api/_lib/query-spelling.js';
import { isPublicWebUrl } from '../api/_lib/public-web-url.js';
import { callResearchModel, researchModelProviders, clearResearchModelHealth } from '../api/_lib/research-model.js';
import { extractQueryDateIntent, parseDocumentDate, computeTemporalScore, hybridRerank } from '../api/_lib/hybrid-reranker.js';
import { rankSources } from '../api/search.js';
import {
    buildPublisherRecoveryQuery,
    isMatchingPublisherArticle,
    preserveDiscoveryMetadata,
    buildComparisonSearchQueries,
    matchesComparisonAttribute
} from '../api/_lib/research-retrieval.js';

describe('Evidence Research Core', () => {

const query = 'orbital telescope calibration';
const paragraph = 'The orbital telescope calibration uses a reference star to measure detector response. Researchers repeat the telescope calibration before each orbital observation to reduce measurement uncertainty.';
const articleHtml = `<html><title>Orbital telescope calibration</title><article><p>${paragraph}</p><p>The orbital telescope calibration also checks the optics against a second independent instrument. The calibration measurements and telescope settings are published with each observation.</p></article></html>`;
const source = (extra = {}) => ({ title: 'Orbital telescope calibration', url: 'https://science.example.com/calibration', snippet: 'Orbital telescope calibration research', sourceType: 'live_web', ...extra });
const plan = () => ({ query, originalQuery: query, queries: [query], facets: [query], ambiguous: false });
const structuredFact = (requirement, record, value, quote = record.fullArticleText || record.snippet) => ({ id: 'f1', requirementId: requirement.id, value, sourceId: record.id, quote });
const deps = (extra = {}) => ({
    plan: async () => plan(),
    search: async () => [source()],
    extract: async url => ({ bodyText: paragraph, url }),
    synthesize: async ({ sources, requirements }) => {
        const record = sources.find(item => item.fullArticleText?.includes('reference star'));
        const fact = structuredFact(requirements[0], record, record.fullArticleText.split('. ')[0] + '.');
        return { facts: [fact], answerSegments: [{ text: fact.value, factIds: [fact.id] }], gaps: [] };
    },
    ...extra
});

test('relevance rejects the production Next.js/Next clothing collision', () => {
    const bad = source({ title: 'Next Official Site: Online Fashion, Kids Clothes & Homeware', url: 'https://www.next.co.uk/', domain: 'next.co.uk', description: 'Download the Next App to shop for clothing and homeware.' });
    const q = 'Next.js App Router server components documentation';
    assert.equal(isDirectPrimarySource(q, bad.domain, bad.title), false);
    assert.equal(isValidCitationSource(bad, q), false);
    assert.equal(assessSourceRelevance(q, bad).relevant, false);
    assert.equal(normalizeEvidence(bad, q), null);
    assert.equal(assessSourceRelevance(q, { title: 'Next.js App Router server components', url: 'https://nextjs.org/docs/app' }).relevant, true);
});

test('punctuation keeps C++, .NET and Node.js identities intact', () => {
    for (const [q, wrong, right] of [['C++ memory management', 'C memory management', 'C++ memory management'], ['.NET deployment', 'net deployment', '.NET deployment'], ['Node.js streams', 'Node streams', 'Node.js streams']]) {
        assert.equal(assessSourceRelevance(q, { title: wrong }).relevant, false);
        assert.equal(assessSourceRelevance(q, { title: right }).relevant, true);
    }
});

test('search snippets never become fetched article text in server or UI records', () => {
    const input = source({ snippet: paragraph });
    const evidence = normalizeEvidence(input, query);
    assert.equal(evidence.evidenceKind, 'snippet');
    assert.equal(evidence.fullArticleText, '');
    assert.equal(evidence.pageFetched, false);
    assert.equal(normalizeResearchSources([input], query)[0].fullArticleText, '');
});

test('article text cannot propagate to another article on the same publisher', async () => {
    clearExtractorCaches();
    const original = globalThis.fetch;
    globalThis.fetch = async url => String(url).endsWith('/a') ? new Response(articleHtml, { status: 200 }) : new Response('Forbidden', { status: 403 });
    try {
        const records = [source({ url: 'https://publisher.test/a', domain: 'publisher.test', query }), source({ url: 'https://publisher.test/b', domain: 'publisher.test', query })];
        await enrichSearchResultsWithDeepCrawl(records, 2);
        assert.ok(records[0].fullArticleText?.length > 100);
        assert.equal(records[1].fullArticleText, undefined);
        assert.equal(records[1].deepCrawled, undefined);
        assert.equal(records[1].accessible, false);
    } finally { globalThis.fetch = original; clearExtractorCaches(); }
});

test('ordinary technical documentation is not rewritten into latest release notes', () => {
    const queries = buildDeterministicSearchQueries('Next.js App Router server components documentation');
    assert.ok(queries.some(q => q.includes('Next.js')));
    assert.ok(queries.every(q => !q.includes('latest') && !q.includes('release notes')));
});

test('a precise missing fact causes targeted retrieval before final synthesis', async () => {
    const searched = [];
    let generations = 0;
    const missingQuery = 'orbital telescope calibration detector reference measurements';
    const reference = 'The orbital telescope calibration uses detector reference measurements from a violet target before each orbital observation.';
    const result = await runResearch(query, { timeoutMs: 45000 }, deps({
        search: async q => { searched.push(q); return [source({ url: `https://science.example.com/calibration-${searched.length}` })]; },
        extract: async url => ({ bodyText: searched.length === 1 ? paragraph : reference, url }),
        synthesize: async ({ requirements, sources }) => {
            generations++;
            if (generations === 1) return { facts: [], gaps: [{ requirementId: requirements[0].id, detail: 'detector reference measurements', query: missingQuery }] };
            assert.ok(searched.includes(missingQuery), 'The named evidence gap must trigger retrieval before final synthesis');
            const record = sources.find(item => item.fullArticleText === reference);
            return { facts: [structuredFact(requirements[0], record, reference)], gaps: [] };
        }
    }));
    assert.ok(searched.indexOf(missingQuery) > 0);
    assert.ok(result.research.rounds >= 2 && result.research.rounds <= 3);
    assert.equal(generations, 2);
    assert.equal(result.provenance, 'web_grounded');
    assert.equal(result.answerStatus, 'complete');
    assert.equal(result.verified, true);
    assert.match(result.content, /violet target/);
});

test('research reads discovered same-origin references to fill an evidence gap', async () => {
    const read = [];
    const reference = 'The orbital telescope calibration instrument reference confirms the detector settings using an independently measured violet reference target.';
    const result = await runResearch(query, { timeoutMs: 45000 }, deps({
        extract: async url => { read.push(url); return { bodyText: url.endsWith('/reference') ? reference : paragraph, url, links: [{ title: 'Orbital telescope calibration instrument reference', url: 'https://science.example.com/reference' }] }; },
        synthesize: async ({ sources, requirements }) => {
            const record = sources.find(item => item.url.endsWith('/reference') && item.pageFetched);
            return record ? { facts: [structuredFact(requirements[0], record, reference)], gaps: [] }
                : { facts: [], gaps: [{ requirementId: requirements[0].id, detail: 'instrument reference', query: 'orbital telescope calibration instrument reference' }] };
        }
    }));
    assert.ok(read.includes('https://science.example.com/reference'));
    assert.equal(result.research.coverage.sufficient, true);
    assert.equal(result.sources.find(item => item.id === result.facts[0].sourceId).url, 'https://science.example.com/reference');
    assert.equal(result.facts[0].quote, reference);
});

test('an unresolved subject yields a clarification without claiming a web answer', async () => {
    const result = await runResearch('Who won yesterday?', { timeoutMs: 4000 }, deps({ plan: async q => deterministicResearchPlan(q), search: async () => assert.fail('Clarification must precede retrieval') }));
    assert.equal(result.provenance, 'clarification');
    assert.equal(result.clarification, true);
    assert.equal(result.sources.length, 0);
});

test('generic or echoed planner clarifications cannot prevent research on a clear question', () => {
    const question = 'How does orbital telescope calibration work?';
    const base = deterministicResearchPlan(question);
    for (const clarification of ['Could you clarify your question?', question, `${question} I do not understand.`]) {
        const result = resolveResearchAmbiguity({ ...base, ambiguous: true, clarification }, question);
        assert.equal(result.ambiguous, false);
        assert.equal(result.query, question);
    }
    const unresolved = 'Who won yesterday?';
    const missing = deterministicResearchPlan(unresolved);
    assert.equal(resolveResearchAmbiguity(missing, unresolved).ambiguous, true);
    const targeted = { ...base, ambiguous: true, clarification: 'Which telescope model do you mean?' };
    assert.equal(resolveResearchAmbiguity(targeted, question).ambiguous, true);
});

test('context is used to resolve a follow-up without rewriting a new standalone subject', () => {
    const context = [{ role: 'user', content: 'Orbital telescope calibration' }];
    assert.match(deterministicResearchPlan('And its detector?', context).query, /Orbital telescope calibration/);
    assert.equal(deterministicResearchPlan('Ocean salinity', context).query, 'Ocean salinity');
});

test('deterministic research plan resolves ordinal follow-up references across multiple conversation turns', () => {
    const multiTurnContext = [
        { role: 'user', content: 'Who is the CEO of Microsoft?' },
        { role: 'assistant', content: 'The CEO of Microsoft is Satya Nadella.' },
        { role: 'user', content: 'Where was he born?' },
        { role: 'assistant', content: 'He was born in Hyderabad, India.' },
        { role: 'user', content: 'What degrees does he hold?' },
        { role: 'assistant', content: 'He holds a bachelor degree from Manipal Institute of Technology.' }
    ];
    const plan1 = deterministicResearchPlan('And when was the first question company founded?', multiTurnContext);
    assert.match(plan1.query, /Who is the CEO of Microsoft/i);

    const plan2 = deterministicResearchPlan('Going back to the first question, when was that company founded?', multiTurnContext);
    assert.match(plan2.query, /Who is the CEO of Microsoft/i);

    const plan3 = deterministicResearchPlan('And what year was the second question about?', multiTurnContext);
    assert.match(plan3.query, /Where was he born/i);
});

test('ChatGPT-grade full thread memory: resolves distant 4th, 5th, and arbitrary N-th questions across 20+ turns without forgetting Turn 1', () => {
    const extendedContext = [
        { role: 'user', content: 'Who founded Apple Inc.?' }, // Turn 1
        { role: 'assistant', content: 'Steve Jobs, Steve Wozniak, and Ronald Wayne founded Apple.' },
        { role: 'user', content: 'Where is Oxford University located?' }, // Turn 2
        { role: 'assistant', content: 'Oxford University is located in Oxford, England.' },
        { role: 'user', content: 'What is quantum superposition?' }, // Turn 3
        { role: 'assistant', content: 'Quantum superposition is a fundamental principle of quantum mechanics.' },
        { role: 'user', content: 'When was the Eiffel Tower constructed?' }, // Turn 4
        { role: 'assistant', content: 'The Eiffel Tower was constructed between 1887 and 1889.' },
        { role: 'user', content: 'Who directed the movie Inception?' }, // Turn 5
        { role: 'assistant', content: 'Christopher Nolan directed Inception.' }
    ];
    // Add additional turns up to 24 turns
    for (let i = 6; i <= 20; i++) {
        extendedContext.push({ role: 'user', content: `Routine question number ${i} about science topic ${i}` });
        extendedContext.push({ role: 'assistant', content: `Factual answer explaining science topic ${i}` });
    }

    // 1st question resolution across 20+ turns
    const planFirst = deterministicResearchPlan('What about the 1st question?', extendedContext);
    assert.match(planFirst.query, /Apple Inc/i);

    // 4th question resolution
    const planFourth = deterministicResearchPlan('And what was the height in the 4th question?', extendedContext);
    assert.match(planFourth.query, /Eiffel Tower/i);

    // 5th query resolution
    const planFifth = deterministicResearchPlan('What awards did the 5th query win?', extendedContext);
    assert.match(planFifth.query, /Inception/i);

    // Category coreference across long thread
    const planCompany = deterministicResearchPlan('When did that company go public?', extendedContext);
    assert.match(planCompany.query, /Apple Inc/i);

    const planUniversity = deterministicResearchPlan('How old is that university?', extendedContext);
    assert.match(planUniversity.query, /Oxford University/i);
});

test('headline-only evidence fails coverage even when many domains are returned', async () => {
    const records = Array.from({ length: 8 }, (_, i) => normalizeEvidence(source({ url: `https://publisher${i}.example.com/article`, snippet: 'Orbital telescope calibration' }), query));
    assert.equal(evaluateResearchCoverage(plan(), records).sufficient, false);
    const result = await runResearch(query, { timeoutMs: 4000 }, deps({ search: async () => records, extract: async () => null, synthesize: async () => assert.fail('Headlines cannot support a normal synthesis') }));
    assert.notEqual(result.provenance, 'web_grounded');
    assert.ok(result.research.rounds <= 3);
    assert.ok(result.research.searchedQueries.length <= 6);
});

test('facet ranking retains evidence for separate subjects', () => {
    const facets = ['orbital telescope calibration', 'ocean salinity measurement'];
    const inputs = [...Array.from({ length: 8 }, (_, i) => normalizeEvidence(source({ url: `https://space.example.com/${i}`, snippet: paragraph }), query)), normalizeEvidence(source({ title: 'Ocean salinity measurement', url: 'https://ocean.example.com/data', snippet: 'Ocean salinity measurement uses independent instruments and repeated observations.' }), 'ocean salinity measurement')];
    const ranked = rankResearchEvidence({ query: 'orbital telescope calibration ocean salinity measurement', facets }, inputs, 4);
    assert.ok(ranked.some(s => s.domain === 'ocean.example.com'));
    assert.equal(new Set(ranked.map(s => s.id)).size, ranked.length);
});

test('deadline cancels outstanding provider requests without late state mutation', async () => {
    let cancelled = false;
    const started = Date.now();
    const result = await runResearch(query, { timeoutMs: 600 }, deps({ search: async (_, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve([source()]); }, { once: true })) }));
    assert.ok(Date.now() - started < 1000);
    assert.equal(cancelled, true);
    assert.equal(result.sources.length, 0);
});

test('synthesis failure retains source links without presenting raw excerpts as verified facts', async () => {
    const result = await runResearch(query, { timeoutMs: 4000 }, deps({ synthesize: async () => null }));
    assert.equal(result.provenance, 'synthesis_fallback');
    assert.equal(result.answerStatus, 'unavailable');
    assert.equal(result.verified, false);
    assert.equal(result.facts.length, 0);
    assert.match(result.content, /couldn't verify|could not verify/i);
    assert.ok(!result.content.includes('reference star'));
    assert.ok(!result.content.includes('[1]'));
    assert.equal(result.sources[0].fullArticleText, paragraph);
});

test('structured facts with invented source IDs cannot become cited answers', async () => {
    let payload;
    const result = await runResearch(query, { timeoutMs: 4000 }, deps({ synthesize: async ({ sources, requirements }) => {
        payload = { facts: [{ ...structuredFact(requirements[0], sources[0], paragraph), sourceId: 99 }], answerSegments: [{ text: 'An unsupported asserted answer', factIds: ['f1'] }], gaps: [] };
        return payload;
    } }));
    assert.ok(!result.content.includes('[99]'));
    assert.equal(result.provenance, 'synthesis_fallback');
    assert.equal(result.answerStatus, 'unavailable');
    assert.equal(result.verified, false);
    assert.equal(result.facts.length, 0);
    assert.equal(validateResearchAnswer(payload, result.research.requirements, result.sources).rejectedFacts[0].reason, 'unknown_source');
});

test('validated partial facts survive a failed final generation after targeted retrieval', async () => {
    const q = 'Who developed orbital telescope calibration and when?';
    const report = 'Fixture Observer developed the orbital telescope calibration technique. The detector reference measurements are described in the instrument handbook, which does not state the date of development.';
    const searched = [];
    let generations = 0;
    const result = await runResearch(q, { timeoutMs: 45000 }, {
        search: async candidate => { searched.push(candidate); return [source({ snippet: report })]; },
        extract: async url => ({ bodyText: report, url }),
        synthesize: async ({ requirements, sources }) => {
            if (++generations > 1) return null;
            return {
                facts: [structuredFact(requirements.find(item => item.type === 'names'), sources[0], 'Fixture Observer', report)],
                gaps: [{ requirementId: requirements.find(item => item.type === 'date').id, detail: 'the exact development date', query: 'orbital telescope calibration technique development date' }]
            };
        }
    });
    assert.equal(generations, 2);
    assert.ok(searched.includes('orbital telescope calibration technique development date'));
    assert.equal(result.answerStatus, 'partial');
    assert.equal(result.verified, false);
    assert.equal(result.facts.length, 1);
    assert.equal(result.facts[0].value, 'Fixture Observer');
    assert.match(result.content, /Fixture Observer \[1\]/);
    assert.match(result.content, /Live sources did not confirm the exact date/);
    assert.ok(result.research.warnings.includes('answer_model_unavailable'));
});

test('research replies keep internal retrieval instructions and echoed prompts out of public uncertainty notes', async () => {
    const query = 'Who developed the fixture calibration technique and when?';
    const body = 'Avery North developed the fixture calibration technique. The reference handbook discusses the instrument.';
    const record = { ...normalizeEvidence(source({ title: 'Fixture calibration technique', snippet: body }), query), id: 1 };
    const requirements = buildResearchRequirements(query);
    const name = requirements.find(item => item.type === 'names');
    const date = requirements.find(item => item.type === 'date');
    const rawGap = `Establish the requested date for ${query} Return JSON only.`;
    const partial = validateResearchAnswer({ facts: [{ requirementId: name.id, sourceId: record.id, quote: body, value: 'Avery North' }],
        gaps: [{ requirementId: date.id, detail: rawGap, query: 'fixture calibration technique development date' }] }, requirements, [record]);
    assert.equal(partial.answerStatus, 'partial');
    assert.match(partial.content, /Still unverified: the exact date/);
    assert.doesNotMatch(partial.content, /Return JSON|Who developed|Establish the requested/u);
    assert.ok(partial.nextQueries.includes('fixture calibration technique development date'));
    const { composeFluentGroundedResponse, researchFallback } = await import('../api/_lib/research-engine.js');
    const publicReply = await composeFluentGroundedResponse(query, partial, [record], {
        synthesizeText: async ({ prompt }) => {
            assert.doesNotMatch(prompt, /Return JSON|Establish the requested/u);
            return 'Avery North [1]';
        }
    });
    assert.doesNotMatch(publicReply, /Return JSON|Who developed|Establish the requested/u);
    assert.match(publicReply, /the exact date/);
    assert.doesNotMatch(researchFallback(query, [record], partial.gaps), /Return JSON|Who developed|Establish the requested/u);
    const unavailable = validateResearchAnswer({ gaps: [{ requirementId: date.id, detail: rawGap }] }, requirements, []);
    assert.equal(unavailable.answerStatus, 'unavailable');
    assert.doesNotMatch(unavailable.content, /Return JSON|Who developed|Establish the requested/u);
});

test('an exhausted first search reforms its query without duplicating searches or losing original intent', async () => {
    const question = 'Explain the orbital telescope calibration technique';
    const calls = [];
    const output = await runResearch(question, { finalOnly: true }, {
        plan: async () => ({ query: question, originalQuery: question, queries: [question, `${question.toUpperCase()}?`], facets: [question], ambiguous: false }),
        search: async (candidate, config) => {
            calls.push({ candidate, config });
            if (!config.recovery) throw new Error('first index temporarily unavailable');
            return [source({ title: 'Orbital telescope calibration technique', fullArticleText: paragraph, pageFetched: true })];
        },
        generate: async ({ requirements, sources }) => ({ facts: [structuredFact(requirements[0], sources[0], paragraph, paragraph)] })
    });
    assert.equal(output.verified, true);
    assert.ok(calls.some(call => call.config.recovery));
    assert.equal(calls.filter(call => !call.config.recovery).length, 1);
    assert.ok(calls.every(call => call.config.originalQuery === question));
    assert.equal(new Set(calls.map(call => call.candidate.toLowerCase().replace(/[?!.]+$/u, ''))).size, calls.length);
    assert.ok(calls.length <= 6);
});

test('a rejected or repeated follow-up extraction cannot erase an existing evidence gap', () => {
    const query = 'Explain orbital telescope calibration';
    const requirement = [{ id: 'r1', type: 'explanation', description: 'Explain the technique and its measurements', query }];
    const record = { ...normalizeEvidence(source({ title: 'Orbital telescope calibration', snippet: paragraph }), query), id: 1 };
    const value = paragraph.split('. ')[0] + '.';
    const fact = { requirementId: 'r1', sourceId: 1, value, quote: value };
    const previous = validateResearchAnswer({ facts: [fact], gaps: [{ requirementId: 'r1', detail: 'the reference measurements', query: 'orbital telescope calibration reference measurements' }] }, requirement, [record]);
    assert.equal(previous.answerStatus, 'partial');
    for (const payload of [{ facts: [{ ...fact, quote: 'Invented passage', value: 'Invented result' }] }, { facts: [fact] }]) {
        const recovered = mergeResearchValidation(previous, payload, requirement, [record]);
        assert.equal(recovered.answerStatus, 'partial');
        assert.equal(recovered.facts[0].value, value);
        assert.equal(recovered.gaps.length, 1);
        assert.doesNotMatch(recovered.content, /Invented result/u);
    }
});

test('live search never substitutes model knowledge when search results cannot answer the question', async () => {
    for (const query of [
        'Explain the principle of orbital telescope calibration',
        'Who was the Prime Minister of India in 1995?',
        'When was the Eiffel Tower built?',
        'Who is the current CEO of Harbor Robotics?',
        'Latest price of a phone',
        'What happened yesterday?',
        'Fact-check the claim that the Eiffel Tower was built in 1900'
    ]) {
        let calls = 0;
        const result = await runResearch(query, { fluentSynthesis: true, finalOnly: true }, {
            search: async () => [],
            generate: async () => { throw new Error('no source evidence should reach extraction'); },
            synthesizeText: async () => { calls++; return 'A concise explanation from established general knowledge.'; }
        });
        assert.equal(calls, 0, query);
        assert.equal(result.verified, false, query);
        assert.equal(result.provenance, 'no_sources', query);
        assert.match(result.content, /No qualifying search results|couldn.t verify/);
    }
});

test('a model echo of the prompt followed by a generic confusion message is discarded', async () => {
    const query = 'Explain the principle of orbital telescope calibration';
    const result = await runResearch(query, { fluentSynthesis: true, finalOnly: true }, {
        search: async () => [], synthesizeText: async () => `${query}. I don't understand what you mean.`
    });
    assert.equal(result.answerStatus, 'unavailable');
    assert.doesNotMatch(result.content, /Explain the principle|don't understand/u);
    assert.notEqual(result.provenance, 'labeled_model_fallback');
});

test('identical concurrent retrieval is coalesced, and one cancellation does not cancel another user', async () => {
    let calls = 0;
    const q = `coalesced telescope ${Date.now()}`;
    const first = new AbortController();
    const search = async () => { calls++; await new Promise(r => setTimeout(r, 30)); return [source()]; };
    const a = cachedResearchSearch(q, { signal: first.signal }, search);
    const b = cachedResearchSearch(q, {}, search);
    first.abort();
    assert.deepEqual(await a, []);
    assert.equal((await b).length, 1);
    assert.equal(calls, 1);
    const repeated = await cachedResearchSearch(q, {}, search);
    repeated[0].title = 'mutated';
    assert.equal(calls, 2, 'later identical retrieval re-runs live, never served from cache');
});

test('realtime research never reads L2 Upstash Redis KV across cold instances', async () => {
    const { clearL1CacheForTesting } = await import('../api/_lib/distributed-cache.js');
    const origFetch = globalThis.fetch;
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'secret-upstash-token';
    const kv = new Map();
    const sharedQuery = `Horizon mission l2 retrieval ${Date.now()}`;
    const storedRecord = JSON.stringify({
        data: { results: [{ title: 'Horizon Shared L2 Result', url: 'https://horizon.example/update', snippet: 'Shared update.' }] },
        storedAt: Date.now(),
        expiresAt: Date.now() + 120_000
    });
    globalThis.fetch = async (url, init = {}) => {
        const href = String(url);
        if (href.startsWith('https://mock-upstash.example/get/')) {
            const rawKey = decodeURIComponent(href.split('/get/')[1]);
            return Response.json({ result: kv.get(rawKey) || storedRecord });
        }
        if (href.startsWith('https://mock-upstash.example/set/')) {
            const rawKey = decodeURIComponent(href.split('/set/')[1].split('?')[0]);
            kv.set(rawKey, String(init.body || ''));
            return Response.json({ result: 'OK' });
        }
        return origFetch(url, init);
    };
    try {
        clearL1CacheForTesting();
        let searchCalls = 0;
        const rows = await cachedResearchSearch(sharedQuery, { retrievalOnly: true }, async () => {
            searchCalls++;
            return [];
        });
        assert.equal(searchCalls, 1, 'realtime policy: live search runs, L2 KV never bypasses providers');
        assert.equal(rows.length, 0);
    } finally {
        clearL1CacheForTesting();
        globalThis.fetch = origFetch;
        if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
        if (savedToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
    }
});

test('private and disguised loopback URLs are rejected before fetching', () => {
    for (const url of ['http://127.1/a', 'http://2130706433/a', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/', 'http://localhost/', 'http://10.0.0.1/', 'file:///etc/passwd']) assert.equal(isPublicWebUrl(url), false, url);
    assert.equal(isPublicWebUrl('https://example.com/article'), true);
});

test('crawler will not follow a redirect to a private address', async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } }); };
    try { assert.equal(await crawlArticleResilient('https://redirect.example.com/start'), null); assert.equal(calls, 1); }
    finally { globalThis.fetch = original; }
});

test('rendered Crawl4AI results support the real results-array and markdown-object shape', () => {
    const result = normalizeCrawl4AiResult({ results: [{ url: 'https://example.com/article', markdown: { raw_markdown: '# Telescope\n' + paragraph } }] }, 'https://example.com/article');
    assert.match(result.text, /reference star/);
    assert.ok(!result.text.includes('[object Object]'));
});

test('article extraction retains adjacent evidence and relevant reference links', () => {
    const extracted = extractArticleFromHtml(articleHtml.replace('</article>', '<p>Additional independent observations confirm the instrument settings.</p><a href="/reference">Orbital telescope calibration instrument reference</a></article>'), source().url, query);
    assert.match(extracted.bodyText, /Additional independent/);
    assert.equal(extracted.links[0].url, 'https://science.example.com/reference');
});

test('Google search grounding cannot run accidentally with a configured text-model key', async () => {
    const old = process.env.SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE;
    delete process.env.SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE;
    try { assert.deepEqual((await searchGeminiGrounding(query, { customGeminiKey: 'not-a-real-key' })).results, []); }
    finally { if (old !== undefined) process.env.SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE = old; }
});

function sseResponse(events, chunks = false) {
    const text = events.map(([event, data]) => `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`).join('');
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(c) { if (chunks) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); } else c.enqueue(bytes); c.close(); } }), { headers: { 'content-type': 'text/event-stream' } });
}

test('browser stream parser handles split UTF-8, CRLF and canonical completion', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => sseResponse([['status', { message: 'Reading…' }], ['sources', { sources: [{ ...source(), id: 4 }] }], ['token', { token: '測定 [4]' }], ['done', { success: true, content: '測定 [4]', provenance: 'web_grounded', answerStatus: 'complete', verified: true }]], true);
    try { const result = await streamResearchRequest('/api/search', {}, { onEvent() {} }); assert.equal(result.content, '測定 [4]'); assert.equal(result.answerStatus, 'complete'); }
    finally { globalThis.fetch = original; }
});

test('browser detects a truncated stream instead of treating it as success', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => sseResponse([['token', { token: 'unfinished' }]]);
    try { await assert.rejects(streamResearchRequest('/api/search', {}), /before completion/); }
    finally { globalThis.fetch = original; }
});

test('remote controller keeps server citation IDs and does not apply the old five-second cutoff', async () => {
    const controller = new BoundedLiveResearchController({ searchCutoffMs: 5, hardDeadlineMs: 10 });
    let completed = 0;
    const result = await controller.execute({ query, researchStreamFn: async ({ onEvent }) => { await new Promise(r => setTimeout(r, 30)); onEvent('sources', { sources: [{ ...source({ snippet: paragraph }), id: 7 }] }); onEvent('token', { token: 'Supported answer. [7]' }); const final = { content: 'Supported answer. [7]', success: true, provenance: 'web_grounded', answerStatus: 'complete', verified: true }; onEvent('done', final); return final; }, uiCallbacks: { onComplete() { completed++; } } });
    assert.equal(result.provenance, 'web_grounded');
    assert.equal(result.sources[0].id, 7);
    assert.equal(result.answerStatus, 'complete');
    assert.equal(result.verified, true);
    assert.equal(completed, 1);
});

test('stopping remote research cancels work and ignores late completion', async () => {
    const controller = new BoundedLiveResearchController();
    let events;
    let completed = 0;
    const task = controller.execute({ query, researchStreamFn: async ({ signal, onEvent }) => { events = onEvent; await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); return { content: 'late', provenance: 'web_grounded' }; }, uiCallbacks: { onComplete() { completed++; } } });
    controller.abort();
    const result = await task;
    events('token', { token: 'late' });
    assert.equal(result.aborted, true);
    assert.equal(controller.streamedText, '');
    assert.equal(completed, 0);
});

test('real search handler emits research status, sources and done with no model-memory answer', async () => {
    const original = globalThis.fetch;
    const env = Object.fromEntries(['GROQ_API_KEY', 'GROQ_API_KEYS', 'GROQ_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'].map(k => [k, process.env[k]]));
    for (const key of Object.keys(env)) delete process.env[key];
    globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    const req = new EventEmitter(); Object.assign(req, { method: 'POST', headers: { 'content-type': 'application/json' }, body: { query: 'unique orbital telescope calibration handler', stream: true } });
    const res = new EventEmitter(); Object.assign(res, { writableEnded: false, text: '', setHeader() {}, writeHead(status, headers) { this.status = status; this.headers = headers; }, write(t) { this.text += t; }, end() { this.writableEnded = true; } });
    try {
        await handler(req, res);
        assert.equal(res.status, 200);
        for (const event of ['status', 'sources', 'done']) assert.ok(res.text.includes(`event: ${event}`));
        assert.match(res.text, /no_sources/);
        assert.ok(!res.text.includes('comprehensive model knowledge'));
        assert.equal(res.writableEnded, true);
    } finally { globalThis.fetch = original; for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

test('model-call budget prevents inference after the quota allocated to a turn is consumed', async () => {
    assert.equal(await callResearchModel({ system: '', prompt: '', budget: { calls: 4, maxCalls: 4 }, customGroqKey: 'not-a-real-key' }), null);
});

test('large articles retain the matching passage while the combined model context stays bounded', () => {
    const text = Array.from({ length: 40 }, (_, i) => `Background section ${i}: General astronomy observations and routine instrument maintenance. `.repeat(8)).join('\n\n') + '\n\nThe rare xenon detector calibration requires the violet reference target. The telescope measures the xenon calibration response before observing.\n\nThis adjacent paragraph explains how the target measurement is independently checked.';
    assert.match(selectResearchExcerpt(text, 'xenon detector calibration', 1600), /violet reference target/);
    const sources = Array.from({ length: 8 }, (_, i) => ({ ...source(), id: i + 1, fullArticleText: text, evidenceKind: 'article', extractionStatus: 'extracted' }));
    assert.ok(formatResearchEvidence(sources, 'xenon detector calibration').length < 35000);
});

test('a model planner cannot replace an explicit software entity with a similarly named retailer', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify({ query: 'Next fashion app', queries: ['Next fashion app'], facets: ['Next fashion app'] }) } }] });
    try {
        const result = await planResearch('Next.js App Router documentation', [], { customGroqKey: 'fixture-key', budget: { calls: 0, maxCalls: 1 } });
        assert.equal(result.query, 'Next.js App Router documentation');
    } finally { globalThis.fetch = original; }
});

test('a provider stream without a normal finish cannot be accepted as a complete synthesis', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: 'An interrupted answer [1]' } }] }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    try {
        let partial = '';
        const result = await callResearchModel({ system: '', prompt: '', customGroqKey: 'fixture-key', budget: { calls: 0, maxCalls: 1 }, onToken: token => { partial += token; } });
        assert.equal(result, null);
        assert.match(partial, /interrupted/);
    } finally { globalThis.fetch = original; }
});

const passportClaim = '3 persons on the world can travel without the passport.';
const mistakenPassportPlan = () => ({ query: passportClaim, originalQuery: passportClaim, queries: [passportClaim, 'What categories of individuals are exempt from passport requirements?'], facets: ['Legal exemptions', 'Diplomatic passport holders', 'Stateless persons'], ambiguous: true, clarification: 'Who are the three specific individuals claimed to be able to travel worldwide without a passport?', interpretations: ['The question seeks the names of three specific people', 'The question asks for types of persons', 'The question refers to a myth and wants verification'] });

test('the exact passport claim cannot become a names-versus-categories clarification menu', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify(mistakenPassportPlan()) } }] });
    try {
        const result = await planResearch(passportClaim, [], { customGroqKey: 'fixture-key', budget: { calls: 0, maxCalls: 1 } });
        assert.equal(result.ambiguous, false);
        assert.equal(result.researchIntent, 'verify_claim');
        assert.deepEqual(result.interpretations, []);
        assert.equal(result.clarification, '');
        assert.deepEqual(result.facets, [passportClaim]);
        assert.ok(result.queries.every(q => !q.includes('categories')));
    } finally { globalThis.fetch = original; }
});

test('execution researches the exact claim even if an injected planner still marks it ambiguous', async () => {
    let searches = 0;
    const identities = 'The passport-free travel claim identifies Fixture Monarch, Fixture Emperor and Fixture Empress as the three named individuals who travel without a passport.';
    const qualification = 'A passport exemption does not grant unrestricted worldwide entry; destination countries may still require entry permission.';
    const report = `${identities} ${qualification}`;
    const events = [];
    const result = await runResearch(passportClaim, { timeoutMs: 6000, onEvent: (event, data) => events.push([event, data]) }, {
        plan: async () => mistakenPassportPlan(),
        search: async () => { searches++; return [{ title: 'Three people who can travel without a passport', url: 'https://publisher.example.com/passport-claim', snippet: report, sourceType: 'live_web' }]; },
        extract: async url => ({ bodyText: report, url }),
        synthesize: async ({ prompt, sources, requirements }) => {
            assert.match(prompt, /Fixture Empress/);
            const names = requirements.find(item => item.type === 'names');
            const limits = requirements.find(item => item.type === 'qualification');
            assert.equal(names.expectedCount, 3);
            assert.ok(limits, 'The broad worldwide-travel premise needs its own requirement');
            return { facts: [
                ...['Fixture Monarch', 'Fixture Emperor', 'Fixture Empress'].map((value, i) => ({ ...structuredFact(names, sources[0], value, identities), id: `person-${i + 1}` })),
                { ...structuredFact(limits, sources[0], qualification, qualification), id: 'travel-limits' }
            ], gaps: [], premise: { status: 'supported', sourceId: sources[0].id, quote: identities } };
        }
    });
    assert.ok(searches > 0);
    assert.ok(result.research.rounds > 0);
    assert.equal(result.provenance, 'web_grounded');
    assert.equal(result.answerStatus, 'complete');
    assert.equal(result.verified, true);
    assert.equal(result.facts.length, 4);
    for (const name of ['Fixture Monarch', 'Fixture Emperor', 'Fixture Empress']) assert.ok(result.content.includes(`${name} [1]`));
    assert.ok(result.content.includes(`${qualification} [1]`));
    assert.equal(result.clarification, undefined);
    assert.ok(events.some(([event]) => event === 'sources'));
    assert.ok(!result.content.includes('The question seeks'));
});

test('factual claim uncertainty and grammar do not require choosing a research intent', () => {
    for (const claim of [passportClaim, 'Three countries in the world have no rivers.', '5 animals can survive without oxygen.', 'Humans use only ten percent of their brains.', 'Who are the three people who can travel without a passport?', 'Next.js 15 has breaking changes.', 'This year India has a new president.']) {
        assert.equal(isResearchableClaim(claim), true, claim);
    }
    for (const unresolved of ['They can travel without a passport.', 'Who won yesterday?', 'The price is high.', 'What are the three things that can cause this?', 'Three of them can travel without a passport.']) assert.equal(isResearchableClaim(unresolved), false, unresolved);
    assert.equal(deterministicResearchPlan('This year India has a new president.').ambiguous, false);
});

test('a failed search for a factual claim reports missing evidence rather than returning interpretations', async () => {
    let searches = 0;
    const result = await runResearch(passportClaim, { timeoutMs: 3000 }, { plan: async () => mistakenPassportPlan(), search: async () => { searches++; return []; }, extract: async () => null, review: async () => null });
    assert.ok(searches > 0);
    assert.equal(result.provenance, 'no_sources');
    assert.ok(!result.content.includes('categories'));
});

test('the current user message is not treated as its own missing-reference context', async () => {
    const q = 'They can travel without a passport.';
    const result = await runResearch(q, { timeoutMs: 3000, context: [{ role: 'user', content: q }] }, { plan: async () => deterministicResearchPlan(q, [{ role: 'user', content: q }]), search: async () => assert.fail('The absent subject still needs clarification') });
    assert.equal(result.provenance, 'clarification');
    assert.equal(result.research.rounds, 0);
});

});

describe('Research Evidence Validation', () => {

const passport = '3 persons on the world can travel without the passport.';
const report = 'The three specific individuals who can travel internationally without a passport under special arrangements are Fixture Monarch, Fixture Emperor and Fixture Empress. These arrangements do not establish unrestricted entry to every country.';
const source = (body = report, extra = {}) => ({ id: 1, title: 'People who can travel without a passport', url: 'https://publisher.test/passport', fullArticleText: body, pageFetched: true, ...extra });
const passportFacts = () => ['Fixture Monarch', 'Fixture Emperor', 'Fixture Empress'].map((value, index) => ({ id: `f${index}`, requirementId: 'r1', value, quote: report, sourceId: 1 }));

test('passport claim requires individual names and verifies the worldwide qualification separately', () => {
    const requirements = buildResearchRequirements(passport);
    assert.equal(requirements[0].type, 'names');
    assert.equal(requirements[0].expectedCount, 3);
    assert.equal(requirements[0].countIsClaim, true);
    assert.equal(requirements[1].type, 'qualification');
    const partial = validateResearchAnswer({ facts: passportFacts() }, requirements, [source()]);
    assert.equal(partial.answerStatus, 'partial');
    assert.equal(partial.verified, false);
    assert.match(partial.content, /Fixture Empress \[1\]/);
    assert.deepEqual(partial.missingRequirementIds, ['r2']);
    const complete = validateResearchAnswer({ facts: [...passportFacts(), { id: 'scope', requirementId: 'r2', value: 'These arrangements do not establish unrestricted entry to every country.', quote: report, sourceId: 1 }] }, requirements, [source()]);
    assert.equal(complete.answerStatus, 'complete');
    assert.equal(complete.verified, true);
});

test('generic capitalized phrases and repeated headlines never satisfy a requested count', () => {
    const generic = 'The International Travel rules mention Border Control, British Passport, United Kingdom and Royal Family. A passport is normally required for travel.';
    const sources = [source(generic)];
    assert.equal(evaluateResearchCoverage({ query: passport }, sources).sufficient, false);
    const facts = ['International Travel', 'British Passport', 'Royal Family'].map((value, index) => ({ id: `f${index}`, requirementId: 'r1', value, quote: generic, sourceId: 1 }));
    const result = validateResearchAnswer({ facts }, buildResearchRequirements(passport), sources);
    assert.equal(result.answerStatus, 'unavailable');
    assert.equal(result.facts.length, 0);
    const title = 'Three people who can travel without a passport';
    const echoed = validateResearchAnswer({ facts: [{ id: 'f1', requirementId: 'r1', value: 'Three people', sourceId: 1, quote: title }] }, buildResearchRequirements(passport), [source(title, { title })]);
    assert.equal(echoed.answerStatus, 'unavailable');
});

test('unknown sources, fabricated quotes, paraphrased values and unsupported answer prose are rejected', () => {
    const requirements = buildResearchRequirements('Who can travel internationally without a passport?');
    const result = validateResearchAnswer({ facts: [passportFacts()[0], { ...passportFacts()[1], sourceId: 99 }, { ...passportFacts()[2], quote: 'Fixture Empress can enter any country without restrictions.' }, { ...passportFacts()[2], value: 'Fixture Empress is exempt from all immigration law' }], answerSegments: [{ text: 'All three can enter every country without permission.', factIds: ['f0'] }] }, requirements, [source()]);
    assert.equal(result.answerStatus, 'complete');
    assert.equal(result.facts.length, 1);
    assert.equal(result.rejectedFacts.length, 3);
    assert.equal(result.content, 'Fixture Monarch [1]');
    assert.ok(!result.content.includes('every country'));
});

test('one list fact or duplicate abbreviated name cannot manufacture three verified entities', () => {
    const requirements = buildResearchRequirements(passport);
    const list = { id: 'list', requirementId: 'r1', value: 'Fixture Monarch, Fixture Emperor and Fixture Empress', quote: report, sourceId: 1 };
    const result = validateResearchAnswer({ facts: [list] }, requirements, [source()]);
    assert.equal(result.answerStatus, 'partial');
    assert.ok(result.missingRequirementIds.includes('r1'));
    const duplicates = validateResearchAnswer({ facts: [passportFacts()[0], { ...passportFacts()[0], id: 'short', value: 'Monarch' }] }, requirements, [source()]);
    assert.equal(duplicates.facts.length, 1);
});

test('false counts can be corrected by explicit source evidence instead of padding the list', () => {
    const query = 'Three countries in the world have no rivers.';
    const body = 'Only two countries have no rivers: Fixture A and Fixture B. The often repeated claim of three countries is incorrect.';
    const requirements = buildResearchRequirements(query);
    const facts = ['Fixture A', 'Fixture B'].map((value, index) => ({ id: `f${index}`, requirementId: 'r1', value, sourceId: 7, quote: body }));
    const result = validateResearchAnswer({ facts, premise: { status: 'contradicted', sourceId: 7, quote: body } }, requirements, [source(body, { id: 7, title: 'Countries with no rivers' })]);
    assert.equal(result.answerStatus, 'complete');
    assert.equal(result.verified, true);
    assert.match(result.content, /Only two countries/);
    const countOnly = validateResearchAnswer({ premise: { status: 'contradicted', sourceId: 7, quote: body } }, requirements, [source(body, { id: 7, title: 'Countries with no rivers' })]);
    assert.equal(countOnly.answerStatus, 'partial');
    const unsupported = validateResearchAnswer({ premise: { status: 'contradicted', sourceId: 7, quote: 'Countries have different water resources.' } }, requirements, [source('Countries have different water resources.', { id: 7, title: 'Countries with no rivers' })]);
    assert.equal(unsupported.answerStatus, 'unavailable');
});

test('aliases preserve geographic relevance without rewriting ordinary pronouns', () => {
    assert.equal(normalizeResearchAliases('U.S. GDP'), 'United States GDP');
    assert.equal(normalizeResearchAliases('Tell us about US population'), 'Tell us about United States population');
    assert.equal(assessSourceRelevance('U.S. population', { title: 'United States population', snippet: 'United States census population estimates.' }).relevant, true);
    assert.equal(assessSourceRelevance('United States population', { title: 'U.S. population estimates' }).relevant, true);
    for (const [query, wrong] of [['Next.js documentation', 'Next clothing documentation'], ['C++ memory management', 'C memory management'], ['.NET deployment', 'net deployment']]) assert.equal(assessSourceRelevance(query, { title: wrong }).relevant, false);
});

test('comparison sources may cover one subject but completion requires both subjects', () => {
    const query = 'Compare U.S. and Canada population';
    const requirements = buildResearchRequirements(query);
    assert.equal(requirements.length, 2);
    assert.deepEqual(requirements.map(r => r.entities[0]), ['United States', 'Canada']);
    const us = source('The United States population was 340 million in this fixture.', { id: 1, title: 'United States population', url: 'https://census.test/us' });
    const ca = source('Canada population was 41 million in this fixture.', { id: 2, title: 'Canada population', url: 'https://statistics.test/ca' });
    assert.equal(assessSourceRelevance(query, us).relevant, true);
    assert.equal(assessSourceRelevance(query, ca).relevant, true);
    const facts = [{ id: 'us', requirementId: 'r1', value: '340 million', sourceId: 1, quote: us.fullArticleText }, { id: 'ca', requirementId: 'r2', value: '41 million', sourceId: 2, quote: ca.fullArticleText }];
    assert.equal(validateResearchAnswer({ facts: facts.slice(0, 1) }, requirements, [us, ca]).answerStatus, 'partial');
    assert.equal(validateResearchAnswer({ facts }, requirements, [us, ca]).answerStatus, 'complete');
    assert.equal(matchesProtectedEntities('Compare Next.js and React performance', 'React performance guide'), true);
    assert.equal(matchesProtectedEntities('Compare C++ and .NET memory management', 'C++ memory management'), true);
});

test('publisher identity and discovery URL survive redirect wrapper normalization', () => {
    const normalized = normalizeEvidence({ title: 'Telescope detector calibration', url: 'https://news.google.com/rss/articles/abc', snippet: 'Telescope detector calibration uses a reference star.', publisher: 'Science Journal', publisherDomain: 'science.test', discoveryUrl: 'https://news.google.com/rss/articles/abc', originalUrl: 'https://science.test/report' }, 'telescope detector calibration');
    assert.equal(normalized.publisher, 'Science Journal');
    assert.equal(normalized.publisherDomain, 'science.test');
    assert.equal(normalized.originalUrl, 'https://science.test/report');
    assert.equal(normalized.discoveryUrl, 'https://news.google.com/rss/articles/abc');
});

test('date and value requirements reject unrelated passages despite a valid quotation', () => {
    const requirements = buildResearchRequirements('When was the Apollo 11 launch?');
    assert.equal(requirements[0].type, 'date');
    const unrelated = source('Fixture Emperor was born on 23 February 1960.', { title: 'Fixture Emperor biography' });
    const result = validateResearchAnswer({ facts: [{ id: 'date', requirementId: 'r1', value: '23 February 1960', quote: unrelated.fullArticleText, sourceId: 1 }] }, requirements, [unrelated]);
    assert.equal(result.answerStatus, 'unavailable');
});

test('a software date or vague topic echo cannot satisfy a requested explanation', () => {
    const requirements = buildResearchRequirements('What are React Server Components in Next.js?');
    const body = 'Next.js was introduced in 2016. React Server Components are components that execute on the server and send a serialized rendering result to the client.';
    const s = source(body, { title: 'Next.js React Server Components explanation' });
    const vague = validateResearchAnswer({ facts: [{ id: 'date', requirementId: 'r1', value: 'Next.js was introduced in 2016.', sourceId: 1, quote: body }] }, requirements, [s]);
    assert.equal(vague.answerStatus, 'unavailable');
    const value = 'React Server Components are components that execute on the server and send a serialized rendering result to the client.';
    const supported = validateResearchAnswer({ facts: [{ id: 'definition', requirementId: 'r1', value, sourceId: 1, quote: body }] }, requirements, [s]);
    assert.equal(supported.answerStatus, 'complete');
    const admittedGap = validateResearchAnswer({ facts: [{ id: 'definition', requirementId: 'r1', value, sourceId: 1, quote: body }], gaps: [{ requirementId: 'r1', detail: 'How the serialized result integrates with the Next.js rendering pipeline', query: 'Next.js React Server Components serialized rendering pipeline' }] }, requirements, [s]);
    assert.equal(admittedGap.answerStatus, 'partial');
    assert.match(admittedGap.nextQueries[0], /serialized/);
});

test('targeted generation retains prior facts and remaps citation IDs by source URL', () => {
    const requirements = buildResearchRequirements(passport);
    const first = validateResearchAnswer({ facts: passportFacts() }, requirements, [source()]);
    const restriction = source('These special passport arrangements do not establish unrestricted entry to every country.', { id: 1, title: 'Passport exemption entry restrictions', url: 'https://official.test/entry' });
    const renumbered = source(report, { id: 5 });
    const merged = mergeResearchValidation(first, { facts: [{ id: 'scope', requirementId: 'r2', value: restriction.fullArticleText, sourceId: 1, quote: restriction.fullArticleText }], gaps: [] }, requirements, [restriction, renumbered]);
    assert.equal(merged.answerStatus, 'complete');
    assert.equal(merged.facts.length, 4);
    assert.match(merged.content, /Fixture Monarch \[5\]/);
    assert.match(merged.content, /country\. \[1\]/);
    const absentSource = mergeResearchValidation(first, { facts: [], gaps: [] }, requirements, [restriction]);
    assert.equal(absentSource.answerStatus, 'unavailable');
});

test('retained false-premise correction stays quoted and is revalidated after another generation', () => {
    const query = 'Three countries have no rivers.';
    const body = 'Only two countries have no rivers: Fixture A and Fixture B. The claim of three countries is incorrect.';
    const requirements = buildResearchRequirements(query);
    const original = source(body, { id: 2, title: 'Countries with no rivers' });
    const facts = ['Fixture A', 'Fixture B'].map((value, index) => ({ id: `f${index}`, requirementId: 'r1', value, sourceId: 2, quote: body }));
    const first = validateResearchAnswer({ facts, premise: { status: 'contradicted', sourceId: 2, quote: body } }, requirements, [original]);
    const merged = mergeResearchValidation(first, { facts: [], gaps: [] }, requirements, [{ ...original, id: 6 }]);
    assert.equal(merged.answerStatus, 'complete');
    assert.equal(merged.facts.find(f => f.premiseCorrection).correctedCount, 2);
    assert.match(merged.content, /Only two countries.*\[6\]/);
    const changed = mergeResearchValidation(first, { facts: [], gaps: [] }, requirements, [{ ...original, id: 6, fullArticleText: 'No relevant factual passage remains on this page.' }]);
    assert.equal(changed.answerStatus, 'unavailable');
});

test('comparison dates are separate requirements for each numerical estimate', () => {
    const query = 'Compare U.S. and Canada population, with the date of each estimate.';
    const requirements = buildResearchRequirements(query);
    assert.deepEqual(requirements.map(r => [r.entities[0], r.type, r.attribute]), [['United States', 'comparison', 'population'], ['United States', 'date', 'date'], ['Canada', 'comparison', 'population'], ['Canada', 'date', 'date']]);
    const us = source('The U.S. population estimate is 340 million as of July 1, 2024.', { title: 'U.S. population estimate', id: 1, url: 'https://census.test/us' });
    const ca = source('The Canada population estimate is 41 million as of July 1, 2024.', { title: 'Canada population estimate', id: 2, url: 'https://statistics.test/ca' });
    const facts = [{ id: 'us-pop', requirementId: 'r1', value: '340 million', sourceId: 1, quote: us.fullArticleText }, { id: 'us-date', requirementId: 'r2', value: 'July 1, 2024', sourceId: 1, quote: us.fullArticleText }, { id: 'ca-pop', requirementId: 'r3', value: '41 million', sourceId: 2, quote: ca.fullArticleText }, { id: 'ca-date', requirementId: 'r4', value: 'July 1, 2024', sourceId: 2, quote: ca.fullArticleText }];
    assert.equal(validateResearchAnswer({ facts: facts.slice(0, 3) }, requirements, [us, ca]).answerStatus, 'partial');
    const complete = validateResearchAnswer({ facts }, requirements, [us, ca]);
    assert.equal(complete.answerStatus, 'complete');
    assert.match(complete.content, /Canada \(date\): July 1, 2024/);
});

test('a species count can be corrected without manufacturing an extra name', () => {
    const requirements = buildResearchRequirements('Name the four species of elephant living today.');
    assert.equal(requirements[0].expectedCount, 4);
    const body = 'There are three living species of elephant: Fixture Savanna Elephant, Fixture Forest Elephant and Fixture Asian Elephant.';
    const s = source(body, { title: 'Living elephant species', id: 1 });
    const facts = ['Fixture Savanna Elephant', 'Fixture Forest Elephant', 'Fixture Asian Elephant'].map((value, index) => ({ id: `f${index}`, requirementId: 'r1', value, sourceId: 1, quote: body }));
    const result = validateResearchAnswer({ facts, premise: { status: 'contradicted', sourceId: 1, quote: body } }, requirements, [s]);
    assert.equal(result.answerStatus, 'complete');
    assert.equal(result.facts.filter(f => !f.premiseCorrection).length, 3);
    assert.match(result.content, /three living species/);
});

test('independent named examples do not establish an alleged exclusive count', () => {
    const requirements = buildResearchRequirements('Only three people can use the fictional aurora gate.');
    const body = 'Avery North can use the fictional aurora gate. Emery South can use the fictional aurora gate. Quinn West can use the fictional aurora gate.';
    const facts = ['Avery North', 'Emery South', 'Quinn West'].map((value, index) => ({ id: `f${index}`, requirementId: 'r1', value, sourceId: 1, quote: body }));
    const result = validateResearchAnswer({ facts }, requirements, [source(body, { title: 'Fictional aurora gate access' })]);
    assert.equal(result.answerStatus, 'partial');
    assert.match(result.gaps[0].detail, /exclusivity/);
    const explicit = 'Only three people can use the fictional aurora gate: ' + body;
    const supported = validateResearchAnswer({ facts: facts.map(f => ({ ...f, quote: explicit })) }, requirements, [source(explicit, { title: 'Fictional aurora gate access' })]);
    assert.equal(supported.answerStatus, 'complete');
});

test('role and office-holder queries correctly identify person requirement and validate office holders', () => {
    const queries = ['CM of Tamil Nadu', 'CEO of Apple', 'President of France', 'Mayor of London'];
    for (const q of queries) {
        const reqs = buildResearchRequirements(q);
        assert.equal(reqs[0].type, 'names', `Query "${q}" should produce requirement type "names"`);
        assert.equal(reqs[0].entityKind, 'person');
    }
    const q = 'CM of Tamil Nadu';
    const reqs = buildResearchRequirements(q);
    const body = 'M. K. Stalin is the Chief Minister of Tamil Nadu since May 2021.';
    const s = source(body, { title: 'Chief Minister of Tamil Nadu', url: 'https://tn.gov.in/cm' });
    const result = validateResearchAnswer({ facts: [{ id: 'f1', requirementId: 'r1', value: 'M. K. Stalin', sourceId: 1, quote: body }] }, reqs, [s]);
    assert.equal(result.answerStatus, 'complete');
    assert.equal(result.rejectedFacts.length, 0);
    assert.equal(result.content, 'M. K. Stalin [1]');
});

test('entity and numerical lookups establish appropriate requirements without false explanation fallback', () => {
    const capitalReqs = buildResearchRequirements('capital of France');
    assert.equal(capitalReqs[0].type, 'names');
    assert.equal(capitalReqs[0].entityKind, 'place');
    const capitalBody = 'Paris is the capital of France and its largest city.';
    const capitalSource = source(capitalBody, { title: 'France Overview', url: 'https://france.test' });
    const capitalResult = validateResearchAnswer({ facts: [{ id: 'f1', requirementId: 'r1', value: 'Paris', sourceId: 1, quote: capitalBody }] }, capitalReqs, [capitalSource]);
    assert.equal(capitalResult.answerStatus, 'complete');
    assert.equal(capitalResult.content, 'Paris [1]');

    const popReqs = buildResearchRequirements('population of Tokyo');
    assert.equal(popReqs[0].type, 'value');
    const popBody = 'The population of Tokyo metropolitan area is approximately 37 million people.';
    const popSource = source(popBody, { title: 'Tokyo Demographics', url: 'https://tokyo.test' });
    const popResult = validateResearchAnswer({ facts: [{ id: 'f1', requirementId: 'r1', value: '37 million', sourceId: 1, quote: popBody }] }, popReqs, [popSource]);
    assert.equal(popResult.answerStatus, 'complete');
    assert.equal(popResult.content, '37 million [1]');

    const explainReqs = buildResearchRequirements('How does a CEO get appointed');
    assert.equal(explainReqs[0].type, 'explanation');
    const historyReqs = buildResearchRequirements('History of the Prime Minister of UK');
    assert.equal(historyReqs[0].type, 'explanation');
});

});

describe('Research Model Budget & Failover', () => {

const keys = { customGroqKey: 'fixture-groq-secret', customGeminiKey: 'fixture-gemini-secret' };
const body = { facts: [{ id: 'f1', requirementId: 'r1', value: 'Fixture fact', sourceId: 1, quote: 'Fixture fact is stated here.' }] };
const response = (provider, data = body) => Response.json(provider === 'groq'
    ? { choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }] }
    : { candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] }, finishReason: 'STOP' }] });
// Groq-specific failure contracts explicitly select Groq; Automatic is tested below.
const invoke = extra => callResearchModel({ ...keys, selectedModel: 'openai/gpt-oss-120b', system: 'Return supported facts.', prompt: 'A question and evidence.', json: true, timeoutMs: 1000, ...extra });

test('broad research routes compact synthesis to stronger models without forcing Lite, while fast planning can use Lite', () => {
    clearResearchModelHealth();
    const common = { ...keys, selectedModel: 'gemini-3.5-flash-lite' };
    assert.equal(researchModelProviders({ ...common, stage: 'plan' })[0].model, 'gemini-3.5-flash-lite');
    const compact = { ...common, stage: 'final_answer', qualitySynthesis: true, preferSpeed: true, promptChars: 3000 };
    assert.equal(researchModelProviders(compact)[0].model, 'openai/gpt-oss-120b');
    assert.equal(researchModelProviders({ ...compact, excludeModels: new Set(['groq:openai/gpt-oss-120b']) })[0].model, 'qwen/qwen3.8-27b');
    assert.equal(researchModelProviders({ ...compact, promptChars: 18000 })[0].model, 'gemini-3.8-flash');
    assert.equal(researchModelProviders({ ...common, stage: 'final_answer', narrowExtraction: true })[0].model, 'gemini-3.5-flash-lite');
});

test('deadline-aware research sends a larger output budget when more time is available', async () => {
    const original = globalThis.fetch;
    const limits = [];
    globalThis.fetch = async (url, init) => {
        const request = JSON.parse(init.body);
        limits.push(request.max_completion_tokens || request.max_tokens);
        return response('groq');
    };
    try {
        for (const timeoutMs of [3000, 10000]) {
            clearResearchModelHealth(); resetTokenBudgetState();
            assert.deepEqual(await invoke({ deadlineAware: true, timeoutMs, maxOutputTokens: 8192, budget: { calls: 0, maxCalls: 1 } }), body);
        }
        assert.equal(limits.length, 2);
        assert.ok(limits[0] > 0 && limits[1] > limits[0], JSON.stringify(limits));
        assert.ok(limits[1] <= 8192);
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('Automatic research uses GPT-OSS 120B first and recovers through Gemini within its attempt budget', async () => {
    clearResearchModelHealth(); resetTokenBudgetState(); const original = globalThis.fetch; const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(init.body) });
        return String(url).includes('api.groq.com') ? Response.json({}, { status: 503 }) : response('gemini');
    };
    try {
        const providers = researchModelProviders({ ...keys, selectedModel: 'auto' });
        assert.equal(providers[0].name, 'groq'); assert.equal(providers[0].model, 'openai/gpt-oss-120b');
        assert.equal(researchModelProviders({ ...keys, selectedModel: 'gemini-2.5-flash' })[0].name, 'gemini');
        assert.deepEqual(await invoke({ selectedModel: 'auto', budget: { calls: 0, maxCalls: 2 } }), body);
        assert.equal(calls.length, 2); assert.match(calls[0].url, /groq\.com/); assert.match(calls[1].url, /gemini-3\.8-flash/);
        assert.equal(calls[0].body.tools, undefined);
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('actual HTTP response parsing falls back after Groq 400 and records each attempt', async () => {
    clearResearchModelHealth(); resetTokenBudgetState();
    const original = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (url, init) => {
        const request = JSON.parse(init.body);
        requests.push({ url: String(url), request });
        return String(url).includes('api.groq.com') ? new Response('Unsupported parameter', { status: 400 }) : response('gemini');
    };
    const budget = { calls: 0, maxCalls: 4 };
    try {
        assert.deepEqual(await invoke({ budget, reserveAttempts: 2 }), body);
        assert.equal(budget.calls, 2);
        assert.deepEqual(budget.attempts.map(a => a.outcome), ['invalid_request', 'success']);
        assert.equal(requests[0].request.response_format.type, 'json_object');
        assert.equal(requests[1].request.generationConfig.responseMimeType, 'application/json');
        assert.ok(!requests[0].request.tools && !requests[1].request.tools);
        assert.ok(!JSON.stringify(budget.attempts).includes('fixture-'));
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('a slow primary gets a bounded attempt while fallback still gets its own time', async t => {
    clearResearchModelHealth(); resetTokenBudgetState();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const original = globalThis.fetch;
    const attempted = [];
    let aborted = false;
    let started; const primaryStarted = new Promise(resolve => { started = resolve; });
    globalThis.fetch = async (url, { signal } = {}) => {
        const urlStr = String(url);
        if (!urlStr.includes('groq') && !urlStr.includes('googleapis')) {
            return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        attempted.push(urlStr.includes('groq') ? 'groq' : 'gemini');
        if (urlStr.includes('groq')) { started(); return new Promise(() => signal?.addEventListener('abort', () => { aborted = true; }, { once: true })); }
        return response('gemini');
    };
    const budget = { calls: 0, maxCalls: 4 };
    try {
        const pending = invoke({ timeoutMs: 1000, budget });
        await primaryStarted; t.mock.timers.tick(650);
        assert.deepEqual(await pending, body);
        assert.deepEqual(attempted, ['groq', 'gemini']);
        assert.equal(aborted, true);
        assert.deepEqual(budget.attempts.map(a => a.outcome), ['timeout', 'success']);
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('body-read timeout also permits fallback instead of hanging after headers', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const original = globalThis.fetch;
    let started; const bodyStarted = new Promise(resolve => { started = resolve; });
    globalThis.fetch = async url => String(url).includes('groq')
        ? { ok: true, status: 200, json: () => { started(); return new Promise(() => {}); } }
        : response('gemini');
    const budget = { calls: 0, maxCalls: 4 };
    try {
        const pending = invoke({ timeoutMs: 1000, budget });
        await bodyStarted; t.mock.timers.tick(650);
        assert.deepEqual(await pending, body);
        assert.deepEqual(budget.attempts.map(a => a.outcome), ['timeout', 'success']);
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('first generation can never consume the two attempts reserved for final answering', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async url => String(url).includes('groq') ? new Response('bad request', { status: 400 }) : response('gemini');
    const budget = { calls: 0, maxCalls: 4 };
    try {
        await invoke({ budget, reserveAttempts: 2, stage: 'initial_answer' });
        assert.equal(budget.calls, 2);
        const noRoomForMorePlanning = await invoke({ budget, reserveAttempts: 2, stage: 'initial_answer' });
        assert.equal(noRoomForMorePlanning, null);
        assert.equal(budget.calls, 2);
        assert.deepEqual(await invoke({ budget, stage: 'final_answer' }), body);
        assert.equal(budget.calls, 4);
        assert.deepEqual(budget.attempts.map(a => a.stage), ['initial_answer', 'initial_answer', 'final_answer', 'final_answer']);
        assert.equal(await invoke({ budget }), null);
        assert.equal(budget.calls, 4);
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('429 cooldown isolates the affected credential and model', async () => {
    clearResearchModelHealth(); resetTokenBudgetState();
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response('quota exhausted', { status: 429, headers: { 'retry-after': '60' } });
    try {
        await callResearchModel({ system: '', prompt: '', json: true, customGroqKey: 'key-a', budget: { calls: 0, maxCalls: 1 } });
        const unavailableA = researchModelProviders({ customGroqKey: 'key-a', customGeminiKey: '' }).filter(p => p.name === 'groq');
        const availableB = researchModelProviders({ customGroqKey: 'key-b' }).filter(p => p.name === 'groq');
        assert.equal(unavailableA.length, 1);
        assert.notEqual(unavailableA[0].model, 'openai/gpt-oss-120b', 'A model rate limit does not disable every model on the credential');
        assert.equal(availableB.length, 1);
        assert.equal(availableB[0].key, 'key-b');
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('a malformed or incomplete primary response is diagnosed and not accepted as an answer', async () => {
    const original = globalThis.fetch;
    const budget = { calls: 0, maxCalls: 4 };
    globalThis.fetch = async url => String(url).includes('groq')
        ? Response.json({ choices: [{ message: { content: '{bad json' }, finish_reason: 'stop' }] })
        : response('gemini');
    try {
        assert.deepEqual(await invoke({ budget }), body);
        assert.equal(budget.attempts[0].outcome, 'invalid_json');
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('already-cancelled request starts no provider work', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => assert.fail('Cancelled request must not fetch');
    const controller = new AbortController(); controller.abort();
    try { assert.equal(await invoke({ signal: controller.signal }), null); }
    finally { globalThis.fetch = original; }
});

test('paid/unknown selected models never replace the allowed existing text models', () => {
    const providers = researchModelProviders({ ...keys, selectedModel: 'gemini-unrecognized-pro' });
    assert.equal(providers[0].model, 'gemini-3.8-flash');
    assert.equal(researchModelProviders({ ...keys, complexity: 'instant' }).find(p => p.name === 'gemini').model, 'gemini-3.5-flash-lite');
    assert.equal(researchModelProviders({ ...keys, stage: 'plan' }).find(p => p.name === 'gemini').model, 'gemini-3.5-flash-lite');
    assert.equal(researchModelProviders({ ...keys, complexity: 'instant' }).find(p => p.name === 'groq').model, 'openai/gpt-oss-20b');
    assert.equal(researchModelProviders({ ...keys, preferSpeed: true }).find(p => p.name === 'groq').model, 'openai/gpt-oss-20b');
    assert.ok(providers.every(provider => !provider.model.includes('unrecognized')));
});

test('503 transient failure puts failing research model on cooldown and retries healthy Gemini/Groq fallbacks with generous timeout', async () => {
    clearResearchModelHealth(); resetTokenBudgetState();
    const original = globalThis.fetch;
    const calledModels = [];
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        const model = u.includes('googleapis.com') ? (/\/models\/([^:]+):/.exec(u)?.[1] || 'gemini') : JSON.parse(init.body).model;
        calledModels.push(model);
        if (model === 'gemini-3.8-flash' || model === 'openai/gpt-oss-120b') {
            return Response.json({}, { status: 503 });
        }
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ facts: [], gaps: [] }) }] } }] });
    };
    try {
        const result = await callResearchModel({
            system: 'Extract facts JSON.',
            prompt: 'Status update',
            json: true,
            maxAttempts: 4,
            budget: { calls: 0, maxCalls: 6 },
            customGeminiKey: 'gem-key',
            customGroqKey: 'groq-key'
        });
        assert.deepEqual(result, { facts: [], gaps: [] });
        assert.ok(calledModels.includes('gemini-3.8-flash'));
        assert.ok(calledModels.includes('openai/gpt-oss-120b'));
        assert.ok(calledModels.includes('gemini-3.6-flash'));
        const afterCooldown = researchModelProviders({ customGeminiKey: 'gem-key', customGroqKey: 'groq-key' });
        assert.ok(!afterCooldown.some(p => p.model === 'gemini-3.8-flash'), '503 failing Gemini model must stay in cooldown');
        assert.ok(!afterCooldown.some(p => p.model === 'openai/gpt-oss-120b'), '503 failing Groq model must stay in cooldown');
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('deterministicResearchPlan preserves root subject across unlimited follow-up turns', () => {
    const context = [
        { role: 'user', content: 'Latest NASA Artemis mission status' },
        { role: 'assistant', content: 'Artemis II is scheduled as a crewed lunar flyby.' },
        { role: 'user', content: 'Who are the assigned crew members?' },
        { role: 'assistant', content: 'Reid Wiseman, Victor Glover, Christina Koch, and Jeremy Hansen.' },
        { role: 'user', content: 'Why was it delayed earlier?' },
        { role: 'assistant', content: 'Heat shield and life-support hardware reviews pushed the schedule.' }
    ];
    const followUp = deterministicResearchPlan('Any upcoming launch updates?', context);
    assert.match(followUp.query, /NASA Artemis/i);
    assert.ok(followUp.queries.some(q => /NASA Artemis/i.test(q) && /launch/i.test(q)));
    assert.equal(followUp.ambiguous, false);
});

test('validateResearchAnswer normalizes typographic dashes and quotes, leaves colons unescaped, and avoids double periods on gaps', () => {
    const src = [{
        id: 1,
        title: 'Artemis mission update',
        url: 'https://science.example/artemis',
        pageFetched: true,
        fullArticleText: "NASA's Artemis mission launched at 6:35 p.m. EDT after resolving post-launch inspection checks."
    }];
    const reqs = buildResearchRequirements('Artemis mission launch status');
    const validated = validateResearchAnswer({
        facts: [{
            id: 'f1',
            requirementId: reqs[0].id,
            sourceId: 1,
            quote: 'NASA’s Artemis mission launched at 6:35 p.m. EDT after resolving post‑launch inspection checks.',
            value: 'NASA’s Artemis mission launched at 6:35 p.m. EDT after resolving post‑launch inspection checks.'
        }],
        gaps: [{ requirementId: reqs[0].id, detail: 'Recovery timeline was not reported.' }]
    }, reqs, src);
    assert.equal(validated.facts.length, 1);
    assert.match(validated.content, /6:35 p\.m\./);
    assert.doesNotMatch(validated.content, /6\\:35/);
    assert.doesNotMatch(validated.content, /\.\./);
});

test('validateResearchAnswer decodes HTML entities and accepts passage-grounded explanation values while still rejecting unquoted numbers or claims', () => {
    const src = [{
        id: 1,
        title: "See NASA's Artemis II mission - Scientific American",
        url: 'https://science.example/artemis-ii',
        pageFetched: true,
        fullArticleText: 'The Artemis II mission&rsquo;s 10-day odyssey around the moon tested life-support and navigation systems safely.'
    }];
    const reqs = buildResearchRequirements('Latest NASA Artemis mission status — Why was it delayed earlier?');
    const validated = validateResearchAnswer({
        facts: [
            {
                id: 'f1',
                requirementId: reqs[0].id,
                sourceId: 1,
                quote: "The Artemis II mission's 10-day odyssey around the moon tested life-support and navigation systems safely.",
                value: 'Artemis II tested navigation and life-support systems safely during the 10-day odyssey.'
            },
            {
                id: 'f2',
                requirementId: reqs[0].id,
                sourceId: 1,
                quote: "The Artemis II mission's 10-day odyssey around the moon tested life-support and navigation systems safely.",
                value: 'Artemis II lasted 900 days.'
            }
        ],
        gaps: [{ requirementId: reqs[0].id, detail: 'Why was it delayed earlier?' }]
    }, reqs, src);
    assert.equal(validated.facts.length, 1);
    assert.equal(validated.rejectedFacts.length, 1);
    assert.doesNotMatch(validated.content, /\?\./);
});

});

describe('Research Lifecycle & Streaming', () => {

const html = readAppSource();

// Execute the production UI entrypoints with a small DOM, rather than reimplementing their logic.
function productionFunction(name) {
    const match = new RegExp(`(?:^|\\n)([ \\t]*)(?:async )?function ${name}\\(`).exec(html);
    assert.ok(match, `Missing production function ${name}`);
    const start = match.index + (html[match.index] === '\n' ? 1 : 0);
    const end = html.indexOf(`\n${match[1]}}`, start);
    assert.ok(end > start, `Missing end of production function ${name}`);
    return html.slice(start, end + match[1].length + 2);
}

function element() {
    return {
        isConnected: true, style: {}, dataset: {}, textContent: '', children: [],
        classList: { add() {}, remove() {}, contains() { return false; } },
        querySelector() { return null; }, querySelectorAll() { return []; },
        setAttribute() {}, appendChild(child) { this.children.push(child); },
        remove() { this.isConnected = false; }
    };
}

function uiHarness({ stream, replacement = false } = {}) {
    const storage = new Map();
    const rows = new Map();
    const renders = [];
    const records = [];
    const transitions = [];
    const indicator = element();
    const chat = element();
    const source = { id: 7, title: 'Orbital telescope calibration', url: 'https://science.example.com/calibration', snippet: 'Reference star observations support calibration.' };
    const noop = () => {};
    const oldRow = element();
    oldRow.textContent = 'The previous supported answer';
    const ctx = {
        console, performance, AbortController, setTimeout, clearTimeout, Intl,
        chatSessions: [{ id: 'chat_a', messages: [{ role: 'user', text: 'Orbital telescope calibration', turnId: 'a1' }], webSearchMode: 'off' }],
        activeChatSessionId: 'chat_a', conversationContext: [{ role: 'user', text: 'Stale unrelated chat' }],
        conversationHistory: [], chatHistory: [], isRestoringChatSession: false,
        pendingChatRestoreSearchQuery: '', pendingChatRestoreTargetMessageId: '',
        activeResponseRenderContext: replacement ? { isRegeneration: true, turnId: 'a1', replacementCandidate: null } : null,
        _composerWebMode: 'off', _activeCapabilityPill: null,
        activeRequestControllers: new Set(), activeRequestController: null,
        activeTypewriterRuns: new Set(), activeTypewriterTimeouts: new Set(),
        CHAT_SESSION_MAX_MESSAGES: 100, CHAT_ACTIVE_DRAFT_STORAGE_KEY: 'draft',
        APP_CONFIG: { endpoints: { search: '/api/search' } },
        localStorage: { setItem: (key, value) => storage.set(key, value), getItem: key => storage.get(key) || null },
        document: {
            body: element(),
            getElementById: id => id === 'chat-container' ? chat : null,
            querySelector: selector => selector.includes('thinking-timer') ? indicator : null,
            querySelectorAll: selector => selector === '.chat-row[data-message-id]' ? [...rows.values()].filter(row => row.isConnected) : [],
            createElement: () => element()
        },
        window: {
            APP_CONFIG: { endpoints: { search: '/api/search' } }, innerWidth: 1200,
            JarvisResponseProtocol: { publicCompletion },
            JarvisLiveResearch: { BoundedLiveResearchController, streamResearchRequest: stream
                ? (endpoint, payload, options) => stream({ ...payload, ...options })
                : (async () => ({ content: 'Supported answer. [7]', sources: [source], provenance: 'web_grounded', answerStatus: 'complete', verified: true })) },
            JarvisInteractionState: { transition: (...args) => transitions.push(args), isBusy: () => false, resetToIdle: noop },
            JarvisConversation: { reset: noop, buildContext: () => [{ role: 'user', content: 'Also stale' }] }
        },
        updateWebSearchToggleUi: noop, updateCapabilityPillsUi: noop,
        saveChatSessions: noop, chatSessionHasUserMessage: session => session.messages.some(item => item.role === 'user'),
        isInvalidOrGenericChatTitle: () => false, deriveChatTitleFromMessages: () => 'Example',
        showThinkingIndicator: noop, hideThinkingIndicator: noop, normalizeUserQuery: text => String(text || '').trim(),
        hasSearchableContent: text => Boolean(text?.trim()),
        addChatMessage(text, isUser, typewriter, meta) {
            const id = `message_${rows.size}`;
            const row = element();
            row.dataset.messageId = id;
            row.dataset.turnId = meta.turnId;
            if (ctx.activeResponseRenderContext?.isRegeneration) {
                row.isConnected = false;
                ctx.activeResponseRenderContext.replacementCandidate = {
                    messageId: id, messageDiv: row, replaceTarget: oldRow, replaceMessageId: 'old'
                };
            }
            rows.set(id, row);
            return id;
        },
        updateStreamingAssistantMessage: (id, content, meta) => renders.push({ id, content, meta }),
        recordActiveChatMessage: (...args) => records.push(args), saveToHistory: noop,
        getSelectedModel: () => 'auto',
        isConverseSpeechActive: () => false, isAssistantProcessing: () => false,
        resetComposerToIdle: noop, stopActiveTypewriterAnimations: noop, stopConverseSpeech: noop,
        clearResponseRecoveryPrompt: noop, resetAssistantProcessingState: noop, toggleSendButton: noop,
        showTemporaryMessage: noop, updateChatEmptyStateVisibility: noop, toggleDeepReasoningMode: noop,
        clearVisionContext: noop, persistActiveSessionSnapshot: noop, renderChatSidebarList: noop,
        forgetActiveEmptyChatDraft: noop, closeChatSessionMenu: noop, hydrateSessionMessagesFromHistory: () => false,
        buildHistoryFromChatSession: session => session.messages, restoreConversationEngineForSession: noop,
        assistantMessageMeta: new Map(), getConversationTurn: () => null,
        oldRow
    };
    vm.createContext(ctx);
    for (const name of ['getCachedUserLocationSnapshot', 'isLocationDependentQueryText', 'getUserLocationForQuery', 'createChatSession', 'normalizeChatSession', 'compactChatSessionForStorage', 'rememberActiveEmptyChatDraft', 'loadActiveEmptyChatDraft', 'getWebSearchMode', 'setWebSearchMode', 'cycleWebSearchMode', 'getActiveResearchContext', 'renderLiveResearchAnswerStatus', 'findAssistantMessageRow', 'stopActiveGeneration', 'startNewChatSession', 'restoreChatSession', 'handleBoundedLiveResearchQuery', 'commitRegenerationCandidate']) {
        vm.runInContext(productionFunction(name), ctx);
    }
    return { ctx, source, renders, records, rows, storage, indicator, transitions, oldRow };
}

test('search stays enabled after canonical completion and persists through storage and restore', async () => {
    const { ctx, renders } = uiHarness();
    ctx.cycleWebSearchMode();
    assert.equal(ctx.getWebSearchMode(), 'force');
    assert.equal(await ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration'), true);
    assert.equal(ctx.getWebSearchMode(), 'force');
    assert.equal(ctx.chatSessions[0].webSearchMode, 'force');
    assert.equal(renders[0].meta.verified, true);
    const saved = JSON.parse(JSON.stringify(ctx.compactChatSessionForStorage(ctx.chatSessions[0])));
    const restored = ctx.normalizeChatSession(saved);
    ctx.chatSessions.push({ id: 'chat_b', messages: [], webSearchMode: 'off' });
    ctx.activeChatSessionId = 'chat_b';
    ctx.setWebSearchMode('off');
    ctx.chatSessions[0] = restored;
    ctx.restoreChatSession('chat_a');
    assert.equal(ctx.getWebSearchMode(), 'force');
    ctx.cycleWebSearchMode();
    assert.equal(ctx.chatSessions[0].webSearchMode, 'auto');
    ctx.setWebSearchMode('off');
    assert.equal(ctx.chatSessions[0].webSearchMode, 'off');
});

test('an empty conversation draft retains its mode across reload', () => {
    const { ctx, storage } = uiHarness();
    ctx.chatSessions[0].messages = [];
    ctx.setWebSearchMode('force');
    assert.equal(JSON.parse(storage.get('draft')).webSearchMode, 'force');
    assert.equal(ctx.loadActiveEmptyChatDraft().webSearchMode, 'force');
});

test('new conversations cancel remote research, clear context and start with smart auto search', async () => {
    let aborted = false;
    const { ctx } = uiHarness({ stream: ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve({ content: 'late' }); }, { once: true })) });
    ctx.setWebSearchMode('force');
    const pending = ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    const fresh = ctx.startNewChatSession({ forceNew: true });
    assert.equal(aborted, true);
    assert.equal(await pending, true, 'The cancelled submission is handled and must not start another route');
    assert.equal(fresh.webSearchMode, 'auto');
    assert.equal(ctx.getWebSearchMode(), 'auto');
    assert.equal(ctx.conversationContext.length, 0);
});

test('research context contains only the active chat and excludes the submitted message', async () => {
    let actualContext;
    const { ctx } = uiHarness({ stream: async ({ context }) => { actualContext = context; return { content: 'No evidence', answerStatus: 'unavailable', verified: false }; } });
    ctx.chatSessions.push({ id: 'chat_b', messages: [{ role: 'user', text: 'Secret other chat' }], webSearchMode: 'off' });
    ctx.chatSessions[0].messages = [
        { role: 'user', text: 'Tell me about telescope calibration' },
        { role: 'assistant', text: 'Calibration uses a reference star.' },
        { role: 'user', text: 'And its detector?' }
    ];
    await ctx.handleBoundedLiveResearchQuery('And its detector?');
    assert.deepEqual(Array.from(actualContext, item => item.content), ['Tell me about telescope calibration', 'Calibration uses a reference star.']);
    ctx.activeResponseRenderContext = { isRegeneration: true, turnId: '', replacementCandidate: null };
    assert.deepEqual(Array.from(ctx.getActiveResearchContext('And its detector?'), item => item.content), ['Tell me about telescope calibration', 'Calibration uses a reference star.']);
});

test('Stop settles the actual UI request even when a provider ignores cancellation, and late events are ignored', async () => {
    let emit;
    const { ctx, renders, records } = uiHarness({ stream: ({ onEvent }) => { emit = onEvent; return new Promise(() => {}); } });
    const pending = ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    ctx.stopActiveGeneration();
    assert.equal(await Promise.race([pending, new Promise((_, reject) => setTimeout(() => reject(new Error('UI promise hung')), 250))]), true);
    emit('token', { token: 'Late unsupported answer' });
    emit('done', { content: 'Late answer', answerStatus: 'complete', verified: true });
    assert.equal(renders.length, 0);
    assert.equal(records.length, 0);
});

test('switching chats cancels research and rejects all late UI and history updates', async () => {
    let emit;
    const { ctx, renders, records } = uiHarness({ stream: ({ onEvent }) => { emit = onEvent; return new Promise(() => {}); } });
    ctx.chatSessions.push({ id: 'chat_b', messages: [{ role: 'user', text: 'Different topic' }], webSearchMode: 'off' });
    ctx.setWebSearchMode('force');
    const pending = ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    ctx.restoreChatSession('chat_b');
    assert.equal(await pending, true);
    assert.equal(ctx.getWebSearchMode(), 'off');
    assert.deepEqual(Array.from(ctx.conversationContext, item => item.text), ['Different topic']);
    emit('status', { status: 'synthesizing', message: 'late' });
    emit('sources', { sources: [] });
    emit('done', { content: 'Wrong chat', answerStatus: 'complete', verified: true });
    assert.equal(renders.length, 0);
    assert.equal(records.length, 0);
});

test('stopped regeneration still requires an evidence-validated replacement', async () => {
    const { ctx, oldRow, renders, records } = uiHarness({ replacement: true, stream: () => new Promise(() => {}) });
    const pending = ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    ctx.stopActiveGeneration();
    assert.equal(await pending, false);
    assert.equal(oldRow.textContent, 'The previous supported answer');
    assert.equal(renders.length, 0);
    assert.equal(records.length, 0);
});

test('partial answers remain unverified even when provenance says web_grounded', async () => {
    const harness = uiHarness();
    harness.ctx.window.JarvisLiveResearch.streamResearchRequest = async () => ({ content: 'One supported fact. [7] Missing the date.', sources: [harness.source], answerStatus: 'partial', verified: true, provenance: 'web_grounded' });
    await harness.ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    assert.equal(harness.renders[0].meta.answerStatus, 'partial');
    assert.equal(harness.renders[0].meta.verified, false);
    assert.equal(harness.renders[0].meta.sourceType, 'retrieved');
    assert.equal([...harness.rows.values()][0].dataset.answerStatus, 'partial');
});

test('a labeled fallback retains partial completion status in conversation storage', async () => {
    const harness = uiHarness();
    harness.ctx.window.JarvisLiveResearch.streamResearchRequest = async () => ({ content: 'General knowledge (live verification unavailable)\n\nA reference star can calibrate a telescope.', sources: [], answerStatus: 'unavailable', verified: false, provenance: 'labeled_model_fallback' });
    await harness.ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    assert.equal(harness.renders[0].meta.completionStatus, 'partial');
    assert.equal(harness.records[0][3].completionStatus, 'partial');
    assert.equal(harness.records[0][3].verified, false);
});

test('regeneration preserves the prior response until a supported canonical replacement exists', async () => {
    let emit;
    let finish;
    const { ctx, source, renders, oldRow } = uiHarness({ replacement: true, stream: ({ onEvent }) => { emit = onEvent; return new Promise(resolve => { finish = resolve; }); } });
    const pending = ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    emit('sources', { sources: [source] });
    emit('token', { token: 'Unvalidated proposed answer [7]' });
    assert.equal(renders.length, 0);
    assert.equal(oldRow.textContent, 'The previous supported answer');
    assert.notEqual(oldRow.style.display, 'none');
    assert.equal(ctx.commitRegenerationCandidate(ctx.activeResponseRenderContext), false);
    finish({ content: 'The provider failed', answerStatus: 'unavailable', verified: false, sources: [source] });
    assert.equal(await pending, false);
    assert.equal(renders.length, 0);
    assert.equal(ctx.commitRegenerationCandidate(ctx.activeResponseRenderContext), false);
});

test('a supported canonical answer updates only the detached regeneration candidate before commit', async () => {
    let emit;
    let finish;
    const { ctx, source, renders, oldRow } = uiHarness({ replacement: true, stream: ({ onEvent }) => { emit = onEvent; return new Promise(resolve => { finish = resolve; }); } });
    const pending = ctx.handleBoundedLiveResearchQuery('Orbital telescope calibration');
    emit('token', { token: 'Provisional text' });
    assert.equal(renders.length, 0);
    finish({ content: 'The supported replacement. [7]', answerStatus: 'complete', verified: true, provenance: 'web_grounded', sources: [source] });
    assert.equal(await pending, true);
    assert.equal(renders[0].content, 'The supported replacement. [7]');
    assert.equal(ctx.activeResponseRenderContext.replacementCandidate.researchValidated, true);
    assert.equal(ctx.findAssistantMessageRow(renders[0].id), ctx.activeResponseRenderContext.replacementCandidate.messageDiv);
    assert.equal(oldRow.textContent, 'The previous supported answer');
    assert.notEqual(oldRow.style.display, 'none');
});

test('serialized partial answers retain status and citation IDs without gaining verification', () => {
    const { ctx } = uiHarness();
    ctx.chatSessions[0].messages.push({ role: 'assistant', text: 'Supported fact. [7]', answerStatus: 'partial', verified: true, sources: [{ id: 7, title: 'Source', url: 'https://example.com/reference' }] });
    const serialized = JSON.parse(JSON.stringify(ctx.compactChatSessionForStorage(ctx.chatSessions[0])));
    const restored = ctx.normalizeChatSession(serialized);
    assert.equal(restored.messages[1].answerStatus, 'partial');
    assert.equal(restored.messages[1].verified, false);
    assert.equal(restored.messages[1].sources[0].id, 7);
});

test('canonical completion rejects legacy verification guesses and accepts final-only citation IDs', async () => {
    const controller = new BoundedLiveResearchController();
    const result = await controller.execute({ query: 'orbital telescope calibration', researchStreamFn: async () => ({ content: 'A claimed answer [9]', provenance: 'web_grounded', verified: true, sources: [{ id: 9, title: 'Calibration', url: 'https://example.com/calibration' }] }) });
    assert.equal(result.answerStatus, 'unavailable');
    assert.equal(result.verified, false);
    assert.equal(result.success, false);
    assert.equal(result.sources[0].id, 9);
});

test('the SSE reader emits progress and canonical completion but ignores events after done', async () => {
    const original = globalThis.fetch;
    const events = [];
    const wire = [['status', { message: 'Reading primary sources' }], ['done', { content: 'Supported. [1]', answerStatus: 'complete', verified: true }], ['token', { token: 'late' }]];
    globalThis.fetch = async () => new Response(wire.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    try {
        const result = await streamResearchRequest('/api/search', { query: 'calibration' }, { onEvent: event => events.push(event) });
        assert.equal(result.answerStatus, 'complete');
        assert.deepEqual(events, ['status', 'done']);
    } finally { globalThis.fetch = original; }
});

});

describe('Research Retrieval & Extraction', () => {

function ddgHtml(items) {
    return items.map(item => `<a class="result__a" href="${item.url}">${item.title}</a><a class="result__snippet">${item.snippet || item.title}</a>`).join('\n');
}

async function withProviders(fetcher, run) {
    const original = globalThis.fetch;
    const previous = Object.fromEntries(['SEARXNG_URL', 'SEARCH_CIRCUIT_BREAKER', 'CRAWL4AI_URL'].map(key => [key, process.env[key]]));
    process.env.SEARXNG_URL = 'https://search-provider.test/search';
    process.env.SEARCH_CIRCUIT_BREAKER = 'false';
    delete process.env.CRAWL4AI_URL;
    globalThis.fetch = fetcher;
    clearExtractorCaches();
    const { clearDdgCooldown } = await import('../api/_lib/free-live/providers.js');
    clearDdgCooldown();
    try { return await run(); }
    finally {
        globalThis.fetch = original;
        clearExtractorCaches();
        clearDdgCooldown();
        for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
}

test('general indexes return relevant originals before any supplementary news request', async () => {
    const seen = [];
    const items = [1, 2].map(i => ({ title: `Orbital telescope calibration instrument reference ${i}`, url: `https://science${i}.test/calibration`, snippet: 'Orbital telescope calibration measures reference stars and instrument response.' }));
    await withProviders(async url => {
        seen.push(String(url));
        if (String(url).includes('html.duckduckgo.com')) return new Response(ddgHtml(items));
        return Response.json({});
    }, async () => {
        const results = await searchResearchSources('orbital telescope calibration', { timeoutMs: 1200 });
        assert.equal(results.length, 2);
        assert.ok(results.every(source => source.sourceType === 'live_web'));
        assert.ok(!seen.some(url => /news\.google|news\.yahoo|gdelt|serper|exa|generativelanguage/.test(url)));
    });
});

test('blocked general providers fall through to news and preserve publisher identity', async () => {
    const seen = [];
    const diagnostics = [];
    const rss = '<rss><channel><item><title>Three people travel without a passport - Royal Publisher</title><link>https://news.google.com/rss/articles/opaque-fixture</link><source url="https://royal.test">Royal Publisher</source><description>The report identifies three people who travel without a passport.</description></item></channel></rss>';
    await withProviders(async url => {
        seen.push(String(url));
        if (String(url).includes('news.google.com/rss/search')) return new Response(rss);
        if (/duckduckgo|search-provider/.test(String(url))) return new Response('Quota exceeded', { status: 429 });
        return Response.json({});
    }, async () => {
        const results = await searchResearchSources('three people travel without a passport', { timeoutMs: 1200, onDiagnostic: item => diagnostics.push(item) });
        const source = results.find(item => item.publisher === 'Royal Publisher');
        assert.ok(source);
        assert.equal(source.publisherDomain, 'royal.test');
        assert.equal(source.domain, 'royal.test');
        assert.equal(source.discoveryUrl, source.url);
        assert.ok(seen.findIndex(url => url.includes('news.google.com')) > seen.findIndex(url => url.includes('duckduckgo')));
        assert.ok(diagnostics.some(item => item.reason === 'http_429'));
    });
});

test('a conceptual Next.js explanation prioritizes official docs and excludes retailer and incident pages', async () => {
    const seen = [];
    const items = [
        { title: 'Next Official Site: clothes and homeware', url: 'https://www.next.co.uk/', snippet: 'Shop clothes in the Next app.' },
        { title: 'React Server Components vulnerability enables remote code execution in Next.js', url: 'https://security.test/rce', snippet: 'React Server Components in Next.js vulnerability advisory.' },
        { title: 'Server and Client Components | Next.js', url: 'https://nextjs.org/docs/app/getting-started/server-and-client-components', snippet: 'React Server Components in Next.js render components on the server.' },
        { title: 'React Server Components explained in Next.js', url: 'https://developer.test/next', snippet: 'An explanation of React Server Components in Next.js.' }
    ];
    await withProviders(async url => {
        seen.push(String(url));
        if (String(url).includes('html.duckduckgo.com')) return new Response(ddgHtml(items));
        return Response.json({});
    }, async () => {
        assert.equal(isTechnicalDocumentationQuery('What are React Server Components in Next.js?'), true);
        assert.equal(isTechnicalDocumentationQuery('Latest Next.js security news'), false);
        const results = await searchResearchSources('What are React Server Components in Next.js?', { timeoutMs: 1200 });
        assert.equal(new URL(results[0].url).hostname, 'nextjs.org');
        assert.ok(!results.some(source => /next\.co\.uk|security\.test/.test(source.url)));
        assert.ok(!seen.some(url => /news\.google|news\.yahoo|gdelt/.test(url)));
    });
});

test('failed opaque wrapper decoding recovers the exact article on its publisher and reads its body', async () => {
    const source = { title: 'Three people travel without a passport - Royal Publisher', url: 'https://news.google.com/rss/articles/recovery-fixture', domain: 'royal.test', publisher: 'Royal Publisher' };
    const direct = 'https://royal.test/features/passport-travel';
    const queries = [];
    await withProviders(async (url, init) => {
        if (String(url).includes('html.duckduckgo.com')) {
            queries.push(new URL(url).searchParams.get('q'));
            return new Response(ddgHtml([{ title: 'Three people travel without a passport', url: direct }]));
        }
        if (String(url) === direct) return new Response('<title>Three people travel without a passport</title><article><p>The passport travel report identifies three people who use special international arrangements.</p><ul><li>Fixture Monarch</li><li>Fixture Emperor</li><li>Fixture Empress</li></ul><p>The special arrangements do not mean unrestricted entry to every country in the world.</p></article>');
        if (String(url).includes('news.google.com/rss/articles')) return new Response('<html>No decode attributes</html>');
        return Response.json({});
    }, async () => {
        const article = await crawlArticleBody(source.url, { source, query: 'three people travel without a passport', timeoutMs: 2000 });
        assert.ok(article);
        assert.equal(article.url, direct);
        assert.equal(article.publisherDomain, 'royal.test');
        assert.equal(article.discoveryUrl, source.url);
        assert.match(article.bodyText, /Fixture Empress/);
        assert.ok(queries.some(query => query === '"Three people travel without a passport" site:royal.test'));
    });
});

test('publisher recovery does not use a similar title on another publisher', async () => {
    const source = { title: 'Three people travel without a passport', url: 'https://news.google.com/rss/articles/wrong-fixture', publisher: 'Royal Publisher', publisherDomain: 'royal.test' };
    assert.equal(buildPublisherRecoveryQuery(source), '"Three people travel without a passport" site:royal.test');
    assert.equal(isMatchingPublisherArticle({ title: source.title, url: 'https://other.test/copy' }, source), false);
    await withProviders(async url => String(url).includes('html.duckduckgo.com') ? new Response(ddgHtml([{ title: source.title, url: 'https://other.test/copy' }])) : Response.json({}), async () => {
        assert.equal(await recoverPublisherArticleUrl(source, { timeoutMs: 500 }), '');
    });
    assert.equal(preserveDiscoveryMetadata(source).publisherDomain, 'royal.test');
});

test('a single factual passage and short adjacent names are retained without accepting unrelated numeric entities', () => {
    const article = extractArticleFromHtml('<title>Passport travel arrangements</title><article><p>Three people can travel without a passport using special arrangements for official visits.</p><ul><li>Fixture Monarch</li><li>Fixture Emperor</li><li>Fixture Empress</li></ul></article>', 'https://royal.test/facts', '3 persons can travel without a passport');
    assert.ok(article);
    for (const name of ['Fixture Monarch', 'Fixture Emperor', 'Fixture Empress']) assert.match(article.bodyText, new RegExp(name));
    assert.equal(isParagraphRelevant('In 2025, Kazakhstan Bridge opened for regular traffic in Central Asia.', ['passport', 'travel']), false);
    const alias = extractArticleFromHtml('<title>United States inflation</title><article><p>United States inflation measures changes in consumer prices over a period of time.</p></article>', 'https://economy.test/data', 'U.S. inflation');
    assert.ok(alias);
});

test('provider deadline cancels real pending requests and cannot add late discovery results', async () => {
    let aborted = 0;
    const diagnostics = [];
    await withProviders((url, init) => new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => { aborted++; reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    }), async () => {
        const started = Date.now();
        const result = await searchResearchSources('orbital telescope calibration', { timeoutMs: 120, onDiagnostic: item => diagnostics.push(item) });
        assert.deepEqual(result, []);
        assert.ok(Date.now() - started < 500);
        assert.ok(aborted > 0);
        const count = diagnostics.length;
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(diagnostics.length, count);
    });
});

test('comparisons discover each subject and require the requested attribute in retained sources', async () => {
    const query = 'Compare the population of the U.S. and Canada.';
    assert.deepEqual(buildComparisonSearchQueries(query), ['United States population', 'Canada population']);
    assert.equal(matchesComparisonAttribute(query, { title: 'How does U.S. life expectancy compare with Canada?' }), false);
    const searched = [];
    await withProviders(async (url, init) => {
        if (String(url).includes('html.duckduckgo.com')) {
            const candidate = new URL(url).searchParams.get('q');
            searched.push(candidate);
            const items = candidate === 'United States population'
                ? [{ title: 'United States population estimates', url: 'https://www.census.gov/quickfacts/US', snippet: 'United States population estimates cover the resident population.' }]
                : candidate === 'Canada population'
                    ? [{ title: 'Canada population estimates', url: 'https://www.statcan.gc.ca/population', snippet: 'Canada population estimates are measured every quarter.' }]
                    : [{ title: 'How does U.S. life expectancy compare to Canada?', url: 'https://health.test/life-expectancy', snippet: 'United States and Canada life expectancy in the latest report.' }];
            return new Response(ddgHtml(items));
        }
        return Response.json({});
    }, async () => {
        const sources = await searchResearchSources(query, { timeoutMs: 1000 });
        assert.ok(searched.includes('United States population'));
        assert.ok(searched.includes('Canada population'));
        assert.equal(sources.length, 2);
        assert.ok(sources.every(source => !source.url.includes('health.test')));
    });
});

test('large HTML responses retain bounded opening evidence instead of discarding the entire page', async () => {
    const body = '<html><title>United States population</title><main><p>The United States population estimate is based on census counts and demographic changes.</p>' + '<div>' + 'Background formatting data. '.repeat(110000) + '</div></main></html>';
    await withProviders(async () => new Response(body, { headers: { 'content-type': 'text/html', 'content-length': String(Buffer.byteLength(body)) } }), async () => {
        const article = await crawlArticleResilient('https://statistics.test/demographics', 'Compare the population of the U.S. and Canada.', { timeoutMs: 1000 });
        assert.ok(article);
        assert.equal(article.truncated, true);
        assert.match(article.bodyText, /United States population estimate/);
        assert.ok(article.bodyText.length < 12000);
    });
});

});

describe('Research Engine HTTP & Providers', () => {

const question = 'Compare U.S. and Canada population';
const us = 'The United States population was 340 million in the fixture census. The population estimate covers residents in all states.';
const canada = 'Canada population was 41 million in the fixture census. This population estimate covers residents across the country.';
const record = (country, text) => ({ title: `${country} population census`, url: `https://census.example/${country}`, snippet: text });
const fact = (requirementId, value, sourceId, quote) => ({ id: requirementId, requirementId, value, sourceId, quote });
const keys = { customGroqKey: 'http-fixture-groq', customGeminiKey: 'http-fixture-gemini' };

test('two real provider generations parse JSON, search a precise gap, and stop at four HTTP attempts', async () => {
    clearResearchModelHealth(); resetTokenBudgetState();
    const original = globalThis.fetch;
    const requests = [];
    const searches = [];
    globalThis.fetch = async (url, init) => {
        const request = JSON.parse(init.body);
        requests.push(request);
        if (request.model === 'openai/gpt-oss-120b') return new Response('invalid request', { status: 400 });
        const isGemini = String(url).includes('googleapis.com');
        const input = JSON.parse(isGemini ? request.contents[0].parts[0].text : request.messages.at(-1).content);
        const usId = Number(input.sourceExcerpts.match(/\[(\d+)\] United States/)?.[1]);
        const caId = Number(input.sourceExcerpts.match(/\[(\d+)\] Canada/)?.[1]);
        const data = { facts: [fact('r1', us, usId, us)], gaps: [{ requirementId: 'r2', detail: 'Canada population census value', query: 'Canada population census' }] };
        if (caId) { data.facts.push(fact('r2', canada, caId, canada)); data.gaps = []; }
        return Response.json(isGemini
            ? { candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] }, finishReason: 'STOP' }] }
            : { choices: [{ message: { content: JSON.stringify(data) }, finish_reason: 'stop' }] });
    };
    try {
        const result = await runResearch(question, { ...keys, timeoutMs: 45000 }, {
            search: async q => { searches.push(q); return searches.length === 1 ? [record('United States', us)] : [record('Canada', canada)]; },
            extract: async url => ({ url, bodyText: url.includes('Canada') ? canada : us })
        });
        assert.equal(result.answerStatus, 'complete', JSON.stringify({ facts: result.facts, coverage: result.research.coverage, diagnostics: result.research.diagnostics }));
        assert.equal(result.verified, true);
        assert.equal(result.research.modelGenerations, 2);
        assert.equal(result.research.modelCalls, 4);
        assert.equal(requests.length, 4);
        assert.deepEqual(result.research.modelAttempts.map(a => a.outcome), ['invalid_request', 'success', 'invalid_request', 'success']);
        assert.ok(searches.slice(1).some(q => /Canada.*population/i.test(q)));
        assert.match(result.content, /340 million/);
        assert.match(result.content, /41 million/);
        assert.ok(result.facts.every(f => result.sources.some(s => s.id === f.sourceId && s.fullArticleText.includes(f.quote))));
        assert.ok(!JSON.stringify(result.research).includes('http-fixture-'));
        for (const request of requests) assert.ok(!request.tools);
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('real 429 responses exhaust available credentials honestly without model-memory fallback', async () => {
    clearResearchModelHealth(); resetTokenBudgetState();
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; return new Response('quota exceeded', { status: 429, headers: { 'retry-after': '60' } }); };
    try {
        const result = await runResearch(question, { ...keys, timeoutMs: 2000 }, {
            search: async () => [record('United States', us)], extract: async url => ({ url, bodyText: us })
        });
        assert.equal(calls, 9, 'realtime router (3 fresh attempts) + bounded research recovery ledger (6)');
        assert.equal(result.answerStatus, 'unavailable');
        assert.equal(result.verified, false);
        assert.equal(result.facts.length, 0);
        assert.deepEqual(result.research.modelAttempts.map(a => a.outcome), Array(6).fill('rate_limited'));
        assert.ok(result.research.modelAttempts.every(a => a.stage === 'final_answer'));
        assert.match(result.content, /temporarily unavailable/);
        assert.ok(result.sources.length > 0);
        assert.ok(!JSON.stringify(result.research).includes('http-fixture-'));
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('an HTTP-successful but invented quote cannot become a verified answer', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify({ facts: [fact('r1', 'Invented population is 900 million.', 1, 'Invented population is 900 million.')] }) }, finish_reason: 'stop' }] });
    try {
        const result = await runResearch(question, { customGroqKey: keys.customGroqKey, timeoutMs: 2000 }, {
            search: async () => [record('United States', us)], extract: async url => ({ url, bodyText: us })
        });
        assert.equal(result.answerStatus, 'unavailable');
        assert.equal(result.verified, false);
        assert.ok(!result.content.includes('900 million'));
        assert.ok(result.research.warnings.includes('unsupported_answer_facts'));
        assert.ok(result.research.diagnostics.some(d => d.reason === 'unsupported_quote'));
    } finally { globalThis.fetch = original; clearResearchModelHealth(); resetTokenBudgetState(); }
});

test('extractor preserves nested banner containers, JSON-LD articleBody, mobile fallback, and explanatory follow-ups', async () => {
    const nestedHtml = '<html><head><title>Orbital Optics Update</title></head><body>'
        + '<div class="article-banner"><div><article><p>Teaser summary.</p></article><article><p>Orbital Optics announced a new calibration mirror for its deep space observatory program in 2026.</p><p>Engineers completed thermal vacuum testing across forty optical assemblies before integration.</p></article></div></div>'
        + '</body></html>';
    const nested = extractArticleFromHtml(nestedHtml, 'https://science.example.com/optics', 'Orbital Optics calibration mirror');
    assert.ok(nested);
    assert.match(nested.bodyText, /calibration mirror/i);

    const jsonLdHtml = '<html><head><title>Quantum Sensor Note</title><script type="application/ld+json">{"@type":"NewsArticle","headline":"Quantum Sensor Note","articleBody":"Quantum Sensor Labs deployed a diamond magnetometer array for subterranean mapping across 2026 trials."}</script></head><body><main></main></body></html>';
    const jsonLd = extractArticleFromHtml(jsonLdHtml, 'https://science.example.com/sensor', 'Quantum Sensor diamond magnetometer');
    assert.ok(jsonLd);
    assert.match(jsonLd.bodyText, /diamond magnetometer array/i);

    clearExtractorCaches();
    const origFetch = globalThis.fetch;
    const uaSeen = [];
    globalThis.fetch = async (input, init = {}) => {
        const hdrs = input instanceof Request ? input.headers : init?.headers;
        const ua = typeof hdrs?.get === 'function' ? (hdrs.get('user-agent') || hdrs.get('User-Agent') || '') : (hdrs?.['User-Agent'] || hdrs?.['user-agent'] || '');
        uaSeen.push(ua);
        if (uaSeen.length === 1) return new Response('Forbidden', { status: 403 });
        return new Response('<html><head><title>Mobile Story</title></head><body><article><p>Jordan Mercer announced future robotics research initiatives and community workshops starting next quarter.</p><p>The roadmap covers autonomous sensing, open hardware benchmarks, and regional developer grants.</p></article></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };
    try {
        const retried = await crawlArticleResilient('https://mobile.example.com/roadmap', 'Jordan Mercer future robotics', { timeoutMs: 2000 });
        assert.equal(uaSeen.length, 2);
        assert.match(uaSeen[0], /Windows NT/);
        assert.match(uaSeen[1], /iPhone/);
        assert.match(retried.bodyText, /future robotics research/i);
    } finally {
        globalThis.fetch = origFetch;
        clearExtractorCaches();
    }

    const followUpReqs = buildResearchRequirements('Who is Jordan Mercer? — Will he do any future activities?');
    assert.ok(followUpReqs.every(r => r.type !== 'names'), 'Follow-up asking about future activities must not inherit Turn 1 names constraint');
    assert.ok(followUpReqs.some(r => r.type === 'explanation'));
});

test('N-way comparisons, compound tokenizer, contextual substitution, and recent entity updates work end-to-end', async () => {
    const { researchTerms } = await import('../api/_lib/research-evidence.js');
    const tokens = researchTerms('Compare Vertex-1.0, Orbit-2.5, and Pulse-3.0 on pricing and benchmarks');
    assert.ok(tokens.includes('vertex-1.0'));
    assert.ok(tokens.includes('orbit-2.5'));
    assert.ok(tokens.includes('pulse-3.0'));

    const subQueries = buildComparisonSearchQueries('Compare Vertex-1.0, Orbit-2.5, and Pulse-3.0');
    assert.equal(subQueries.length, 3);
    assert.match(subQueries[0], /Vertex-1\.0/);
    assert.match(subQueries[2], /Pulse-3\.0/);

    const reqs = buildResearchRequirements('Compare Vertex-1.0, Orbit-2.5, and Pulse-3.0 on pricing');
    assert.equal(reqs.length, 3);

    const balanced = rankResearchEvidence(
        { query: 'Compare Vertex-1.0, Orbit-2.5, and Pulse-3.0', facets: ['Vertex-1.0', 'Orbit-2.5', 'Pulse-3.0'] },
        [
            { url: 'https://v1.example/a', title: 'Vertex-1.0 Overview', snippet: 'Vertex-1.0 specs and benchmarks for cloud workloads.', domain: 'v1.example', publisherDomain: 'v1.example', relevance: 0.9 },
            { url: 'https://v2.example/b', title: 'Vertex-1.0 Deep Dive', snippet: 'Vertex-1.0 pricing and performance analysis.', domain: 'v2.example', publisherDomain: 'v2.example', relevance: 0.9 },
            { url: 'https://o1.example/c', title: 'Orbit-2.5 Architecture', snippet: 'Orbit-2.5 benchmarks and runtime specs.', domain: 'o1.example', publisherDomain: 'o1.example', relevance: 0.8 },
            { url: 'https://p1.example/d', title: 'Pulse-3.0 Release', snippet: 'Pulse-3.0 features and pricing tiers.', domain: 'p1.example', publisherDomain: 'p1.example', relevance: 0.7 }
        ],
        3
    );
    assert.ok(balanced.some(s => s.title.includes('Vertex-1.0')));
    assert.ok(balanced.some(s => s.title.includes('Orbit-2.5')));
    assert.ok(balanced.some(s => s.title.includes('Pulse-3.0')));

    const entityPlan = deterministicResearchPlan('Who is Jordan Mercer?', []);
    assert.ok(entityPlan.queries.some(q => /latest news recent updates/i.test(q)));

    const followUpCompPlan = deterministicResearchPlan('Compare it with Orbit-2.5 and Pulse-3.0', [{ role: 'user', text: 'Tell me about Vertex-1.0' }]);
    assert.match(followUpCompPlan.query, /vertex-1\.0/i);
    assert.equal(followUpCompPlan.facets.length >= 3, true);

    const { formatResearchEvidence } = await import('../api/_lib/research-evidence.js');
    const formatted = formatResearchEvidence([
        { id: 1, title: 'Artist One Discography', url: 'https://a.example/1', evidenceKind: 'page', extractionStatus: 'ok', text: 'Artist One composed Symphony Alpha and Concerto Beta in 2005.' },
        { id: 2, title: 'Artist Two Discography', url: 'https://b.example/2', evidenceKind: 'page', extractionStatus: 'ok', text: 'Artist Two composed Raga Gamma and Melody Delta in 2013.' }
    ], 'Compare Artist One and Artist Two');
    assert.match(formatted, /Subject Scope: Artist One only/);
    assert.match(formatted, /Subject Scope: Artist Two only/);

    for (const q of ['Who is Virat Kohli?', 'who is sam altman']) {
        const personReqs = buildResearchRequirements(q);
        assert.equal(personReqs.length, 3, `"${q}" must yield 3 comprehensive person overview requirements`);
        assert.ok(personReqs.every(r => r.type === 'explanation'), `"${q}" must use explanation requirements rather than 16-word names cap`);
        assert.match(personReqs[2].searchQuery || '', /latest news recent updates/i);
    }
    const plannerBioReqs = buildResearchRequirements('Ada Lovelace', [], { answerScope: 'person_bio' });
    assert.equal(plannerBioReqs.length, 3);
    assert.ok(plannerBioReqs.every(r => r.type === 'explanation'));
    for (const generalQ of ['OpenAI', 'bhopal gas tragedy', 'what happened in pahalgam', 'French Revolution', 'tell me about Nvidia']) {
        const genReqs = buildResearchRequirements(generalQ, [], { answerScope: 'overview' });
        assert.ok(genReqs.every(r => r.type === 'explanation'), `"${generalQ}" must use explanation requirements rather than capped names trivia`);
        assert.ok(Boolean(genReqs.at(-1)?.searchQuery), `"${generalQ}" must carry a follow-up searchQuery`);
        const genPlan = deterministicResearchPlan(generalQ, []);
        assert.equal(genPlan.queries.length, 2, `"${generalQ}" must expand into 2 complementary search queries`);
    }
    const ceoWhoReqs = buildResearchRequirements('Who is the CEO of Apple?');
    assert.equal(ceoWhoReqs[0].type, 'names', 'Role-holder ask must keep type "names"');
    const lowerWhoPlan = deterministicResearchPlan('who is virat kohli', []);
    assert.ok(lowerWhoPlan.queries.some(q => /latest news recent updates/i.test(q)));
});

test('Temporal reranking prevents stale 2014/2024 articles from outranking fresh 2026 articles', async () => {
    const fixedNow = Date.parse('2026-06-15T00:00:00Z');
    const inferredOlderYearMs = parseDocumentDate({
        url: 'https://news.example/2014/05/12/profile',
        title: 'Profile Archive 2014',
        snippet: 'Published May 12 covering composer award milestones from 2014.'
    }, fixedNow);
    assert.ok(inferredOlderYearMs && new Date(inferredOlderYearMs).getUTCFullYear() === 2014, 'Undated Month-Day snippet on a 2014 page must infer 2014 instead of current year');

    const undatedCurrentScore = computeTemporalScore(null, extractQueryDateIntent('latest news on Yuvan Shankar Raja'), fixedNow);
    assert.ok(undatedCurrentScore < 0.5, 'Undated articles must score lower than fresh dated sources for current queries');

    const docs = [
        {
            url: 'https://archive.example/2014/04/yuvan-awards',
            title: 'Yuvan Shankar Raja awards 2014',
            snippet: 'In 2014 he won Cyprus International Film Festival Award and Oy award.',
            domain: 'archive.example',
            relevance: 0.92
        },
        {
            url: 'https://entertainment.example/2024/05/star-release',
            title: 'Star film music updates May 10, 2024',
            snippet: 'His upcoming project Star is set to release on May 10, 2024.',
            domain: 'entertainment.example',
            relevance: 0.90
        },
        {
            url: 'https://live.example/2026/06/yuvan-latest',
            title: 'Yuvan Shankar Raja 2026 concerts and upcoming albums',
            snippet: 'Published June 10, 2026: Yuvan Shankar Raja announced his 2026 world tour and latest album.',
            publishedDate: '2026-06-10',
            domain: 'live.example',
            relevance: 0.85
        }
    ];

    const reranked = await hybridRerank('Yuvan Shankar Raja latest news and career overview', docs, { topK: 3, now: fixedNow });
    assert.equal(reranked[0].url, 'https://live.example/2026/06/yuvan-latest', 'hybridRerank must rank fresh 2026 reporting above 2014/2024 pages');

    const sourcesRanked = rankSources('Yuvan Shankar Raja latest updates', docs.map((d) => ({ ...d })), { referenceDate: new Date(fixedNow) });
    assert.equal(sourcesRanked[0].url, 'https://live.example/2026/06/yuvan-latest', 'rankSources must prioritize fresh 2026 sources over 2014/2024 sources');

    const evidenceRanked = rankResearchEvidence(
        { query: 'Yuvan Shankar Raja latest updates', facets: ['Yuvan Shankar Raja', 'latest updates'] },
        [
            { url: 'https://old.example/2014/raam', title: 'Yuvan Shankar Raja 2014 Awards', snippet: 'Yuvan Shankar Raja latest updates archive May 2014.', domain: 'old.example', publisherDomain: 'old.example', publishedDate: '2014-05-01', relevance: 0.95 },
            { url: 'https://new.example/2026/tour', title: 'Yuvan Shankar Raja 2026 World Tour', snippet: 'Yuvan Shankar Raja latest updates June 2026 concert.', domain: 'new.example', publisherDomain: 'new.example', publishedDate: '2026-06-10', relevance: 0.82 }
        ],
        2,
        { now: fixedNow }
    );
    assert.equal(evidenceRanked[0].url, 'https://new.example/2026/tour', 'rankResearchEvidence must penalize >540d stale pages when fresh <=180d evidence exists');
});

test('Multi-question prompts and named-person live searches preserve all questions, person bio + ongoing updates, and recovery failover', async () => {
    const { splitResearchQuestions } = await import('../api/_lib/research-evidence.js');
    const multiQ = 'Who is Jordan Mercer? What is the population of Tokyo? When is Vertex-1.0 releasing?';
    const split = splitResearchQuestions(multiQ);
    assert.equal(split.length, 3, 'Must split 3 independent questions into 3 sub-queries');

    const singleDashQ = 'Latest NASA Artemis mission status — Why was it delayed earlier?';
    assert.equal(splitResearchQuestions(singleDashQ).length, 1, 'Single-topic em-dash follow-ups must stay unified');

    const multiReqs = buildResearchRequirements(multiQ, [], {
        entities: [{ name: 'Jordan Mercer', type: 'person' }]
    });
    assert.ok(multiReqs.length >= 4, 'Multi-question prompt including a person must generate requirements for every sub-question plus person background and ongoing news');
    assert.ok(multiReqs.some(r => /brief background introducing Jordan Mercer/i.test(r.description)));
    assert.ok(multiReqs.some(r => /latest news, current status/i.test(r.description)));
    assert.ok(multiReqs.some(r => /Tokyo/i.test(r.query)));
    assert.ok(multiReqs.some(r => /Vertex-1\.0/i.test(r.query)));

    const singlePersonSpecificQ = buildResearchRequirements('When is Taylor Swift next concert tour?', [], {
        entities: [{ name: 'Taylor Swift', type: 'person' }]
    });
    assert.ok(singlePersonSpecificQ.some(r => r.type === 'date'), 'Specific question detail (date) must be retained');
    assert.ok(!singlePersonSpecificQ.some(r => /vital status|controversies/i.test(r.description)), 'Narrow person question must not inject unasked biography/vital-status/controversy bloat');

    // Role questions mentioning a person name keep full bio only when answerScope is explicitly person_bio
    const roleCasesWithNamedPerson = [
        { q: "What is Jordan Mercer's role as founder of Fixture Labs?", opts: { llmRouted: true, answerScope: 'person_bio', entities: [{ name: 'Jordan Mercer', type: 'person' }] }, expectBio: true },
        { q: 'what is jordan mercer role in Fixture Labs?', opts: { llmRouted: true, entities: [{ name: 'Jordan Mercer', type: 'person' }] }, expectBio: true },
        { q: 'What part does Jordan Mercer play at Fixture Labs?', opts: { llmRouted: true, answerScope: 'narrow_fact', entities: [{ name: 'Jordan Mercer', type: 'person' }] }, expectBio: false },
        { q: 'Is Jordan Mercer the CEO of Fixture Labs?', opts: { llmRouted: true, answerScope: 'person_bio', entities: [{ name: 'Jordan Mercer', type: 'person' }] }, expectBio: true }
    ];
    for (const { q: roleQ, opts, expectBio } of roleCasesWithNamedPerson) {
        const reqs = buildResearchRequirements(roleQ, [], opts);
        assert.ok(reqs.every(r => r.type === 'explanation'), `"${roleQ}" must use explanation requirements rather than capped names lookup`);
        if (expectBio) {
            assert.ok(reqs.length >= 3, `"${roleQ}" must include background, role/work, and ongoing updates`);
            assert.ok(reqs.some(r => /latest news recent updates ongoing/i.test(r.searchQuery || '')), `"${roleQ}" must search latest ongoing updates`);
            const samplePassage = 'Jordan Mercer is an aerospace engineer who serves as the Chief Executive Officer and founder of Fixture Labs.';
            const validatedRole = validateResearchAnswer({
                facts: [
                    { id: 'f1', requirementId: reqs[0].id, value: 'Jordan Mercer is an aerospace engineer', quote: samplePassage, sourceId: 1 },
                    { id: 'f2', requirementId: reqs[1].id, value: 'Chief Executive Officer and founder of Fixture Labs', quote: samplePassage, sourceId: 1 },
                    { id: 'f3', requirementId: reqs[2].id, value: 'serves as the Chief Executive Officer and founder of Fixture Labs.', quote: samplePassage, sourceId: 1 }
                ],
                gaps: []
            }, reqs, [{ id: 1, title: 'Jordan Mercer Leadership Profile', url: 'https://fixturelabs.example/mercer', fullArticleText: samplePassage, pageFetched: true }]);
            assert.equal(validatedRole.answerStatus, 'complete', `"${roleQ}" role answer must validate cleanly without names-cap rejection`);
        } else {
            assert.equal(reqs.length, 1, `"${roleQ}" with narrow_fact scope must stay focused on the question`);
            assert.ok(!/vital status|controversies/i.test(reqs[0].description));
        }
    }

    // Verify balanced source relevance across unrelated sub-questions (Next.js & Tokyo)
    assert.equal(assessSourceRelevance('What is Next.js? What is the population of Tokyo?', {
        title: 'Tokyo Population 2026',
        snippet: 'The population of Tokyo metropolitan area is 37 million residents.',
        url: 'https://tokyo.example/stats'
    }).relevant, true, 'Source matching sub-question 2 must pass even when protected entity Next.js from question 1 is absent');

    // Verify Generation 2 rotates away from a failing validation model (avoidModels)
    clearResearchModelHealth(); resetTokenBudgetState();
    const seenProviders = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        const isGemini = String(url).includes('googleapis.com');
        const body = JSON.parse(init.body);
        seenProviders.push(isGemini ? 'gemini' : `groq:${body.model}`);
        if (!isGemini) {
            return Response.json({
                choices: [{
                    message: { content: JSON.stringify({ facts: [{ id: 'f1', requirementId: 'r1', value: 'Unverified paraphrase not in excerpt.', quote: 'Unverified paraphrase not in excerpt.', sourceId: 1 }], gaps: [] }) },
                    finish_reason: 'stop'
                }]
            });
        }
        const promptData = JSON.parse(body.contents[0].parts[0].text);
        const match = promptData.sourceExcerpts.match(/\[(\d+)\] Orbital/);
        const sid = Number(match?.[1] || 1);
        const quote = 'The orbital telescope calibration uses a reference star to measure detector response.';
        return Response.json({
            candidates: [{
                content: { parts: [{ text: JSON.stringify({ facts: [{ id: 'f1', requirementId: promptData.requirements[0].id, value: quote, quote, sourceId: sid }], gaps: [] }) }] },
                finishReason: 'STOP'
            }]
        });
    };
    try {
        const recovered = await runResearch('How does orbital telescope calibration work?', {
            customGroqKey: 'test-groq',
            customGeminiKey: 'test-gemini',
            timeoutMs: 35000
        }, {
            search: async () => [{
                title: 'Orbital telescope calibration guide',
                url: 'https://science.example/calib',
                snippet: 'Orbital telescope calibration overview'
            }],
            extract: async url => ({
                url,
                bodyText: 'The orbital telescope calibration uses a reference star to measure detector response. Additional checks confirm alignment before each mission.'
            })
        });
        assert.equal(recovered.answerStatus, 'complete', 'Generation 2 must recover via Gemini when Generation 1 Groq response fails quote validation');
        assert.ok(seenProviders.some(p => p.startsWith('groq:')) && seenProviders.includes('gemini'));
    } finally {
        globalThis.fetch = originalFetch;
        clearResearchModelHealth(); resetTokenBudgetState();
    }

    // End-to-end LLM-first runResearch behavioral test: arbitrary non-hardcoded phrasing mentioning a named person
    clearResearchModelHealth(); resetTokenBudgetState();
    const articleText = 'Jordan Mercer is an aerospace engineer who founded Fixture Labs in 2021. Mercer serves as Chief Executive Officer leading propulsion architecture. In 2026, Mercer is overseeing Fixture Labs orbital propellant depot trials.';
    globalThis.fetch = async (url, init) => {
        const isGemini = String(url).includes('googleapis.com');
        const body = JSON.parse(init.body);
        const promptRaw = isGemini ? (body.contents?.[0]?.parts?.[0]?.text || '') : JSON.stringify(body.messages || []);
        const isSynthesis = promptRaw.includes('sourceExcerpts') && promptRaw.includes('requirements');
        if (!isSynthesis) {
            const planPayload = JSON.stringify({
                query: 'What part does Jordan Mercer play at Fixture Labs?',
                answerScope: 'person_bio',
                entities: [{ name: 'Jordan Mercer', type: 'person' }],
                queries: [
                    'What part does Jordan Mercer play at Fixture Labs?',
                    'Jordan Mercer biography career',
                    'Jordan Mercer latest news recent updates ongoing'
                ]
            });
            return isGemini
                ? Response.json({ candidates: [{ content: { parts: [{ text: planPayload }] }, finishReason: 'STOP' }] })
                : Response.json({ choices: [{ message: { content: planPayload }, finish_reason: 'stop' }] });
        }
        const promptData = isGemini
            ? JSON.parse(body.contents[0].parts[0].text)
            : JSON.parse(body.messages.find(m => m.role === 'user')?.content || '{}');
        const match = String(promptData.sourceExcerpts || '').match(/\[(\d+)\] Jordan Mercer/);
        const sid = Number(match?.[1] || 1);
        const facts = [
            {
                id: 'f1',
                requirementId: promptData.requirements[0]?.id || 'r1',
                value: 'Jordan Mercer is an aerospace engineer who founded Fixture Labs in 2021',
                quote: 'Jordan Mercer is an aerospace engineer who founded Fixture Labs in 2021.',
                sourceId: sid
            },
            {
                id: 'f2',
                requirementId: promptData.requirements[1]?.id || 'r2',
                value: 'Chief Executive Officer leading propulsion architecture',
                quote: 'Mercer serves as Chief Executive Officer leading propulsion architecture.',
                sourceId: sid
            },
            ...(promptData.requirements[2] ? [{
                id: 'f3',
                requirementId: promptData.requirements[2].id,
                value: 'In 2026, Mercer is overseeing Fixture Labs orbital propellant depot trials',
                quote: 'In 2026, Mercer is overseeing Fixture Labs orbital propellant depot trials.',
                sourceId: sid
            }] : [])
        ];
        const synthPayload = JSON.stringify({ facts, gaps: [] });
        return isGemini
            ? Response.json({ candidates: [{ content: { parts: [{ text: synthPayload }] }, finishReason: 'STOP' }] })
            : Response.json({ choices: [{ message: { content: synthPayload }, finish_reason: 'stop' }] });
    };
    const seenSearchQueries = [];
    try {
        const llmPlan = await planResearch('What part does Jordan Mercer play at Fixture Labs?', [], {
            customGroqKey: 'test-groq',
            customGeminiKey: 'test-gemini'
        });
        assert.equal(llmPlan.llmRouted, false);
        assert.equal(llmPlan.planSource, 'router_down_fallback');
        assert.equal(llmPlan.answerScope, 'person_bio');
        assert.ok(llmPlan.entities.some(e => e.name === 'Jordan Mercer' && e.type === 'person'));
        const result = await runResearch('What part does Jordan Mercer play at Fixture Labs?', {
            customGroqKey: 'test-groq',
            customGeminiKey: 'test-gemini',
            timeoutMs: 35000
        }, {
            plan: async () => llmPlan,
            search: async q => {
                seenSearchQueries.push(q);
                return [{
                    title: 'Jordan Mercer — Fixture Labs Profile',
                    url: 'https://fixturelabs.example/jordan-mercer',
                    snippet: articleText
                }];
            },
            extract: async url => ({ url, bodyText: articleText })
        });
        assert.equal(result.answerStatus, 'complete', 'Arbitrary role phrasing mentioning a person must complete end-to-end via LLM routing');
        assert.ok(result.research.requirements.every(r => r.type === 'explanation'));
        assert.ok(seenSearchQueries.some(q => /latest news recent updates ongoing/i.test(q)), 'Must query ongoing updates for named person');
        assert.ok(result.facts.length >= 3, 'Must return intro, role, and ongoing 2026 facts');
        assert.ok(result.research.requirements.some(r => /living or passed away/i.test(r.description)), 'Named person requirements must include vital status check');
    } finally {
        globalThis.fetch = originalFetch;
        clearResearchModelHealth(); resetTokenBudgetState();
    }

    // Universal entity lifecycle & status checks: companies (private vs public/IPO & amount) and arbitrary non-person subjects
    const companyReqs = buildResearchRequirements('Tell me about Zenith Cloud', [], {
        llmRouted: true,
        answerScope: 'overview',
        entities: [{ name: 'Zenith Cloud', type: 'company' }]
    });
    assert.ok(companyReqs.some(r => /private or publicly traded/i.test(r.description) && /IPO/i.test(r.description)), 'Company entity requirements must request public/private & IPO valuation/amount status');
    assert.ok(companyReqs.some(r => /current status latest news updates/i.test(r.searchQuery || '')), 'Company entity requirements must search current status and latest updates');

    const productReqs = buildResearchRequirements('Tell me about Horizon-X spacecraft', [], {
        llmRouted: true,
        answerScope: 'overview',
        entities: [{ name: 'Horizon-X', type: 'product' }]
    });
    assert.ok(productReqs.some(r => /active, available, released, upcoming, ongoing, discontinued/i.test(r.description)), 'Non-person/non-company entities must request universal lifecycle state and recent milestones');
    assert.ok(productReqs.some(r => /current status latest news updates/i.test(r.searchQuery || '')));

    clearResearchModelHealth(); resetTokenBudgetState();
    const zenithArticle = 'Zenith Cloud is an enterprise data infrastructure provider founded in 2019. In June 2026, Zenith Cloud went public on NASDAQ under ticker ZCLD, raising $1.2 billion at a $14 billion valuation.';
    globalThis.fetch = async (url, init) => {
        const isGemini = String(url).includes('googleapis.com');
        const body = JSON.parse(init.body);
        const promptRaw = isGemini ? (body.contents?.[0]?.parts?.[0]?.text || '') : JSON.stringify(body.messages || []);
        const isSynthesis = promptRaw.includes('sourceExcerpts') && promptRaw.includes('requirements');
        if (!isSynthesis) {
            const planPayload = JSON.stringify({
                query: 'Tell me about Zenith Cloud',
                answerScope: 'overview',
                entities: [{ name: 'Zenith Cloud', type: 'company' }],
                queries: [
                    'Tell me about Zenith Cloud',
                    'Zenith Cloud IPO public valuation amount raised'
                ]
            });
            return isGemini
                ? Response.json({ candidates: [{ content: { parts: [{ text: planPayload }] }, finishReason: 'STOP' }] })
                : Response.json({ choices: [{ message: { content: planPayload }, finish_reason: 'stop' }] });
        }
        const promptData = isGemini
            ? JSON.parse(body.contents[0].parts[0].text)
            : JSON.parse(body.messages.find(m => m.role === 'user')?.content || '{}');
        const match = String(promptData.sourceExcerpts || '').match(/\[(\d+)\] Zenith Cloud/);
        const sid = Number(match?.[1] || 1);
        const synthPayload = JSON.stringify({
            facts: [
                {
                    id: 'f1',
                    requirementId: promptData.requirements[0]?.id || 'r1',
                    value: 'Zenith Cloud is an enterprise data infrastructure provider founded in 2019',
                    quote: 'Zenith Cloud is an enterprise data infrastructure provider founded in 2019.',
                    sourceId: sid
                },
                {
                    id: 'f2',
                    requirementId: promptData.requirements[1]?.id || 'r2',
                    value: 'In June 2026, Zenith Cloud went public on NASDAQ under ticker ZCLD, raising $1.2 billion at a $14 billion valuation',
                    quote: 'In June 2026, Zenith Cloud went public on NASDAQ under ticker ZCLD, raising $1.2 billion at a $14 billion valuation.',
                    sourceId: sid
                }
            ],
            gaps: []
        });
        return isGemini
            ? Response.json({ candidates: [{ content: { parts: [{ text: synthPayload }] }, finishReason: 'STOP' }] })
            : Response.json({ choices: [{ message: { content: synthPayload }, finish_reason: 'stop' }] });
    };
    const seenCompanyQueries = [];
    try {
        const companyPlan = await planResearch('Tell me about Zenith Cloud', [], {
            customGroqKey: 'test-groq',
            customGeminiKey: 'test-gemini'
        });
        const companyOut = await runResearch('Tell me about Zenith Cloud', {
            customGroqKey: 'test-groq',
            customGeminiKey: 'test-gemini',
            timeoutMs: 35000
        }, {
            plan: async () => companyPlan,
            search: async q => {
                seenCompanyQueries.push(q);
                return [{
                    title: 'Zenith Cloud IPO Filing & Market Debut',
                    url: 'https://markets.example/zenith-cloud',
                    snippet: zenithArticle
                }];
            },
            extract: async url => ({ url, bodyText: zenithArticle })
        });
        assert.equal(companyOut.answerStatus, 'complete', 'Company live research must complete with IPO/valuation facts');
        assert.ok(seenCompanyQueries.some(q => /current status latest news updates/i.test(q)), 'Company Round 0 search must include current status query');
        assert.ok(companyOut.facts.some(f => /\$1\.2 billion.*\$14 billion/i.test(f.value)), 'Company research must preserve IPO amount and valuation');
    } finally {
        globalThis.fetch = originalFetch;
        clearResearchModelHealth(); resetTokenBudgetState();
    }
});


test('Structured public API verticals (Open-Meteo weather, CoinGecko crypto) rank at the top and preserve live telemetry without homepage crawl overwrite', async () => {
    const { scoreSearchResult, rankSources } = await import('../api/search.js');
    const seoBlog = {
        title: 'Tokyo Weather Forecast Today',
        description: 'Today forecast and Doppler radar maps for Tokyo.',
        snippet: 'Today forecast and Doppler radar maps for Tokyo.',
        url: 'https://weatherin.example/tokyo',
        domain: 'weatherin.example',
        sourceType: 'live_web'
    };
    const openMeteo = {
        title: 'Current weather for Tokyo, Japan',
        description: 'Temperature: 16.4°C | Feels like: 15.6°C | Humidity: 64%',
        url: 'https://open-meteo.com/',
        domain: 'open-meteo.com',
        sourceType: 'free_weather',
        trusted: true,
        qualitySignals: ['free_public_api', 'weather_model']
    };
    const meteoScore = scoreSearchResult(openMeteo, ['weather', 'tokyo'], 'weather in Tokyo');
    const blogScore = scoreSearchResult(seoBlog, ['weather', 'tokyo'], 'weather in Tokyo');
    assert.ok(meteoScore > blogScore, `Expected Open-Meteo (${meteoScore}) > SEO blog (${blogScore})`);
    const ranked = rankSources('weather in Tokyo', [seoBlog, openMeteo]);
    assert.equal(ranked[0].domain, 'open-meteo.com');

    let crawledOpenMeteoHomepage = false;
    const out = await runResearch('What is the weather in Tokyo?', { finalOnly: true }, {
        search: async () => [seoBlog, openMeteo],
        extract: async url => {
            if (url.includes('open-meteo.com')) {
                crawledOpenMeteoHomepage = true;
                return { url, bodyText: 'Open-Meteo is an open-source weather API documentation page.' };
            }
            return { url, bodyText: seoBlog.description };
        },
        generate: async ({ requirements, sources }) => ({
            facts: [{
                id: 'f1',
                requirementId: requirements[0].id,
                sourceId: sources.find(s => s.domain === 'open-meteo.com').id,
                quote: openMeteo.description,
                value: openMeteo.description
            }],
            gaps: []
        })
    });
    assert.equal(crawledOpenMeteoHomepage, false, 'Structured public API evidence must not be overwritten by crawling API homepage HTML');
    assert.equal(out.sources[0].domain, 'open-meteo.com');
    assert.match(out.content, /16.4°C/);
});

test('resolveRegionFromTimeZone maps regional editions and extractArticleFromHtml extracts Schema.org Organization facts', async () => {
    const { resolveRegionFromTimeZone } = await import('../api/_lib/temporal-query-planner.js');
    assert.deepEqual(resolveRegionFromTimeZone('Asia/Kolkata').gl, 'IN');
    assert.deepEqual(resolveRegionFromTimeZone('Europe/London').gl, 'GB');
    assert.deepEqual(resolveRegionFromTimeZone('UTC').gl, 'US');

    const orgHtml = `<html><head><title>Nova Labs</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Nova Labs","ceo":{"@type":"Person","name":"Ada Lovelace"},"founder":"Alan Turing"}</script></head><body><main><p>Nova Labs builds open instrumentation software for laboratories.</p><p>Teams deploy sensors globally across research campuses.</p></main></body></html>`;
    const extracted = extractArticleFromHtml(orgHtml, 'https://novalabs.example/', 'Who is CEO of Nova Labs');
    assert.ok(extracted?.bodyText?.includes('Ada Lovelace'), 'Organization JSON-LD CEO must be extracted alongside page paragraphs');
});

test('Fluent grounded synthesis validates citations/numbers, emits live search trace events, forwards cache bypass, and stays source-only', async () => {
    const { composeFluentGroundedResponse, verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const facts = [
        { sourceId: 1, value: 'Orion Framework released version 4.2 on May 12, 2026.', quote: 'Orion Framework released version 4.2 on May 12, 2026.' },
        { sourceId: 2, value: 'Orion Framework reduces memory overhead by 18%.', quote: 'Orion Framework reduces memory overhead by 18%.' }
    ];
    assert.equal(verifyFluentProseAgainstFacts('Orion Framework launched **v4.2** on May 12, 2026 [1], cutting memory overhead by 18% [2].', facts, 'Orion Framework 4.2'), true);
    assert.equal(verifyFluentProseAgainstFacts('Orion Framework launched version 4.2 [1] with 99% faster builds [2].', facts, 'Orion Framework 4.2'), false, 'Hallucinated statistic 99 must be rejected');
    assert.equal(verifyFluentProseAgainstFacts('Orion Framework launched version 4.2 [9].', facts, 'Orion Framework 4.2'), false, 'Unknown citation [9] must be rejected');

    let summaryAttempts = 0;
    const safeProse = await composeFluentGroundedResponse('Orion Framework 4.2', { facts, gaps: [] }, [], {
        synthesizeText: async () => ++summaryAttempts === 1
            ? 'Orion Framework shipped version 4.2 with 99% gains [1].'
            : 'Orion Framework released version 4.2 on May 12, 2026 [1]. It reduces memory overhead by 18% [2].'
    });
    assert.equal(summaryAttempts, 2);
    assert.ok(safeProse.includes('4.2') && safeProse.includes('[1]') && !safeProse.includes('99%'), 'Failed model prose must retry summarisation, never fall back to scraped fragments');

    const traceEvents = [];
    const seenSearchConfigs = [];
    const out = await runResearch('Tell me about Orion Framework 4.2', {
        fluentSynthesis: true,
        timeZone: 'Asia/Kolkata',
        skipCache: true,
        forceLive: true,
        finalOnly: true,
        onEvent: (event, data) => { if (event === 'status') traceEvents.push(data); }
    }, {
        plan: async () => ({ query: 'Tell me about Orion Framework 4.2', originalQuery: 'Tell me about Orion Framework 4.2', queries: ['Orion Framework 4.2'], facets: ['Orion Framework 4.2'], ambiguous: false }),
        search: async (q, cfg) => {
            seenSearchConfigs.push({ q, timeZone: cfg.timeZone, skipCache: cfg.skipCache, forceLive: cfg.forceLive });
            return [{ title: 'Orion 4.2 Release', url: 'https://orion.example/release', domain: 'orion.example', snippet: facts[0].value, sourceType: 'live_web' }];
        },
        extract: async url => ({ url, bodyText: `${facts[0].value} ${facts[1].value}` }),
        generate: async ({ requirements, sources }) => ({
            facts: [
                { id: 'f1', requirementId: requirements[0].id, sourceId: sources[0].id, value: facts[0].value, quote: facts[0].value },
                { id: 'f2', requirementId: requirements[0].id, sourceId: sources[0].id, value: facts[1].value, quote: facts[1].value }
            ],
            gaps: []
        }),
        synthesizeText: async () => 'Orion Framework **4.2** released on May 12, 2026 [1], cutting memory overhead by 18% [1].'
    });
    assert.equal(seenSearchConfigs[0].timeZone, 'Asia/Kolkata');
    assert.equal(seenSearchConfigs[0].skipCache, true);
    assert.equal(seenSearchConfigs[0].forceLive, true);
    assert.ok(traceEvents.some(e => Array.isArray(e.queries) && e.queries.length > 0), 'Status trace must emit searched queries');
    assert.ok(traceEvents.some(e => Array.isArray(e.readingUrls) && e.readingUrls[0]?.domain === 'orion.example'), 'Status trace must emit reading domains');
    assert.match(out.content, /Orion Framework \*\*4\.2\*\*/);

    const fallbackOut = await runResearch('Explain rare topology theorem X', {
        fluentSynthesis: true,
        finalOnly: true
    }, {
        plan: async () => ({ query: 'Explain rare topology theorem X', originalQuery: 'Explain rare topology theorem X', queries: ['Explain rare topology theorem X'], facets: ['Explain rare topology theorem X'], ambiguous: false }),
        search: async () => [],
        extract: async () => null,
        generate: async () => ({ facts: [], gaps: [] }),
        synthesizeText: async () => 'In general topology, compact manifolds preserve continuous invariants.'
    });
    assert.equal(fallbackOut.answerStatus, 'unavailable');
    assert.equal(fallbackOut.verified, false);
    assert.equal(fallbackOut.provenance, 'no_sources');
    assert.match(fallbackOut.content, /No qualifying search results/);
});

test('Domain diversity cap prevents single-site monopoly, fluent prose handles list numerals/word-numbers and exhausted extraction budgets, and favicon badges avoid clipboard text pollution', async () => {
    const { composeFluentGroundedResponse, verifyFluentProseAgainstFacts, formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const { renderSourceLogoBadge } = await import('../app/markdown-renderer.js');

    const repeatedDomainSources = [
        normalizeEvidence({ title: 'Orion Alpha Biography', url: 'https://single.example/1', domain: 'single.example', snippet: 'Orion Alpha founded Nova Labs in 2020.', extract: 'Orion Alpha founded Nova Labs in 2020.', pageFetched: true }, 'Orion Alpha'),
        normalizeEvidence({ title: 'Orion Alpha Philosophy', url: 'https://single.example/2', domain: 'single.example', snippet: 'Orion Alpha championed open telemetry.', extract: 'Orion Alpha championed open telemetry.', pageFetched: true }, 'Orion Alpha'),
        normalizeEvidence({ title: 'Orion Alpha Philanthropy', url: 'https://single.example/3', domain: 'single.example', snippet: 'Orion Alpha pledged 50 percent to science.', extract: 'Orion Alpha pledged 50 percent to science.', pageFetched: true }, 'Orion Alpha'),
        normalizeEvidence({ title: 'Orion Alpha Profile on Wire', url: 'https://wire.example/orion', domain: 'wire.example', snippet: 'Orion Alpha stepped down in 2025.', extract: 'Orion Alpha stepped down in 2025.', pageFetched: true }, 'Orion Alpha'),
        normalizeEvidence({ title: 'Orion Alpha Britannica', url: 'https://ref.example/orion', domain: 'ref.example', snippet: 'Orion Alpha spent six decades in instrumentation.', extract: 'Orion Alpha spent six decades in instrumentation.', pageFetched: true }, 'Orion Alpha')
    ].filter(Boolean);
    const diversified = rankResearchEvidence({ query: 'Orion Alpha', facets: ['Orion Alpha'] }, repeatedDomainSources, 4);
    const singleDomainCount = diversified.filter(s => s.publisherDomain === 'single.example').length;
    assert.ok(singleDomainCount <= 2, `Expected at most 2 entries from single.example when >=3 domains exist, got ${singleDomainCount}`);
    assert.ok(diversified.some(s => s.publisherDomain === 'wire.example') && diversified.some(s => s.publisherDomain === 'ref.example'));

    const facts = [
        { sourceId: 1, value: 'Orion Alpha spent six decades leading Nova Labs.', quote: 'Orion Alpha spent six decades leading Nova Labs.' },
        { sourceId: 2, value: 'Orion Alpha pledged 50 percent to public research.', quote: 'Orion Alpha pledged 50 percent to public research.' },
        { sourceId: 3, value: 'Orion Alpha stepped down in 2025.', quote: 'Orion Alpha stepped down in 2025.' },
        { sourceId: 4, value: 'Orion Alpha focused on open science.', quote: 'Orion Alpha focused on open science.' }
    ];
    const structuredProse = 'Orion Alpha spent over 60 years shaping Nova Labs before stepping down in 2025 [1, 3].\n\n### Legacy\n1. Open science leadership and focus [4].\n2. Philanthropic pledge of at least 50% [2].';
    assert.equal(verifyFluentProseAgainstFacts(structuredProse, facts, 'Orion Alpha'), true, 'Ordered lists and word-number equivalents like six decades->60 must verify cleanly');

    const grouped = formatVerifiedFactsMarkdown({ facts, gaps: [] });
        assert.match(grouped, /^Orion Alpha spent six decades leading Nova Labs\. \[1\]\n\nOrion Alpha pledged 50 percent to public research\. \[2\]\n\nOrion Alpha stepped down in 2025\. \[3\]\n\nOrion Alpha focused on open science\. \[4\]/);
    for (const fact of facts) assert.equal(grouped.split(`${fact.value} [${fact.sourceId}]`).length - 1, 1);

    clearResearchModelHealth(); resetTokenBudgetState();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({
        choices: [{ message: { content: structuredProse }, finish_reason: 'stop' }]
    });
    try {
        const exhaustedExtractionLedger = { calls: 4, maxCalls: 4, attempts: [{ stage: 'final_answer', outcome: 'success' }] };
        const rescued = await composeFluentGroundedResponse('Orion Alpha', { facts, gaps: [] }, [], {
            ledger: exhaustedExtractionLedger,
            customGroqKey: 'http-fixture-groq'
        });
        assert.match(rescued, /### Legacy/);
    } finally {
        globalThis.fetch = origFetch;
        clearResearchModelHealth(); resetTokenBudgetState();
    }

    const badgeHtml = renderSourceLogoBadge({ domain: 'indiatoday.in', title: 'Report', url: 'https://indiatoday.in/story' }, 1);
    assert.ok(badgeHtml.includes('alt=""'), 'Citation favicon img must use empty alt so copy-paste does not embed domain names after every sentence');
    assert.ok(badgeHtml.includes('aria-label="Source 1: Report (indiatoday.in)"'));

    // Dropped year / truncated prose rejection & lead-paragraph excerpt anchoring
    const multiFactSet = [
        { sourceId: 1, value: 'Orion Alpha died on December 1, 2026 at age 96.', quote: 'Orion Alpha died on December 1, 2026 at age 96.' },
        { sourceId: 2, value: 'Orion Alpha was born on August 30, 1930.', quote: 'Orion Alpha was born on August 30, 1930.' },
        { sourceId: 2, value: 'In 1965, Orion Alpha took control of Nova Labs.', quote: 'In 1965, Orion Alpha took control of Nova Labs.' },
        { sourceId: 1, value: 'Orion Alpha stepped down as chairman in September 2026.', quote: 'Orion Alpha stepped down as chairman in September 2026.' }
    ];
    assert.equal(
        verifyFluentProseAgainstFacts('Orion Alpha was born on August 30, 1930 and stepped down in September 2026 [1, 2].', multiFactSet, 'Orion Alpha'),
        false,
        'Over-condensed rewrite dropping 1965 and December 1, 2026 / length completeness must be rejected'
    );
    const longArticle = [
        'Header note',
        'Orion Alpha (August 30, 1930 - December 1, 2026) led Nova Labs and died at age 96.',
        'Section detail ' + 'instrumentation sensor '.repeat(30),
        'Section detail ' + 'instrumentation sensor '.repeat(30)
    ].join('\n\n');
    const excerpt = selectResearchExcerpt(longArticle, 'sensor instrumentation', 600);
    assert.ok(excerpt.includes('December 1, 2026'), 'Lead paragraph with birth/death facts must stay anchored in excerpt despite later BM25 matches');
});

test('Finance stocks/FX (searchExchangeRate, searchYahooFinanceQuotes company lookup), USGS Earthquakes, and inferCategory cover all live verticals', async () => {
    const { inferCategory, searchExchangeRate, searchYahooFinanceQuotes, searchDisasters } = await import('../api/_lib/free-live/providers.js');
    assert.equal(inferCategory('Apple stock price'), 'finance');
    assert.equal(inferCategory('USD to INR exchange rate'), 'finance');
    assert.equal(inferCategory('What is the weather in Tokyo?'), 'weather');
    assert.equal(inferCategory('recent earthquakes'), 'disasters');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async url => {
        const u = String(url);
        if (u.includes('open.er-api.com/v6/latest/USD')) {
            return Response.json({ rates: { INR: 86.25 }, time_last_update_utc: 'Tue, 02 Dec 2026 09:00:00 +0000' });
        }
        if (u.includes('finance.yahoo.com/v1/finance/search')) {
            return Response.json({ quotes: [{ symbol: 'AAPL', quoteType: 'EQUITY' }] });
        }
        if (u.includes('finance.yahoo.com/v8/finance/chart/AAPL')) {
            return Response.json({ chart: { result: [{ meta: { regularMarketPrice: 234.5, chartPreviousClose: 230.0, currency: 'USD', shortName: 'Apple Inc.' } }] } });
        }
        if (u.includes('earthquake.usgs.gov')) {
            return Response.json({ features: [{ properties: { mag: 5.8, place: '12 km E of Hualien, Taiwan', time: 1796190000000, url: 'https://earthquake.usgs.gov/earthquakes/eventpage/test1' }, geometry: { coordinates: [121.6, 23.9, 18.4] } }] });
        }
        if (u.includes('eonet.gsfc.nasa.gov')) {
            return Response.json({ events: [] });
        }
        return new Response('not found', { status: 404 });
    };
    try {
        const fx = await searchExchangeRate('10 USD to INR exchange rate');
        assert.equal(fx.length, 1);
        assert.equal(fx[0].sourceType, 'free_fx');
        assert.match(fx[0].description, /10 USD = 862\.50 INR/);

        const stock = await searchYahooFinanceQuotes('Apple stock price');
        assert.equal(stock.length, 1);
        assert.equal(stock[0].sourceType, 'financial_market');
        assert.ok(stock[0].qualitySignals.includes('free_public_api'));
        assert.match(stock[0].title, /Apple Inc\. \(AAPL\): 234\.5 USD/);

        const quakes = await searchDisasters('recent earthquakes');
        assert.equal(quakes.results.length, 1);
        assert.equal(quakes.results[0].sourceType, 'free_disaster_event');
        assert.match(quakes.results[0].title, /M5\.8 Earthquake/);

        // Ensure technical doc detector does NOT steal natural weather/comparison queries,
        // and structured APIs + plural/singular stems pass assessSourceRelevance cleanly.
        assert.equal(isTechnicalDocumentationQuery('What is the weather in Tokyo?'), false);
        assert.equal(isTechnicalDocumentationQuery('Compare iPhone 16 Pro and Samsung S24 Ultra'), false);
        assert.equal(isTechnicalDocumentationQuery('Next.js App Router caching documentation'), true);
        assert.equal(assessSourceRelevance('Apple stock price', stock[0]).relevant, true);
        assert.equal(assessSourceRelevance('recent earthquakes', quakes.results[0]).relevant, true);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('split compound words, user typos, location modifiers, and explainer follow-ups work end-to-end without prompt leakage', async () => {
    // 1. Morphological split compound normalization & Latin/preposition guards
    assert.equal(normalizeQueryCompoundSplits('Can you explain what is the de limitation rule which passed in India recently'), 'Can you explain what is the delimitation rule which passed in India recently');
    assert.equal(normalizeQueryCompoundSplits('What is de facto standard for micro service govern ment'), 'What is de facto standard for microservice government');
    assert.ok(expandCompoundSplitVariants('latest re organization policy').some(v => v.includes('reorganization')));

    // 2. Evidence-guided typo & split repair + relevance matching against retrieved titles
    const billSources = [
        {
            id: 1,
            title: 'Delimitation Bill Explained: How Constituency Boundaries Are Redrawn',
            url: 'https://news.example.test/delimitation-bill-explained',
            snippet: 'Delimitation refers to redrawing parliamentary and assembly constituency boundaries based on census figures.',
            fullArticleText: 'Delimitation refers to redrawing parliamentary and assembly constituency boundaries based on census figures. The amendment bill was introduced in Lok Sabha and tabled in Rajya Sabha for consideration.'
        }
    ];
    assert.equal(assessSourceRelevance('what is the de limitation rule passed recently', billSources[0]).relevant, true);
    assert.equal(assessSourceRelevance('what is the delimtation rule passed recently', billSources[0]).relevant, true);
    assert.equal(assessSourceRelevance('what is the delimitashun rule', billSources[0]).relevant, true);
    assert.equal(repairQueryFromEvidence('what is the delimtation rule', billSources), 'what is the delimitation rule');
    assert.equal(buildDeterministicSearchQueries('de limitation rule India').some(q => q.includes('delimitation')), true);

    // 3. Location qualifier ("in Regionia") must never hijack general entity requirements
    const ruleReqs = buildResearchRequirements('Explain what is the delimitation rule which passed in Regionia recently', [], {
        llmRouted: true,
        answerScope: 'overview',
        entities: [{ name: 'Regionia', type: 'place' }]
    });
    assert.ok(!ruleReqs.some(r => /introducing Regionia \(place\)/i.test(r.description)), 'Location modifier must not hijack policy/law subject');
    assert.ok(!ruleReqs.some(r => /lifecycle state of Regionia/i.test(r.description)), 'Location modifier must not request place lifecycle state');

    // 4. Explainer quotes succeed even for simple-terms follow-ups and gaps never leak raw prompt boilerplate
    const followUpQuery = 'Explain the Delimitation Amendment Bill in simple terms';
    const followUpReqs = buildResearchRequirements(followUpQuery, [], {
        llmRouted: true,
        answerScope: 'overview',
        entities: [{ name: 'Delimitation Amendment Bill', type: 'other' }]
    });
    const validatedExplainer = validateResearchAnswer({
        facts: [{
            id: 'f1',
            requirementId: 'r1',
            value: 'Delimitation refers to redrawing parliamentary and assembly constituency boundaries based on census figures.',
            sourceId: 1,
            quote: 'Delimitation refers to redrawing parliamentary and assembly constituency boundaries based on census figures.'
        }]
    }, followUpReqs, billSources);
    assert.equal(validatedExplainer.facts.length, 1);
    assert.doesNotMatch(validatedExplainer.content, /whether it is active, available, released, upcoming, ongoing, discontinued/i);
    assert.doesNotMatch(validatedExplainer.content, /Core identity and overview introducing/i);

    const noFactsValidated = validateResearchAnswer({ facts: [] }, followUpReqs, billSources);
    assert.doesNotMatch(noFactsValidated.content, /whether it is active, available, released, upcoming, ongoing, discontinued/i);
});

test('Company funding/investors and person personal life/works/controversies facets are included cleanly', () => {
    const companyReqs = buildResearchRequirements('Tell me about Stripe', [], {
        llmRouted: true,
        answerScope: 'overview',
        entities: [{ name: 'Stripe', type: 'company' }]
    });
    assert.equal(companyReqs.length, 2);
    assert.match(companyReqs[1].description, /funding.*valuation.*IPO/i);
    assert.match(companyReqs[1].searchQuery || '', /current status latest news updates funding raised valuation IPO/i);
    const noCompanyFacts = validateResearchAnswer({ facts: [] }, companyReqs, []);
    assert.doesNotMatch(noCompanyFacts.content, /whether it has raised funding/i);

    const fundingQueries = buildDeterministicSearchQueries('Did Anthropic raise funding rounds?');
    assert.ok(fundingQueries.some(q => /funding rounds total raised investors valuation/i.test(q)));

    const personReqs = buildResearchRequirements('Who is Ada Lovelace?', [], {
        llmRouted: true,
        answerScope: 'person_bio',
        entities: [{ name: 'Ada Lovelace', type: 'person' }]
    });
    assert.equal(personReqs.length, 3);
    assert.match(personReqs[0].description, /personal life/i);
    assert.match(personReqs[0].searchQuery || '', /personal life biography works/i);
    assert.match(personReqs[1].description, /Notable works, personal works/i);
    assert.match(personReqs[2].description, /controversies/i);
    assert.match(personReqs[2].searchQuery || '', /latest news recent updates ongoing controversies/i);

    const personQueries = buildDeterministicSearchQueries('Who is Ada Lovelace?');
    assert.ok(personQueries.some(q => /biography personal life works/i.test(q)));
    assert.ok(personQueries.some(q => /latest news recent controversies/i.test(q)));
});

});


test('Multi-turn live research resolves assistant-named entities, personal-life/controversy follow-ups, and same-question entity swaps', async () => {
    const { decideFrontendRoute } = await import('../app/frontend-routing.js');
    const ceoContext = [
        { role: 'user', content: 'Who is the CEO of Stripe?' },
        { role: 'assistant', content: 'Patrick Collison is the co-founder and CEO of Stripe.' }
    ];
    const followUp = deterministicResearchPlan('What about his personal life and recent controversies?', ceoContext);
    assert.match(followUp.queries.join(' '), /Patrick Collison/i);
    assert.match(followUp.queries.join(' '), /personal life|controvers/i);

    const fundingContext = [
        { role: 'user', content: 'How much funding has Stripe raised?' },
        { role: 'assistant', content: 'Stripe has raised billions across multiple rounds.' }
    ];
    const sameQuestionSwap = deterministicResearchPlan('Same question for Anthropic', fundingContext);
    assert.match(sameQuestionSwap.query, /Anthropic/i);
    assert.match(sameQuestionSwap.query, /funding|raised/i);
    assert.doesNotMatch(sameQuestionSwap.query, /Stripe/i);

    const routeFollowUp = decideFrontendRoute('What is the latest funding and valuation of Anthropic?', {
        isFollowUp: true,
        webMode: 'auto',
        activeThread: { lastAssistantText: 'Stripe raised multiple funding rounds.' }
    });
    assert.equal(routeFollowUp.route, 'live_required');
});

test('current officeholders use one evidence requirement across role aliases, rephrasing and jurisdictions', async () => {
    const { classifyLookupIntent } = await import('../app/frontend-routing.js');
    const { answerEvidencePolicy } = await import('../api/_lib/factual-answer.js');
    for (const queries of [
        ['CM of Tamil Nadu', 'Who is the current CM of Tamil Nadu?', 'Who is the CM, who is the current Chief Minister of Tamil Nadu?'],
        ['Governor of Alaska', 'Who currently serves as Governor of Alaska?'],
        ['Mayor of São Paulo', 'Who is the current mayor of São Paulo?'],
        ['CTO at Harbor Robotics', 'Jarvis, who is the chief technology officer of Harbor Robotics?'],
        ['WHO IS THE CEO OF SAMPLE COMPANY', 'Who is the CEO of Sample Company?']
    ]) {
        const expected = deterministicResearchPlan(queries[0]);
        for (const query of queries) {
            assert.equal(classifyLookupIntent(query), 'fresh', query);
            assert.deepEqual(deterministicResearchPlan(query).queries, expected.queries, query);
            // Router evidence decision drives the policy; wording alone
            // against a direct router decision does not upgrade it.
            assert.equal(answerEvidencePolicy({ message: query, webMode: 'auto', precomputedRoute: { source: 'llm_router', strategy: 'live_web', retrievalRequired: true,
                evidence: { required: true, mode: 'retrieved_passages', claim: query, facets: ['current holder'], sourcePolicy: 'official' },
                slots: { office: { role: 'holder', jurisdiction: 'fixture' } } } }).required, true);
            assert.equal(answerEvidencePolicy({ message: query, webMode: 'auto', precomputedRoute: { source: 'llm_router', strategy: 'direct_chat', retrievalRequired: false,
                evidence: { required: false, mode: 'model_knowledge', claim: '', facets: [], sourcePolicy: 'none' } } }).required, false);
            assert.equal(answerEvidencePolicy({ message: query, webMode: 'off' }).mode, 'evidence_unavailable');
            assert.equal(buildResearchRequirements(query).length, 1);
        }
    }
    assert.equal(deterministicResearchPlan('Who was the Chief Minister of Tamil Nadu in 2010?').officeholder, undefined);
    assert.equal(classifyLookupIntent('Who was the current CTO at Harbor Robotics as of January 2021?'), 'factual');
    assert.equal(deterministicResearchPlan('Who is the CTO?').ambiguous, true);
    assert.equal(deterministicResearchPlan('Who is the CM?', [], { state: 'Tamil Nadu', country: 'India' }).officeholder.jurisdiction, 'Tamil Nadu');
    assert.equal(deterministicResearchPlan('Who is the PM of Canada?', [], { country: 'India' }).officeholder.jurisdiction, 'Canada');
    assert.equal(deterministicResearchPlan('How many cm are in a meter?').officeholder, undefined);
    assert.equal(deterministicResearchPlan('Who is the director of Dune?').officeholder, undefined);
});

test('current office evidence rejects dated past tenure and an exact date needs year, month and day', () => {
    const office = 'Who is the current governor of Testland?';
    const stale = { id: 1, title: 'Testland governor archive', url: 'https://archive.example.org/governor',
        fullArticleText: 'In 1998, Avery Harper served as Governor of Testland.', pageFetched: true };
    const fact = (value, quote) => ({ facts: [{ requirementId: 'r1', sourceId: 1, value, quote }] });
    assert.equal(validateResearchAnswer(fact('Avery Harper', stale.fullArticleText), buildResearchRequirements(office), [stale]).verified, false);
    const date = 'When did the Example Mission land?';
    const article = { id: 1, title: 'Example Mission landing', url: 'https://archive.example.org/mission',
        fullArticleText: 'The Example Mission landed on September 24, 2023.', pageFetched: true };
    const requirements = buildResearchRequirements(date, [], { answerScope: 'narrow_fact' });
    assert.equal(requirements[0].type, 'date');
    for (const [value, verified] of [['September 24', true], ['2023', false], ['24', false], ['September 24, 2023', true]]) {
        const result = validateResearchAnswer(fact(value, article.fullArticleText), requirements, [article]);
        assert.equal(result.verified, verified, value);
        if (verified) assert.equal(result.facts[0].value, 'September 24, 2023');
    }
});

test('recent explicit company title mentions establish the parent company role and exclude division titles', () => {
    const question = 'Who is the CEO of Harbor Robotics?';
    const requirements = buildResearchRequirements(question);
    const fresh = new Date(Date.now() - 86400000).toISOString();
    for (const [quote, value, verified] of [
        ['Harbor Robotics CEO Mira Vale announced a new project.', 'Mira Vale', true],
        ['Harbor Robotics Gaming CEO Sora Reed announced a new project.', 'Sora Reed', false],
        ['Former Harbor Robotics CEO Sora Reed attended the event.', 'Sora Reed', false],
        ['In 1998, Mira Vale served as CEO of Harbor Robotics.', 'Mira Vale', false]
    ]) {
        const record = { id: 1, title: 'Harbor Robotics leadership report', url: 'https://news.example.org/report', date: fresh, fullArticleText: quote, pageFetched: true };
        const result = validateResearchAnswer({ facts: [{ requirementId: 'r1', sourceId: 1, value, quote }] }, requirements, [record]);
        assert.equal(result.verified, verified, quote);
    }
    const quote = 'Mira Vale serves as ceo for Harbor Robotics.';
    const current = { id: 1, title: 'Mira Vale - CEO', url: 'https://www.wikidata.org/wiki/Q123', snippet: quote, evidenceLevel: 'structured_claim', freshness: 'current_structured_claim', holderName: 'Mira Vale', role: 'ceo', jurisdiction: 'Harbor Robotics', claimType: 'p:P169', startDate: '2018-01-01', date: '2018-01-01' };
    const facts = { facts: [{ requirementId: 'r1', sourceId: 1, value: 'Mira Vale', quote }] };
    assert.equal(validateResearchAnswer(facts, requirements, [current]).verified, true);
    assert.equal(validateResearchAnswer(facts, requirements, [{ ...current, endDate: '2020-01-01' }]).verified, false);
    assert.equal(validateResearchAnswer(facts, requirements, [{ ...current, claimType: 'p:P1037' }]).verified, false);
    const direct = { id: 2, title: 'Harbor Robotics news report', url: 'https://news.example.net/report', date: fresh, fullArticleText: 'Harbor Robotics CEO Mira Vale announced a new project.', pageFetched: true };
    const corroborated = corroborateOfficeholder(requirements, [current, direct]);
    assert.equal(corroborated?.verified, true);
    assert.equal(corroborated.facts[0].sourceId, 2);
    assert.equal(corroborateOfficeholder(requirements, [direct]), null);
});

test('date recovery requires corroborating dated event passages for a fragment without a supported quote', () => {
    const query = 'On what date did the Example Mission sample land?';
    const requirement = buildResearchRequirements(query);
    const inputs = { facts: [{ requirementId: 'r1', sourceId: 1, value: 'September 24', quote: 'Unsupported generated text' }] };
    const documents = [
        { id: 1, title: 'Example Mission sample landing', url: 'https://archive.example.org/mission', fullArticleText: 'The Example Mission sample landed safely on Sept. 24, 2023.', pageFetched: true },
        { id: 2, title: 'Example Mission sample landing', url: 'https://journal.example.net/facts', fullArticleText: 'The return capsule delivered the Example Mission sample to Earth on 24 September 2023.', pageFetched: true }
    ];
    assert.equal(validateResearchAnswer(inputs, requirement, documents.slice(0, 1)).verified, false);
    const result = validateResearchAnswer(inputs, requirement, documents);
    assert.equal(result.verified, true);
    assert.match(result.facts[0].value, /Sept\.? 24, 2023/u);
});

test('explicit date questions keep a single event requirement even with a broad precomputed route', async () => {
    const query = 'On what date did the Example Mission sample land?';
    const quote = 'The Example Mission sample landed on September 24, 2023.';
    assert.equal(deterministicResearchPlan(query).narrowDate, true);
    assert.equal(deterministicResearchPlan('When was she born?').narrowDate, undefined);
    const result = await runResearch(query, { finalOnly: true, precomputedRoute: { source: 'llm_router', strategy: 'live_web', answerScope: 'narrow_fact', retrievalRequired: true, standaloneQuery: query, searchQueries: [query], evidence: { required: true, mode: 'retrieved_passages', claim: query, facets: ['landing date'], sourcePolicy: 'primary' }, temporal: { anchorDate: '', anchorYear: null, rangeStart: '', rangeEnd: '', timeZone: '' } } }, {
        search: async () => [{ title: 'Example Mission sample landing', url: 'https://science.example.org/mission', fullArticleText: `${quote} The team recovered the capsule safely after the descent and moved it to a laboratory.`, pageFetched: true }],
        generate: async ({ requirements, sources }) => {
            assert.equal(requirements.length, 1);
            assert.equal(requirements[0].type, 'date');
            return { facts: [{ requirementId: requirements[0].id, sourceId: sources[0].id, value: 'September 24', quote }] };
        }
    });
    assert.equal(result.verified, true);
    assert.equal(result.facts[0].value, 'September 24, 2023');
    assert.equal(result.research.plan.answerScope, 'narrow_fact');
});

test('repeated title mentions do not cause repeated whole-page corroboration', () => {
    const text = 'Harbor Robotics CEO Mira Vale announced another project. '.repeat(750);
    const fresh = new Date().toISOString();
    const req = buildResearchRequirements('Who is the CEO of Harbor Robotics?');
    const records = ['https://news.example.net/report', 'https://news.example.org/report'].map((url, index) => ({
        id: index + 1, title: 'Harbor Robotics CEO update', url, date: fresh, fullArticleText: text, pageFetched: true
    }));
    assert.equal(corroborateOfficeholder(req, records)?.verified, true);
});

test('ordinary web fallback retains the regional scope without overriding named geography', async () => {
    const preferences = { deviceRegion: { country: 'India', state: 'Tamil Nadu' } };
    for (const [question, place] of [['What is the latest inflation rate?', /tamil nadu, India/iu], ['What is the latest inflation rate in France?', /France/iu]]) {
        const searches = [];
        const integrations = [];
        await runResearch(question, { answer: false, timeoutMs: 1500, preferences }, {
            search: async query => { searches.push(query); return []; },
            integrations: async query => { integrations.push(query); return []; }
        });
        assert.ok(searches.length && searches.every(query => place.test(query)), searches.join('\n'));
        assert.ok(integrations.length && place.test(integrations[0]), integrations[0]);
        if (/France/u.test(question)) assert.ok(searches.every(query => !/Tamil Nadu|India/iu.test(query)));
    }
});

test('officeholder answers include dated evidence and career follow-ups retrieve the named subject', async () => {
    const name = 'A. Mira Vale';
    const officeQuery = 'Who is the current governor of Alaska?';
    const sources = [
        { title: 'Alaska governor roster', url: 'https://alaska.example.org/governor', fullArticleText: `${name} is the current Governor of Alaska. The current officeholder is listed on the governor’s official public profile.`, pageFetched: true },
        { title: `${name} career history`, url: 'https://alaska.example.org/governor/profile', fullArticleText: `Before taking office, ${name} worked as a teacher and served as a city councillor. The profile identifies both positions as part of her early career.`, pageFetched: true }
    ];
    const completed = [];
    const searched = [];
    const deps = {
        search: async query => {
            searched.push(query);
            return [query.includes(name) ? sources[1] : sources[0]];
        },
        generate: async ({ requirements, sources: records }) => ({ facts: records.map(record => ({
            requirementId: requirements[0].id,
            sourceId: record.id,
            quote: record.fullArticleText,
            value: requirements[0].officeholder ? name : record.fullArticleText.split('. The profile')[0] + '.'
        })) })
    };
    const run = (query, context = []) => runResearch(query, { context, finalOnly: true, onEvent: (event, payload) => { if (event === 'done') completed.push(payload); } }, deps);
    const office = await run(officeQuery);
    assert.equal(office.answerStatus, 'complete');
    assert.match(office.content, /As of \d+ \w+ \d+, A\. Mira Vale is the Governor of Alaska\. \[\d+\]/);
    const context = [{ role: 'user', content: officeQuery }, { role: 'assistant', content: office.content }];
    searched.length = 0;
    const career = await run('What was the particular person doing before?', context);
    assert.equal(career.answerStatus, 'complete');
    assert.match(career.content, /worked as a teacher and served as a city councillor/);
    assert.ok(searched.length && searched.every(query => query.includes(name)), searched.join('\n'));
    assert.ok(career.research.requirements.every(req => !/latest news|current status/.test(req.description)));
    assert.equal(completed.length, 2);
    const noReference = await run('What did she do before taking office?');
    assert.equal(noReference.answerStatus, 'clarification');
});

test('stale or different jurisdictions do not support an incumbent claim', async () => {
    const result = await runResearch('Who is the current mayor of New Harbor?', { finalOnly: true }, {
        search: async () => [
            { id: 1, title: 'New Harbor city archive', url: 'https://government.example.net/archive', fullArticleText: 'Former Mayor of New Harbor Eli Reed was interviewed about the history of the city. The article discusses his past term and the original city budget, but does not identify the current administration.', pageFetched: true }
        ],
        generate: async ({ sources, requirements }) => ({ facts: sources.map(record => ({ sourceId: record.id, requirementId: requirements[0].id, value: 'Eli Reed', quote: record.fullArticleText })) })
    });
    assert.equal(result.answerStatus, 'unavailable');
    assert.match(result.content, /couldn’t verify who currently serves as Mayor of New Harbor/i);
    assert.doesNotMatch(result.content, /Eli Reed/);
});

test('narrow person release questions stay focused without bio/vital-status bloat or 30-day cutoff', async () => {
    const { classifyTemporalScope } = await import('../api/_lib/temporal-query-planner.js');
    const q = 'What is the most recent movie released starring Indian actor Vijay?';
    const scope = classifyTemporalScope(q);
    assert.equal(scope.filter?.ddg, 'y', 'Superlative release questions must not drop works older than 30 days');
    assert.equal(scope.filter?.searx, 'year');

    const reqsNoLlm = buildResearchRequirements(q, []);
    assert.equal(reqsNoLlm.length, 1);
    assert.doesNotMatch(reqsNoLlm[0].description, /most movie released starring|vital status|controversies/i);
    assert.equal(reqsNoLlm[0].searchQuery, q);

    const reqsNarrow = buildResearchRequirements(q, [], {
        llmRouted: true,
        answerScope: 'narrow_fact',
        entities: [{ name: 'Vijay', type: 'person', roleOrContext: 'Tamil actor' }]
    });
    assert.equal(reqsNarrow.length, 1);
    assert.doesNotMatch(reqsNarrow[0].description, /vital status|controversies|personal life/i);
});

test('live follow-ups handle corrections, entity switches, box-office fragments, and avoid assistant bio leaks', async () => {
    const { needsContextualReformulation } = await import('../api/search.js');
    const ctx = [
        { role: 'user', content: 'What is the most recent movie released starring Indian actor Vijay?' },
        { role: 'assistant', content: 'He graduated from the Film and Television Institute of India. He has starred in Mirzapur (2020-present), Darlings (2022), Dahaad (2023).' }
    ];
    assert.equal(needsContextualReformulation('No, I meant Thalapathy Vijay', ctx), true);
    assert.equal(needsContextualReformulation('Same for Ajith Kumar', ctx), true);
    assert.equal(needsContextualReformulation('What was the box office collection?', ctx), true);

    const corr = deterministicResearchPlan('No, I meant Thalapathy Vijay', ctx);
    assert.match(corr.queries.join(' '), /Thalapathy Vijay/i);
    assert.match(corr.queries.join(' '), /movie|released/i);

    const swap = deterministicResearchPlan('Same for Ajith Kumar', ctx);
    assert.match(swap.queries.join(' '), /Ajith Kumar/i);
    assert.match(swap.queries.join(' '), /movie|released/i);

    const nextMovie = deterministicResearchPlan('What about his next movie?', ctx);
    assert.doesNotMatch(nextMovie.queries.join(' '), /Television Institute/i);

    const ctxAfterSwitch = [
        ...ctx,
        { role: 'user', content: 'What about Ajith Kumar?' },
        { role: 'assistant', content: 'Ajith Kumar starred in Vidaamuyarchi and Good Bad Ugly.' }
    ];
    const turn3 = deterministicResearchPlan('What is his next movie?', ctxAfterSwitch);
    assert.match(turn3.queries[0], /Ajith Kumar/i);
    assert.doesNotMatch(turn3.queries[0], /Vijay/i);
});

test('HTML scraper extracts table rows and preserves recent-year entries beyond paragraph 24', () => {
    const filler = Array.from({ length: 28 }, (_, i) => `<p>Early career background paragraph ${i + 1} discussing actor theater history and early training.</p>`).join('\n');
    const html = `<html><head><title>Actor Filmography</title></head><body><main>
        ${filler}
        <table><tr><th>Year</th><th>Title</th><th>Role</th></tr><tr><td>2026</td><td>Final Horizon</td><td>Lead Actor</td></tr></table>
    </main></body></html>`;
    const extracted = extractArticleFromHtml(html, 'https://example.org/actor', 'most recent movie actor 2026');
    assert.ok(extracted, 'Extractor must return article content');
    assert.match(extracted.bodyText, /2026 \| Final Horizon \| Lead Actor/);
});

test('Crawl4AI normalizer preserves published date metadata and fluent verifier accepts concise narrow_fact prose', async () => {
    const { __test: crawlTest } = await import('../api/_lib/crawl4ai-client.js');
    const normalized = crawlTest.normalizeCrawl4AiResult({
        results: [{ url: 'https://news.example.org/story', markdown: 'Latest film released in 2026.', metadata: { title: 'Release', article_published_time: '2026-09-05T10:00:00Z' } }]
    }, 'https://news.example.org/story');
    assert.equal(normalized.date, '2026-09-05T10:00:00Z');

    const { verifyFluentProseAgainstFacts } = await import('../api/_lib/research-engine.js');
    const facts = [
        { sourceId: 1, value: 'Film A released in 2023.', quote: 'Film A released in 2023.' },
        { sourceId: 1, value: 'Film B released in 2024.', quote: 'Film B released in 2024.' },
        { sourceId: 2, value: 'Film C released in 2025.', quote: 'Film C released in 2025.' },
        { sourceId: 2, value: 'His most recent movie is Final Horizon, released on September 5, 2026.', quote: 'His most recent movie is Final Horizon, released on September 5, 2026.' }
    ];
    assert.equal(
        verifyFluentProseAgainstFacts('His most recent movie is Final Horizon, released on September 5, 2026 [2].', facts, 'most recent movie?', { answerScope: 'narrow_fact' }),
        true
    );
    assert.equal(
        verifyFluentProseAgainstFacts('His most recent movie is Final Horizon, released on September 5, 2029 [2].', facts, 'most recent movie?', { answerScope: 'narrow_fact' }),
        false
    );
});

test('searchResearchSources runs public SearXNG even when Wikipedia returns a hit and does not double-call news providers', async () => {
    const { globalCircuitBreaker } = await import('../app/search/circuitBreaker.mjs');
    globalCircuitBreaker.reset();
    const prevFetch = globalThis.fetch;
    const prevSearx = process.env.SEARXNG_URL;
    delete process.env.SEARXNG_URL;
    let searxCalls = 0;
    let gnewsCalls = 0;
    globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.includes('en.wikipedia.org/w/api.php')) {
            return new Response(JSON.stringify({ query: { search: [{ title: 'Vijay Varma', snippet: 'Indian actor Vijay Varma works in Hindi cinema' }] } }), { status: 200 });
        }
        if (href.includes('en.wikipedia.org/api/rest_v1/page/summary')) {
            return new Response(JSON.stringify({ title: 'Vijay Varma', extract: 'Vijay Varma is an Indian actor known for recent movies.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Vijay_Varma' } } }), { status: 200 });
        }
        if (href.includes('duckduckgo.com')) {
            return new Response('', { status: 202 });
        }
        if (href.includes('news.google.com/rss/search')) {
            gnewsCalls++;
            return new Response('<rss><channel></channel></rss>', { status: 200 });
        }
        if (href.includes('bing.com/news/search')) {
            return new Response('<rss><channel></channel></rss>', { status: 200 });
        }
        if (href.includes('format=json')) {
            searxCalls++;
            return new Response(JSON.stringify({ results: [{ title: 'Vijay latest movie released', url: 'https://cinema.example.com/vijay-latest', content: 'Indian actor Vijay recent movie released in 2026.' }] }), { status: 200 });
        }
        return new Response('', { status: 404 });
    };
    try {
        const results = await searchResearchSources('What is the most recent movie released starring Indian actor Vijay?', { timeoutMs: 2500 });
        assert.ok(searxCalls > 0, 'Public SearXNG must run when DDG returns 202 and only Wikipedia responded');
        assert.equal(gnewsCalls, 1, 'Google News RSS must not be called twice in the same searchResearchSources invocation');
        assert.ok(results.some(r => r.url.includes('cinema.example.com')));
    } finally {
        globalThis.fetch = prevFetch;
        if (prevSearx !== undefined) process.env.SEARXNG_URL = prevSearx;
    }
});

test('Jina Reader fallback enforces SSRF/key/cooldown rules and handles JSON and Markdown payloads', async () => {
    const {
        extractWithJinaReader,
        clearJinaReaderState,
        isJinaReaderCoolingDown,
        parseJinaReaderResponse
    } = await import('../api/_lib/jina-reader.js');
    const prevKey = process.env.JINA_API_KEY;
    const prevDisabled = process.env.JINA_READER_DISABLED;
    clearJinaReaderState();
    delete process.env.JINA_READER_DISABLED;
    process.env.JINA_API_KEY = 'jina_test_secret_123';
    const calls = [];
    try {
        // SSRF and binary asset guards must reject before any fetch
        const blocked = await extractWithJinaReader({
            url: 'http://169.254.169.254/latest/meta-data',
            fetchFn: async () => { assert.fail('Must not fetch private metadata URL'); }
        });
        assert.equal(blocked, null);
        const pdf = await extractWithJinaReader({
            url: 'https://example.com/report.pdf',
            fetchFn: async () => { assert.fail('Must not fetch binary PDF via Jina Reader'); }
        });
        assert.equal(pdf, null);

        // Valid JSON response sends Bearer key exclusively to https://r.jina.ai/ with redirect: 'error'
        const ok = await extractWithJinaReader({
            url: 'https://spa.example.org/movie-news',
            query: 'latest movie release',
            skipCache: true,
            fetchFn: async (url, init) => {
                calls.push({ url: String(url), init });
                return Response.json({
                    code: 200,
                    data: {
                        title: 'Latest Movie Release 2026',
                        url: 'http://127.0.0.1/spoofed',
                        publishedTime: '2026-10-01T12:00:00Z',
                        content: 'The latest movie starring the acclaimed actor premiered worldwide in October 2026 with strong theatrical box office numbers and critical praise across multiple markets.'
                    }
                });
            }
        });
        assert.ok(ok);
        assert.equal(calls[0].url, 'https://r.jina.ai/https://spa.example.org/movie-news');
        assert.equal(calls[0].init.headers.Authorization, 'Bearer jina_test_secret_123');
        assert.equal(calls[0].init.redirect, 'error');
        assert.equal(ok.url, 'https://spa.example.org/movie-news', 'Spoofed private URL in response must fall back to original public URL');
        assert.equal(ok.date, '2026-10-01T12:00:00Z');
        assert.equal(ok.extractor, 'jina_reader');

        // Plain-text/markdown fallback format parses headers cleanly
        const parsedMd = parseJinaReaderResponse(
            'Title: Sample Post\nURL Source: https://blog.example.org/post\nPublished Time: 2026-09-12\n\nMarkdown Content:\nThis is a detailed article explaining JavaScript single-page applications and how server rendering improves initial content delivery.',
            'https://blog.example.org/post',
            'text/plain'
        );
        assert.equal(parsedMd.title, 'Sample Post');
        assert.equal(parsedMd.date, '2026-09-12');
        assert.match(parsedMd.text, /single-page applications/);

        // Bot-challenge interstitial returns null
        const challenge = await extractWithJinaReader({
            url: 'https://walled.example.org/story',
            skipCache: true,
            fetchFn: async () => Response.json({ data: { title: 'Just a moment...', content: 'Checking your browser before accessing this site. Please wait while we verify your request is legitimate and not automated.' } })
        });
        assert.equal(challenge, null);

        // 429 triggers cooldown
        const limited = await extractWithJinaReader({
            url: 'https://rate.example.org/story',
            skipCache: true,
            fetchFn: async () => new Response('Too Many Requests', { status: 429 })
        });
        assert.equal(limited, null);
        assert.equal(isJinaReaderCoolingDown(), true);

        // Disabled flag short-circuits immediately
        clearJinaReaderState();
        process.env.JINA_READER_DISABLED = 'true';
        const disabled = await extractWithJinaReader({
            url: 'https://spa.example.org/disabled',
            fetchFn: async () => { assert.fail('Must not fetch when disabled'); }
        });
        assert.equal(disabled, null);
    } finally {
        clearJinaReaderState();
        if (prevKey === undefined) delete process.env.JINA_API_KEY;
        else process.env.JINA_API_KEY = prevKey;
        if (prevDisabled === undefined) delete process.env.JINA_READER_DISABLED;
        else process.env.JINA_READER_DISABLED = prevDisabled;
    }
});

test('crawlArticleBody automatically falls back to Jina Reader when HTML is empty/JS-only and Crawl4AI is unset', async () => {
    const { clearJinaReaderState } = await import('../api/_lib/jina-reader.js');
    const prevCrawlUrl = process.env.CRAWL4AI_URL;
    const prevEgress = process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED;
    const prevDisabled = process.env.JINA_READER_DISABLED;
    delete process.env.CRAWL4AI_URL;
    delete process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED;
    delete process.env.JINA_READER_DISABLED;
    clearJinaReaderState();
    clearExtractorCaches();
    const prevFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url) => {
        const href = String(url);
        seen.push(href);
        if (href === 'https://js-app.example.org/orbital-calibration') {
            return new Response('<html><body><div id="root"></div><script src="/app.js"></script></body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html' }
            });
        }
        if (href === 'https://r.jina.ai/https://js-app.example.org/orbital-calibration') {
            return Response.json({
                code: 200,
                data: {
                    title: 'Orbital Telescope Calibration Guide',
                    url: 'https://js-app.example.org/orbital-calibration',
                    publishedTime: '2026-08-20T09:00:00Z',
                    content: 'Orbital telescope calibration aligns primary mirrors against known reference stars to eliminate thermal distortion and maintain sharp optical imaging across deep-space exposures.'
                }
            });
        }
        return new Response('', { status: 404 });
    };
    try {
        const article = await crawlArticleBody('https://js-app.example.org/orbital-calibration', {
            query: 'orbital telescope calibration reference stars',
            timeoutMs: 4000,
            skipCache: true
        });
        assert.ok(article, 'Expected Jina Reader fallback to recover JS-only SPA page');
        assert.equal(article.extractor, 'jina_reader');
        assert.equal(article.pubDate, '2026-08-20T09:00:00Z');
        assert.match(article.bodyText, /reference stars/);
        assert.ok(seen.includes('https://r.jina.ai/https://js-app.example.org/orbital-calibration'));
    } finally {
        globalThis.fetch = prevFetch;
        clearJinaReaderState();
        if (prevCrawlUrl !== undefined) process.env.CRAWL4AI_URL = prevCrawlUrl;
        if (prevEgress !== undefined) process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED = prevEgress;
        if (prevDisabled !== undefined) process.env.JINA_READER_DISABLED = prevDisabled;
    }
});

test('Jina Search (s.jina.ai) uses locale/auth headers, filters private URLs, and integrates into searchResearchSources', async () => {
    const { searchJina, clearJinaReaderState } = await import('../api/_lib/jina-reader.js');
    const prevKey = process.env.JINA_API_KEY;
    const prevDisabled = process.env.JINA_READER_DISABLED;
    const prevFetch = globalThis.fetch;
    clearJinaReaderState();
    delete process.env.JINA_READER_DISABLED;
    try {
        // Without JINA_API_KEY, searchJina returns [] without making network calls
        delete process.env.JINA_API_KEY;
        const empty = await searchJina('latest movie', {
            fetchFn: async () => { assert.fail('Must not call s.jina.ai without JINA_API_KEY'); }
        });
        assert.deepEqual(empty, []);

        // With JINA_API_KEY, passes gl=IN&hl=en from Asia/Kolkata, Bearer auth, X-Retain-Images: none, X-No-Cache: true
        process.env.JINA_API_KEY = 'jina_search_test_key';
        let capturedUrl = '';
        let capturedInit = null;
        const hits = await searchJina('recent movie starring Vijay', {
            timeZone: 'Asia/Kolkata',
            skipCache: true,
            limit: 5,
            fetchFn: async (url, init) => {
                capturedUrl = String(url);
                capturedInit = init;
                return Response.json({
                    code: 200,
                    data: [
                        { title: 'Blocked Private', url: 'http://127.0.0.1/internal', description: 'Should be skipped' },
                        {
                            title: 'Recent Vijay Movie Release 2026',
                            url: 'https://cinema.example.in/vijay-2026',
                            description: 'Complete details on the latest movie starring actor Vijay released in 2026.',
                            publishedTime: '2026-09-18T10:00:00Z'
                        }
                    ]
                });
            }
        });
        const parsedUrl = new URL(capturedUrl);
        assert.equal(parsedUrl.origin, 'https://s.jina.ai');
        assert.equal(parsedUrl.searchParams.get('gl'), 'IN');
        assert.equal(parsedUrl.searchParams.get('hl'), 'en');
        assert.equal(parsedUrl.searchParams.get('q'), 'recent movie starring Vijay');
        assert.equal(capturedInit.headers.Authorization, 'Bearer jina_search_test_key');
        assert.equal(capturedInit.headers['X-Retain-Images'], 'none');
        assert.equal(capturedInit.headers['X-No-Cache'], 'true');
        assert.equal(capturedInit.redirect, 'error');
        assert.equal(hits.length, 1);
        assert.equal(hits[0].url, 'https://cinema.example.in/vijay-2026');
        assert.equal(hits[0].source, 'jina_search');
        assert.equal(hits[0].pubDate, '2026-09-18T10:00:00Z');

        // Wired into searchResearchSources when JINA_API_KEY is present
        let sawJinaSearch = false;
        globalThis.fetch = async (url) => {
            const href = String(url);
            if (href.startsWith('https://s.jina.ai/')) {
                sawJinaSearch = true;
                return Response.json({
                    code: 200,
                    data: [{
                        title: 'Recent Vijay Movie Release 2026',
                        url: 'https://cinema.example.in/vijay-2026',
                        description: 'Latest theatrical movie starring Indian actor Vijay released in 2026 with verified cast details.'
                    }]
                });
            }
            if (href.includes('duckduckgo.com')) return new Response('', { status: 202 });
            return new Response('', { status: 404 });
        };
        const results = await searchResearchSources('What is the most recent movie released starring Indian actor Vijay?', {
            timeZone: 'Asia/Kolkata',
            timeoutMs: 2500
        });
        assert.equal(sawJinaSearch, true, 'searchResearchSources must call s.jina.ai when JINA_API_KEY is set');
        assert.ok(results.some(r => r.url === 'https://cinema.example.in/vijay-2026'));
    } finally {
        globalThis.fetch = prevFetch;
        clearJinaReaderState();
        if (prevKey === undefined) delete process.env.JINA_API_KEY;
        else process.env.JINA_API_KEY = prevKey;
        if (prevDisabled === undefined) delete process.env.JINA_READER_DISABLED;
        else process.env.JINA_READER_DISABLED = prevDisabled;
    }
});

test('TinyFish Search & Fetch enforce SSRF/key/cooldown rules and integrate into searchResearchSources and crawlArticleBody', async () => {
    const {
        searchTinyFish,
        extractWithTinyFish,
        clearTinyFishState,
        isTinyFishCoolingDown
    } = await import('../api/_lib/tinyfish-client.js');
    const prevKey = process.env.TINYFISH_API_KEY;
    const prevDisabled = process.env.TINYFISH_DISABLED;
    const prevCrawlUrl = process.env.CRAWL4AI_URL;
    const prevEgress = process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED;
    const prevFetch = globalThis.fetch;

    clearTinyFishState();
    clearExtractorCaches();
    delete process.env.TINYFISH_DISABLED;
    delete process.env.CRAWL4AI_URL;
    delete process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED;

    try {
        // Missing key is a strict no-op
        delete process.env.TINYFISH_API_KEY;
        assert.deepEqual(await searchTinyFish('hello', { fetchFn: async () => assert.fail('Must not fetch without key') }), []);
        assert.equal(await extractWithTinyFish({ url: 'https://example.com', fetchFn: async () => assert.fail('Must not fetch without key') }), null);

        process.env.TINYFISH_API_KEY = 'tf_unit_test_dummy';

        // SSRF & binary guards
        assert.equal(await extractWithTinyFish({ url: 'http://169.254.169.254/latest/meta-data', fetchFn: async () => assert.fail('Must block metadata IP') }), null);
        assert.equal(await extractWithTinyFish({ url: 'https://example.com/file.pdf', fetchFn: async () => assert.fail('Must block PDF') }), null);

        // Search request parameters & filtering
        let searchCall = null;
        const searchHits = await searchTinyFish('top news', {
            timeZone: 'Asia/Kolkata',
            dateFilter: 'd',
            limit: 5,
            fetchFn: async (url, init) => {
                searchCall = { url: new URL(String(url)), init };
                return Response.json({
                    results: [
                        { title: 'Bad', url: 'http://127.0.0.1/admin', snippet: 'Internal' },
                        { title: 'Top Story 2026', url: 'https://news.example.in/top', snippet: 'Verified breaking report from India.' }
                    ]
                });
            }
        });
        assert.equal(searchCall.url.origin, 'https://api.search.tinyfish.ai');
        assert.equal(searchCall.url.searchParams.get('query'), 'top news');
        assert.equal(searchCall.url.searchParams.get('location'), 'IN');
        assert.equal(searchCall.url.searchParams.get('language'), 'en');
        assert.equal(searchCall.url.searchParams.get('recency_minutes'), '1440');
        assert.equal(searchCall.init.headers['X-API-Key'], 'tf_unit_test_dummy');
        assert.equal(searchCall.init.redirect, 'error');
        assert.equal(searchHits.length, 1);
        assert.equal(searchHits[0].source, 'tinyfish_search');

        // Fetch request & spoofed final_url safety
        let fetchCall = null;
        const fetched = await extractWithTinyFish({
            url: 'https://news.example.in/top',
            skipCache: true,
            fetchFn: async (url, init) => {
                fetchCall = { url: String(url), init };
                return Response.json({
                    results: [{
                        url: 'https://news.example.in/top',
                        final_url: 'http://10.0.0.5/spoof',
                        title: 'Top Story 2026',
                        published_date: '2026-12-20T10:00:00Z',
                        text: 'This verified breaking report explains the full sequence of events reported across multiple official sources on December 20, 2026 with complete supporting context.'
                    }]
                });
            }
        });
        assert.equal(fetchCall.url, 'https://api.fetch.tinyfish.ai');
        assert.equal(fetchCall.init.method, 'POST');
        assert.equal(fetchCall.init.headers['X-API-Key'], 'tf_unit_test_dummy');
        assert.deepEqual(JSON.parse(fetchCall.init.body), { urls: ['https://news.example.in/top'], format: 'markdown' });
        assert.equal(fetched.url, 'https://news.example.in/top');
        assert.equal(fetched.extractor, 'tinyfish_fetch');

        // 429 cooldown
        assert.equal(await searchTinyFish('retry', { fetchFn: async () => new Response('rate limit', { status: 429 }) }).then(r => r.length), 0);
        assert.equal(isTinyFishCoolingDown(), true);

        // Integration into searchResearchSources and crawlArticleBody (prioritized before r.jina.ai)
        clearTinyFishState();
        let sawTfSearch = false;
        let sawJinaReader = false;
        globalThis.fetch = async (url) => {
            const href = String(url);
            if (href.startsWith('https://api.search.tinyfish.ai')) {
                sawTfSearch = true;
                return Response.json({
                    results: [{
                        title: 'TinyFish Live Result',
                        url: 'https://tf-spa.example.org/orbital-calibration',
                        snippet: 'Orbital telescope calibration aligns mirrors with reference stars.'
                    }]
                });
            }
            if (href === 'https://api.fetch.tinyfish.ai') {
                return Response.json({
                    results: [{
                        url: 'https://tf-spa.example.org/orbital-calibration',
                        title: 'Orbital Telescope Calibration',
                        text: 'Orbital telescope calibration aligns primary mirrors against known reference stars to eliminate thermal drift and preserve optical sharpness during deep-space science observations.'
                    }]
                });
            }
            if (href === 'https://tf-spa.example.org/orbital-calibration') {
                return new Response('<html><body><div id="root"></div></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
            }
            if (href.startsWith('https://r.jina.ai/')) {
                sawJinaReader = true;
                return new Response('', { status: 500 });
            }
            if (href.includes('duckduckgo.com')) return new Response('', { status: 202 });
            return new Response('', { status: 404 });
        };

        const searchResults = await searchResearchSources('orbital telescope calibration reference stars', { timeZone: 'Asia/Kolkata', timeoutMs: 2500 });
        assert.equal(sawTfSearch, true, 'searchResearchSources must call TinyFish Search when TINYFISH_API_KEY is set');
        assert.ok(searchResults.some(r => r.url === 'https://tf-spa.example.org/orbital-calibration'));

        const article = await crawlArticleBody('https://tf-spa.example.org/orbital-calibration', {
            query: 'orbital telescope calibration reference stars',
            timeoutMs: 4000,
            skipCache: true
        });
        assert.ok(article);
        assert.equal(article.extractor, 'tinyfish_fetch');
        assert.equal(sawJinaReader, false, 'TinyFish Fetch should satisfy fallback before r.jina.ai is invoked');
    } finally {
        globalThis.fetch = prevFetch;
        clearTinyFishState();
        if (prevKey === undefined) delete process.env.TINYFISH_API_KEY;
        else process.env.TINYFISH_API_KEY = prevKey;
        if (prevDisabled === undefined) delete process.env.TINYFISH_DISABLED;
        else process.env.TINYFISH_DISABLED = prevDisabled;
        if (prevCrawlUrl !== undefined) process.env.CRAWL4AI_URL = prevCrawlUrl;
        if (prevEgress !== undefined) process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED = prevEgress;
    }
});

test('end-to-end production bugfixes: work pronoun resolution, government_role guard, social down-ranking, diagnostics, and structured verticals', async () => {
    const {
        deterministicResearchPlan
    } = await import('../api/_lib/research-engine.js');
    const { parseGovernmentRoleQuery } = await import('../api/search.js');
    const {
        searchStructuredVerticals,
        fetchHackerNewsTopStories,
        searchOpenAlexWorks,
        searchPubMedArticles,
        searchMusicCatalog,
        searchTmdb
    } = await import('../api/_lib/structured-verticals.js');
    const { searchJina, clearJinaReaderState } = await import('../api/_lib/jina-reader.js');
    const { searchTinyFish, clearTinyFishState } = await import('../api/_lib/tinyfish-client.js');

    // 1. Q3 fix: "Who directed it?" resolves "it" to the newly introduced movie, not the actor
    const q3Plan = deterministicResearchPlan('Who directed it?', [
        { role: 'user', content: 'What is the most recent movie released starring Indian actor Vijay?' },
        { role: 'assistant', content: "I couldn't verify the requested identity from the sources available." },
        { role: 'user', content: 'No, I meant Thalapathy Vijay' },
        { role: 'assistant', content: "Thalapathy Vijay's Jana Nayagan will release worldwide on July 23, 2026, marking what is expected to be the actor's final film. [23]" }
    ]);
    assert.match(q3Plan.query, /Jana Nayagan/i, `Expected Jana Nayagan in resolved query, got: ${q3Plan.query}`);
    assert.doesNotMatch(q3Plan.query, /^Vijay\b/i);

    // 2. Q4 fix: plural tech question must never trigger government_role
    assert.equal(parseGovernmentRoleQuery('What are React Server Components in Next.js?'), null);
    assert.ok(parseGovernmentRoleQuery('Who is the current Prime Minister of India?'));

    // 3. Jina Search emits real HTTP status diagnostic codes instead of silently returning no_results
    const prevJinaKey = process.env.JINA_API_KEY;
    const prevTfKey = process.env.TINYFISH_API_KEY;
    const prevTmdbKey = process.env.TMDB_API_KEY;
    clearJinaReaderState();
    clearTinyFishState();
    const diags = [];
    try {
        process.env.JINA_API_KEY = 'bad_jina_key';
        await searchJina('test query', {
            onDiagnostic: d => diags.push(d.reason),
            fetchFn: async () => new Response('Unauthorized', { status: 401 })
        });
        assert.ok(diags.includes('http_401'));
        await searchJina('test query', {
            onDiagnostic: d => diags.push(d.reason),
            fetchFn: async () => assert.fail('Must short-circuit during cooldown')
        });
        assert.ok(diags.includes('cooldown'));

        // 4. TinyFish deprioritizes social walls behind real news/official sources
        process.env.TINYFISH_API_KEY = 'tf_rank_test';
        const ranked = await searchTinyFish('movie release', {
            limit: 2,
            fetchFn: async () => Response.json({
                results: [
                    { title: 'Reel post', url: 'https://www.instagram.com/p/abc123', snippet: 'Watch reel' },
                    { title: 'Official Report', url: 'https://www.thehindu.com/entertainment/movie', snippet: 'Release confirmed' }
                ]
            })
        });
        assert.equal(ranked[0].domain, 'thehindu.com');
        assert.equal(ranked[1].lowAuthoritySocial, true);

        // 5. Structured verticals: HN official API, OpenAlex, PubMed, MusicBrainz/iTunes, TMDb
        const hn = await fetchHackerNewsTopStories({
            limit: 1,
            fetchFn: async (url) => {
                if (String(url).endsWith('/topstories.json')) return Response.json([12345]);
                return Response.json({ id: 12345, title: 'Live HN Top Story', url: 'https://example.org/hn-story', score: 420, descendants: 99, by: 'alice', time: 1797760000 });
            }
        });
        assert.equal(hn.length, 1);
        assert.match(hn[0].title, /#1 on Hacker News: Live HN Top Story/);

        const oa = await searchOpenAlexWorks('mRNA vaccine efficacy', {
            limit: 1,
            fetchFn: async () => Response.json({
                results: [{
                    display_name: 'mRNA Efficacy Study',
                    doi: 'https://doi.org/10.1000/test',
                    publication_year: 2025,
                    cited_by_count: 120,
                    authorships: [{ author: { display_name: 'Jane Doe' } }],
                    primary_location: { source: { display_name: 'Nature' } },
                    abstract_inverted_index: { High: [0], efficacy: [1], observed: [2] }
                }]
            })
        });
        assert.equal(oa.length, 1);
        assert.match(oa[0].snippet, /High efficacy observed/);

        const pm = await searchPubMedArticles('diabetes randomized trial', {
            limit: 1,
            fetchFn: async (url) => {
                if (String(url).includes('esearch.fcgi')) return Response.json({ esearchresult: { idlist: ['99999'] } });
                return Response.json({ result: { '99999': { title: 'Trial Results.', authors: [{ name: 'Smith J' }], fulljournalname: 'Lancet', pubdate: '2025 Mar' } } });
            }
        });
        assert.equal(pm.length, 1);
        assert.equal(pm[0].url, 'https://pubmed.ncbi.nlm.nih.gov/99999/');

        const music = await searchMusicCatalog('sample', {
            limit: 1, workKind: 'album', entityQuery: 'sample',
            fetchFn: async (url) => {
                if (String(url).includes('musicbrainz.org')) {
                    return Response.json({ 'release-groups': [{ id: 'mb-1', title: 'Midnight Echo', 'first-release-date': '2026-01-10', 'primary-type': 'Album', 'artist-credit': [{ name: 'Test Band' }] }] });
                }
                return Response.json({ results: [{ trackName: 'Midnight Echo', artistName: 'Test Band', collectionName: 'Midnight Echo', releaseDate: '2026-01-10T00:00:00Z', trackViewUrl: 'https://music.apple.com/album/1' }] });
            }
        });
        assert.ok(music.some(m => m.source === 'musicbrainz'));
        assert.ok(music.some(m => m.source === 'itunes_catalog'));

        delete process.env.TMDB_API_KEY;
        assert.deepEqual(await searchTmdb('most recent movie starring Test Actor'), []);
        process.env.TMDB_API_KEY = 'tmdb_test_key';
        const tmdb = await searchTmdb('Test Actor', {
            entityQuery: 'Test Actor', entityType: 'person', freshness: 'recent',
            fetchFn: async (url) => {
                const s = String(url);
                if (s.includes('/search/movie')) return Response.json({ results: [] });
                if (s.includes('/search/person')) return Response.json({ results: [{ id: 77, name: 'Test Actor', known_for_department: 'Acting' }] });
                if (s.includes('/person/77/movie_credits')) return Response.json({ cast: [{ title: 'Recent Release', release_date: '2026-07-23' }] });
                return Response.json({});
            }
        });
        assert.equal(tmdb.length, 1);
        assert.match(tmdb[0].snippet, /Recent Release \(2026-07-23\)/);

        const dispatched = await searchStructuredVerticals("What is today's top Hacker News story?", {
            limit: 1,
            route: { source: 'llm_router', structuredVerticals: ['hacker_news'], standaloneQuery: "What is today's top Hacker News story?", entities: [], slots: { work: { kind: '', facet: '' } } },
            fetchFn: async (url) => {
                if (String(url).endsWith('/topstories.json')) return Response.json([555]);
                return Response.json({ id: 555, title: 'Dispatched Story', url: 'https://example.org/d', score: 100, descendants: 20, by: 'bob', time: 1797760000 });
            }
        });
        assert.equal(dispatched[0].source, 'hacker_news_official');
    } finally {
        clearJinaReaderState();
        clearTinyFishState();
        if (prevJinaKey === undefined) delete process.env.JINA_API_KEY; else process.env.JINA_API_KEY = prevJinaKey;
        if (prevTfKey === undefined) delete process.env.TINYFISH_API_KEY; else process.env.TINYFISH_API_KEY = prevTfKey;
        if (prevTmdbKey === undefined) delete process.env.TMDB_API_KEY; else process.env.TMDB_API_KEY = prevTmdbKey;
    }
});

test('crawler upgrades extract Movie JSON-LD and __NEXT_DATA__, cool down on 402, dedup punctuated facts, and tailor HN requirements', async () => {
    const { extractArticleFromHtml } = await import('../api/_lib/article-extractor.js');
    const { validateResearchAnswer, buildResearchRequirements, rankResearchEvidence } = await import('../api/_lib/research-evidence.js');
    const { searchJina, clearJinaReaderState, isJinaReaderCoolingDown } = await import('../api/_lib/jina-reader.js');
    const { searchTinyFish, clearTinyFishState, isTinyFishCoolingDown } = await import('../api/_lib/tinyfish-client.js');

    // 1. Movie JSON-LD extraction
    const movieHtml = `<html><head><title>Sample Film</title><script type="application/ld+json">${JSON.stringify({
        '@type': 'Movie',
        name: 'Sample Film',
        director: { name: 'Example Director' },
        actor: [{ name: 'Lead Actor' }],
        datePublished: '2026-07-23'
    })}</script></head><body><div id="root"></div></body></html>`;
    const movieExtracted = extractArticleFromHtml(movieHtml, 'https://film.example.org/sample', 'Sample Film director');
    assert.ok(movieExtracted);
    assert.match(movieExtracted.bodyText, /director: Example Director/);
    assert.match(movieExtracted.bodyText, /released: 2026-07-23/);

    // 2. __NEXT_DATA__ extraction when visible DOM is empty
    const nextHtml = `<html><head><title>Next Article</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
            pageProps: {
                article: {
                    articleBody: 'This Next.js hydration payload contains the complete verified article text about orbital telescope calibration and thermal mirror alignment.'
                }
            }
        }
    })}</script></body></html>`;
    const nextExtracted = extractArticleFromHtml(nextHtml, 'https://news.example.org/next', 'orbital telescope calibration');
    assert.ok(nextExtracted);
    assert.match(nextExtracted.bodyText, /thermal mirror alignment/);

    // 3. Punctuation-insensitive fact deduplication ("H. Vinoth" vs "H Vinoth")
    const src = [{ id: 10, url: 'https://news.example.org/film', title: 'Film Crew', fullArticleText: 'The upcoming action film was directed by H. Vinoth according to the official production announcement, and H Vinoth confirmed filming wrapped.', pageFetched: true }];
    const reqs = [{ id: 'r1', type: 'names', query: 'Who directed the film?', description: 'Who directed the film?' }];
    const validated = validateResearchAnswer({
        facts: [
            { requirementId: 'r1', sourceId: 10, value: 'H. Vinoth', quote: 'The upcoming action film was directed by H. Vinoth according to the official production announcement' },
            { requirementId: 'r1', sourceId: 10, value: 'H Vinoth', quote: 'and H Vinoth confirmed filming wrapped.' }
        ]
    }, reqs, src);
    assert.equal(validated.content.trim(), 'H. Vinoth [10]');

    // 4. HN requirement skips generic "background details"
    const hnReqs = buildResearchRequirements("What is today's top Hacker News story?");
    assert.match(hnReqs[0].description, /#1 top story on Hacker News/i);

    // 5. Social penalty ranks real news above instagram
    const ranked = rankResearchEvidence(
        { query: 'sample movie release' },
        [
            { url: 'https://www.instagram.com/p/1', domain: 'instagram.com', publisherDomain: 'instagram.com', title: 'Sample movie update', description: 'Sample movie release details', relevance: 0.8, lowAuthoritySocial: true },
            { url: 'https://www.thehindu.com/film', domain: 'thehindu.com', publisherDomain: 'thehindu.com', title: 'Sample movie update', description: 'Sample movie release details', relevance: 0.8 }
        ],
        2
    );
    assert.equal(ranked[0].domain, 'thehindu.com');

    // 6. HTTP 402 triggers cooldown in both Jina and TinyFish
    const prevJ = process.env.JINA_API_KEY;
    const prevT = process.env.TINYFISH_API_KEY;
    clearJinaReaderState();
    clearTinyFishState();
    try {
        process.env.JINA_API_KEY = 'empty_jina';
        process.env.TINYFISH_API_KEY = 'empty_tf';
        await searchJina('test', { fetchFn: async () => new Response('Payment Required', { status: 402 }) });
        assert.equal(isJinaReaderCoolingDown(), true);
        await searchTinyFish('test', { fetchFn: async () => new Response('Payment Required', { status: 402 }) });
        assert.equal(isTinyFishCoolingDown(), true);
    } finally {
        clearJinaReaderState();
        clearTinyFishState();
        if (prevJ === undefined) delete process.env.JINA_API_KEY; else process.env.JINA_API_KEY = prevJ;
        if (prevT === undefined) delete process.env.TINYFISH_API_KEY; else process.env.TINYFISH_API_KEY = prevT;
    }
});

test('26/11 & Pulwama root-cause fixes: no Movie card on events, anchor relevance filter, DDG cooldown, brevity detection, and max output budget', async () => {
    const { resolveEntityVisuals } = await import('../api/_lib/visual-answer-engine.js');
    const { assessSourceRelevance } = await import('../api/_lib/research-evidence.js');
    const { searchDuckDuckGoHtml, clearDdgCooldown, isDdgCoolingDown } = await import('../api/_lib/free-live/providers.js');
    const { detectExplicitBrevityRequest } = await import('../api/_lib/research-engine.js');
    const { responseRequirements } = await import('../api/_lib/token-budget.js');

    // 1. Anchor relevance filter blocks unrelated terror/attack incidents
    assert.equal(
        assessSourceRelevance('Explain the 26/11 attack in Mumbai in detail', {
            title: 'Jordan Condemns Terrorist Attack on Interior Ministry Building',
            url: 'https://petra.gov.jo/story',
            description: 'Jordan strongly condemned the terrorist attack targeting an interior ministry building.'
        }).relevant,
        false
    );
    assert.equal(
        assessSourceRelevance('What happened in Pulwama attack', {
            title: '2025 Delhi Red Fort blast',
            url: 'https://en.wikipedia.org/wiki/2025_Delhi_Red_Fort_blast',
            description: 'A blast occurred near the Red Fort in Delhi in 2025.'
        }).relevant,
        false
    );
    assert.equal(
        assessSourceRelevance('What happened in Pulwama attack', {
            title: '2019 Pulwama attack',
            url: 'https://en.wikipedia.org/wiki/2019_Pulwama_attack',
            description: 'The 2019 Pulwama attack occurred on 14 February 2019 in Jammu and Kashmir.'
        }).relevant,
        true
    );

    // 2. Event query never returns a Movie visual card ("The Attacks of 26/11")
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        const s = String(url);
        if (s.includes('page/summary/')) {
            return Response.json({
                title: 'The Attacks of 26/11',
                type: 'standard',
                description: '2013 Indian Hindi-language action thriller film',
                extract: 'The Attacks of 26/11 is a 2013 film directed by Ram Gopal Varma.',
                thumbnail: { source: 'https://upload.wikimedia.org/poster.jpg', width: 258, height: 386 }
            });
        }
        return Response.json({ query: { search: [] } });
    };
    try {
        const visual = await resolveEntityVisuals('Explain the 26/11 attack in Mumbai in detail', { expectedType: 'event' });
        assert.equal(visual, null, 'Event queries must reject movie visual cards');
    } finally {
        globalThis.fetch = prevFetch;
    }

    // 3. DuckDuckGo enters 5-minute cooldown after 403 block
    clearDdgCooldown();
    let ddgCalls = 0;
    globalThis.fetch = async () => { ddgCalls++; return new Response('Forbidden', { status: 403 }); };
    try {
        await searchDuckDuckGoHtml('test query 1');
        assert.equal(isDdgCoolingDown(), true);
        await searchDuckDuckGoHtml('test query 2');
        assert.equal(ddgCalls, 1, 'DDG must skip subsequent requests during cooldown');
    } finally {
        clearDdgCooldown();
        globalThis.fetch = prevFetch;
    }

    // 4. Explicit brevity override detection
    assert.equal(detectExplicitBrevityRequest('Explain the 26/11 attack in Mumbai in detail'), false);
    assert.equal(detectExplicitBrevityRequest('What happened in Pulwama attack briefly?'), true);
    assert.equal(detectExplicitBrevityRequest('Give me a TL;DR of Pulwama'), true);
    assert.equal(detectExplicitBrevityRequest('Answer in 2 sentences'), true);

    // 5. Option B max output token defaults
    assert.ok(responseRequirements({ complexity: 'standard' }).targetOutputTokens >= 16384);
    assert.ok(responseRequirements({ complexity: 'deep' }).targetOutputTokens >= 32768);

    // 6. Copular work follow-up pronoun resolution ("... film is X" -> "Who directed it?")
    const copularPlan = deterministicResearchPlan('Who directed it?', [
        { role: 'user', content: 'What is the most recent movie starring Thalapathy Vijay?' },
        { role: 'assistant', content: "Thalapathy Vijay's latest film is Jana Nayagan." }
    ]);
    assert.match(copularPlan.query, /Jana Nayagan/i);
    assert.doesNotMatch(copularPlan.query, /^Who directed Thalapathy Vijay/i);

    // 7. Real-event ranking demotes movie/TV/web-series adaptations & YouTube/TikTok noise
    const eventRanked = rankResearchEvidence(
        { query: '26/11 attack which happened in Mumbai, India', entities: [{ name: '26/11 Mumbai attack', type: 'event' }] },
        [
            { title: 'The Attacks of 26/11', url: 'https://en.wikipedia.org/wiki/The_Attacks_of_26/11', domain: 'en.wikipedia.org', snippet: 'The Attacks of 26/11 is a 2013 Indian Hindi-language action thriller film directed by Ram Gopal Varma.', description: '2013 Indian Hindi-language action thriller film', relevance: 0.9 },
            { title: 'State of Siege: 26/11', url: 'https://en.wikipedia.org/wiki/State_of_Siege:_26/11', domain: 'en.wikipedia.org', snippet: 'State of Siege: 26/11 is an Indian web series based on the 2008 Mumbai attacks.', description: '2020 Indian web series', relevance: 0.9 },
            { title: '2008 Mumbai attacks', url: 'https://en.wikipedia.org/wiki/2008_Mumbai_attacks', domain: 'en.wikipedia.org', snippet: 'The 2008 Mumbai attacks were a series of terrorist attacks carried out in Mumbai, India from 26 to 29 November 2008.', description: '2008 terrorist attacks in Mumbai, India', relevance: 0.9 }
        ],
        3
    );
    assert.equal(eventRanked[0].title, '2008 Mumbai attacks');
    assert.ok(eventRanked[0].retrievalScore > eventRanked[1].retrievalScore + 0.5);

    // 8. formatResearchEvidence stays within Groq free-tier TPM-safe excerpt budget
    const bigSources = Array.from({ length: 8 }, (_, idx) => ({
        title: `Source ${idx + 1} on 26/11 Mumbai attacks`,
        url: `https://example${idx}.com/26-11`,
        snippet: 'Mumbai 26/11 terrorist attack details. '.repeat(250),
        fullArticleText: 'Mumbai 26/11 terrorist attack timeline and casualties. '.repeat(300)
    }));
    const formatted = formatResearchEvidence(bigSources, '26/11 attack which happened in Mumbai, India');
    const formattedLen = JSON.stringify(formatted).length;
    assert.ok(formattedLen <= 18500, `Expected TPM-safe evidence budget, got ${formattedLen} chars`);
});

test('summarizer routing prefers Gemini 3.5 Flash and Qwen, with Gemini 2.5 last', () => {
    clearResearchModelHealth();
    const keys = { customGroqKey: 'order-groq', customGeminiKey: 'order-gemini' };
    const walk = options => {
        const excluded = new Set();
        const order = [];
        for (let i = 0; i < 16; i++) {
            const providers = researchModelProviders({ ...keys, ...options, excludeModels: excluded });
            if (!providers.length) break;
            for (const provider of providers) {
                order.push(`${provider.name}:${provider.model}`);
                excluded.add(`${provider.name}:${provider.model}`);
            }
        }
        return order;
    };
    // Even with a stored Gemini 2.5 selection, the fluent summarizer
    // leads with Qwen/Gemini 3.x and reaches 2.5 only at the end.
    const fluent = walk({ stage: 'fluent_answer', qualitySynthesis: true, promptChars: 9000, selectedModel: 'gemini-2.5-flash' });
    assert.equal(fluent[0], 'groq:qwen/qwen3.8-27b');
    assert.ok(fluent.indexOf('gemini:gemini-3.5-flash') > -1);
    assert.ok(fluent.indexOf('gemini:gemini-3.5-flash') < fluent.indexOf('gemini:gemini-2.5-flash'));
    assert.ok(fluent.indexOf('groq:qwen/qwen3.8-27b') < fluent.indexOf('gemini:gemini-2.5-flash'));
    assert.deepEqual(fluent.slice(-3), ['gemini:gemini-2.5-flash', 'gemini:gemini-2.5-flash-lite', 'gemini:gemini-2.5-pro']);
    // Extraction keeps the strong reasoning model first, same 2.5 tail.
    const extraction = walk({ stage: 'final_answer', qualitySynthesis: true, promptChars: 9000, selectedModel: 'auto' });
    assert.equal(extraction[0], 'groq:openai/gpt-oss-120b');
    assert.ok(extraction.indexOf('gemini:gemini-3.5-flash') < extraction.indexOf('gemini:gemini-2.5-flash'));
    assert.equal(extraction.at(-1), 'gemini:gemini-2.5-pro');
});
