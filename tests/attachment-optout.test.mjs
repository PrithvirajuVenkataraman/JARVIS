// Regression tests for P1-01: attachment opt-out.
//
// Policy: an explicit do-not-search / file-only opt-out suppresses web
// search entirely for that turn in every mode (Force included), so
// attachment/OCR/document text never reaches a search provider. An
// explicit search request searches in Auto too, but the query is built
// from the user's text only; attachment text may be included only on an
// explicit file-vs-web (compare/check the file against the web) request.
// A normal attachment question does not search.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
    buildAttachmentSearchQuery,
    classifyLookupIntent,
    decideFrontendRoute,
    hasWebSearchOptOut,
    isAttachmentWebComparisonRequest,
    requiresTurnSearch,
    resolveAttachmentSearchPolicy
} from '../app/frontend-routing.js';
import { __test as chatTest } from '../api/chat-groq.js';

const SECRET = 'SECRET_ATTACHMENT_TEXT quarterly layoff plan xyzzy';

const OPT_OUTS = [
    'Do not search. Summarize this file.',
    "Don't search the web. What does this document say?",
    'No web search. Explain this attachment.',
    'Answer from the file only. What is the total?',
    'Use only the document to answer this.',
    'Based solely on the attached PDF, what happened?',
    "Don't look it up. Just read the image.",
    'Without searching, summarize this.',
    'Never search online for this. Answer from the document alone.'
];

test('opt-out suppresses search entirely in Force and Auto, with no attachment text in any query', () => {
    for (const text of OPT_OUTS) {
        assert.equal(hasWebSearchOptOut(text), true, text);
        assert.equal(classifyLookupIntent(text), 'offline', text);
        assert.equal(requiresTurnSearch(text, 'force'), false, text);
        for (const webMode of ['force', 'auto', 'off']) {
            const policy = resolveAttachmentSearchPolicy(text, { webMode });
            assert.equal(policy.search, false, `${webMode}: ${text}`);
            assert.equal(policy.includeAttachmentText, false, `${webMode}: ${text}`);
            assert.equal(policy.optOut, true, `${webMode}: ${text}`);
            assert.equal(buildAttachmentSearchQuery(text, SECRET, { webMode }), '', `${webMode}: ${text}`);
        }
        // Even a per-turn forced search loses to an explicit opt-out.
        const forced = resolveAttachmentSearchPolicy(text, { webMode: 'auto', forceWebSearch: true });
        assert.equal(forced.search, false, text);
        const route = decideFrontendRoute(text, { webMode: 'force', hasAttachments: true });
        assert.equal(route.route, 'chat_direct', text);
        assert.equal(route.requiresSources, false, text);
    }
});

test('explicit search request in Auto searches, with a user-text-only query', () => {
    const text = 'Search the web for the latest iPhone price';
    const policy = resolveAttachmentSearchPolicy(text, { webMode: 'auto' });
    assert.equal(policy.search, true);
    assert.equal(policy.explicitSearch, true);
    assert.equal(policy.includeAttachmentText, false);
    const query = buildAttachmentSearchQuery(text, SECRET, { webMode: 'auto' });
    assert.match(query, /iPhone price/);
    assert.ok(!query.includes('SECRET_ATTACHMENT_TEXT'), query);

    const route = decideFrontendRoute(text, { webMode: 'auto', hasAttachments: true });
    assert.equal(route.route, 'live_required');
    assert.equal(route.attachmentSearch.includeAttachmentText, false);

    // Web Off remains a hard boundary for a prompt-only search request.
    assert.equal(resolveAttachmentSearchPolicy(text, { webMode: 'off' }).search, false);
});

test('explicit file-vs-web request allows attachment text in the query', () => {
    for (const text of [
        'Compare this file against web sources',
        'Verify the claims in this PDF online',
        'Check the document against online sources',
        'Search the web for the claims in this document',
        'search this'
    ]) {
        assert.equal(isAttachmentWebComparisonRequest(text), true, text);
        const policy = resolveAttachmentSearchPolicy(text, { webMode: 'auto' });
        assert.equal(policy.search, true, text);
        assert.equal(policy.includeAttachmentText, true, text);
        const query = buildAttachmentSearchQuery(text, SECRET, { webMode: 'auto' });
        assert.ok(query.includes('SECRET_ATTACHMENT_TEXT'), `${text} -> ${query}`);
    }
    // Opt-out still wins over a file-vs-web phrasing in the same turn.
    const conflict = 'Compare this file against web sources, but do not search';
    assert.equal(resolveAttachmentSearchPolicy(conflict, { webMode: 'force' }).search, false);
    assert.equal(buildAttachmentSearchQuery(conflict, SECRET, { webMode: 'force' }), '');
});

