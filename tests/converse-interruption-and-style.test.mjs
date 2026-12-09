import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createConverseController } from '../app/converse-controller.js';
import { createMediaRecorderFallback } from '../app/converse-audio-pipeline.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';
import { normalizeReplyText } from '../app/reply-style.js';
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

test('speech strips list markers across every streaming split without losing words or decimals', () => {
    const input = '1. First item.\n2. Version 3.14 works.\n\u2022 Final item.';
    for (let split = 0; split <= input.length; split++) {
        const spoken = [];
        const context = loadFunctions({
            streamingConverseSpeech: { active: true, turnId: 't1', rawBuffer: '', tagBuffer: '', queue: [], enqueuedSegments: [] },
            getConversationTurn: () => null,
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
    feedFrames(processor, 220, 0.15);
    assert.equal(processor.sent.filter(message => message.type === 'speech-start').length, 1);
    processor.port.onmessage({ data: { type: 'gate', open: true, preserveSpeech: true, interruptible: false } });
    feedFrames(processor, 300, 0.15); feedFrames(processor, 600);
    const segments = processor.sent.filter(message => message.type === 'speech-segment');
    assert.equal(segments.length, 1);
    assert.ok(segments[0].voicedMs >= 480, 'Opening speech must survive cancellation');
    assert.ok(segments[0].pcm16.some(sample => sample !== 0));
});

test('Converse cancels before STT, preserves capture across cleanup, and submits steering in the same session', async () => {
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
            node.port.onmessage({ data: { type: 'speech-start' } });
            assert.equal(controller.getState().capturingInterruption, true);
            assert.equal(order.at(-1), 'cancel');
            assert.equal(order.filter(item => item === 'stt').length, turn);
            assert.equal(controller.getAudioSession().isGateOpen(), true);
            node.port.onmessage({ data: { type: 'speech-segment', pcm16: new Int16Array(16000).fill(2000), sampleRate: 16000, durationMs: 1000, voicedMs: 600, peak: 0.2, meanRms: 0.06 } });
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
        fallback.setGate(true, { interruptible: true }); fallback.start(); level = 0.1;
        await wait(100); assert.equal(speechStarts, 0);
        await wait(240); assert.equal(speechStarts, 1); assert.equal(starts, 1);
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
