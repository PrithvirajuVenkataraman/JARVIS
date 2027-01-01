import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import chat from '../api/chat-groq.js';
import { createSseDecoder } from '../app/sse-decoder.js';
import { classifyWorkAttribution, lyricistEvidence, parseWorkAttributionDraft, renderWorkAttribution } from '../api/_lib/work-attribution.js';
import { resetTokenBudgetState } from '../api/_lib/token-budget.js';
import { resetIntegrationHealth } from '../api/_lib/integration-adapters.js';
import { runResearch } from '../api/_lib/research-engine.js';
import { clearLlmRouterState } from '../api/_lib/llm-router.js';

const cases = [
    { question: 'Which play is this quote from, and who wrote it? “To be, or not to be, that is the question”',
        draft: { match: 'fragment_match', title: 'Hamlet', clue: 'To be, or not to be, that is the question', creditRole: 'author', creditName: 'Incorrect Author' },
        expectText: /possible match.*Hamlet/i, rejected: 'Incorrect Author' },
    { question: 'Which song starts with “the night is long”? Who wrote it?',
        draft: { match: 'known_title', title: 'The Night Is Long', clue: 'the night is long', creditRole: 'lyricist', creditName: 'Incorrect Lyricist' },
        expectText: /can’t identify/, rejected: 'Incorrect Lyricist' },
    { question: 'இந்த வரிகள் எந்த நூலில்? “அகர முதல எழுத்தெல்லாம் ஆதி பகவன் முதற்றே உலகு” எழுதியவர் யார்?',
        draft: { match: 'fragment_match', title: 'திருக்குறள்', clue: 'அகர முதல எழுத்தெல்லாம் ஆதி பகவன்', creditRole: 'poet', creditName: 'Incorrect Poet' },
        expectText: /திருக்குறள்.*உறுதியாகச் சொல்ல முடியவில்லை/u, rejected: 'Incorrect Poet' },
    { question: 'Indha paattu enna? “twinkal twinkal littel star how i wonder” yaar ezhuthinathu?',
        draft: { match: 'fragment_match', title: 'Twinkle, Twinkle, Little Star', clue: 'twinkal littel star how i wonder', creditRole: 'author', creditName: 'Incorrect Songwriter' },
        expectText: /Twinkle, Twinkle, Little Star.*urudhiya solla mudiyala/i, rejected: 'Incorrect Songwriter' },
    { question: 'Who is the author of the poem titled “Ozymandias”?',
        draft: { match: 'known_title', title: 'Ozymandias', clue: '', creditName: 'Percy Bysshe Shelley', creditRole: 'poet' },
        expectText: /best recollection.*Percy Bysshe Shelley/, rejected: '' },
    { question: 'Who composed the song titled “Example Song”?',
        draft: { match: 'known_title', title: 'Example Song', clue: '', creditName: 'Misidentified Singer', creditRole: 'singer' },
        expectText: /not sure of the attribution/, rejected: 'Misidentified Singer' },
    { question: 'That poem from earlier, who wrote it?',
        context: [{ role: 'user', text: 'This poem started with “an old river carried soft silver shadows”' }, { role: 'assistant', text: 'It was definitely Incorrect Author.' }],
        draft: { match: 'fragment_match', title: 'River Shadows', clue: 'old river carried soft silver shadows', creditRole: 'author', creditName: 'Incorrect Author' },
        expectText: /possible match.*River Shadows/, rejected: 'Incorrect Author' },
    { question: 'Which poem is this? “the gray city rose beneath twilight”',
        draft: { match: 'fragment_match', title: 'Invented Work', clue: 'the waves fell above daylight' },
        expectText: /can’t identify/, rejected: 'Invented Work' },
    { question: 'Who wrote the poem “The Raven’s Shadow”?',
        draft: { match: 'known_title', title: 'The Raven', creditName: 'Edgar Allan Poe', creditRole: 'poet' },
        expectText: /can’t identify/, rejected: 'Edgar Allan Poe' },
    { question: 'Which book is this quote from? “ambiguous fragments give incomplete clues”',
        draft: '{ "match":"known_title", "title":"Invented Title"',
        expectText: /can’t identify/, rejected: 'Invented Title' },
    { question: 'Which literary work begins “time and distant shadows move slowly”?',
        draft: { match: 'fragment_match', title: 'Unfinished Candidate', clue: 'distant shadows move slowly' },
        truncated: true, expectText: /can’t identify/, rejected: 'Unfinished Candidate' }
];


