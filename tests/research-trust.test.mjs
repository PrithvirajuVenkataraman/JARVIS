import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyFluentProseAgainstFacts, composeFluentGroundedResponse, formatVerifiedFactsMarkdown } from '../api/_lib/research-engine.js';
import { validateClaimBindings } from '../api/_lib/claim-validator.js';
import { parseDocumentDateWithOrigin, publishedDocumentTime, sourceDateLabel, hybridRerank } from '../api/_lib/hybrid-reranker.js';
import { selectAnswerSources, liveSearchPresentationData, searchPublicationTime } from '../api/_lib/live-search-answer.js';
import { answerEvidencePolicy, enforceHybridCitationPolicy, isHybridLiveAndReasoningQuery } from '../api/_lib/factual-answer.js';
import { findSourceById, renderMarkdown } from '../app/markdown-renderer.js';
import { RESEARCH_LIMITS } from '../app/search/research-contract.mjs';

const NOW = Date.parse('2026-12-24T00:00:00Z');

// ---------- Item 3: claim validator (P1-04) ----------
const facts = [
    { sourceId: 1, value: 'Orion Framework released version 4.2 on May 12, 2026.', quote: 'Orion Framework released version 4.2 on May 12, 2026.' },
    { sourceId: 2, value: 'Orion Framework reduces memory overhead by 18%.', quote: 'Orion Framework reduces memory overhead by 18%.' }
];

test('claim validator: good grounded answer passes', () => {
    assert.equal(verifyFluentProseAgainstFacts(
        'Orion Framework launched **v4.2** on May 12, 2026 [1], cutting memory overhead by 18% [2].',
        facts, 'Orion Framework 4.2'), true);
});

test('claim validator: invented name fails, summarizer retries, legacy extractive stays null', async () => {
    assert.equal(verifyFluentProseAgainstFacts(
        'Orion Framework launched version 4.2 [1], and Zara Quinn praised the release [1].',
        facts, 'Orion Framework 4.2'), false);
    let attempts = 0;
    const out = await composeFluentGroundedResponse('Orion Framework 4.2', { facts, gaps: [] }, [], {
        synthesizeText: async () => ++attempts === 1
            ? 'Orion Framework launched version 4.2 [1], and Zara Quinn praised the release [1].'
            : 'Orion Framework released version 4.2 on May 12, 2026 [1]. It reduces memory overhead by 18% [2].'
    });
    assert.equal(attempts, 2);
    assert.ok(!out.includes('Zara Quinn'), 'invented name must not reach the answer');
    assert.ok(out.includes('[1]'));
});

test('claim validator: citation to a source that does not support the sentence fails', () => {
    // 18% is supported by source 2, not by the cited source 1.
    assert.equal(verifyFluentProseAgainstFacts(
        'Orion Framework reduces memory overhead by 18% [1].', facts, 'Orion Framework'), false);
    const binding = validateClaimBindings('Orion Framework reduces memory overhead by 18% [1].', facts, 'Orion Framework');
    assert.equal(binding.ok, false);
    assert.equal(binding.reasons[0].type, 'unsupported_by_cited_source');
});

test('claim validator: alias and common words pass, generic prose passes', () => {
    const aliasFacts = [{ sourceId: 1, value: 'The United States team released the toolkit in 2026.', quote: 'The United States team released the toolkit in 2026.' }];
    assert.equal(validateClaimBindings('The USA team released the toolkit in 2026 [1].', aliasFacts, 'toolkit release').ok, true);
    assert.equal(validateClaimBindings(
        'Coverage was limited to the qualifying results. Version notes and a summary follow below.',
        facts, 'Orion Framework').ok, true);
    assert.equal(validateClaimBindings(
        'The organisation published its programme in 2026 [1].',
        [{ sourceId: 1, value: 'The organization published its program in 2026.', quote: 'The organization published its program in 2026.' }],
        'program').ok, true);
});

