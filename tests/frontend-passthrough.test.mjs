// Batch 3: semantic router is the single authority on the frontend.
// The configured web toggle (Auto/Force/Off) is passed verbatim for
// text, Converse and attachment turns; no client keyword classifier
// upgrades/downgrades it, pre-empts the send path, or initiates
// /api/search for explicit/fresh/officeholder/verify turns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const legacy = readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
const requestPreferences = readFileSync(new URL('../app/request-preferences.js', import.meta.url), 'utf8');

function sliceBetween(source, start, end) {
    const a = source.indexOf(start);
    assert.notEqual(a, -1, `missing start marker: ${start}`);
    const b = source.indexOf(end, a);
    assert.notEqual(b, -1, `missing end marker: ${end}`);
    return source.slice(a, b);
}

const TURN_PROMPTS = [
    'Search the web for the latest iPhone price',
    'What is the latest news today?',
    'Who is the current chief minister?',
    'Verify this claim: the bridge opened in 2020',
    'Explain eclipses without using the web.',
    'Hello, how are you?',
    'Summarize this attached document',
    'Do not search. Answer from the file only.'
];

test('beginResponseRenderContext passes the toggle verbatim (Auto/Force/Off x text/Converse)', () => {
    const fn = sliceBetween(legacy, 'function beginResponseRenderContext(turn, options = {}) {', '\n        function canLoadPersonPhoto');
    for (const mode of ['auto', 'force', 'off']) {
        for (const source of ['text', 'converse']) {
            for (const rawPrompt of TURN_PROMPTS) {
                const ctx = {
                    activeResponseRenderContext: null,
                    getWebSearchMode: () => mode
                };
                vm.createContext(ctx);
                vm.runInContext(fn, ctx);
                const turn = { id: 't1', source, rawPrompt };
                ctx.beginResponseRenderContext(turn);
                assert.equal(turn.webMode, mode, `${mode}/${source}: ${rawPrompt}`);
                assert.equal(ctx.activeResponseRenderContext.webMode, mode, `${mode}/${source}: ${rawPrompt}`);
            }
        }
    }
    // Explicit UI starter force still wins over the toggle.
    const ctx = { activeResponseRenderContext: null, getWebSearchMode: () => 'off' };
    vm.createContext(ctx);
    vm.runInContext(fn, ctx);
    const turn = { id: 't2', source: 'starter_card', rawPrompt: 'Latest headlines' };
    ctx.beginResponseRenderContext(turn, { forceWebSearch: true });
    assert.equal(turn.webMode, 'force');
    assert.ok(!fn.includes('classifyLookupIntent'));
    assert.ok(!fn.includes('requiresTurnSearch'));
    assert.ok(!fn.includes('resolveConverseWebMode'));
});

test('send path and processCommand go raw to the chat endpoint, no client search initiation', () => {
    const sendElse = sliceBetween(legacy,
        'Every text turn goes raw to processCommand',
        '                } catch (error) {');
    assert.match(sendElse, /await processCommand\(normalizedOutgoingText\);/);
    for (const banned of [
        'classifyClientWebExecutionMode', 'handleHybridWebAndLlmQuery',
        'parseWebSearchCompletionCommand', 'handleBoundedLiveResearchQuery',
        'handleLiveRetrievalQuery', 'fetchLiveSearchJson', 'endpoints.search',
        'classifyLookupIntent', 'requiresTurnSearch', 'isExplicitWebSearchRequest',
        'skipLiveSearch', '_skipNextProcessCommandSearch'
    ]) {
        assert.ok(!sendElse.includes(banned), `send path must not contain ${banned}`);
    }

    const processCommand = sliceBetween(legacy,
        'async function processCommand(text) {',
        '\n        function createWeatherEffect');
    assert.match(processCommand, /directModel: true/);
    assert.match(processCommand, /contextReference: contextResolution\?\.reference/);
    for (const banned of [
        'decideFrontendRoute', 'buildFrontendRouteContext', 'classifyUserMessage',
        'decideAnswerPath', 'handleBoundedLiveResearchQuery', 'fetchLiveSearchJson',
        'endpoints.search', 'skipLiveSearch', 'routeDecision',
        "decisionReason === 'reset_or_cancel'", 'ambiguous_short_context'
    ]) {
        assert.ok(!processCommand.includes(banned), `processCommand must not contain ${banned}`);
    }
    // Legit local intercepts remain.
    for (const kept of [
        'normalizeSlashCommand', 'handleMultimodalFollowup',
        'parseDataCleanupRequest', 'showChatExportFormatPicker',
        'deleteAllLocalDataNow', 'handleMathCalculationRequest'
    ]) {
        assert.ok(processCommand.includes(kept), `processCommand keeps ${kept}`);
    }
    assert.ok(!legacy.includes('function buildFrontendRouteContext'));
    assert.ok(!legacy.includes('function decideFrontendRoute'));
    assert.ok(!legacy.includes('function classifyClientWebExecutionMode'));
    assert.ok(!legacy.includes('function handleHybridWebAndLlmQuery'));
    assert.ok(!legacy.includes('function parseWebSearchCompletionCommand'));
});