function isRouterCall(body) {
    return JSON.stringify(body || {}).includes('centralized semantic router');
}
function routerWorkResponse(host, overrides = {}) {
    const decision = {
        intent: 'work attribution', strategy: 'direct_chat', answerScope: 'narrow_fact',
        requiredTools: [], retrievalRequired: false, escalationAllowed: true,
        workAttribution: true, slots: { work: { kind: 'poem', facet: 'author' } },
        evidence: { required: false, mode: 'model_knowledge', claim: '', facets: [], sourcePolicy: 'none' },
        standaloneQuery: 'work attribution fixture', searchQueries: [], ...overrides
    };
    return host === 'generativelanguage.googleapis.com'
        ? Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(decision) }] }, finishReason: 'STOP' }] })
        : Response.json({ choices: [{ message: { content: JSON.stringify(decision) }, finish_reason: 'stop' }] });
}

let requestNumber = 0;
function mockRequest(body) {
    const remoteAddress = `127.0.0.${++requestNumber}`;
    return Object.assign(new EventEmitter(), { method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress }, body });
}

function mockResponse() {
    return Object.assign(new EventEmitter(), {
        statusCode: 200, wire: [], setHeader() {}, write(piece) { this.wire.push(piece); },
        status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; this.end(); },
        end() { this.writableEnded = true; }
    });
}

function frames(response) {
    const events = [];
    const decoder = createSseDecoder(({ event, data }) => events.push({ event, ...JSON.parse(data) }));
    decoder.push(new TextEncoder().encode(response.wire.join('')));
    decoder.finish();
    return events;
}

function installTestKeys(t) {
    clearLlmRouterState();
    const names = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'LIVE_RETRIEVAL_ENABLED', 'JARVIS_PUBLIC_FACT_SEARCH'];
    const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
    process.env.GROQ_API_KEY = 'fixture-work-attribution-groq';
    process.env.GEMINI_API_KEY = 'fixture-work-attribution-gemini';
    process.env.LIVE_RETRIEVAL_ENABLED = 'true';
    process.env.JARVIS_PUBLIC_FACT_SEARCH = 'true';
    t.after(() => {
        resetTokenBudgetState();
        resetIntegrationHealth();
        for (const [name, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
    });
}

test('the classifier leaves creative writing and unrelated chat on their existing paths', () => {
    for (const query of ['Write a poem about rain', 'Compose lyrics for a ballad', 'Analyze this poem', 'Who created this database?', 'Tell me about Hamlet', 'What is a poem?', 'Which song won the Grammy in 2015?']) assert.equal(classifyWorkAttribution(query), null);
    assert.equal(classifyWorkAttribution(cases[2].question).language, 'ta');
    assert.equal(classifyWorkAttribution(cases[3].question).language, 'tanglish');
    assert.equal(renderWorkAttribution({ match: 'fragment_match', title: '<iframe>', clue: 'To be or not to be' }, classifyWorkAttribution(cases[0].question)).attributionStatus, 'unresolved');
});

test('lyricist attribution requires the exact role and matching track and rejects conflicting records', () => {
    const question = 'Who is the lyricist of Silver Lantern?';
    const track = [{ id: 1, title: 'Silver Lantern' }];
    const fact = { sourceId: 1, value: 'Example Writer', quote: 'Singer: Example Singer. Lyrics by Example Writer.' };
    assert.equal(lyricistEvidence(question, [fact], track), fact);
    assert.equal(lyricistEvidence('Who wrote the lyrics to "Silver Lantarn"?', [fact], track), fact);
    const local = { sourceId: 2, value: 'நிலா', quote: 'பாடலாசிரியர்: நிலா' };
    assert.equal(lyricistEvidence('“வானம்” பாடலாசிரியர் யார்?', [local], [{ id: 2, title: 'வானம்' }]), local);
    assert.equal(lyricistEvidence(question, [{ ...fact, value: 'Example Singer' }], track), null);
    assert.equal(lyricistEvidence(question, [fact], [{ id: 1, title: 'Other Recording' }]), null);
    assert.equal(lyricistEvidence(question, [fact, { sourceId: 1, value: 'Other Writer', quote: 'Lyricist: Other Writer' }], track), null);
    assert.doesNotMatch(renderWorkAttribution({ match: 'known_title', title: 'Silver Lantern', creditRole: 'lyricist', creditName: 'Invented Credit' },
        classifyWorkAttribution(question)).response, /Invented Credit/);
});

test('research publishes a source-backed lyricist and rejects the singer from the same passage', async () => {
    const query = 'Silver Lantern song credits and lyricist';
    const quote = 'Silver Lantern song credits list the lead singer as Robin West. Lyrics by Casey North.';
    const bodyText = quote + ' The soundtrack booklet lists the recording credits and the performers for each individual song on the original album.';
    for (const value of ['Casey North', 'Robin West']) {
        const result = await runResearch(query, { timeoutMs: 4000 }, {
            plan: async () => ({ query, originalQuery: query, queries: [query], facets: [query], ambiguous: false }),
            search: async () => [{ title: 'Silver Lantern song credits', url: 'https://music.example.org/recording', snippet: bodyText }],
            extract: async url => ({ bodyText, url }),
            synthesize: async ({ sources, requirements }) => ({
                facts: [{ id: 'f1', sourceId: sources[0].id, requirementId: requirements[0].id, value, quote }], gaps: []
            })
        });
        assert.doesNotMatch(result.content, /Robin West/);
        // Even when extraction claims the singer, the verbatim source
        // credit sentence rescues the true lyricist instead of a
        // dead end; the singer is never published as lyricist.
        assert.equal(result.verified, true, result.content);
        assert.match(result.content, /Casey North.*\[1\]/);
    }
});

test('bare title on GPT-OSS 120B withholds speculative credits in both delivery formats', async t => {
    installTestKeys(t);
    for (const stream of [true, false]) for (const webMode of ['off', 'auto']) {
        resetTokenBudgetState(); clearLlmRouterState();
        const title = 'vaa rail vida polam';
        const draft = 'This song has these credits:\n**Lyricist:** Wrong Person.';
        const requests = [];
        let modelCalls = 0;
        t.mock.method(globalThis, 'fetch', async (url, init) => {
            const target = new URL(url);
            if (target.hostname === 'api.groq.com' || target.hostname === 'generativelanguage.googleapis.com') {
                const body = JSON.parse(init.body);
                if (isRouterCall(body)) return routerWorkResponse(target.hostname, { standaloneQuery: `${title} song credits and lyricist`, slots: { work: { kind: 'song', facet: 'credit' } } });
                if (++modelCalls > 1) return Response.json({ choices: [{ message: { content: '{"facts":[],"gaps":[]}' }, finish_reason: 'stop' }] });
                assert.equal(body.model, 'openai/gpt-oss-120b');
                if (!body.stream) return Response.json({ choices: [{ message: { content: draft }, finish_reason: 'stop' }] });
                return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: draft }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
                    { headers: { 'content-type': 'text/event-stream' } });
            }
            requests.push(decodeURIComponent(target.href));
            return new Response('', { status: 404 });
        });
        try {
            const response = mockResponse();
            await chat(mockRequest({ message: title, stream, webMode, skipCache: true,
                preferences: { webMode, selectedModel: 'openai/gpt-oss-120b' } }), response);
            const actual = stream ? frames(response).find(row => row.event === 'done') : response.body;
            assert.ok(actual?.response, JSON.stringify(actual));
            assert.doesNotMatch(JSON.stringify([actual, response.wire, requests]), /Wrong Person/);
            if (webMode === 'off') {
                assert.deepEqual(requests, []);
                assert.match(actual.response, /verify the lyricist/);
            } else assert.ok(requests.some(url => /lyricist/i.test(url)), JSON.stringify(requests.slice(0, 3)));
        } finally { t.mock.restoreAll(); }
    }
});