// ---------- Item 5: citation restore (P1-06) ----------
test('citation restore: >8 sources, [9]+ resolves to its own source after save/restore round-trip', () => {
    const sources = Array.from({ length: 12 }, (_, i) => ({
        id: i + 1, title: `Article ${i + 1}`, url: `https://example.com/a${i + 1}`, domain: 'example.com'
    }));
    assert.ok(RESEARCH_LIMITS.MAX_ANSWER_SOURCES >= 12);
    // Simulate the client persist/restore path (compact + normalize keep
    // the full list up to MAX_ANSWER_SOURCES, ids intact).
    const persisted = JSON.parse(JSON.stringify(sources.slice(0, RESEARCH_LIMITS.MAX_ANSWER_SOURCES)
        .map(s => ({ id: s.id, title: s.title, url: s.url, domain: s.domain }))));
    assert.equal(persisted.length, 12);
    assert.equal(findSourceById(persisted, 9).url, 'https://example.com/a9');
    assert.equal(findSourceById(persisted, 12).url, 'https://example.com/a12');
    const html = renderMarkdown('Key finding [9] and another [12].', { sources: persisted });
    assert.ok(html.includes('href="https://example.com/a9"'));
    assert.ok(html.includes('href="https://example.com/a12"'));
});

test('citation restore: unknown id is plain/unlinked, never index-fallback to a different article', () => {
    const sources = [
        { id: 5, title: 'Fifth', url: 'https://example.com/five', domain: 'example.com' },
        { id: 9, title: 'Ninth', url: 'https://example.com/nine', domain: 'example.com' }
    ];
    // [1] and [2] would index-fallback to five/nine under the old code.
    assert.equal(findSourceById(sources, 1), null);
    assert.equal(findSourceById(sources, 2), null);
    assert.equal(findSourceById(sources, 9).url, 'https://example.com/nine');
    const html = renderMarkdown('Claim [1] and claim [9].', { sources });
    assert.ok(!html.includes('href="https://example.com/five"'), 'unknown [1] must not link to the first article');
    assert.ok(html.includes('citation-unknown'));
    assert.ok(html.includes('href="https://example.com/nine"'));
});

// ---------- Item 6: date origin (P1-05) ----------
test('date origin: inferred/event dates never qualify as latest; published recent does', () => {
    const staleInferred = {
        id: 1, title: 'Telescope archive', url: 'https://old.example/telescope',
        snippet: 'Telescope concert scheduled December 23, 2026. Telescope updates archive.'
    };
    const staleLaundered = {
        id: 2, title: 'Telescope page', url: 'https://old.example/page',
        date: 'Dec 23, 2026', dateOrigin: 'inferred', snippet: 'Telescope updates.'
    };
    const freshPublished = {
        id: 3, title: 'Telescope update', url: 'https://new.example/telescope',
        publishedDate: '2026-12-20', snippet: 'Telescope updates released.'
    };
    assert.equal(parseDocumentDateWithOrigin(staleInferred, NOW).origin, 'event');
    assert.equal(publishedDocumentTime(staleInferred, NOW), null);
    assert.equal(searchPublicationTime(staleLaundered), null);
    assert.ok(searchPublicationTime(freshPublished));
    const selected = selectAnswerSources('Latest telescope updates',
        [staleInferred, staleLaundered, freshPublished], { now: NOW });
    assert.deepEqual(selected.map(s => s.id), [3]);
});

test('date origin: honest labels in API presentation and extractive fallback', () => {
    assert.match(sourceDateLabel({ snippet: 'Concert scheduled December 23, 2026' }, NOW), /^Event date:/);
    assert.match(sourceDateLabel({ date: '2026-12-23', dateOrigin: 'inferred' }, NOW), /\(date inferred\)$/);
    assert.doesNotMatch(sourceDateLabel({ publishedDate: '2026-12-20' }, NOW), /inferred|Event/);

    const source = {
        id: 1, title: 'Archive', url: 'https://old.example/a',
        date: '2026-12-23', dateOrigin: 'inferred', snippet: 'Toolkit update details.'
    };
    const data = liveSearchPresentationData('Explain the toolkit',
        [{ sourceId: 1, value: 'Toolkit update details.', quote: 'Toolkit update details.' }],
        [source], { now: NOW });
    assert.equal(data.results[0].publishedDate, null, 'inferred date must not be presented as publishedDate');
    assert.equal(data.results[0].dateOrigin, 'inferred');
    assert.match(data.results[0].dateLabel, /date inferred/);

    const markdown = formatVerifiedFactsMarkdown(
        { facts: [{ sourceId: 1, value: 'Toolkit update details.' }], gaps: [] }, 'toolkit', [source]);
    assert.match(markdown, /date inferred/);
});

