import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createConverseTtsPlayer } from '../app/converse-tts-player.js';
import { createConverseController } from '../app/converse-controller.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';
import { conversePauseMsForSensitivity } from '../app/speech-input.js';
import { CONVERSE_VAD_DEFAULTS } from '../app/converse-audio-pipeline.js';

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

function mockAudioContextClass({ state = 'running', resumeImpl, decodeImpl } = {}) {
    const sources = [];
    class MockAudioContext {
        constructor() {
            this.state = state;
            this.currentTime = 0;
            this.destination = {};
            this.sources = sources;
        }
        resume() {
            if (resumeImpl) return resumeImpl(this);
            this.state = 'running';
            return Promise.resolve();
        }
        createGain() {
            return {
                gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
                connect() {}, disconnect() {}
            };
        }
        createAnalyser() {
            return { fftSize: 512, connect() {}, disconnect() {}, getFloatTimeDomainData(buf) { buf.fill(0.1); } };
        }
        decodeAudioData(buf) {
            if (decodeImpl) return decodeImpl(buf);
            return Promise.resolve({ duration: 0.3 });
        }
        createBufferSource() {
            const src = {
                buffer: null, onended: null, connect() {}, disconnect() {},
                start() { sources.push(src); },
                stop() { this.onended?.(); }
            };
            return src;
        }
    }
    return { MockAudioContext, sources };
}

function okFetch(texts) {
    return async (_url, init) => {
        texts?.push(JSON.parse(init.body).text);
        return new Response(new ArrayBuffer(100), {
            status: 200, headers: { 'content-type': 'audio/wav', 'x-jarvis-tts-provider': 'groq' }
        });
    };
}

