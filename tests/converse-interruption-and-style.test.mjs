import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createConverseController } from '../app/converse-controller.js';
import { cleanSpeechFillers, evaluateTurnCompleteness } from '../app/speech-input.js';
import { CONVERSE_VAD_DEFAULTS, createMediaRecorderFallback } from '../app/converse-audio-pipeline.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';
import { normalizeReplyText } from '../app/reply-style.js';
import { classifyLookupIntent, decideFrontendRoute, parseWebSearchDirective, requiresTurnSearch, resolveConverseWebMode } from '../app/frontend-routing.js';
import { createAnswerFilter, publicAnswer } from '../api/_lib/answer-visibility.js';
import chatHandler, { __test as chatApi } from '../api/chat-groq.js';
import { runResearch } from '../api/_lib/research-engine.js';
import { resetTokenBudgetState } from '../api/_lib/token-budget.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const runtime = fs.readFileSync('app/legacy-runtime.js', 'utf8');
function loadFunctions(context, names) {
    vm.createContext(context);
    for (const name of names) {
        const match = new RegExp(`(?:^|\\n)([ \\t]*)(?:async )?function ${name}\\(`).exec(runtime);
        assert.ok(match, name);
        const start = match.index + (runtime[match.index] === '\n' ? 1 : 0);
        const end = runtime.indexOf(`\n${match[1]}}`, start);
        vm.runInContext(runtime.slice(start, end + match[1].length + 2), context);
    }
    return context;
}

