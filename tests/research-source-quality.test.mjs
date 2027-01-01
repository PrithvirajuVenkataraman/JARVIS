import test from 'node:test';
import assert from 'node:assert/strict';
import { assessSourceRelevance, normalizeEvidence } from '../api/_lib/research-evidence.js';

const technicalQuery = 'Look up why a SearXNG public instance can return HTTP 403 for format=json. Explain the configuration required, citing the official SearXNG search API documentation.';
const unrelated = { title: 'At the Edge of Medical Understanding: Benchmark for Prediction and Insight Generation', url: 'https://arxiv.org/abs/2612.41423v1', snippet: 'Public benchmark uses API configuration and JSON format for testing.' };
const official = { title: 'Search API', url: 'https://docs.searxng.org/dev/search_api.html', snippet: 'JSON output format must be enabled in settings.yml. If disabled, an HTTP 403 response is returned.' };

test('named technical search rejects generic API keyword collisions while keeping official docs', () => {
    assert.equal(assessSourceRelevance(technicalQuery, unrelated).relevant, false);
    assert.equal(assessSourceRelevance(technicalQuery, official).relevant, true);
});

test('subject identity survives a lower-cased reformulation and rejects unrelated normalized evidence', () => {
    assert.equal(normalizeEvidence(unrelated, 'public API JSON format configuration HTTP 403', { topicQuery: technicalQuery }), null);
});

test('explicit router subjects reject generic date/mission matches without requiring a specific host', () => {
    const query = 'When did Artemis II launch and splash down?';
    const opts = { entities: [{ name: 'Artemis II', type: 'event' }] };
    assert.equal(assessSourceRelevance(query, { title: 'Mission launch date and splash down explained', url: 'https://example.test/other', snippet: 'The mission launched and had a splash down.' }, opts).relevant, false);
    assert.equal(assessSourceRelevance(query, { title: 'Artemis 2 launches and splashes down', url: 'https://example.test/mission', snippet: 'The Artemis 2 mission launch and splash down dates.' }, opts).relevant, true);
});

test('comparisons still accept documents about one named subject at a time', () => {
    const query = 'Compare ChatGPT and Claude API pricing';
    assert.equal(assessSourceRelevance(query, { title: 'Claude API pricing', url: 'https://example.test/claude', snippet: 'Claude API pricing information.' }, { entities: [{ name: 'ChatGPT', type: 'product' }, { name: 'Claude', type: 'product' }] }).relevant, true);
});

test('research pipeline excludes off-topic candidates from final and streamed source lists', async () => {
    const { runResearch } = await import('../api/_lib/research-engine.js');
    const events = [];
    const result = await runResearch(technicalQuery, {
        answer: false, timeoutMs: 1500,
        precomputedRoute: { source: 'llm_router', standaloneQuery: 'public API JSON format configuration HTTP 403', searchQueries: ['public API JSON format configuration HTTP 403'], entities: [{ name: 'SearXNG', type: 'product' }] },
        onEvent: (type, data) => events.push({ type, data })
    }, { search: async () => [unrelated, official], extract: async () => null });
    assert.ok(result.sources.some(source => source.url === official.url));
    assert.ok(!result.sources.some(source => source.url === unrelated.url));
    for (const event of events.filter(event => event.type === 'sources')) {
        assert.ok(!event.data.sources.some(source => source.url === unrelated.url));
    }
});

test('explicit official-source requests exclude third-party substitutes', async () => {
    const { selectAnswerSources } = await import('../api/_lib/live-search-answer.js');
    const sources = [{ id: 1, url: 'https://en.wikipedia.org/wiki/Artemis_II', title: 'Artemis II' },
        { id: 2, url: 'https://www.nasa.gov/mission/artemis-ii/', title: 'Artemis II mission' },
        { id: 3, url: 'https://nasa.gov.example.test/mission', title: 'NASA mission' }];
    assert.deepEqual(selectAnswerSources('When did Artemis II launch? Cite the official NASA mission page.', sources).map(s => s.id), [2]);
});

test('an explicit exact URL request never substitutes a different page or a different domain', async () => {
    const { selectAnswerSources } = await import('../api/_lib/live-search-answer.js');
    const sources = [{ id: 1, url: 'https://nodejs.org/en/blog/release/v24.24.0', title: 'Node.js 24.24.0' },
        { id: 2, url: 'https://nodejs.org/en/about/previous-releases', title: 'Node releases' },
        { id: 3, url: 'https://github.com/nodejs/nodejs.org/blob/main/release.md', title: 'Node release notes' }];
    assert.deepEqual(selectAnswerSources('Read https://nodejs.org/en/blog/release/v24.24.0 and cite only that exact page.', sources).map(s => s.id), [1]);
});

