import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { createConverseController } from '../app/converse-controller.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';
import {
    cleanPostStopTranscript, conversePauseMsForSensitivity, evaluateTurnCompleteness, isGenuineSpeech
} from '../app/speech-input.js';
import ttsHandler, { wrapPcm16InWav } from '../api/tts.js';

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

test('held transcript accumulates across pauses and sends only on reactor press', async () => {
    const machine = createInteractionStateMachine();
    let node;
    class Context {
        constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
        addEventListener() {} removeEventListener() {} resume() { return Promise.resolve(); } close() {}
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class Node {
        constructor() { node = this; this.port = { postMessage() {} }; }
        connect() {} disconnect() {}
    }
    // Production wiring: cleanTranscript strips the trailing filler, so
    // the continuation check must also see the raw transcript.
    assert.equal(cleanPostStopTranscript('I was thinking um', { preserveSteering: true }), 'I was thinking');
    const sttTexts = ['I was thinking um', 'about Paris.', 'What is the capital of France?'];
    const submissions = [];
    const controller = createConverseController({
        stateMachine: machine,
        AudioContext: Context,
        AudioWorkletNode: Node,
        frameStallMs: 0,
        maxSttRetries: 0,
        evaluateTurnCompleteness,
        cleanTranscript: text => cleanPostStopTranscript(text, { preserveSteering: true }),
        isGenuineSpeech,
        continuationGraceMs: 400,
        acquireMicrophone: async () => {
            const track = { readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} };
            return { active: true, getAudioTracks: () => [track], getTracks: () => [track] };
        },
        fetch: async () => Response.json({ success: true, text: sttTexts.shift() || 'Done' }),
        onFinal: text => { submissions.push(text); machine.transition('LISTENING'); }
    });
    const segPayload = { type: 'speech-segment', pcm16: new Int16Array(16000).fill(2000), sampleRate: 16000, durationMs: 900, voicedMs: 500, peak: 0.2, meanRms: 0.06 };
    try {
        await controller.start({ converse: true });
        node.port.onmessage({ data: segPayload });
        await wait(60);
        assert.equal(submissions.length, 0, 'silence holds, never submits');
        assert.equal(controller.getState().hasHeldTranscript, true);
        await wait(500);
        assert.equal(submissions.length, 0, 'held transcript never auto-sends on a timer');
        node.port.onmessage({ data: { type: 'speech-start' } });
        node.port.onmessage({ data: segPayload });
        await wait(60);
        assert.equal(submissions.length, 0, 'continuation accumulates, still held');
        assert.equal(controller.endpointNow(), true, 'reactor press sends');
        await wait(40);
        assert.equal(submissions.length, 1, 'continuation merges into one turn');
        assert.match(submissions[0], /^I was thinking [Aa]bout Paris\.$/);
        // Even a complete question is held until the press.
        machine.transition('LISTENING');
        controller.resumeListening({ ignoreProcessing: true });
        node.port.onmessage({ data: { type: 'speech-start' } });
        node.port.onmessage({ data: segPayload });
        await wait(60);
        assert.equal(submissions.length, 1, 'complete question held too');
        assert.equal(controller.endpointNow(), true);
        await wait(40);
        assert.equal(submissions.length, 2);
        assert.equal(submissions[1], 'What is the capital of France?');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
        machine.endSession();
    }
});

test('pause sensitivity labels match the actual endpointing silence', () => {
    const settings = fs.readFileSync('app/features/settings-runtime.js', 'utf8');
    for (const [value, label] of [['fast', 'Fast'], ['balanced', 'Balanced'], ['patient', 'Patient']]) {
        const seconds = (conversePauseMsForSensitivity(value) / 1000).toFixed(1);
        assert.match(settings, new RegExp(`value="${value}"[^>]*>${label} \\(${seconds}s\\)`),
            `${label} label must show the real ${seconds}s silence`);
    }
    assert.equal(conversePauseMsForSensitivity('balanced'), 1100, 'balanced waits ~1.1s for a complete utterance');
});

function createMockRes() {
    const res = new EventEmitter();
    res.headers = new Map();
    res.statusCode = 200;
    res.body = null;
    res.setHeader = (k, v) => res.headers.set(String(k).toLowerCase(), v);
    res.getHeader = k => res.headers.get(String(k).toLowerCase());
    res.status = code => { res.statusCode = code; return res; };
    res.json = obj => { res.body = obj; return res; };
    res.send = buf => { res.body = buf; return res; };
    res.end = buf => { if (buf !== undefined) res.body = buf; return res; };
    return res;
}