test('UI never shows an Interrupted label, even for a genuine barge-in', () => {
    assert.doesNotMatch(runtime, /textContent\s*=\s*['"]Interrupted['"]/);
    const markTurn = runtime.slice(runtime.indexOf('function markTurnInterrupted'));
    const body = markTurn.slice(0, markTurn.indexOf('\n        function stopActiveGeneration'));
    assert.doesNotMatch(body, /createElement|appendChild|textContent/,
        'marking a turn interrupted touches internal state only, never the DOM label');
    assert.match(body, /turn\.interrupted = true/, 'internal steering/resume state preserved');
});

test('speech strips list markers across every streaming split without losing words or decimals', () => {
    const input = '1. First item.\n2. Version 3.14 works.\n\u2022 Final item.';
    for (let split = 0; split <= input.length; split++) {
        const spoken = [];
        const context = loadFunctions({
            streamingConverseSpeech: { active: true, turnId: 't1', rawBuffer: '', tagBuffer: '', queue: [], enqueuedSegments: [] },
            getConversationTurn: () => null,
            logLatencyTrace() {},
            processStreamingSpeechQueue() { spoken.push(...context.streamingConverseSpeech.queue.splice(0)); }
        }, ['splitReadableSentences', 'sanitizeTextForConverseSpeech', 'splitConverseSpeechSegments', 'feedStreamingConverseDelta', 'finishStreamingConverseSpeech']);
        context.feedStreamingConverseDelta(input.slice(0, split), 't1');
        context.feedStreamingConverseDelta(input.slice(split), 't1');
        context.finishStreamingConverseSpeech(input, 't1');
        assert.ok(spoken.length > 0);
        assert.ok(spoken.every(segment => /[\p{L}\p{N}]/u.test(segment)), JSON.stringify(spoken));
        assert.match(spoken.join(' '), /First item/);
        assert.match(spoken.join(' '), /3 point 14/);
        assert.match(spoken.join(' '), /Final item/);
        for (const marker of ['-', '+', '*', '\u2022', '\u25e6', '\u25aa', '1.', '2)']) {
            assert.equal(context.sanitizeTextForConverseSpeech(`${marker} `), '', marker);
        }
        assert.equal(context.sanitizeTextForConverseSpeech('The dot product is 3.14.'), 'The dot product is 3 point 14.');
    }
});

test('late speech callbacks cannot start or mutate a replacement speech queue', () => {
    const utterances = [];
    const context = loadFunctions({
        console, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {},
        streamingConverseSpeech: { active: true, turnId: 'old', queue: ['Old answer.'], spokenSegments: [], enqueuedSegments: [] },
        activeConverseUtterances: new Set(), activeConverseSpeechUtterance: null,
        window: { SpeechSynthesisUtterance: function () {}, speechSynthesis: { speak: utterance => utterances.push(utterance) },
            JarvisSpeechInput: { pauseForSpeech() {} }, JarvisInteractionState: { transition() {}, touch() {} } },
        setConverseUiState() {}, createConverseUtterance: text => ({ text }),
        logLatencyTrace() {}, showConverseSpeechUnlockPrompt() {}, unlockConverseSpeechFromGesture: () => true
    }, ['processStreamingSpeechQueue']);
    context.processStreamingSpeechQueue();
    assert.equal(utterances.length, 1);
    context.streamingConverseSpeech = { active: true, turnId: 'new', queue: ['New topic.'], isPlaying: true, spokenSegments: [] };
    const current = { text: 'New topic.' };
    context.activeConverseSpeechUtterance = current;
    utterances[0].onend(); utterances[0].onerror();
    assert.equal(context.streamingConverseSpeech.queue.length, 1);
    assert.equal(context.streamingConverseSpeech.spokenSegments.length, 0);
    assert.equal(context.activeConverseSpeechUtterance, current);
    assert.equal(utterances.length, 1);
});

function workletHarness() {
    let Ctor;
    class Base { constructor() { this.sent = []; this.port = { postMessage: msg => this.sent.push(msg) }; } }
    vm.runInNewContext(fs.readFileSync('app/converse-vad-worklet.js', 'utf8'), {
        AudioWorkletProcessor: Base, sampleRate: 16000, registerProcessor: (_name, type) => { Ctor = type; }, Float32Array, Int16Array
    });
    return new Ctor({ processorOptions: { sourceSampleRate: 16000, gateOpen: true, interruptible: true, endOfSpeechSilenceMs: 500 } });
}
function feedFrames(processor, ms, amplitude = 0) {
    for (let frame = 0; frame < ms / 20; frame++) {
        const samples = Float32Array.from({ length: 320 }, (_, i) => amplitude * Math.sin(2 * Math.PI * 180 * (i + frame * 320) / 16000));
        processor.process([[samples]]);
    }
}

test('worklet confirms sustained interruption, rejects clicks, and preserves opening audio across modes', () => {
    const processor = workletHarness();
    feedFrames(processor, 80, 0.15); feedFrames(processor, 500);
    assert.equal(processor.sent.filter(message => message.type === 'speech-start').length, 0);
    // TTS state: 220ms of loud audio is speaker-echo length and must
    // not self-interrupt; sustained voice past the 450ms floor does.
    feedFrames(processor, 220, 0.15);
    assert.equal(processor.sent.filter(message => message.type === 'speech-start').length, 0);
    feedFrames(processor, 320, 0.15);
    assert.equal(processor.sent.filter(message => message.type === 'speech-start').length, 1);
    processor.port.onmessage({ data: { type: 'gate', open: true, preserveSpeech: true, interruptible: false } });
    feedFrames(processor, 300, 0.15); feedFrames(processor, 600);
    const segments = processor.sent.filter(message => message.type === 'speech-segment');
    assert.equal(segments.length, 1);
    assert.ok(segments[0].voicedMs >= 480, 'Opening speech must survive cancellation');
    assert.ok(segments[0].pcm16.some(sample => sample !== 0));
});

test('Converse holds candidate without cancelling, cancels only on confirmed speech-start before STT, steering held until press', async () => {
    const machine = createInteractionStateMachine();
    const order = [], submissions = [];
    let node, acquisitions = 0, controller, failStt = false;
    class Context {
        constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
        addEventListener() {} removeEventListener() {} resume() { return Promise.resolve(); } close() {}
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class Node {
        constructor() { node = this; this.messages = []; this.port = { postMessage: msg => this.messages.push(msg) }; }
        connect() {} disconnect() {}
    }
    controller = createConverseController({
        stateMachine: machine, AudioContext: Context, AudioWorkletNode: Node, frameStallMs: 0, maxSttRetries: 0,
        acquireMicrophone: async () => {
            acquisitions++;
            const track = { readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} };
            return { active: true, getAudioTracks: () => [track], getTracks: () => [track] };
        },
        onInterrupt() { order.push('cancel'); controller.setProcessing(false); },
        fetch: async () => {
            order.push('stt');
            return failStt ? Response.json({ success: false }, { status: 502 })
                : Response.json({ success: true, text: 'Actually focus on cheaper options' });
        },
        onFinal: (text, meta) => { submissions.push({ text, meta }); machine.transition('LISTENING'); }
    });
    try {
        await controller.start();
        const session = controller.getState().sessionId;
        for (let turn = 0; turn < 2; turn++) {
            machine.transition('SPEAKING'); controller.pauseForSpeech();
            node.port.onmessage({ data: { type: 'speech-candidate', candidateState: 'tts', voicedRmsP90: 0.03, nearFrames: 3 } });
            assert.equal(controller.getState().candidateHold, true);
            assert.equal(order.filter(item => item === 'cancel').length, turn, 'candidate hold must not cancel generation');
            node.port.onmessage({ data: { type: 'speech-start' } });
            assert.equal(controller.getState().capturingInterruption, true);
            assert.equal(order.at(-1), 'cancel');
            assert.equal(order.filter(item => item === 'stt').length, turn);
            assert.equal(controller.getAudioSession().isGateOpen(), true);
            node.port.onmessage({ data: { type: 'speech-segment', pcm16: new Int16Array(16000).fill(2000), sampleRate: 16000, durationMs: 1000, voicedMs: 600, peak: 0.2, meanRms: 0.06 } });
            await wait(20);
            assert.equal(submissions.length, turn, 'steering held, not in chat yet');
            assert.equal(controller.endpointNow(), true, 'reactor press sends steering');
            await wait(20);
            assert.equal(submissions.length, turn + 1);
            assert.equal(submissions[turn].meta.sessionId, session);
            assert.match(submissions[turn].text, /cheaper options/);
            controller.resumeListening();
        }
        assert.deepEqual(order, ['cancel', 'stt', 'cancel', 'stt']);
        assert.equal(acquisitions, 1);
        failStt = true;
        machine.transition('SPEAKING'); controller.pauseForSpeech();
        node.port.onmessage({ data: { type: 'speech-start' } });
        node.port.onmessage({ data: { type: 'speech-segment', pcm16: new Int16Array(16000).fill(2000), sampleRate: 16000, durationMs: 1000, voicedMs: 600, peak: 0.2, meanRms: 0.06 } });
        await wait(20);
        assert.equal(controller.getState().listening, true, 'Failed interruption transcription must return to listening');
        assert.equal(submissions.length, 2);
        controller.stop({ mute: true });
        node.port.onmessage({ data: { type: 'speech-start' } });
        assert.equal(order.length, 6);
    } finally { controller.stop({ disableConverse: true }); machine.endSession(); }
});

test('MediaRecorder confirms interruption without restarting or losing opening audio', async () => {
    let level = 0, starts = 0, speechStarts = 0;
    const segments = [];
    class Recorder {
        static isTypeSupported() { return true; }
        constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
        start() { this.state = 'recording'; starts++; }
        stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(512)]) }); this.onstop?.(); }
    }
    const fallback = createMediaRecorderFallback({
        stream: { active: true }, MediaRecorder: Recorder,
        analyserNode: { fftSize: 1024, getFloatTimeDomainData: samples => samples.fill(level) },
        endOfSpeechSilenceMs: 100,
        onSpeechStart() { speechStarts++; fallback.setGate(true, { interruptible: false, preserveSpeech: true }); },
        onSegment: segment => segments.push(segment)
    });
    try {
        fallback.setGate(true, { interruptible: true }); fallback.start();
        fallback.setTtsReference({ active: true, rms: 0.05 });
        level = 0.1;
        // While TTS reference is loud, promotion requires ~450ms sustained
        // voice so speaker echo does not self-interrupt the reply.
        await wait(300); assert.equal(speechStarts, 0);
        await wait(320); assert.equal(speechStarts, 1); assert.equal(starts, 1);
        level = 0; await wait(160);
        assert.equal(segments.length, 1); assert.ok(segments[0].voicedMs >= 250);
    } finally { fallback.dispose(); }
});