test('exact URL is read before any general search and retained as the only source', async () => {
    const { runResearch } = await import('../api/_lib/research-engine.js');
    const url = 'https://nodejs.org/en/blog/release/v24.24.0';
    const calls = [];
    const result = await runResearch('Read the official release note ' + url + ' and cite only that exact page.', {
        answer: false, timeoutMs: 1800,
        precomputedRoute: { source: 'llm_router', standaloneQuery: 'Read the official release note and give the version and date', searchQueries: ['Node.js version release date'] }
    }, {
        extract: async requested => { calls.push('read:' + requested); return { url: requested, title: 'Node.js 24.24.0 (LTS)', bodyText: 'The Node.js 24.24.0 LTS security release was published on December 9, 2026. The release notes describe corrections for the supported version.', pubDate: '2026-12-09' }; },
        search: async () => { calls.push('search'); return []; }
    });
    assert.deepEqual(calls, ['read:' + url]);
    assert.deepEqual(result.sources.map(source => source.url), [url]);
});

test('latest stable version lookup retains a matching release record even if it has no publication metadata', async () => {
    const { selectAnswerSources } = await import('../api/_lib/live-search-answer.js');
    const source = { url: 'https://nodejs.org/en/blog/release/v24.24.0', title: 'Node.js 24.24.0 (LTS)', snippet: 'Version 24.24.0 is a security release.' };
    assert.equal(selectAnswerSources('What is the latest stable Node.js 24 release?', [source], { now: Date.parse('2026-12-27') }).length, 1);
    assert.equal(selectAnswerSources('Latest Node.js news and updates', [source], { now: Date.parse('2026-12-27') }).length, 0);
});

test('modified timestamp is distinct from publication and cannot qualify as recent news', async () => {
    const { parseDocumentDateWithOrigin, publishedDocumentTime, sourceDateLabel } = await import('../api/_lib/hybrid-reranker.js');
    const source = { title: 'Research article', url: 'https://example.test/story', modifiedDate: '2026-12-26' };
    assert.equal(parseDocumentDateWithOrigin(source).origin, 'modified');
    assert.equal(publishedDocumentTime(source), null);
    assert.match(sourceDateLabel(source, Date.parse('2026-12-27')), /updated/i);
});

test('conflicting generic result dates do not promote an older dated URL into recent news', async () => {
    const { publishedDocumentTime, parseDocumentDateWithOrigin } = await import('../api/_lib/hybrid-reranker.js');
    const source = { url: 'https://example.test/2026/02/03/mission', title: 'Mission launch', date: '2026-12-26' };
    assert.equal(publishedDocumentTime(source, Date.parse('2026-12-27')), null);
    assert.equal(parseDocumentDateWithOrigin(source).origin, 'inferred');
    assert.equal(publishedDocumentTime({ ...source, publishedDate: '2026-12-26' }), Date.parse('2026-12-26'));
});

test('extracted publication metadata supersedes inferred event date, and modification does not become publication', async () => {
    const { articleDateFields } = await import('../api/_lib/research-engine.js');
    const { publishedDocumentTime, parseDocumentDateWithOrigin } = await import('../api/_lib/hybrid-reranker.js');
    const discovery = { date: '2026-01-01', dateOrigin: 'event', dateMs: Date.parse('2026-01-01') };
    const merged = { ...discovery, ...articleDateFields({ pubDate: '2026-12-09' }, discovery) };
    assert.equal(publishedDocumentTime(merged), Date.parse('2026-12-09'));
    assert.equal(parseDocumentDateWithOrigin(articleDateFields({ modifiedDate: '2026-12-09' }, discovery)).origin, 'modified');
    assert.equal(publishedDocumentTime(articleDateFields({ pubDate: '2026-12-09', dateOrigin: 'inferred' })), null);
});

test('HTML extraction does not label JSON-LD dateModified as publication', async () => {
    const { extractArticleFromHtml } = await import('../api/_lib/article-extractor.js');
    const html = '<html><head><title>Orbital telescope calibration</title><script type="application/ld+json">' +
        JSON.stringify({ '@type': 'NewsArticle', headline: 'Orbital telescope calibration', dateModified: '2026-12-26' }) +
        '</script></head><body><article><p>Orbital telescope calibration requires reference stars and careful evaluation of detector readings. The calibration procedure evaluates optical accuracy and observatory instrument performance.</p><p>Engineers use orbital telescope calibration measurements to compare detector performance with known reference sources. Each reading is checked against a repeatable reference standard.</p></article></body></html>';
    const article = extractArticleFromHtml(html, 'https://example.test/telescope', 'orbital telescope calibration');
    assert.ok(article);
    assert.equal(article.pubDate, '');
    assert.equal(article.modifiedDate, '2026-12-26');
});