test('TTS routes clearly non-English script text to Gemini, English stays Groq-first en-US', async t => {
    const saved = { ...process.env };
    t.after(() => {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    });
    process.env.GROQ_API_KEY = 'test-groq-key';
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    delete process.env.JARVIS_NEURAL_TTS;
    const fakeWav = wrapPcm16InWav(Buffer.alloc(320, 2), 24000);
    const fakePcmBase64 = Buffer.alloc(480, 3).toString('base64');
    const calls = [];
    let geminiBody = null;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        calls.push(String(url));
        if (String(url).includes('api.groq.com')) {
            return new Response(fakeWav, { status: 200, headers: { 'content-type': 'audio/wav' } });
        }
        geminiBody = JSON.parse(init.body);
        return Response.json({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: fakePcmBase64 } }] } }]
        });
    });

    // Client always sends language en-US; Tamil-script reply text must
    // not be synthesized by the English Groq model first.
    const resTamil = createMockRes();
    await ttsHandler({
        method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.220' },
        body: { text: 'வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்?', language: 'en-US' }
    }, resTamil);
    assert.equal(resTamil.statusCode, 200);
    assert.equal(resTamil.getHeader('x-jarvis-tts-provider'), 'gemini');
    assert.equal(resTamil.getHeader('x-jarvis-tts-language'), 'ta-IN');
    assert.equal(geminiBody.generationConfig.speechConfig.languageCode, 'ta-IN');
    assert.ok(!calls.some(url => url.includes('api.groq.com')), 'English model never sees Tamil text');

    calls.length = 0;
    const resEnglish = createMockRes();
    await ttsHandler({
        method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.221' },
        body: { text: 'Hello Prithvi, you are in Bengaluru.', language: 'en-US' }
    }, resEnglish);
    assert.equal(resEnglish.statusCode, 200);
    assert.equal(resEnglish.getHeader('x-jarvis-tts-provider'), 'groq');
    assert.equal(resEnglish.getHeader('x-jarvis-tts-language'), 'en-US');
    assert.equal(calls.length, 1, 'English reply is one Groq synthesis, no fallback spend');
});

test('browser speech fallback speaks en-US by default and the script language only when clear', () => {
    class Utterance { constructor(text) { this.text = text; } }
    const context = loadFunctions({
        SpeechSynthesisUtterance: Utterance,
        window: { JarvisSpeechInput: { getState: () => ({ language: 'en-US' }) } },
        getBestVoiceForLanguage: () => null,
        getVoicePreferences: () => ({ rate: 1 })
    }, ['detectScriptLanguage', 'createConverseUtterance']);
    assert.equal(context.detectScriptLanguage('Hello, how are you today?'), 'en-US');
    assert.equal(context.detectScriptLanguage('Hello வணக்கம் friend, how are you today?'), 'en-US',
        'a stray scripted word inside English must not flip the reply language');
    assert.equal(context.detectScriptLanguage('வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்?'), 'ta-IN');
    assert.equal(context.createConverseUtterance('Hello there.', 0, 1).lang, 'en-US');
    assert.equal(context.createConverseUtterance('வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்?', 0, 1).lang, 'ta-IN');
});

test('first complete sentence releases for synthesis while the rest still streams', () => {
    const spoken = [];
    const context = loadFunctions({
        streamingConverseSpeech: {
            active: true, turnId: 't1', rawBuffer: '', tagBuffer: '', queue: [],
            enqueuedSegments: [], spokenSegments: [], pendingSegment: '', planFlushed: false
        },
        getConversationTurn: () => null,
        logLatencyTrace() {},
        processStreamingSpeechQueue() { spoken.push(...context.streamingConverseSpeech.queue.splice(0)); }
    }, [
        'splitReadableSentences', 'sanitizeTextForConverseSpeech', 'converseOneShotMaxChars',
        'planConverseSpeechSegments', 'splitConverseSpeechSegments',
        'feedStreamingConverseDelta', 'finishStreamingConverseSpeech'
    ]);
    const first = 'Paris is the capital and the largest city of France, known worldwide for art.';
    assert.ok(first.length >= 70, `fixture releases early: ${first.length}`);
    context.feedStreamingConverseDelta(`${first} It is known for`, 't1');
    assert.deepEqual(spoken, [first], 'first audio does not wait for the whole reply');

    // A tiny opener still never releases on its own.
    spoken.length = 0;
    context.streamingConverseSpeech = {
        active: true, turnId: 't2', rawBuffer: '', tagBuffer: '', queue: [],
        enqueuedSegments: [], spokenSegments: [], pendingSegment: '', planFlushed: false
    };
    context.feedStreamingConverseDelta('Hey there. How are', 't2');
    assert.deepEqual(spoken, [], 'tiny opener held for one-shot synthesis');
});

test('live transcript never renders in chat for converse or dictation; stale row removed', () => {
    let liveRow = { remove() { liveRow = null; } };
    const chatMain = {
        dataset: { conversePinBound: '1', converseUserScrolledUp: '1' },
        scrollTop: 0, scrollHeight: 1000, clientHeight: 200,
        addEventListener() {}
    };
    const chatContainer = {
        dataset: {}, scrollTop: 0, scrollHeight: 1000, clientHeight: 200,
        appendChild(row) { liveRow = row; }
    };
    const context = loadFunctions({
        document: {
            getElementById: id => ({
                'chat-container': chatContainer,
                'chat-main': chatMain,
                'live-speech-transcription-row': liveRow
            })[id] || null,
            createElement: () => { throw new Error('must never create a live transcript row'); }
        },
        requestAnimationFrame: fn => { fn(); return 1; }
    }, ['updateLiveSpeechTranscriptionOnScreen', 'clearLiveSpeechTranscriptionOnScreen']);

    // Neither dictation nor held Converse words appear in chat.
    context.updateLiveSpeechTranscriptionOnScreen('dictated words', true, 'dictation');
    assert.equal(liveRow, null, 'stale row removed, nothing rendered');
    context.updateLiveSpeechTranscriptionOnScreen('held converse words', true, 'converse');
    assert.equal(liveRow, null, 'held transcript not in chat before reactor press');
    context.clearLiveSpeechTranscriptionOnScreen();
    assert.equal(chatMain.dataset.converseUserScrolledUp, '', 'scroll latch reset');
});