test('two distinct quoted anchors can support a tentative title without asking for another clue', () => {
    const request = classifyWorkAttribution('Which poem is this? “Tyger Tyger” … “burning bright”');
    const result = renderWorkAttribution({ match: 'fragment_match', title: 'The Tyger', clues: ['Tyger Tyger', 'burning bright'] }, request);
    assert.equal(result.attributionStatus, 'possible_match');
    assert.doesNotMatch(result.response, /\?/u);
    for (const clues of [['Tyger Tyger', 'Tyger Tyger'], ['Tyger Tyger', 'forest night'], ['Tyger Tyger burning bright', 'burning bright']]) {
        assert.equal(renderWorkAttribution({ match: 'fragment_match', title: 'The Tyger', clues }, request).attributionStatus, 'unresolved');
    }
    const fake = { match: 'fragment_match', title: 'Invented Work', clue: 'silver shmeer qzzx vrrt' };
    assert.equal(renderWorkAttribution(fake, classifyWorkAttribution('Which poem is “silver shmeer qzzx vrrt”?')).attributionStatus, 'unresolved');
    assert.equal(renderWorkAttribution({ ...fake, clue: 'what famous poem sounds similar' }, classifyWorkAttribution('What famous poem sounds similar? Please identify it.')).attributionStatus, 'unresolved');
});