test('reply style matches between streamed and completed answers while evidence stays verbatim', () => {
    const text = 'First\u2014second.\n```js\nconst n = -3.14;\n```';
    const source = { quote: 'First\u2014second.', title: 'Original\u2014title' };
    for (let split = 0; split <= text.length; split++) {
        const filter = createAnswerFilter();
        const streamed = filter.push(text.slice(0, split)) + filter.push(text.slice(split)) + filter.flush();
        const result = publicAnswer({ response: text, text, content: text, answer: text, facts: [source], sources: [source] });
        assert.equal(streamed, normalizeReplyText(text));
        for (const field of ['response', 'text', 'content', 'answer']) assert.equal(result[field], streamed);
        assert.equal(result.facts[0].quote, source.quote); assert.equal(result.sources[0].title, source.title);
        assert.match(streamed, /const n = -3\.14/);
    }
});

test('normal chat removes em dashes in JSON and SSE deltas and canonical completion', async () => {
    const saved = { ...process.env }, originalFetch = globalThis.fetch;
    process.env.GROQ_API_KEY = 'test-voice-style';
    delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_API_KEY;
    try {
        for (const stream of [false, true]) {
            resetTokenBudgetState(); chatApi.resetModelAvailabilityCache();
            globalThis.fetch = async input => {
                if (!String(input).includes('api.groq.com')) return Response.json({});
                return stream ? new Response('data: {"choices":[{"delta":{"content":"A clear"}}]}\n\ndata: {"choices":[{"delta":{"content":"\u2014"}}]}\n\ndata: {"choices":[{"delta":{"content":"answer."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
                    : Response.json({ choices: [{ message: { content: 'A clear\u2014answer.' }, finish_reason: 'stop' }] });
            };
            const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.89' }, body: { message: 'Say one short greeting.', stream, webMode: 'off', useLlmRouter: false } });
            const res = Object.assign(new EventEmitter(), { chunks: [], statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; }, json(payload) { this.data = payload; return this; }, write(chunk) { this.chunks.push(chunk); }, end() { this.writableEnded = true; } });
            await chatHandler(req, res);
            assert.equal(res.statusCode, 200);
            const output = stream ? res.chunks.join('') : res.data.response;
            assert.doesNotMatch(output, /\u2014/); assert.match(output, /A clear-answer/);
        }
    } finally {
        globalThis.fetch = originalFetch;
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
        chatApi.resetModelAvailabilityCache(); resetTokenBudgetState();
    }
});

test('research removes em dashes after validation and before streaming while retaining original evidence', async () => {
    resetTokenBudgetState();
    const quote = 'Orbital telescope calibration uses a reference star\u2014a stable reference for detector measurements.';
    const events = [];
    const result = await runResearch('How does orbital telescope calibration work?', { finalOnly: true, onEvent: (event, data) => events.push([event, data]) }, {
        plan: async query => ({ query, queries: [query], ambiguous: false }),
        search: async () => [{ title: 'Orbital telescope calibration', url: 'https://science.example.com/calibration', description: quote, snippet: quote, fullArticleText: quote, pageFetched: true, evidenceLevel: 'structured_claim', qualitySignals: ['free_public_api'] }],
        extract: async () => null,
        generate: async ({ sources, requirements }) => ({ facts: [{ id: 'f1', requirementId: requirements[0].id, sourceId: sources[0].id, value: quote, quote }], gaps: [] })
    });
    assert.ok(result.facts.length > 0, JSON.stringify(result.research)); assert.equal(result.facts[0].quote, quote);
    assert.doesNotMatch(result.content, /\u2014/);
    assert.equal(events.filter(([event]) => event === 'token').map(([, data]) => data.token).join(''), result.content);
});