test('a release version and a release date are independent required facts', async () => {
    const { buildResearchRequirements, validateResearchAnswer } = await import('../api/_lib/research-evidence.js');
    const question = 'Search for the latest stable Node.js 24 release. Give the exact version and release date.';
    const requirements = buildResearchRequirements(question, [], { answerScope: 'narrow_fact' });
    assert.ok(requirements.some(r => r.type === 'version'));
    assert.ok(requirements.some(r => r.type === 'date'));
    const quote = 'Node.js version 24.24.0 was published on December 9, 2026 as a stable security release.';
    const source = { id: 1, url: 'https://nodejs.org/en/blog/release/v24.24.0', title: 'Node.js 24.24.0 release notes', fullArticleText: quote, pageFetched: true };
    const date = requirements.find(r => r.type === 'date');
    const version = requirements.find(r => r.type === 'version');
    const partial = validateResearchAnswer({ facts: [{ requirementId: date.id, sourceId: 1, value: 'December 9, 2026', quote }] }, requirements, [source]);
    assert.notEqual(partial.answerStatus, 'complete');
    assert.ok(partial.missingRequirementIds.includes(version.id));
    const complete = validateResearchAnswer({ facts: [
        { requirementId: date.id, sourceId: 1, value: 'December 9, 2026', quote },
        { requirementId: version.id, sourceId: 1, value: '24.24.0', quote }
    ] }, requirements, [source]);
    assert.equal(complete.answerStatus, 'complete');
});

test('multiple event dates must be individually bound to the requested event', async () => {
    const { buildResearchRequirements, validateResearchAnswer } = await import('../api/_lib/research-evidence.js');
    const question = 'When did Artemis II launch and splash down?';
    const requirements = buildResearchRequirements(question, [], { answerScope: 'narrow_fact', narrowDate: true });
    const dates = requirements.filter(r => r.type === 'date');
    assert.equal(dates.length, 2);
    const quote = 'Artemis II launched on April 1, 2026. Artemis II splashdown occurred on April 10, 2026.';
    const source = { id: 1, url: 'https://www.nasa.gov/mission/artemis-ii/', title: 'Artemis II mission', fullArticleText: quote, pageFetched: true };
    const wrong = validateResearchAnswer({ facts: [
        { requirementId: dates[0].id, sourceId: 1, value: 'April 10, 2026', quote },
        { requirementId: dates[1].id, sourceId: 1, value: 'April 1, 2026', quote }
    ] }, requirements, [source]);
    assert.notEqual(wrong.answerStatus, 'complete');
    const right = validateResearchAnswer({ facts: [
        { requirementId: dates[0].id, sourceId: 1, value: 'April 1, 2026', quote },
        { requirementId: dates[1].id, sourceId: 1, value: 'April 10, 2026', quote }
    ] }, requirements, [source]);
    assert.equal(right.answerStatus, 'complete');
});

test('fallback formatting does not repeat the first fact or hide additional facts', async () => {
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const result = formatVerifiedFactsMarkdown({ facts: [
        { sourceId: 1, value: '24.24.0', label: 'Version' },
        { sourceId: 1, value: 'December 9, 2026', label: 'Release date' }
    ] }, 'latest stable release');
    assert.equal(result.match(/24\.24\.0/g)?.length, 1);
    assert.equal(result.match(/December 9, 2026/g)?.length, 1);
    assert.match(result, /Release date/);
});


test('explicit URL scope does not remove independent sources when comparison is requested', async () => {
    const { requestedResearchSource } = await import('../api/_lib/research-source-target.js');
    assert.equal(requestedResearchSource('Read https://nodejs.org/en/blog/release/v24.24.0 and compare with other sources.'), null);
});


test('fallback starts with the answer, groups citations, and does not repeat or drop facts', async () => {
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const facts = Array.from({ length: 12 }, (_, i) => ({ sourceId: (i % 6) + 1, value: `Telescope measurement detail ${i+1}.` }));
    const rendered = formatVerifiedFactsMarkdown({ facts, gaps: [] }, 'Explain the telescope measurements');
    assert.ok(rendered.startsWith(facts[0].value));
    assert.equal((rendered.match(/^- /gm) || []).length, 0, 'flowing prose by default, bullets only when requested');
    for (const fact of facts) assert.equal(rendered.split(`${fact.value} [${fact.sourceId}]`).length - 1, 1);
    const sparse = formatVerifiedFactsMarkdown({ facts: facts.slice(0, 2).map(f => ({ ...f, sourceId: 1 })) }, 'Explain the measurements');
    assert.ok(sparse.startsWith(facts[0].value));
    assert.match(sparse, /Coverage was limited/);
    assert.equal((sparse.match(/^- /gm) || []).length, 0);
    assert.match(formatVerifiedFactsMarkdown({ facts }, 'List in bullet points'), /^- /);
});