test('normal attribution fallback applies the same checks after a provider failure', async t => {
    installTestKeys(t);
    const hosts = [];
    const sample = cases[0];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const host = new URL(url).hostname;
        hosts.push(host);
        if (isRouterCall(JSON.parse(init.body))) return routerWorkResponse(host, { standaloneQuery: sample.question });
        if (host === 'api.groq.com') return Response.json({ error: { message: 'Invalid API key', type: 'invalid_request_error' } }, { status: 401 });
        assert.equal(host, 'generativelanguage.googleapis.com');
        assert.match(init.body, /Keep recognition and authorship separate/);
        return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(sample.draft) }] }, finishReason: 'STOP' }] });
    });
    const response = mockResponse();
    await chat(mockRequest({ message: sample.question, webMode: 'off', preferences: { selectedModel: 'openai/gpt-oss-120b' } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(hosts[0], 'api.groq.com');
    assert.equal(hosts.at(-1), 'generativelanguage.googleapis.com');
    assert.equal(response.body.provider, 'gemini');
    assert.equal(response.body.verified, false);
    assert.match(response.body.response, sample.expectText);
    assert.ok(!response.body.response.includes(sample.rejected));
});

test('Groq and Gemini normal HTTP paths publish only calibrated fragment answers in English, Tamil and Tanglish', async t => {
    installTestKeys(t);
    for (const [host, selectedModel] of [['api.groq.com', 'openai/gpt-oss-120b'], ['generativelanguage.googleapis.com', 'gemini-2.5-flash']]) {
        for (const sample of cases) {
            for (const stream of [true, false]) {
                resetTokenBudgetState(); clearLlmRouterState();
                const outbound = [];
                t.mock.method(globalThis, 'fetch', async (url, init) => {
                    const endpoint = new URL(url);
                    const payload = JSON.parse(init.body);
                    if (isRouterCall(payload)) return routerWorkResponse(endpoint.hostname, { escalationAllowed: false, standaloneQuery: sample.question });
                    outbound.push(endpoint.hostname);
                    assert.equal(endpoint.hostname, host, 'Offline mode must not fetch search, MCP or the other model provider');
                    const prompt = JSON.stringify(payload);
                    assert.match(prompt, /Keep recognition and authorship separate/);
                    assert.ok(!Object.hasOwn(payload, 'tools'));
                    assert.doesNotMatch(prompt, /It was definitely Incorrect Author/);
                    const ceiling = payload.max_completion_tokens ?? payload.max_tokens ?? payload.generationConfig?.maxOutputTokens;
                    assert.ok(ceiling > 0 && ceiling <= 640);
                    const content = typeof sample.draft === 'string' ? sample.draft : JSON.stringify(sample.draft);
                    return host === 'api.groq.com'
                        ? Response.json({ choices: [{ message: { content }, finish_reason: sample.truncated ? 'length' : 'stop' }] })
                        : Response.json({ candidates: [{ content: { parts: [{ text: content }] }, finishReason: sample.truncated ? 'MAX_TOKENS' : 'STOP' }] });
                });
                const response = mockResponse();
                try {
                    await chat(mockRequest({ message: sample.question, context: sample.context || [], stream, preferences: { webMode: 'off', selectedModel } }), response);
                    assert.equal(response.statusCode, 200);
                    const events = stream ? frames(response) : [];
                    const actual = stream ? events.find(event => event.event === 'done') : response.body;
                    assert.equal(actual?.verified, false);
                    assert.equal(actual?.provenance, 'model_knowledge');
                    assert.equal(actual.modelUsed, selectedModel);
                    assert.match(actual?.response || '', sample.expectText);
                    assert.doesNotMatch(actual.response, /\u2014/u);
                    assert.deepEqual(outbound, [host], 'exactly one answer call to the selected provider');
                    if (sample.rejected) assert.ok(!JSON.stringify(actual).includes(sample.rejected));
                    if (stream) {
                        assert.deepEqual(events.filter(event => event.event === 'delta').map(event => event.text), [actual.response]);
                        assert.equal(events.some(event => ['thinking', 'sources', 'correction'].includes(event.event)), false);
                    }
                } finally { t.mock.restoreAll(); }
            }
        }
    }
});

test('Gemini JSON mode, prose-wrapped drafts, combined quoted clues, and online web escalation prevent false work-attribution dead ends', async t => {
    installTestKeys(t);
    const wrapped = parseWorkAttributionDraft('Here is the JSON result:\n```json\n{"match":"fragment_match","title":"The Tyger","clues":["Tyger Tyger","burning bright"]}\n```');
    assert.equal(wrapped?.title, 'The Tyger');

    const req = classifyWorkAttribution('Which poem has the lines “Tyger Tyger” and “burning bright”?');
    assert.ok(req);
    const combinedClueRes = renderWorkAttribution({ match: 'fragment_match', title: 'The Tyger', clue: 'Tyger Tyger burning bright' }, req);
    assert.equal(combinedClueRes.attributionStatus, 'possible_match');

    for (const scenario of [
        { stream: false, message: 'Which poem has the lines “My name is Ozymandias, King of Kings”?', openLibraryDocs: [{ title: 'Ozymandias', author_name: ['Percy Bysshe Shelley'], first_publish_year: 1818, key: '/works/OL2W' }], attributionCandidate: { content: { parts: [{ text: '{"match":"unknown","title":"","clue":"","clues":[]}' }] }, finishReason: 'STOP' }, expectJsonMime: true },
        { stream: false, message: 'Which poem has the lines “Tyger Tyger” and “burning bright”?', openLibraryDocs: [], attributionCandidate: { content: { parts: [{ text: '{"match":"unknown","title":"","clue":"","clues":[]}' }] }, finishReason: 'STOP' }, expectJsonMime: true },
        { stream: true, message: 'Which poem has the lines “Tyger Tyger” and “burning bright”?', openLibraryDocs: [], attributionCandidate: { content: { parts: [{ text: '{"match":"unknown","title":"","clue":"","clues":[]}' }] }, finishReason: 'STOP' }, expectJsonMime: true },
        { stream: true, message: 'Which poem has the lines “Tyger Tyger” and “burning bright”?', openLibraryDocs: [], attributionCandidate: { content: { parts: [{ text: '{"match":"fragment_match"' }] }, finishReason: 'MAX_TOKENS' }, expectJsonMime: true }
    ]) {
        const { stream, message, openLibraryDocs, attributionCandidate, expectJsonMime } = scenario;
        const [title, author, fragment] = openLibraryDocs.length
            ? ['Ozymandias', 'Percy Bysshe Shelley', 'My name is Ozymandias, King of Kings']
            : ['The Tyger', 'William Blake', 'Tyger Tyger, burning bright'];
        const wikiUrl = `https://en.wikipedia.org/wiki/${title.replaceAll(' ', '_')}`;
        const passage = openLibraryDocs.length
            ? `${title} is a poem by ${author} with the line "${fragment}".`
            : 'The Tyger is a poem by William Blake that begins "Tyger Tyger, burning bright" in the forests of the night, published in Songs of Experience (1794).';
        resetTokenBudgetState(); clearLlmRouterState();
        let sawJsonMime = false;
        t.mock.method(globalThis, 'fetch', async (url, init) => {
            const u = new URL(url);
            if (u.hostname === 'generativelanguage.googleapis.com' || u.hostname === 'api.groq.com') {
                const body = JSON.parse(init?.body || '{}');
                if (isRouterCall(body)) return routerWorkResponse(u.hostname, { standaloneQuery: message });
                const promptText = JSON.stringify(body);
                if (promptText.includes('fragment_match')) {
                    if (u.hostname === 'generativelanguage.googleapis.com' && body?.generationConfig?.responseMimeType === 'application/json') {
                        sawJsonMime = true;
                    }
                    return u.hostname === 'generativelanguage.googleapis.com'
                        ? Response.json({ candidates: [attributionCandidate] })
                        : Response.json({ choices: [{ message: { content: '{"match":"unknown","title":"","clue":"","clues":[]}' }, finish_reason: 'stop' }] });
                }
                const userText = u.hostname === 'generativelanguage.googleapis.com'
                    ? (body?.contents?.[body.contents.length - 1]?.parts?.[0]?.text || '')
                    : (body?.messages?.[body.messages.length - 1]?.content || '');
                let reqIds = ['r1'];
                let sourceId = 1;
                let quote = passage;
                try {
                    const parsedPrompt = JSON.parse(userText);
                    if (Array.isArray(parsedPrompt?.requirements) && parsedPrompt.requirements.length) {
                        reqIds = parsedPrompt.requirements.map(r => r?.id).filter(Boolean);
                    }
                    if (parsedPrompt?.sourceExcerpts) {
                        const excerpts = String(parsedPrompt.sourceExcerpts).split(/\r?\n\r?\n(?=\[\d+\] )/);
                        const relevantExcerpt = String(excerpts.find(excerpt => String(excerpt).includes(fragment)) || excerpts[0]);
                        const idMatch = relevantExcerpt.match(/^\[(\d+)\]/);
                        if (idMatch) sourceId = Number(idMatch[1]);
                        const lines = relevantExcerpt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                        const excerptBody = lines.filter(l => !/^\[\d+\]|^URL:|^Evidence:|^Subject Scope:/i.test(l)).join(' ').trim();
                        if (excerptBody) quote = excerptBody.slice(0, 400);
                    }
                } catch {}
                const parsedSummary = (() => { try { return JSON.parse(userText); } catch { return null; } })();
                const answerPayload = parsedSummary?.task === 'summarize'
                    ? parsedSummary.verifiedFacts.map(fact => `${fact.value.replace(/\.$/, '')} [${fact.sourceId}].`).join(' ')
                    : userText.includes('"sourceExcerpts"')
                    ? JSON.stringify({
                        facts: reqIds.map((requirementId, idx) => ({
                            id: `f${idx + 1}`,
                            requirementId,
                            value: quote,
                            quote,
                            sourceId
                        })),
                        gaps: []
                    })
                    : passage;
                return u.hostname === 'generativelanguage.googleapis.com'
                    ? Response.json({ candidates: [{ content: { parts: [{ text: answerPayload }] }, finishReason: 'STOP' }] })
                    : Response.json({ choices: [{ message: { content: answerPayload }, finish_reason: 'stop' }] });
            }
            if (u.hostname === 'lite.duckduckgo.com' || u.hostname === 'html.duckduckgo.com') {
                return new Response(
                    `<a class="result-link" href="${wikiUrl}">${title} - Wikipedia</a>` +
                    `<td class="result-snippet">${passage}</td>`,
                    { headers: { 'content-type': 'text/html' } }
                );
            }
            if (u.hostname === 'en.wikipedia.org') {
                if (u.pathname.includes('api/rest_v1/page/summary')) {
                    return Response.json({
                        title,
                        extract: passage,
                        content_urls: { desktop: { page: wikiUrl } }
                    });
                }
                return new Response(`<html><head><title>${title} - Wikipedia</title></head><body><article><p>${passage}</p></article></body></html>`, { headers: { 'content-type': 'text/html' } });
            }
            if (u.hostname === 'openlibrary.org') {
                assert.ok(sawJsonMime, 'The model should try to identify the work before Open Library is called');
                return Response.json({ docs: openLibraryDocs });
            }
            return new Response('', { status: 200, headers: { 'content-type': 'text/plain' } });
        });

        const response = mockResponse();
        try {
            await chat(mockRequest({
                message,
                stream,
                preferences: { webMode: 'auto', selectedModel: 'gemini-3.5-flash-lite' }
            }), response);
            assert.equal(response.statusCode, 200);
            assert.equal(sawJsonMime, expectJsonMime);
            const events = stream ? frames(response) : [];
            const actual = stream ? events.find(e => e.event === 'done') : response.body;
            assert.doesNotMatch(actual?.response || '', /can’t identify the work reliably/i);
            assert.ok(actual?.response?.includes(title), `${title} (stream ${stream}): ${actual?.response}. Sources: ${actual?.sources?.map(source => source.title).join(', ')}`);
            assert.ok(!actual.response.includes('official office holder'), actual.response);
        } finally {
            t.mock.restoreAll();
        }
    }
});

test('Tamil Kural quote on Groq GPT-OSS 120B sets reasoning_effort low and escalates cleanly when webMode is auto', async t => {
    installTestKeys(t);
    resetTokenBudgetState(); clearLlmRouterState();
    resetIntegrationHealth();
    let sawLowReasoningEffort = false;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const u = new URL(url);
        if (u.hostname === 'api.groq.com' || u.hostname === 'generativelanguage.googleapis.com') {
            const body = JSON.parse(init?.body || '{}');
            if (isRouterCall(body)) return routerWorkResponse(u.hostname, { standaloneQuery: 'அகர முதல ஆதி பகவன் Thirukkural lines which work', slots: { work: { kind: 'poem', facet: 'identity' } } });
            const promptText = JSON.stringify(body);
            if (u.hostname === 'api.groq.com' && body?.model === 'openai/gpt-oss-120b' && body?.reasoning_effort === 'low') {
                sawLowReasoningEffort = true;
            }
            if (promptText.includes('fragment_match')) {
                return u.hostname === 'api.groq.com'
                    ? Response.json({ choices: [{ message: { content: '{"match":"unknown","title":"","clue":"","clues":[]}' }, finish_reason: 'stop' }] })
                    : Response.json({ candidates: [{ content: { parts: [{ text: '{"match":"unknown","title":"","clue":"","clues":[]}' }] }, finishReason: 'STOP' }] });
            }
            const userText = u.hostname === 'generativelanguage.googleapis.com'
                ? (body?.contents?.[body.contents.length - 1]?.parts?.[0]?.text || '')
                : (body?.messages?.[body.messages.length - 1]?.content || '');
            let reqIds = ['r1'];
            let sourceId = 1;
            let quote = 'Thirukkural is a classic Tamil text by Thiruvalluvar opening with Agara Mudhala Ezhuthellam Aadhi Bhagavan Mudhatre Ulagu.';
            try {
                const parsedPrompt = JSON.parse(userText);
                if (Array.isArray(parsedPrompt?.requirements) && parsedPrompt.requirements.length) {
                    reqIds = parsedPrompt.requirements.map(r => r?.id).filter(Boolean);
                }
                if (parsedPrompt?.sourceExcerpts) {
                    const firstExcerpt = String(Array.isArray(parsedPrompt.sourceExcerpts) ? parsedPrompt.sourceExcerpts[0] : parsedPrompt.sourceExcerpts);
                    const idMatch = firstExcerpt.match(/^\[(\d+)\]/);
                    if (idMatch) sourceId = Number(idMatch[1]);
                    const lines = firstExcerpt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                    const excerptBody = lines.filter(l => !/^\[\d+\]|^URL:|^Evidence:|^Subject Scope:/i.test(l)).join(' ').trim();
                    if (excerptBody) quote = excerptBody.slice(0, 400);
                }
            } catch {}
            const parsedSummary = (() => { try { return JSON.parse(userText); } catch { return null; } })();
            const answerPayload = parsedSummary?.task === 'summarize'
                ? parsedSummary.verifiedFacts.map(fact => `${fact.value.replace(/\.$/, '')} [${fact.sourceId}].`).join(' ')
                : userText.includes('"sourceExcerpts"')
                ? JSON.stringify({ facts: reqIds.map((requirementId, idx) => ({ id: `f${idx + 1}`, requirementId, value: quote, quote, sourceId })), gaps: [] })
                : 'Thirukkural by Thiruvalluvar.';
            return u.hostname === 'api.groq.com'
                ? Response.json({ choices: [{ message: { content: answerPayload }, finish_reason: 'stop' }] })
                : Response.json({ candidates: [{ content: { parts: [{ text: answerPayload }] }, finishReason: 'STOP' }] });
        }
        if (u.hostname === 'lite.duckduckgo.com' || u.hostname === 'html.duckduckgo.com') {
            return new Response(
                '<a class="result-link" href="https://en.wikipedia.org/wiki/Tirukkural">Tirukkural - Wikipedia</a>' +
                '<td class="result-snippet">Tirukkural (Thirukkural / திருக்குறள்) by Thiruvalluvar opens with அகர முதல எழுத்தெல்லாம் ஆதி பகவன் முதற்றே உலகு.</td>',
                { headers: { 'content-type': 'text/html' } }
            );
        }
        if (u.hostname === 'en.wikipedia.org') {
            if (u.pathname.includes('api/rest_v1/page/summary')) {
                return Response.json({
                    title: 'Tirukkural',
                    extract: 'Thirukkural (Tirukkural) is a classic Tamil sangam work by Thiruvalluvar beginning with அகர முதல எழுத்தெல்லாம் ஆதி பகவன் முதற்றே உலகு.',
                    content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Tirukkural' } }
                });
            }
            return new Response('<html><head><title>Tirukkural - Wikipedia</title></head><body><article><p>Thirukkural (Tirukkural) is a classic Tamil text authored by Thiruvalluvar opening with அகர முதல எழுத்தெல்லாம் ஆதி பகவன் முதற்றே உலகு.</p></article></body></html>', { headers: { 'content-type': 'text/html' } });
        }
        return new Response('', { status: 200, headers: { 'content-type': 'text/plain' } });
    });

    const response = mockResponse();
    try {
        await chat(mockRequest({
            message: '“அகர முதல” மற்றும் “ஆதி பகவன்” என்ற வரிகள் எந்த நூலில் வருகின்றன?',
            stream: true,
            preferences: { webMode: 'auto', selectedModel: 'openai/gpt-oss-120b' }
        }), response);
        assert.equal(response.statusCode, 200);
        assert.equal(sawLowReasoningEffort, true);
        const done = frames(response).find(e => e.event === 'done');
        assert.match(done?.response || '', /Thirukkural|Tirukkural|Thiruvalluvar/i);
    } finally {
        t.mock.restoreAll();
    }
});