test('Converse allows deliberate search commands without treating casual mentions as commands', () => {
    for (const prompt of ['Prithviraju Venkataraman', 'What happened today?', 'What does search the web mean?', 'Web search is slow today.', 'Compare AWS and Azure documentation']) {
        assert.equal(resolveConverseWebMode(prompt, 'auto'), 'off', prompt);
    }
    for (const prompt of ['Could you search the web for William Blake?', 'Hey Jarvis, look that up on the internet', '/search eclipse dates', 'இணையத்தில் தேடுங்கள்']) {
        assert.equal(resolveConverseWebMode(prompt, 'auto'), 'force', prompt);
    }
    assert.equal(resolveConverseWebMode('Find eclipse dates', 'force'), 'force');
    assert.equal(resolveConverseWebMode('Explain eclipses without using the web.', 'force'), 'off');
});

test('text and voice recognize one-turn searches, freshness and explicit opt-outs', () => {
    for (const [prompt, subject] of [
        ['Um, can you please trigger the web search for orbital mirrors?', 'orbital mirrors?'],
        ['Could you check online for lunar eclipses, please?', 'lunar eclipses'],
        ['Orbital mirrors, please search the web.', 'Orbital mirrors'],
        ['Please look it up on the internet', ''],
        ['Web search: lunar eclipses', 'lunar eclipses'],
        ['/search lunar eclipses', 'lunar eclipses']
    ]) {
        assert.equal(parseWebSearchDirective(prompt)?.query, subject, prompt);
        assert.equal(requiresTurnSearch(prompt, 'auto'), true, prompt);
        assert.equal(resolveConverseWebMode(prompt, 'auto'), 'force', prompt);
    }
    for (const q of ['Latest telescope research', 'Any updates on the launch?', 'News about orbital mirrors', 'What’s new in astronomy?', 'Latest?']) {
        assert.equal(requiresTurnSearch(q, 'auto'), true, q);
        assert.equal(resolveConverseWebMode(q, 'auto'), 'force', q);
        assert.equal(resolveConverseWebMode(q, 'off'), 'off', q);
    }
    for (const q of ['No web search, what is the latest?', 'Do not check online for the latest', 'Latest news without browsing the web']) {
        assert.equal(resolveConverseWebMode(q, 'force'), 'off', q);
    }
    for (const q of ['Explain the latest common ancestor', 'Translate "search the web"', 'What was my latest message?', 'I finished my latest project.']) {
        assert.equal(requiresTurnSearch(q, 'auto'), false, q);
        assert.equal(resolveConverseWebMode(q, 'auto'), 'off', q);
    }
});

test('search intent distinguishes mentions, identity, and concrete information requests', () => {
    const cases = {
        conversation: ['Jordan Mercer', 'I met Jordan Mercer today.', 'Weather is lovely today.', 'What do you think about the weather today?', 'What happened today?', 'What did I tell you about Jordan Mercer?', 'Who is she?', 'Web search is slow today.'],
        assistant: ['JARVIS', 'Hey, Jarvis!', 'Who is JARVIS?', 'What is your name?', 'Why is JARVIS searching the web?', 'How does JARVIS Web Search work?'],
        factual: ['Who is Ada Lovelace?', 'What did Ada Lovelace write?', 'Who is JARVIS in Iron Man?', 'Find the film called “News Today”', 'இந்த வரிகள் எந்த நூலில் வருகின்றன?', 'Indha varigal endha paattu la varum?'],
        fresh: ['What is the news today?', 'Weather in Chennai', 'Hotels near Central Park', 'Bitcoin price right now', 'Are there flights from Chennai to London tomorrow?'],
        explicit: ['Could you search the web for Jarvis Cocker?', 'Hey Jarvis, look that up on the internet', 'How does dark matter affect galaxies? Include reliable sources'],
        offline: ['Do not search the web. Explain eclipses.']
    };
    for (const [intent, prompts] of Object.entries(cases)) {
        for (const prompt of prompts) assert.equal(classifyLookupIntent(prompt), intent, prompt);
    }
    assert.equal(decideFrontendRoute('Jordan Mercer', { webMode: 'auto' }).requiresSources, false);
    assert.equal(decideFrontendRoute("I'm tired today", { webMode: 'auto', activeThread: { entity: 'Tesla' } }).requiresSources, false);
    assert.equal(decideFrontendRoute('Good night!', { webMode: 'auto' }).requiresSources, false);
    assert.equal(resolveConverseWebMode('Who is JARVIS?', 'force'), 'off');
});