test('the live Artemis-style prompt with a trailing source instruction retains both exact date requirements', async () => {
    const { buildResearchRequirements } = await import('../api/_lib/research-evidence.js');
    const originalQuery = 'When did the Horizon II mission launch and splash down? Search the web and cite the official NSPA mission page for both dates.';
    const reqs = buildResearchRequirements('Horizon II mission launch and landing dates', [], { originalQuery, narrowDate: true });
    assert.deepEqual(reqs.map(req => req.eventAction), ['launch', 'splashdown']);
});

test('official named page discovery gets a reserved query, preserving the named publisher and page type', async () => {
    const { requestedResearchSource, requestedSourceDiscoveryQuery } = await import('../api/_lib/research-source-target.js');
    const originalQuery = 'When did the Horizon II mission launch and splash down? Search the web and cite the official NSPA mission page for both dates.';
    const entities = [{ name: 'Horizon II', type: 'event' }, { name: 'NSPA', type: 'organization' }];
    const target = requestedResearchSource(originalQuery, entities);
    assert.equal(target.pageHint, 'mission page');
    assert.equal(requestedSourceDiscoveryQuery(target, originalQuery, entities), 'NSPA Horizon II mission page');
    const { runResearch } = await import('../api/_lib/research-engine.js');
    const calls = [];
    const result = await runResearch(originalQuery, { answer: false, timeoutMs: 1500, precomputedRoute: { source: 'llm_router', standaloneQuery: 'Horizon II mission launch and landing dates', searchQueries: ['Horizon II dates'], entities } }, { search: async q => { calls.push(q); return [{ url: 'https://nspa.example/mission/horizon-ii', title: 'Horizon II mission', snippet: 'Horizon II launch and splashdown dates from NSPA.' }]; }, extract: async () => null });
    assert.match(calls[0], /NSPA Horizon II mission page/i);
    assert.ok(result.sources.some(source => source.url === 'https://nspa.example/mission/horizon-ii'));
});


test('lead-only source keeps its date origin after removing the duplicate lead fact', async () => {
    const { formatVerifiedFactsMarkdown } = await import('../api/_lib/research-engine.js');
    const source = { id: 1, title: 'Toolkit update', url: 'https://example.test/toolkit', date: '2026-12-10', dateOrigin: 'inferred' };
    const text = formatVerifiedFactsMarkdown({ facts: [{ sourceId: 1, value: 'Toolkit update details.' }] }, 'Toolkit update', [source]);
    assert.match(text, /date inferred/);
    assert.equal(text.split('Toolkit update details.').length - 1, 1);
});


test('requested mission page exact date labels can answer without a model, not snippets or old plans', async () => {
    const { buildResearchRequirements, extractExplicitEventDates } = await import('../api/_lib/research-evidence.js');
    const question = 'When did Horizon II launch and splash down?';
    const reqs = buildResearchRequirements(question, [], { narrowDate: true });
    const source = { id: 1, title: 'Horizon II mission', url: 'https://nspa.example/mission/horizon-ii', pageFetched: true, fullArticleText: 'Horizon II mission. Occurred 9 months ago. Launched\nApril 1, 2026\nSplashdown\nApril 10, 2026. The crew returned safely to Earth.' };
    const now = Date.parse('2026-12-27');
    const extracted = extractExplicitEventDates(reqs, [source], now);
    assert.ok(extracted?.verified);
    assert.deepEqual(extracted.facts.map(f => [f.label, f.value]), [['Launch date', 'April 1, 2026'], ['Splashdown date', 'April 10, 2026']]);
    assert.equal(extractExplicitEventDates(reqs, [{ ...source, pageFetched: false }], now), null);
    assert.equal(extractExplicitEventDates(reqs, [{ ...source, fullArticleText: 'Horizon II was scheduled to launch April 1, 2026. Splashdown was expected on April 10, 2026.' }], now), null);
    assert.equal(extractExplicitEventDates(reqs, [source, { ...source, id: 2, fullArticleText: 'Horizon II launched April 2, 2026. Splashdown April 10, 2026.' }], now), null);
});