function mockSessionController({ machine, fetchImpl, onInterim, onFinal, preview = {} }) {
    let node;
    class Context {
        constructor() {
            this.state = 'running'; this.sampleRate = 16000; this.destination = {};
            this.audioWorklet = { addModule: async () => {} };
        }
        addEventListener() {} removeEventListener() {}
        resume() { return Promise.resolve(); } close() {}
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class Node {
        constructor() { node = this; this.messages = []; this.port = { postMessage: msg => this.messages.push(msg) }; }
        connect() {} disconnect() {}
    }
    const controller = createConverseController({
        stateMachine: machine, AudioContext: Context, AudioWorkletNode: Node,
        frameStallMs: 0, maxSttRetries: 0,
        previewFirstMs: 100, previewIntervalMs: 200, previewLongIntervalMs: 200,
        ...preview,
        acquireMicrophone: async () => {
            const track = { readyState: 'live', muted: false, addEventListener() {}, removeEventListener() {}, stop() {} };
            return { active: true, id: 'stream-1', getAudioTracks: () => [track], getTracks: () => [track] };
        },
        fetch: fetchImpl,
        onInterim: onInterim || (() => {}),
        onFinal: onFinal || (() => {})
    });
    return { controller, getNode: () => node };
}

const pcm = ms => new Int16Array(Math.round(16000 * ms / 1000)).fill(1200);

test('three consecutive spoken turns: gate reopens after each, turn 2/3 speak', async () => {
    const machine = createInteractionStateMachine();
    const { controller, getNode } = mockSessionController({
        machine,
        fetchImpl: async () => Response.json({ success: true, text: 'hello' })
    });
    const { MockAudioContext, sources } = mockAudioContextClass();
    const starts = [];
    const player = createConverseTtsPlayer({
        AudioContext: MockAudioContext, respectPreference: false, fetch: okFetch()
    });
    let speechActive = false;
    globalThis.isConverseSpeechActive = () => speechActive;
    try {
        await controller.start({ converse: true });
        assert.ok(getNode(), 'worklet node created');
        for (let turn = 1; turn <= 3; turn++) {
            speechActive = true;
            controller.pauseForSpeech();
            machine.transition('SPEAKING');
            assert.equal(controller.getState().monitoringInterruption, true, `turn ${turn} monitoring`);
            let resumeResult = null;
            let playingAtEnd = null;
            player.enqueue(`Reply number ${turn} here.`, {
                onStart: () => starts.push(turn),
                onEnd: () => {
                    playingAtEnd = player.isPlaying();
                    speechActive = false;
                    machine.transition('LISTENING');
                    resumeResult = controller.resumeListening({ afterSpeech: true, reason: 'speech_finished' });
                }
            });
            const deadline = Date.now() + 3000;
            while (sources.length < turn && Date.now() < deadline) await wait(5);
            assert.equal(sources.length, turn, `turn ${turn} audio started`);
            sources[turn - 1].onended();
            await wait(30);
            assert.equal(playingAtEnd, false, `turn ${turn}: isPlaying cleared before final onEnd`);
            assert.equal(resumeResult, true, `turn ${turn}: resume accepted`);
            const state = controller.getState();
            assert.equal(state.monitoringInterruption, false, `turn ${turn}: gate reopened`);
            assert.equal(state.listening, true, `turn ${turn}: LISTENING`);
            assert.equal(machine.getState(), 'LISTENING');
        }
        assert.deepEqual(starts, [1, 2, 3], 'every turn spoke');
    } finally {
        delete globalThis.isConverseSpeechActive;
        player.stop('test_done');
        controller.stop({ disableConverse: true, cancelled: true });
        machine.endSession();
    }
});

test('hanging ctx.resume and interrupted context fail over via onError, never silent', async () => {
    for (const state of ['suspended', 'interrupted']) {
        const { MockAudioContext } = mockAudioContextClass({
            state,
            resumeImpl: () => new Promise(() => {}) // hangs forever (iOS)
        });
        const player = createConverseTtsPlayer({
            AudioContext: MockAudioContext, respectPreference: false,
            resumeTimeoutMs: 40, fetch: okFetch()
        });
        const outcome = await new Promise(resolve => {
            player.enqueue('Hello there friend.', {
                onEnd: () => resolve('ended'),
                onError: err => resolve(err?.code || 'error')
            });
            setTimeout(() => resolve('silent'), 2000);
        });
        assert.equal(outcome, 'audio_context_suspended', `${state}: bounded resume -> fallback`);
        player.stop('test_done');
    }
    // Hanging decode also fails over.
    const { MockAudioContext } = mockAudioContextClass({ decodeImpl: () => new Promise(() => {}) });
    const player = createConverseTtsPlayer({
        AudioContext: MockAudioContext, respectPreference: false,
        decodeTimeoutMs: 40, fetch: okFetch()
    });
    const outcome = await new Promise(resolve => {
        player.enqueue('Hello there friend.', {
            onEnd: () => resolve('ended'),
            onError: err => resolve(err?.code || 'error')
        });
        setTimeout(() => resolve('silent'), 2000);
    });
    assert.equal(outcome, 'decode_failed');
    player.stop('test_done');
});

test('turn-2 429 on prefetched segment does not poison the next turn', async () => {
    const { MockAudioContext, sources } = mockAudioContextClass();
    let call = 0;
    const player = createConverseTtsPlayer({
        AudioContext: MockAudioContext, respectPreference: false,
        fetch: async () => {
            call += 1;
            if (call === 2) {
                return Response.json(
                    { success: false, fallbackToBrowser: true, error: { code: 'rate_limited' } },
                    { status: 429, headers: { 'retry-after': '30' } }
                );
            }
            return new Response(new ArrayBuffer(100), {
                status: 200, headers: { 'content-type': 'audio/wav', 'x-jarvis-tts-provider': 'groq' }
            });
        }
    });
    const events = [];
    player.enqueue('First segment of the reply.', {
        onStart: () => events.push('start1'),
        onEnd: () => events.push('end1'),
        onError: () => events.push('error1')
    });
    player.enqueue('Second segment of the reply.', {
        onStart: () => events.push('start2'),
        onError: err => events.push(`error2:${err?.status}`)
    });
    const deadline = Date.now() + 3000;
    while (!sources.length && Date.now() < deadline) await wait(5);
    sources[0].onended();
    await wait(60);
    assert.ok(events.includes('error2:429'), JSON.stringify(events));
    assert.equal(player.isAvailable(), true, 'breaker not tripped by prefetch 429');
    // Next turn speaks neurally again.
    let nextStarted = false;
    assert.equal(player.enqueue('Next turn reply here.', { onStart: () => { nextStarted = true; } }), true);
    const deadline2 = Date.now() + 3000;
    while (!nextStarted && Date.now() < deadline2) await wait(5);
    assert.equal(nextStarted, true);
    player.stop('test_done');
});

test('endpoint pause mapping aligned: fast 700 / balanced 1100 / patient 1600', () => {
    assert.equal(conversePauseMsForSensitivity('fast'), 700);
    assert.equal(conversePauseMsForSensitivity('balanced'), 1100);
    assert.equal(conversePauseMsForSensitivity('patient'), 1600);
    assert.equal(conversePauseMsForSensitivity(undefined), 1100);
    assert.equal(CONVERSE_VAD_DEFAULTS.endOfSpeechSilenceMs, 1100, 'pipeline default is balanced');
    const speechInput = fs.readFileSync('app/speech-input.js', 'utf8');
    assert.ok(!/return 900|return 1400|return 600/.test(speechInput), 'no stale fresh-session mapping');
    assert.match(runtime, /pauseSensitivity === 'fast' \? 700/, 'live setting uses same mapping');
});

test('first-sentence release: >=70 char sentence streams early, single sentence stays one-shot', () => {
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
    const first = 'This first sentence is comfortably longer than seventy characters for release.';
    assert.ok(first.length >= 70);
    context.feedStreamingConverseDelta(`${first} And here is the`, 't1');
    assert.deepEqual(spoken, [first], 'first sentence released before reply completes');
    context.finishStreamingConverseSpeech(`${first} And here is the rest of it.`, 't1', `${first} And here is the`);
    assert.ok(spoken.length >= 2, 'remainder follows');

    // Single-sentence short reply: nothing until finish, exactly one segment.
    spoken.length = 0;
    context.streamingConverseSpeech = {
        active: true, turnId: 't2', rawBuffer: '', tagBuffer: '', queue: [],
        enqueuedSegments: [], spokenSegments: [], pendingSegment: '', planFlushed: false
    };
    context.feedStreamingConverseDelta('Hey, how are you doing today?', 't2');
    assert.equal(spoken.length, 0, 'held for one-shot');
    context.finishStreamingConverseSpeech('Hey, how are you doing today?', 't2');
    assert.deepEqual(spoken, ['Hey, how are you doing today?']);

    // Tiny opener never releases alone even with more streaming.
    spoken.length = 0;
    context.streamingConverseSpeech = {
        active: true, turnId: 't3', rawBuffer: '', tagBuffer: '', queue: [],
        enqueuedSegments: [], spokenSegments: [], pendingSegment: '', planFlushed: false
    };
    context.feedStreamingConverseDelta('Hey, listen. More is coming right after this part here now.', 't3');
    assert.ok(!spoken.includes('Hey, listen.'), 'tiny opener held');
});

test('worklet snapshot copies frames without disturbing commit', () => {
    let Ctor;
    class Base {
        constructor() { this.sent = []; this.port = { postMessage: msg => this.sent.push(msg) }; }
    }
    vm.runInNewContext(fs.readFileSync('app/converse-vad-worklet.js', 'utf8'), {
        AudioWorkletProcessor: Base, sampleRate: 16000,
        registerProcessor: (_name, type) => { Ctor = type; },
        Float32Array, Int16Array
    });
    const processor = new Ctor({
        processorOptions: { sourceSampleRate: 16000, gateOpen: true, interruptible: false, endOfSpeechSilenceMs: 500 }
    });
    const feed = (ms, amplitude = 0) => {
        for (let frame = 0; frame < ms / 20; frame++) {
            const samples = Float32Array.from(
                { length: 320 },
                (_, i) => amplitude * Math.sin(2 * Math.PI * 180 * (i + frame * 320) / 16000)
            );
            processor.process([[samples]]);
        }
    };
    feed(600, 0.15);
    assert.equal(processor.sent.filter(m => m.type === 'speech-start').length, 1);
    const framesBefore = processor.utteranceFrames.length;
    processor.port.onmessage({ data: { type: 'snapshot', requestId: 7 } });
    const snap = processor.sent.find(m => m.type === 'utterance-snapshot');
    assert.ok(snap?.pcm16?.length > 0, 'snapshot has PCM');
    assert.equal(snap.requestId, 7);
    assert.equal(processor.utteranceFrames.length, framesBefore, 'utterance untouched');
    assert.equal(processor.vadState, 'speaking');
    feed(700, 0);
    const segments = processor.sent.filter(m => m.type === 'speech-segment');
    assert.equal(segments.length, 1, 'commit still happens after snapshot');
    assert.ok(segments[0].pcm16.length >= snap.pcm16.length);
});

test('live preview: partials update bubble, final authoritative, two turns fresh', async () => {
    const machine = createInteractionStateMachine();
    const interims = [];
    const finals = [];
    let sttCall = 0;
    const { controller, getNode } = mockSessionController({
        machine,
        fetchImpl: async () => {
            sttCall += 1;
            const texts = ['hello there', 'hello there friend', 'second turn words'];
            return Response.json({ success: true, text: texts[Math.min(sttCall - 1, texts.length - 1)] });
        },
        onInterim: text => interims.push(text),
        onFinal: text => { finals.push(text); machine.transition('LISTENING'); }
    });
    try {
        await controller.start({ converse: true });
        const node = getNode();
        const emit = msg => node.port.onmessage({ data: msg });
        // Turn 1 speech start -> snapshot request after firstMs.
        emit({ type: 'speech-start' });
        await wait(160);
        const snapReq = node.messages.filter(m => m.type === 'snapshot').at(-1);
        assert.ok(snapReq, 'snapshot requested');
        emit({ type: 'utterance-snapshot', requestId: snapReq.requestId, pcm16: pcm(900), sampleRate: 16000, durationMs: 900, voicedMs: 800 });
        await wait(40);
        assert.ok(interims.includes('hello there'), JSON.stringify(interims));
        // Final segment replaces preview authoritatively.
        emit({ type: 'speech-segment', pcm16: pcm(1200), sampleRate: 16000, durationMs: 1200, voicedMs: 1000, peak: 0.2, meanRms: 0.05 });
        await wait(60);
        assert.deepEqual(finals, ['hello there friend']);
        // Turn 2: fresh preview bubble content.
        interims.length = 0;
        emit({ type: 'speech-start' });
        await wait(160);
        const snapReq2 = node.messages.filter(m => m.type === 'snapshot').at(-1);
        assert.ok(snapReq2.requestId !== snapReq.requestId, 'new snapshot sequence');
        emit({ type: 'utterance-snapshot', requestId: snapReq2.requestId, pcm16: pcm(900), sampleRate: 16000, durationMs: 900, voicedMs: 800 });
        await wait(40);
        assert.ok(interims.includes('second turn words'), JSON.stringify(interims));
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
        machine.endSession();
    }
});

test('preview 429 disables preview silently; final still submits', async () => {
    const machine = createInteractionStateMachine();
    const interims = [];
    const finals = [];
    let call = 0;
    const { controller, getNode } = mockSessionController({
        machine,
        fetchImpl: async () => {
            call += 1;
            if (call === 1) return Response.json({ success: false }, { status: 429 });
            return Response.json({ success: true, text: 'final words here' });
        },
        onInterim: text => interims.push(text),
        onFinal: text => { finals.push(text); machine.transition('LISTENING'); }
    });
    try {
        await controller.start({ converse: true });
        const node = getNode();
        const emit = msg => node.port.onmessage({ data: msg });
        emit({ type: 'speech-start' });
        await wait(160);
        const snapReq = node.messages.filter(m => m.type === 'snapshot').at(-1);
        emit({ type: 'utterance-snapshot', requestId: snapReq.requestId, pcm16: pcm(900), sampleRate: 16000, durationMs: 900, voicedMs: 800 });
        await wait(80);
        const snapshotRequests = node.messages.filter(m => m.type === 'snapshot').length;
        await wait(80);
        assert.equal(node.messages.filter(m => m.type === 'snapshot').length, snapshotRequests,
            'no further preview requests after 429');
        emit({ type: 'speech-segment', pcm16: pcm(1200), sampleRate: 16000, durationMs: 1200, voicedMs: 1000, peak: 0.2, meanRms: 0.05 });
        await wait(60);
        assert.deepEqual(finals, ['final words here'], 'final turn unaffected');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
        machine.endSession();
    }
});

test('dictation prompt-box path untouched; converse bubble is chat-window only', () => {
    const speechInput = fs.readFileSync('app/speech-input.js', 'utf8');
    assert.match(speechInput, /input\.value = fullText/, 'dictation still writes composer');
    assert.match(speechInput, /updateLiveSpeechTranscriptionOnScreen\?\.\(cleaned, true, 'converse'\)/);
    assert.match(runtime, /if \(source !== 'converse'\) return;/, 'bubble converse-only');
    assert.match(runtime, /live-speech-text/, 'bubble text node updated in place');
});

test('converse transcript preview chat-only, scroll pinned, waits for complete utterance', () => {
    const bar = fs.readFileSync('app/voice-recording-bar.js', 'utf8');
    assert.match(bar, /dictation only/, 'recording bar is dictation-only');
    assert.ok(!bar.includes("mode === 'converse'"), 'bar has no Converse mode');
    const speech = fs.readFileSync('app/speech-input.js', 'utf8');
    assert.match(speech, /hideVoiceBar\(\{ preserveConverse: true \}\)/, 'Converse hides the upper bar');
    assert.match(speech, /No upper window, no composer copy: chat bubble only/);
    assert.match(runtime, /converseUserScrolledUp/);
    assert.match(runtime, /Pin to bottom during Converse unless the user intentionally/);
    const controller = fs.readFileSync('app/converse-controller.js', 'utf8');
    assert.match(controller, /continuationGraceMs \?\? 1800/);
    assert.match(controller, /um\+|uh\+/);
});