test('Converse skips external retrieval for bare names, profiles and current questions in JSON and SSE', async t => {
    t.mock.method(console, 'info', () => {});
    const saved = { ...process.env };
    process.env.GROQ_API_KEY = 'converse-model-fixture';
    process.env.LIVE_RETRIEVAL_ENABLED = 'true';
    process.env.JARVIS_PUBLIC_FACT_SEARCH = 'true';
    delete process.env.GROQ_API_KEYS;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    t.after(() => {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
        chatApi.resetModelAvailabilityCache();
        resetTokenBudgetState();
    });
    let index = 110;
    const cases = [
        ['Prithviraju Venkataraman', 'auto'],
        ['Who is JARVIS?', 'auto'],
        ['I met Jordan Mercer today.', 'auto'],
        ['Who is the author Jane Austen?', 'off'],
        ['Compare AWS and Azure API documentation', 'auto'],
        // Fresh requests trigger search in Converse Auto (2026-12-24 policy);
        // the same prompt with Web Off must stay model-only.
        ['What is the weather in Tokyo today?', 'off'],
        ['Search the web for eclipse dates', 'off'],
        ['Do not search the web. Tell me about Jane Austen.', 'auto']
    ];
    const hosts = [];
    t.mock.method(globalThis, 'fetch', async (input, init) => {
        const host = new URL(input).hostname;
        hosts.push(host);
        if (host !== 'api.groq.com') return Response.json({}, { status: 503 });
        if (String(init.body).includes('centralized semantic router')) {
            // Router decides: direct, no retrieval, no escalation; the
            // opt-out wording is carried as userDirective by the router.
            return Response.json({ choices: [{ message: { content: JSON.stringify({
                intent: 'converse direct', strategy: 'direct_chat', answerScope: 'overview',
                requiredTools: [], retrievalRequired: false, escalationAllowed: false,
                userDirective: String(init.body).includes('Do not search') ? 'opt_out' : 'none',
                evidence: { required: false, mode: 'model_knowledge', claim: '', facets: [], sourcePolicy: 'none' },
                standaloneQuery: 'converse fixture', searchQueries: []
            }) }, finish_reason: 'stop' }] });
        }
        const answer = 'Here is a model-only answer.';
        if (!JSON.parse(init.body).stream) return Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] });
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, {
            headers: { 'content-type': 'text/event-stream' }
        });
    });
    for (const [message, webMode] of cases) {
        for (const stream of [false, true]) {
            hosts.length = 0;
            resetTokenBudgetState();
            const req = Object.assign(new EventEmitter(), {
                method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: `127.0.0.${index++}` },
                body: { message, webMode, stream, voiceMode: true, preferences: { selectedModel: 'openai/gpt-oss-120b' } }
            });
            const res = Object.assign(new EventEmitter(), {
                chunks: [], statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; },
                json(payload) { this.data = payload; return this; }, write(chunk) { this.chunks.push(chunk); },
                end() { this.writableEnded = true; }
            });
            await chatHandler(req, res);
            assert.equal(res.statusCode, 200, message);
            assert.ok(!hosts.some(host => host !== 'api.groq.com'), `${message} fetched ${hosts.join(', ')}`);
            if (message === cases[0][0] || message === cases[1][0]) {
                assert.match(stream ? res.chunks.join('') : res.data?.response || '', /model-only answer/, message);
                assert.ok(hosts.length, message);
            }
        }
    }
});

test('Converse echo guardrails and company funding / controversy live routing work accurately', () => {
    assert.ok(CONVERSE_VAD_DEFAULTS.noiseMultiplierOnset >= 2.5, 'noiseMultiplierOnset must suppress background noise');
    assert.ok(CONVERSE_VAD_DEFAULTS.postTtsEchoSuppressionMs >= 200, 'postTtsEchoSuppressionMs must filter tail speaker echo');
    assert.ok(CONVERSE_VAD_DEFAULTS.interruptSpeechMs <= 220, 'interruptSpeechMs must remain responsive to real barge-in');
    assert.ok(CONVERSE_VAD_DEFAULTS.minSpeechDurationMs <= 220, 'minSpeechDurationMs must allow crisp short spoken replies');

    for (const q of [
        'Did Acme Robotics raise funding recently?',
        'What is the latest valuation and funding of Acme Labs?',
        'How much has Stripe raised in Series funding?',
        'Any recent controversies surrounding Acme Corp?'
    ]) {
        const route = decideFrontendRoute(q, { webMode: 'auto' });
        assert.equal(route.requiresSources, true, `Expected live sources for: ${q}`);
        assert.equal(resolveConverseWebMode(q, 'auto'), q.includes('latest') ? 'force' : 'off', q);
    }
    assert.equal(classifyLookupIntent('What are the latest controversies involving Elon Musk?'), 'fresh');
    assert.equal(classifyLookupIntent('What is the current valuation of SpaceX?'), 'fresh');
});


test('Converse Turn 2 stays responsive to normal speech after speaker bleed during interruptible TTS mode', () => {
    const processor = workletHarness();
    processor.port.onmessage({ data: { type: 'gate', open: true, interruptible: false } });
    feedFrames(processor, 240, 0.004);
    assert.equal(processor.sent.filter(m => m.type === 'speech-segment').length, 0);

    // Assistant TTS plays in interruptible mode with moderate speaker bleed at the mic (below 2.8x barge-in threshold)
    processor.port.onmessage({ data: { type: 'gate', open: true, interruptible: true, echoSuppressionMs: 220 } });
    feedFrames(processor, 1400, 0.032);
    assert.equal(processor.sent.filter(m => m.type === 'speech-segment').length, 0, 'Speaker bleed must not trigger interruption');

    // Return to Turn 2 normal listening and speak at normal microphone volume
    processor.port.onmessage({ data: { type: 'gate', open: true, interruptible: false, echoSuppressionMs: 220, preserveSpeech: true } });
    feedFrames(processor, 260, 0.002);
    feedFrames(processor, 420, 0.04);
    feedFrames(processor, 600, 0.002);
    const segments = processor.sent.filter(m => m.type === 'speech-segment');
    assert.equal(segments.length, 1, 'Turn 2 normal human voice must trigger VAD cleanly without poisoned noise floor');
    assert.ok(segments[0].voicedMs >= 260);
});