test('production research can return the requested mission page dates with no generation call', async () => {
    const { runResearch } = await import('../api/_lib/research-engine.js');
    const q = 'When did Horizon II launch and splash down? Search the web and cite the official NSPA mission page for both dates.';
    const url = 'https://nspa.example/mission/horizon-ii';
    const body = 'Horizon II mission. Occurred 9 months ago. Launched April 1, 2026 Splashdown April 10, 2026. The crew returned safely to Earth. The mission tested the spacecraft in orbit and obtained scientific observations.';
    const result = await runResearch(q, { productionMode: true, timeoutMs: 2000, precomputedRoute: { source: 'llm_router', standaloneQuery: 'Horizon II launch and splashdown dates', searchQueries: ['Horizon II dates'], answerScope: 'narrow_fact', entities: [{ name: 'Horizon II', type: 'event' }] } }, {
        search: async () => [{ title: 'Horizon II mission', url, snippet: 'Horizon II launch and splashdown dates from NSPA.' }],
        extract: async () => ({ url, bodyText: body }),
        generate: async () => assert.fail('Do not spend model tokens for an exact fetched date pair'),
        synthesizeText: async () => assert.fail('Do not spend tokens rephrasing the exact dates')
    });
    assert.equal(result.answerStatus, 'complete');
    assert.match(result.content, /Launch date/);
    assert.match(result.content, /Splashdown date/);
    assert.equal(result.research.modelCalls, 0);
});

test('article extractor strips author-bio/noise-classed blocks and high link-density catalog rows structurally', async () => {
    const { extractArticleFromHtml } = await import('../api/_lib/article-extractor.js');
    const html = `<html><head><title>Orbital mission update</title></head><body><article>
        <p>The orbital mission completed environmental testing in December 2026 ahead of launch integration.</p>
        <p class="author-bio">Jane Doe covers aerospace and defense with a decade in newsrooms.</p>
        <p>Pick a date to see whether the launch viewing gallery is open and at what time.</p>
        <p><a href="/a">Spacecraft News</a> <a href="/b">Launch Archive</a> <a href="/c">Mission Catalog</a></p>
        <p>Engineers confirmed thermal shielding and avionics passed orbital mission verification checks.</p>
    </article></body></html>`;
    const extracted = extractArticleFromHtml(html, 'https://example.test/mission', 'orbital mission update');
    assert.ok(extracted?.bodyText);
    assert.match(extracted.bodyText, /completed environmental testing/);
    assert.match(extracted.bodyText, /thermal shielding/);
    assert.doesNotMatch(extracted.bodyText, /Jane Doe|Pick a date to see|Launch Archive/);
});

test('resolved shorthand people reject namesake company/profile sources and identity requirements', async () => {
    const { buildResearchRequirements } = await import('../api/_lib/research-evidence.js');
    const { selectAnswerSources } = await import('../api/_lib/live-search-answer.js');
    // Router-resolved expansion of a shorthand pairing query: the full
    // names never appear in the prompt, yet they anchor relevance.
    const entities = [
        { name: 'Venkat Prabhu', type: 'person', roleOrContext: 'VP, director' },
        { name: 'A. R. Rahman', type: 'person', roleOrContext: 'ARR, composer' }
    ];
    const requirements = buildResearchRequirements('Director VP - ARR combo news', {}, {
        entities, answerScope: 'narrow_fact', llmRouted: true
    });
    assert.equal(requirements.length, 1);
    assert.equal(requirements[0].type, 'explanation', 'role words beside resolved people are not an identity lookup');
    assert.match(requirements[0].description, /Venkat Prabhu and A\. R\. Rahman together/);

    const namesake = {
        id: 1, title: 'Combo | LinkedIn', url: 'https://www.linkedin.com/company/combo',
        snippet: 'Combo is an HR platform. Director and VP roles in human resources.',
        publishedDate: new Date().toISOString()
    };
    const pairNews = {
        id: 2, title: 'Venkat Prabhu and Rahman team up for a new film',
        url: 'https://news.example.com/pair-film',
        snippet: 'Director Venkat Prabhu will collaborate with composer A. R. Rahman on his next film, the makers announced.',
        publishedDate: new Date().toISOString()
    };
    assert.equal(assessSourceRelevance('Director VP - ARR combo news', namesake, { entities }).relevant, false);
    assert.equal(assessSourceRelevance('Venkat Prabhu and A. R. Rahman combo news', pairNews, { entities }).relevant, true);
    assert.deepEqual(
        selectAnswerSources('Venkat Prabhu and A. R. Rahman combo news', [namesake, pairNews], { entities }).map(s => s.id),
        [2],
        'LinkedIn company page sharing only abbreviation/role words is not news evidence'
    );
});