test('askGeminiAI payload hygiene: toggle only, no client verdict fields', () => {
    const ask = sliceBetween(legacy, 'async function askGeminiAI(userMessage, requestOptions = {}) {',
        '\nasync function handleNameCorrection');
    assert.match(ask, /const requestWebMode = getTurnWebMode\(\);/);
    assert.match(ask, /webMode: requestWebMode/);
    assert.match(ask, /isWebForced: requestWebMode === 'force'/);
    for (const banned of [
        'attachmentSearchPolicy', 'attachmentSearchDone', 'searchQuery:',
        'hybridLiveGrounded', 'liveSourcesEmpty', 'skipLiveSearch',
        'resolveAttachmentSearchPolicy', 'buildAttachmentSearchQuery',
        'fetchLiveSearchJson', 'endpoints.search', 'shouldUseMinimalThinking',
        'isFastSimpleQuery', 'fast_simple', 'fast_explainer', 'routeDecision',
        'getUserIntent'
    ]) {
        assert.ok(!ask.includes(banned), `askGeminiAI must not contain ${banned}`);
    }
    // intent / minimalThinking are explicit UI/programmatic choices only.
    assert.match(ask, /typeof requestOptions\?\.intent === 'string'/);
    assert.match(ask, /requestOptions\?\.minimalThinking === true/);
    // Recall context is data only; it never forces webMode off.
    assert.ok(!/isRecallRequest[^;]*'off'/.test(ask));
});

test('attachment send path has no client pre-search or policy verdict', () => {
    const attachment = sliceBetween(legacy,
        'No client attachment search policy or pre-search',
        '                    } else if (waitingForName) {');
    for (const banned of [
        'fetchLiveSearchJson', 'resolveAttachmentSearchPolicy',
        'buildAttachmentSearchQuery', 'attachmentSearchPolicy',
        'attachmentSearchDone', 'hybridLiveGrounded', 'skipLiveSearch',
        'userOptedWebSearch'
    ]) {
        assert.ok(!attachment.includes(banned), `attachment path must not contain ${banned}`);
    }
    assert.match(attachment, /const cleanAttachmentQuery = attachmentRequest;/);
    assert.match(attachment, /routingMessage: attachmentRequest/);
});

test('deviceRegion is passed as data without a keyword gate', async () => {
    assert.ok(!requestPreferences.includes('isRegionalToolLookup'));
    const sent = [];
    globalThis.location = { href: 'https://example.test/', origin: 'https://example.test' };
    globalThis.window = {
        fetch: async (input, init) => { sent.push(JSON.parse(init.body)); return { ok: true }; },
        localStorage: { getItem: () => null },
        addEventListener: () => {},
        JarvisLocation: { waitForRoutingRegion: async () => ({ country: 'India', state: 'Tamil Nadu' }) },
        JarvisPermissions: { getPermissionChoices: () => ({ geolocation: true }) }
    };
    const { installRequestPreferences } = await import('../app/request-preferences.js');
    installRequestPreferences();
    // A non-regional, non-fresh prompt still carries the detected region:
    // relevance is the server router's decision, not a client regex.
    await globalThis.window.fetch('https://example.test/api/chat-groq', {
        method: 'POST',
        body: JSON.stringify({ message: 'Explain photosynthesis', preferences: { webMode: 'auto' } })
    });
    assert.deepEqual(sent[0].preferences.deviceRegion, { country: 'India', state: 'Tamil Nadu' });
    // Web Off remains a hard boundary.
    await globalThis.window.fetch('https://example.test/api/chat-groq', {
        method: 'POST',
        body: JSON.stringify({ message: 'Who is the current chief minister?', preferences: { webMode: 'off' } })
    });
    assert.equal(sent[1].preferences.deviceRegion, undefined);
});