test('Converse controller auto-heals listening gate on LISTENING state transitions across unlimited turns', async () => {
    const machine = createInteractionStateMachine();
    let gateOpen = false;
    let lastOpts = null;
    const mockAudioSession = {
        activateFromGesture: async () => ({ ok: true, mode: 'worklet', audioContextState: 'running', streamId: 's1' }),
        resumeFromGesture: async () => true,
        verifyAndRepairHealth: async () => true,
        setGate: (open, opts = {}) => { gateOpen = Boolean(open); lastOpts = opts; },
        isGateOpen: () => gateOpen,
        isActive: () => true,
        getHealthSnapshot: () => ({ pipelineMode: 'worklet' }),
        updateVadConfig: () => {},
        teardown: () => { gateOpen = false; }
    };
    const controller = createConverseController({
        stateMachine: machine,
        audioSession: mockAudioSession,
        AudioContext: function () {},
        acquireMicrophone: async () => ({ getAudioTracks: () => [{ readyState: 'live' }] }),
        fetch: async () => Response.json({ success: true, text: 'hello' })
    });
    await controller.start({ converse: true });
    assert.equal(gateOpen, true);

    // Simulate interruption/closed gate left behind before transition back to LISTENING
    controller.pauseForSpeech();
    assert.equal(lastOpts?.interruptible, true);
    gateOpen = false;
    machine.transition('SPEAKING');
    machine.transition('LISTENING', { metadata: { reason: 'speech_finished' } });
    assert.equal(gateOpen, true, 'Transitioning to LISTENING must auto-open closed listening gate');
    assert.equal(lastOpts?.interruptible, undefined, 'Transitioning to LISTENING must clear interruptible mode');
    controller.stop({ disableConverse: true, cancelled: true });
});


test('cleanSpeechFillers preserves self-correction and steering cues when preserveSteering is enabled', () => {
    assert.equal(cleanSpeechFillers('basically this is literally awesome actually'), 'This is awesome');
    assert.equal(
        cleanSpeechFillers('uh no, i mean, actually compare React with Svelte', { preserveSteering: true }),
        'No, i mean, actually compare React with Svelte'.replace('i mean', 'I mean')
    );
    assert.equal(
        cleanSpeechFillers('um yeah wait actually use Python instead', { preserveSteering: true }),
        'Yeah wait actually use Python instead'
    );
});

test('Converse controller uses quiet 1x threshold during THINKING, 2.8x during SPEAKING, and joins human pause fragments', async () => {
    const machine = createInteractionStateMachine();
    let gateOptsHistory = [];
    let node;
    class Context {
        constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
        addEventListener() {} removeEventListener() {} resume() { return Promise.resolve(); } close() {}
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class Node {
        constructor() { node = this; this.port = { postMessage: msg => { if (msg?.type === 'gate') gateOptsHistory.push(msg); } }; }
        connect() {} disconnect() {}
    }
    const sttTexts = ['Compare React and.', 'Vue.'];
    const submissions = [];
    const controller = createConverseController({
        stateMachine: machine,
        AudioContext: Context,
        AudioWorkletNode: Node,
        frameStallMs: 0,
        maxSttRetries: 0,
        evaluateTurnCompleteness,
        continuationGraceMs: 200,
        acquireMicrophone: async () => {
            const track = { readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} };
            return { active: true, getAudioTracks: () => [track], getTracks: () => [track] };
        },
        onInterrupt() {},
        fetch: async () => Response.json({ success: true, text: sttTexts.shift() || 'Done' }),
        onFinal: text => { submissions.push(text); machine.transition('LISTENING'); }
    });
    try {
        await controller.start({ converse: true });
        // During silent THINKING phase before TTS starts, interruptible must stay false for effortless quiet steering
        machine.transition('SUBMITTING');
        machine.transition('THINKING');
        controller.setProcessing(true);
        assert.equal(gateOptsHistory.at(-1)?.interruptible, false);
        // Once TTS starts (pauseForSpeech), interruptible upgrades to true (2.8x echo floor)
        controller.pauseForSpeech();
        assert.equal(gateOptsHistory.at(-1)?.interruptible, true);
        controller.setProcessing(false);
        machine.transition('LISTENING');
        controller.resumeListening({ afterSpeech: true, ignoreProcessing: true });

        // Fragment 1 ('Compare React and') pauses briefly -> waits without submitting yet
        const segPayload = { type: 'speech-segment', pcm16: new Int16Array(16000).fill(2000), sampleRate: 16000, durationMs: 900, voicedMs: 500, peak: 0.2, meanRms: 0.06 };
        node.port.onmessage({ data: segPayload });
        await wait(30);
        assert.equal(submissions.length, 0, 'fragment held for continuation, no timer');
        // User continues ('Vue') -> cancels grace timer and merges into single coherent prompt
        node.port.onmessage({ data: { type: 'speech-start' } });
        node.port.onmessage({ data: segPayload });
        await wait(30);
        assert.deepEqual(submissions, [], 'merged transcript still held');
        assert.equal(controller.endpointNow(), true);
        await wait(30);
        assert.deepEqual(submissions, ['Compare React and Vue.']);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
        machine.endSession();
    }
});