test('date origin: freshness ranking ignores inferred/event dates', async () => {
    const ranked = await hybridRerank('latest telescope updates', [
        { title: 'Telescope updates archive', url: 'https://old.example/t', domain: 'old.example', snippet: 'Telescope concert scheduled December 23, 2026. Telescope updates.' },
        { title: 'Telescope updates today', url: 'https://new.example/t', domain: 'new.example', publishedDate: '2026-12-20', snippet: 'Telescope updates released.' }
    ], { now: NOW, skipEmbedding: true });
    assert.equal(ranked[0].url, 'https://new.example/t');
    const stale = ranked.find(r => r.url === 'https://old.example/t');
    assert.equal(stale.dateOrigin, 'event');
    assert.equal(stale.publishedMs, 0);
    assert.match(stale.dateLabel, /^Event date:/);
});

// ---------- Item 7: hybrid policy (P1-03) ----------
const hybridSources = [
    { id: 1, title: 'Acme update', url: 'https://a.example/1', date: '2026-12-20', dateOrigin: 'published', description: 'Acme Corp raised 50 million in December 2026.' },
    { id: 2, title: 'Old Acme', url: 'https://a.example/2', date: '2024-01-01', dateOrigin: 'published', description: 'Acme Corp raised 10 million in 2024.' }
];

test('hybrid: fresh cited table passes unchanged', () => {
    const table = '| Company | Amount |\n|---|---|\n| Acme Corp | 50 million [1] |';
    const out = enforceHybridCitationPolicy(table, {
        message: 'latest Acme Corp funding in a table', sources: hybridSources, now: NOW
    });
    assert.equal(out.ok, true);
    assert.equal(out.text, table);
});

test('hybrid: latest table stale/uncited rows are filtered, not presented as latest', () => {
    const table = '| Company | Amount |\n|---|---|\n| Acme Corp | 50 million [1] |\n| Acme Corp | 10 million [2] |\n| Beta LLC | 99 million |';
    const out = enforceHybridCitationPolicy(table, {
        message: 'latest Acme Corp funding in a table', sources: hybridSources, now: NOW
    });
    assert.equal(out.ok, false);
    assert.equal(out.removed, 2);
    assert.ok(out.text.includes('50 million [1]'));
    assert.ok(!out.text.includes('10 million'));
    assert.ok(!out.text.includes('Beta LLC'));
    assert.match(out.text, /omitted/);
});

test('hybrid: explicit year scopes latest to that year, not 60 days', () => {
    const sources = [
        { id: 1, title: 'Acme September', url: 'https://a.example/sep', date: '2026-09-02', dateOrigin: 'published', description: 'Acme Corp raised 50 million in September 2026.' }
    ];
    const table = '| Company | Amount |\n|---|---|\n| Acme Corp | 50 million [1] |';
    const out = enforceHybridCitationPolicy(table, {
        message: 'latest Acme Corp funding in 2026, in a table', sources, now: NOW
    });
    assert.equal(out.ok, true);
    assert.equal(out.text, table);
});