test('streaming direct chat tries LLM first and auto-triggers web search when LLM says information is insufficient', async t => {
    installTestKeys(t);
    for (const scenario of [
        { query: 'What is the capital city of France?', llmReply: 'Paris is the capital of France.', expectSearch: false, expectText: /Paris/i },
        { query: 'Who is Jordan Mercer?', llmReply: 'I am not sure which Jordan Mercer you mean. Which Jordan Mercer are you referring to?', expectSearch: false, expectText: /which Jordan Mercer/i },
        { query: 'Explain the core mechanism of the fictional-sounding Deep Archive Protocol.', llmReply: 'I am not sure and do not have enough information to verify that protocol.', expectSearch: true, expectText: /Elena Vance/i }
    ]) {
        resetTokenBudgetState(); clearLlmRouterState();
        resetIntegrationHealth();
        let searchCalls = 0;
        t.mock.method(globalThis, 'fetch', async (url, init) => {
            const u = new URL(url);
            if (u.hostname === 'generativelanguage.googleapis.com' || u.hostname === 'api.groq.com') {
                const body = JSON.parse(init?.body || '{}');
                if (isRouterCall(body)) return routerWorkResponse(u.hostname, { workAttribution: false, slots: {}, standaloneQuery: scenario.query, escalationAllowed: scenario.expectSearch });
                const userText = u.hostname === 'generativelanguage.googleapis.com'
                    ? (body?.contents?.[body.contents.length - 1]?.parts?.[0]?.text || '')
                    : (body?.messages?.[body.messages.length - 1]?.content || '');
                const parsedSummary = (() => { try { return JSON.parse(userText); } catch { return null; } })();
                if (parsedSummary?.task === 'summarize') {
                    const payload = parsedSummary.verifiedFacts.map(fact => `${fact.value.replace(/\.$/, '')} [${fact.sourceId}].`).join(' ');
                    return u.hostname === 'generativelanguage.googleapis.com'
                        ? Response.json({ candidates: [{ content: { parts: [{ text: payload }] }, finishReason: 'STOP' }] })
                        : Response.json({ choices: [{ message: { content: payload }, finish_reason: 'stop' }] });
                }
                if (userText.includes('"sourceExcerpts"')) {
                    const parsedPrompt = JSON.parse(userText);
                    const reqIds = (parsedPrompt.requirements || []).map(r => r.id).filter(Boolean);
                    const firstExcerpt = String(Array.isArray(parsedPrompt.sourceExcerpts) ? parsedPrompt.sourceExcerpts[0] : parsedPrompt.sourceExcerpts);
                    const lines = firstExcerpt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                    const quote = lines.filter(l => !/^\[\d+\]|^URL:|^Evidence:|^Subject Scope:/i.test(l)).join(' ').trim().slice(0, 400);
                    const payload = JSON.stringify({ facts: (reqIds.length ? reqIds : ['r1']).map((requirementId, idx) => ({ id: `f${idx + 1}`, requirementId, value: quote, quote, sourceId: 1 })), gaps: [] });
                    return u.hostname === 'generativelanguage.googleapis.com'
                        ? Response.json({ candidates: [{ content: { parts: [{ text: payload }] }, finishReason: 'STOP' }] })
                        : Response.json({ choices: [{ message: { content: payload }, finish_reason: 'stop' }] });
                }
                if (u.hostname === 'generativelanguage.googleapis.com' && String(url).includes('streamGenerateContent')) {
                    return new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: scenario.llmReply }] }, finishReason: 'STOP' }] })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
                }
                return u.hostname === 'generativelanguage.googleapis.com'
                    ? Response.json({ candidates: [{ content: { parts: [{ text: scenario.llmReply }] }, finishReason: 'STOP' }] })
                    : Response.json({ choices: [{ message: { content: scenario.llmReply }, finish_reason: 'stop' }] });
            }
            if (u.hostname === 'lite.duckduckgo.com' || u.hostname === 'html.duckduckgo.com') {
                searchCalls++;
                return new Response(
                    '<a class="result-link" href="https://en.wikipedia.org/wiki/Deep_Archive_Protocol">Deep Archive Protocol</a>' +
                    '<td class="result-snippet">Deep Archive Protocol operates via Elena Vance phase-locked hashing in 2024.</td>',
                    { headers: { 'content-type': 'text/html' } }
                );
            }
            if (u.hostname === 'en.wikipedia.org' && u.pathname.includes('Deep_Archive_Protocol')) {
                searchCalls++;
                return new Response('<html><head><title>Deep Archive Protocol</title></head><body><article><p>Deep Archive Protocol operates via Elena Vance phase-locked hashing in 2024 for resilient archival storage.</p></article></body></html>', { headers: { 'content-type': 'text/html' } });
            }
            return new Response('', { status: 200, headers: { 'content-type': 'text/plain' } });
        });

        const response = mockResponse();
        try {
            await chat(mockRequest({
                message: scenario.query,
                stream: true,
                preferences: { webMode: 'auto', selectedModel: 'gemini-3.6-flash' }
            }), response);
            assert.equal(response.statusCode, 200);
            const events = frames(response);
            const done = events.find(e => e.event === 'done');
            assert.equal(searchCalls > 0, scenario.expectSearch);
            assert.equal(events.some(e => e.event === 'reset'), scenario.expectSearch);
            assert.match(done?.response || '', scenario.expectText);
        } finally {
            t.mock.restoreAll();
        }
    }
});