test('Voice Converse streaming uses flagship standard LLM capability (not tiny 20b) for substantive questions', async t => {
    t.mock.method(console, 'info', () => {});
    const saved = { ...process.env };
    process.env.GROQ_API_KEY = 'converse-parity-fixture';
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    t.after(() => {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
        chatApi.resetModelAvailabilityCache();
        resetTokenBudgetState();
    });
    chatApi.resetModelAvailabilityCache(); resetTokenBudgetState();
    const seenBodies = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
        seenBodies.push(JSON.parse(init.body));
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Self-attention weighs relationships between every pair of tokens in parallel.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, {
            headers: { 'content-type': 'text/event-stream' }
        });
    });
    const req = Object.assign(new EventEmitter(), {
        method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.145' },
        body: { message: 'Compare transformer self-attention versus recurrent neural networks and explain their key architectural tradeoffs.', stream: true, voiceMode: true, webMode: 'off', useLlmRouter: false, preferences: { selectedModel: 'auto' } }
    });
    const res = Object.assign(new EventEmitter(), {
        chunks: [], statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
        write(c) { this.chunks.push(c); }, end() { this.writableEnded = true; }
    });
    await chatHandler(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(seenBodies.length, 1);
    assert.equal(seenBodies[0].model, 'openai/gpt-oss-120b', 'Substantive spoken questions must not downgrade to 20b');
    const sysPrompt = String(seenBodies[0].messages?.[0]?.content || '');
    assert.match(sysPrompt, /VOICE CONVERSE MODE:/);
    assert.doesNotMatch(sysPrompt, /2-4 crisp sentences/);
});

test('Thinking-phase bargeIn rejects brief ambient noise bursts while keeping sustained interruption responsive, and TTS retries default voice on error', () => {
    const processor = workletHarness();
    processor.port.onmessage({ data: { type: 'gate', open: true, interruptible: false, bargeIn: 'thinking' } });
    // Brief 60ms burst during THINKING must NOT false-trigger interruption
    feedFrames(processor, 60, 0.08);
    feedFrames(processor, 200, 0.001);
    assert.equal(processor.sent.filter(m => m.type === 'speech-start').length, 0, 'Brief burst during THINKING must not interrupt');
    // Sustained 220ms spoken steer during THINKING triggers cleanly
    feedFrames(processor, 220, 0.08);
    assert.equal(processor.sent.filter(m => m.type === 'speech-start').length, 1, 'Real speech during THINKING must steer cleanly');

    // TTS fallback retry with default OS voice (voice = null) when custom voice errors
    const spokenVoices = [];
    const ctx = loadFunctions({
        console, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {},
        converseRemoteVoiceBroken: false,
        streamingConverseSpeech: { active: true, turnId: 't_voice', queue: ['Hello there.'], spokenSegments: [], enqueuedSegments: [] },
        activeConverseUtterances: new Set(), activeConverseSpeechUtterance: null,
        window: {
            SpeechSynthesisUtterance: function () {},
            speechSynthesis: {
                speak: u => {
                    spokenVoices.push(u.voice);
                    if (u.voice) setTimeout(() => u.onerror?.({ error: 'synthesis-failed' }), 0);
                    else { u.onstart?.(); u.onend?.(); }
                }
            },
            JarvisSpeechInput: { pauseForSpeech() {}, resumeListening() {} },
            JarvisInteractionState: { transition() {}, touch() {} }
        },
        setConverseUiState() {}, toggleSendButton() {},
        createConverseUtterance: text => ({ text, voice: { name: 'Flaky Voice', localService: false } }),
        logLatencyTrace() {}, showConverseSpeechUnlockPrompt() {}, unlockConverseSpeechFromGesture: () => true
    }, ['processStreamingSpeechQueue']);
    // Trigger sync via inline override of setTimeout so onerror fires deterministically
    ctx.window.speechSynthesis.speak = u => {
        spokenVoices.push(u.voice ? u.voice.name : null);
        if (u.voice) u.onerror?.({ error: 'synthesis-failed' });
        else { u.onstart?.(); u.onend?.(); }
    };
    ctx.processStreamingSpeechQueue();
    assert.deepEqual(spokenVoices, ['Flaky Voice', null]);
    assert.equal(ctx.converseRemoteVoiceBroken, true);
});