test('hybrid: all rows dropped never ships a header-only table', () => {
    const table = '| Company | Amount |\n|---|---|\n| Beta LLC | 99 million |\n\n*The table includes only supported rows.*';
    const out = enforceHybridCitationPolicy(table, {
        message: 'latest funding in a table', sources: hybridSources, now: NOW
    });
    assert.equal(out.ok, false);
    assert.doesNotMatch(out.text, /\| Company \|/);
    assert.match(out.text, /couldn't verify|qualifying sources themselves report/);
});

test('hybrid: uncited stale prose claim is dropped by decider, no blanket label', () => {
    const out = enforceHybridCitationPolicy('Acme Corp raised 10 million [2].', {
        message: 'latest Acme Corp funding', sources: hybridSources, now: NOW
    });
    assert.equal(out.ok, false);
    assert.doesNotMatch(out.text, /Not fully verified/);
    assert.match(out.text, /couldn't verify|qualifying sources themselves report/);
});

test('hybrid: source-only phrasing is strict, never hybrid', () => {
    for (const message of [
        'latest Acme funding in a table, source-only please',
        'answer with verified sources only: latest Acme funding in a table',
        'do not answer without sources — latest Acme funding in a table'
    ]) {
        const policy = answerEvidencePolicy({
            message, webMode: 'auto',
            precomputedRoute: { source: 'llm_router', strategy: 'hybrid_live_llm', sourceOnly: true,
                evidence: { required: true, mode: 'retrieved_passages', claim: message, facets: ['funding'], sourcePolicy: 'source_only' } }
        });
        assert.equal(policy.mode, 'retrieved_passages', message);
        assert.equal(policy.required, true, message);
        assert.equal(policy.strict, true, message);
        assert.equal(isHybridLiveAndReasoningQuery(message, { webMode: 'auto' }), false, message);
    }
    assert.equal(answerEvidencePolicy({ message: 'source-only: latest Acme funding', webMode: 'off' }).mode,
        'evidence_unavailable');
    // Router-vs-keyword conflict: source-only wording, router hybrid
    // without sourceOnly. Router wins.
    assert.equal(answerEvidencePolicy({ message: 'source-only: latest Acme funding in a table', webMode: 'auto',
        precomputedRoute: { source: 'llm_router', strategy: 'hybrid_live_llm', sourceOnly: false,
            evidence: { required: false, mode: 'hybrid_grounded', claim: '', facets: [], sourcePolicy: 'general' } } }).hybrid, true);
    // Ordinary hybrid requests still route hybrid.
    assert.equal(answerEvidencePolicy({ message: 'make a table of the latest Acme funding', webMode: 'auto' }).hybrid, true);
});

test('trust: general sourced prose with invented name is dropped, supported passes', () => {
  const sources=[{id:1,title:'Acme report',snippet:'Acme Corp raised 10 million in 2026.'}];
  assert.equal(enforceHybridCitationPolicy('Acme Corp raised 10 million [1].',{message:'Acme funding',sources}).ok,true);
  const bad=enforceHybridCitationPolicy('Zylith Labs raised 99 million [1].',{message:'Acme funding',sources});
  assert.equal(bad.ok,false); assert.doesNotMatch(bad.text,/Not fully verified/); assert.doesNotMatch(bad.text,/Zylith Labs raised/);
});

test('hybrid: model-release fallback preserves semantic columns and cites only supported fields', () => {
    const sources = [
        { id: 3, title: 'Model releases tracker', url: 'https://a.example/3', date: '2026-12-22', dateLabel: 'Dec 22, 2026', dateOrigin: 'published',
          description: '| Company | Model | |---|---| | Acme | Zylith | Acme released Zylith in December 2026 for coding tasks. Extra trailing detail here.' }
    ];
    const out = enforceHybridCitationPolicy('| Company | Model |\n|---|---|\n| Beta LLC | Invented 99 |', {
        message: 'latest AI models in 2026, give a table with sources', sources, now: NOW
    });
    assert.match(out.text, /\| Company \| Model \| Focus \| Release \|/);
    assert.match(out.text, /\| Acme \| Zylith \| coding tasks \| December 2026 \[3\] \|/);
    assert.doesNotMatch(out.text, /Dec 22, 2026/);
    assert.doesNotMatch(out.text, /\| Company \| Model \| \|---/);
    assert.doesNotMatch(out.text, /Invented 99/);
});