test('normal attachment question does not search in Auto; Force query is user text only', () => {
    const text = 'What does this document say about revenue?';
    assert.equal(resolveAttachmentSearchPolicy(text, { webMode: 'auto' }).search, false);
    assert.equal(buildAttachmentSearchQuery(text, SECRET, { webMode: 'auto' }), '');
    const route = decideFrontendRoute(text, { webMode: 'auto', hasAttachments: true });
    assert.equal(route.route, 'chat_direct');
    assert.equal(route.reason, 'attachment_direct_chat');

    const forcePolicy = resolveAttachmentSearchPolicy(text, { webMode: 'force' });
    assert.equal(forcePolicy.search, true);
    assert.equal(forcePolicy.includeAttachmentText, false);
    const forceQuery = buildAttachmentSearchQuery(text, SECRET, { webMode: 'force' });
    assert.equal(forceQuery, text);
    assert.ok(!forceQuery.includes('SECRET_ATTACHMENT_TEXT'));

    // Freshness wording alone is not an explicit search request on an
    // attachment turn, and a bare file drop in Force has no searchable
    // subject of its own (callers must not fall back to attachment text).
    assert.equal(resolveAttachmentSearchPolicy('What is the latest news?', { webMode: 'auto' }).search, false);
    assert.equal(buildAttachmentSearchQuery('Analyze the attached file (secret.pdf).', SECRET, { webMode: 'force' }), '');
    assert.equal(buildAttachmentSearchQuery('Who is this?', SECRET, { webMode: 'force' }), '');
});

test('non-file-vs-web comparisons and checks do not include attachment text', () => {
    for (const text of ['Compare the two documents', 'Check this document for errors']) {
        assert.equal(isAttachmentWebComparisonRequest(text), false, text);
        const query = buildAttachmentSearchQuery(text, SECRET, { webMode: 'force' });
        assert.ok(!query.includes('SECRET_ATTACHMENT_TEXT'), `${text} -> ${query}`);
    }
    assert.equal(hasWebSearchOptOut('no search results were found, explain this file'), false);
});

test('server media query builder fails closed without file-vs-web policy', async () => {
    const grounding = { kind: 'attachment', selectedText: SECRET };
    // No policy supplied for attachment content: no query at all.
    assert.equal(await chatTest.buildMediaAwareSearchQuery('What is this?', grounding, []), '');
    // Policy without file-vs-web: user-text-only query.
    const userOnly = resolveAttachmentSearchPolicy('Search the web for the latest iPhone price', { webMode: 'auto' });
    const query = await chatTest.buildMediaAwareSearchQuery(
        'Search the web for the latest iPhone price', grounding, [], { attachmentSearchPolicy: userOnly });
    assert.ok(!query.includes('SECRET_ATTACHMENT_TEXT'), query);
    // Opt-out policy: no query.
    const optOut = resolveAttachmentSearchPolicy('Do not search. Summarize this file.', { webMode: 'force' });
    assert.equal(await chatTest.buildMediaAwareSearchQuery(
        'Do not search. Summarize this file.', grounding, [], { attachmentSearchPolicy: optOut }), '');
    // File-vs-web policy: attachment text allowed.
    const fileVsWeb = resolveAttachmentSearchPolicy('Compare this file against web sources', { webMode: 'auto' });
    const allowed = await chatTest.buildMediaAwareSearchQuery(
        'Compare this file against web sources', grounding, [], { attachmentSearchPolicy: fileVsWeb });
    assert.ok(allowed.includes('SECRET_ATTACHMENT_TEXT'), allowed);
});

test('legacy send pipeline passes attachment turns through; server owns the shared policy', async () => {
    const legacy = await readFile(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    // No client attachment policy, pre-search, or verdict fields: the
    // grounding + raw question + configured toggle go to the chat
    // endpoint and the server recomputes the policy (below).
    assert.ok(!legacy.includes('resolveAttachmentSearchPolicy(attachmentRequest'));
    assert.ok(!legacy.includes('attachmentSearchDone: true'));
    assert.ok(!legacy.includes('attachmentSearchPolicy,'));
    assert.match(legacy, /const cleanAttachmentQuery = attachmentRequest;/);
    assert.match(legacy, /routingMessage: attachmentRequest/);

    const server = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    assert.match(server, /resolveAttachmentSearchPolicy\(attachmentUserQuestion/);
    assert.match(server, /buildAttachmentSearchQuery\(\s*attachmentUserQuestion/);
    assert.ok(!server.includes('buildMediaAwareSearchQuery(effectiveMessage, grounding, images, { customGroqKey, customGeminiKey, attachmentSearchPolicy })'),
        'grounded blob must not be the media query base');
});