test('Worklet emits 40ms telemetry, speech-tentative at ~60ms during interruptible playback, and cancels on short cough', () => {
    const processor = workletHarness();
    processor.port.onmessage({ data: { type: 'gate', open: true, interruptible: true } });
    // 200ms = 10 frames @ 20ms -> at 40ms cadence (every 2 frames) expect 5 telemetry events
    feedFrames(processor, 200, 0.001);
    const quietTelemetry = processor.sent.filter(m => m.type === 'telemetry');
    assert.equal(quietTelemetry.length, 5, 'Expected 40ms telemetry cadence (25 Hz)');

    // Brief 60ms burst during interruptible playback emits speech-tentative, then cancels on silence without hard speech-start
    processor.sent.length = 0;
    feedFrames(processor, 60, 0.14);
    assert.equal(processor.sent.filter(m => m.type === 'speech-tentative').length, 1);
    assert.equal(processor.sent.filter(m => m.type === 'speech-start').length, 0);
    // 300ms gap tolerance (natural inter-word pause) before reject.
    feedFrames(processor, 400, 0.001);
    assert.equal(processor.sent.filter(m => m.type === 'speech-tentative-cancelled').length, 1);
    assert.equal(processor.sent.filter(m => m.type === 'speech-start').length, 0);
});

test('Converse controller handles soft-pause, 503 retry, 429 Retry-After, and mid-interruption backchannel resume without blocking normal yes', async () => {
    const { isBackchannelOnlyTranscript, parseRetryAfterMs } = await import('../app/converse-controller.js');
    assert.equal(isBackchannelOnlyTranscript('yeah'), true);
    assert.equal(isBackchannelOnlyTranscript('mm-hmm.'), true);
    assert.equal(isBackchannelOnlyTranscript('no wait tell me more'), false);
    assert.equal(isBackchannelOnlyTranscript('go on'), false);
    assert.equal(parseRetryAfterMs('5'), 5000);
    assert.equal(parseRetryAfterMs('60'), 15000);
    assert.equal(parseRetryAfterMs('0'), 1000);
    assert.equal(parseRetryAfterMs(''), 2500);

    const machine = createInteractionStateMachine();
    let node;
    const events = [];
    const submitted = [];
    class Context {
        constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
        addEventListener() {} removeEventListener() {} resume() { return Promise.resolve(); } close() { return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class Node {
        constructor() { node = this; this.port = { postMessage() {} }; }
        connect() {} disconnect() {}
    }
    let fetchPlan = [];
    const ctrl = createConverseController({
        stateMachine: machine,
        AudioContext: Context,
        AudioWorkletNode: Node,
        frameStallMs: 0,
        maxSttRetries: 1,
        continuationGraceMs: 0,
        acquireMicrophone: async () => {
            const track = { readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} };
            return { active: true, getAudioTracks: () => [track], getTracks: () => [track] };
        },
        onTentativeInterrupt: () => events.push('soft_pause'),
        onTentativeInterruptCancelled: () => events.push('soft_resume'),
        onInterrupt: () => events.push('hard_interrupt'),
        onBackchannelResume: text => { events.push(`backchannel:${text}`); return true; },
        fetch: async () => fetchPlan.shift()(),
        onFinal: text => { submitted.push(text); machine.transition('LISTENING'); }
    });
    const segPayload = { type: 'speech-segment', pcm16: new Int16Array(16000).fill(2000), sampleRate: 16000, durationMs: 900, voicedMs: 500, peak: 0.2, meanRms: 0.06 };
    try {
        await ctrl.start({ converse: true });
        // 1) Tentative onset soft-pauses and cancels cleanly
        ctrl.pauseForSpeech();
        node.port.onmessage({ data: { type: 'speech-tentative', rms: 0.1 } });
        node.port.onmessage({ data: { type: 'speech-tentative-cancelled' } });
        assert.deepEqual(events, ['soft_pause', 'soft_resume']);

        // 2) Confirmed interruption + backchannel 'yeah' resumes instead of submitting, after retrying transient 503
        fetchPlan = [
            () => new Response('gateway unavailable', { status: 503 }),
            () => Response.json({ success: true, text: 'yeah' })
        ];
        node.port.onmessage({ data: { type: 'speech-start' } });
        node.port.onmessage({ data: segPayload });
        await wait(240);
        assert.equal(submitted.length, 0, 'Backchannel during interruption must not submit a bogus prompt');
        assert.ok(events.includes('hard_interrupt'));
        assert.ok(events.includes('backchannel:yeah'));

        // 3) Normal turn (NOT interrupting) saying 'yes' MUST submit normally
        fetchPlan = [() => Response.json({ success: true, text: 'yes' })];
        machine.transition('LISTENING');
        ctrl.resumeListening({ ignoreProcessing: true });
        node.port.onmessage({ data: { type: 'speech-start' } });
        node.port.onmessage({ data: segPayload });
        await wait(50);
        assert.deepEqual(submitted, [], 'normal yes held, not blocked as backchannel');
        assert.equal(ctrl.endpointNow(), true);
        await wait(30);
        assert.deepEqual(submitted, ['yes']);

        // 4) 429 Retry-After header is honored cleanly without throwing
        fetchPlan = [() => new Response(JSON.stringify({ error: { message: 'Slow down' } }), { status: 429, headers: { 'retry-after': '4' } })];
        machine.transition('LISTENING');
        ctrl.resumeListening({ ignoreProcessing: true });
        node.port.onmessage({ data: segPayload });
        await wait(50);
        assert.equal(ctrl.getState().lastErrorMessage, 'Slow down');
    } finally {
        ctrl.stop({ disableConverse: true, cancelled: true });
        machine.endSession();
    }
});
