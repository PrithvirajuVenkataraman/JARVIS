import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    createVoiceTelemetry, sanitizeVoiceTelemetryEvent, VOICE_TELEMETRY_MAX_EVENTS
} from '../app/voice-telemetry.js';
import { createConverseController, previewIntervalForElapsedMs } from '../app/converse-controller.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';
import {
    createWhisperRecorder, createSpeechInputController, mergeTranscriptSegment,
    shouldSegmentDictation, appendSegmentTranscript,
    DICTATION_SEGMENT_MS, DICTATION_SEGMENT_BYTES
} from '../app/speech-input.js';
import {
    mergeRestartTranscript, dictationCapWarningMessage, dictationCapReachedMessage
} from '../app/dictation-session.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const pcm = ms => new Int16Array(Math.round(16000 * ms / 1000)).fill(1200);

/* ---------------- Item 10: voice telemetry ---------------- */

test('telemetry: events recorded, ring capped, export shape, no PII fields', () => {
    const store = new Map();
    const storage = {
        getItem: k => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, v),
        removeItem: k => store.delete(k)
    };
    let clock = 1000;
    const telemetry = createVoiceTelemetry({ storage, now: () => clock, maxEvents: 5 });
    telemetry.record({
        event: 'preview_partial', latencyMs: 120, durationMs: 900,
        text: 'secret transcript words', transcript: 'more secret',
        latitude: 12.97, longitude: 77.59, audioBase64: 'AAAA'
    });
    telemetry.record({ event: 'barge_candidate_decision', decision: 'confirm', reason: 'near' });
    telemetry.record({ event: 'barge_candidate_decision', decision: 'reject', reason: 'far' });
    telemetry.record({ event: 'far_segment_dropped', voicedRmsP70: 0.006 });
    telemetry.record({ event: 'preview_429', cooldownMs: 60000 });
    telemetry.record({ event: 'audio_level', rms: 0.5 }); // firehose dropped
    for (let i = 0; i < 10; i++) telemetry.record({ event: 'endpoint', durationMs: i });

    const events = telemetry.getEvents();
    assert.equal(events.length, 5, 'ring buffer capped');
    assert.ok(VOICE_TELEMETRY_MAX_EVENTS === 100);
    const counters = telemetry.getCounters();
    assert.equal(counters.bargeInConfirmCount, 1);
    assert.equal(counters.bargeInRejectCount, 1);
    assert.equal(counters.nearFieldFarRejectCount, 1);
    assert.equal(counters.previewPartialCount, 1);
    assert.equal(counters.preview429Count, 1);

    const exported = JSON.parse(telemetry.exportDiagnostics());
    assert.equal(exported.reportType, 'JARVIS voice diagnostics');
    assert.ok(Array.isArray(exported.events) && Array.isArray(exported.turns));
    const raw = telemetry.exportDiagnostics() + [...store.values()].join('');
    assert.ok(!raw.includes('secret'), 'no transcript text anywhere');
    assert.ok(!/\"(latitude|longitude|transcript|text|audioBase64)\"\s*:/.test(raw), 'no coords/audio fields');
    assert.equal(sanitizeVoiceTelemetryEvent({ event: 'x', text: 'hi', latencyMs: 5 }).text, undefined);
    assert.equal(sanitizeVoiceTelemetryEvent({ event: 'x', latencyMs: 5 }).latencyMs, 5);
    clock += 1;
});

test('telemetry: turn metrics TTFA/endpoint/STT/LLM/TTS/outcome', () => {
    let clock = 0;
    const telemetry = createVoiceTelemetry({ storage: null, now: () => clock });
    const turn = telemetry.createTurnTelemetry('turn_1');
    clock = 1000; turn.mark('speechEnd');
    clock = 1500; turn.mark('endpoint'); // 500ms endpoint wait
    turn.setMetric('endpointWaitMs', 500);
    clock = 1900; turn.mark('sttDone'); turn.setMetric('sttMs', 400);
    clock = 2000; turn.mark('requestSent');
    clock = 2600; turn.mark('firstToken');
    clock = 2700; turn.mark('ttsSynthStart');
    clock = 3100; turn.mark('firstTtsAudio');
    turn.count('previewPartialCount', 3);
    turn.count('preview429Count', 1);
    clock = 5000;
    const record = turn.finish('completed');
    assert.equal(record.ttfaMs, 2100, 'speech end -> first audio');
    assert.equal(record.endpointWaitMs, 500);
    assert.equal(record.sttMs, 400);
    assert.equal(record.llmFirstTokenMs, 600);
    assert.equal(record.ttsSynthMs, 400);
    assert.equal(record.previewPartialCount, 3);
    assert.equal(record.preview429Count, 1);
    assert.equal(record.outcome, 'completed');
    assert.equal(telemetry.getTurns().length, 1);
    // Fail-soft: garbage input never throws into the voice flow.
    assert.doesNotThrow(() => telemetry.record(null));
    assert.doesNotThrow(() => turn.mark(null));
    const tracker = telemetry.createConverseStateTracker('listening');
    assert.equal(tracker.setState('speaking', 'tts').state, 'speaking');
});

test('telemetry: JarvisConverseState defined in bootstrap; diagnostics UI wired; console debug-gated', () => {
    const bootstrap = fs.readFileSync('app/bootstrap.js', 'utf8');
    const legacy = fs.readFileSync('app/legacy-runtime.js', 'utf8');
    const settings = fs.readFileSync('app/features/settings-runtime.js', 'utf8');
    assert.match(bootstrap, /globalThis\.JarvisConverseState = Object\.freeze/);
    assert.match(bootstrap, /createTurnTelemetry: voiceTelemetry\.createTurnTelemetry/);
    assert.match(bootstrap, /voiceTelemetry\.record\(info\)/);
    assert.ok(!bootstrap.includes("console.debug('[JARVIS converse]'"), 'converse console noise removed');
    assert.match(legacy, /JarvisVoiceTelemetry\?\.isDebug/);
    assert.match(legacy, /function exportVoiceDiagnostics\(\)/);
    assert.match(legacy, /async function copyVoiceDiagnostics\(\)/);
    assert.match(settings, /id="btn-export-voice-diagnostics"/);
    assert.match(settings, /id="btn-copy-voice-diagnostics"/);
});

/* ---------------- Item 11: preview quota ---------------- */

test('preview interval: first ~0.8s, grows 1.2s -> 2.5s, 10s utterance bounded', () => {
    assert.equal(previewIntervalForElapsedMs(0), 1200);
    assert.ok(previewIntervalForElapsedMs(5000) > 1200);
    assert.equal(previewIntervalForElapsedMs(10000), 2500);
    assert.equal(previewIntervalForElapsedMs(30000), 2500);
    // Simulate a 10s utterance: first partial at 800ms, then adaptive spacing.
    let at = 800;
    let calls = 0;
    while (at <= 10000) {
        calls += 1;
        at += previewIntervalForElapsedMs(at);
    }
    assert.ok(calls <= 8, `10s utterance preview calls bounded, got ${calls}`);
    assert.ok(calls >= 5, 'bubble still updates regularly');
});

function previewHarness({ fetchImpl, preview = {} }) {
    const machine = createInteractionStateMachine();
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
        constructor() { node = this; this.messages = []; this.port = { postMessage: m => this.messages.push(m) }; }
        connect() {} disconnect() {}
    }
    const interims = [];
    const finals = [];
    const telemetryEvents = [];
    const controller = createConverseController({
        stateMachine: machine, AudioContext: Context, AudioWorkletNode: Node,
        frameStallMs: 0, maxSttRetries: 0, continuationGraceMs: 0,
        previewFirstMs: 20, previewIntervalMs: 30, previewLongIntervalMs: 30,
        candidatePartialMs: 30, candidateDeadlineMs: 400,
        ...preview,
        acquireMicrophone: async () => {
            const track = { readyState: 'live', muted: false, addEventListener() {}, removeEventListener() {}, stop() {} };
            return { active: true, id: 'stream-1', getAudioTracks: () => [track], getTracks: () => [track] };
        },
        fetch: fetchImpl,
        onInterim: text => interims.push(text),
        onFinal: text => { finals.push(text); machine.transition('LISTENING'); },
        onTelemetry: info => telemetryEvents.push(info)
    });
    return {
        controller, machine, interims, finals, telemetryEvents,
        node: () => node,
        emit: msg => node.port.onmessage({ data: msg }),
        snapshotRequests: () => node.messages.filter(m => m.type === 'snapshot')
    };
}

test('preview gate: no overlapping partials, latest snapshot only', async () => {
    let calls = 0;
    let concurrent = 0;
    let maxConcurrent = 0;
    const releases = [];
    const h = previewHarness({
        fetchImpl: async () => {
            calls += 1;
            concurrent += 1;
            maxConcurrent = Math.max(maxConcurrent, concurrent);
            const myCall = calls;
            await new Promise(resolve => releases.push(resolve));
            concurrent -= 1;
            return Response.json({ success: true, text: `partial ${myCall}` });
        }
    });
    try {
        await h.controller.start({ converse: true });
        h.emit({ type: 'speech-start' });
        await wait(60);
        const req = h.snapshotRequests().at(-1);
        assert.ok(req, 'first snapshot requested ~firstMs');
        const snap = () => ({
            type: 'utterance-snapshot', requestId: req.requestId,
            pcm16: pcm(900), sampleRate: 16000, durationMs: 900, voicedMs: 800
        });
        h.emit(snap());
        await wait(30);
        assert.equal(calls, 1, 'first partial in flight');
        // Two more snapshots arrive while in flight: only the latest queues.
        h.emit(snap());
        h.emit(snap());
        await wait(30);
        assert.equal(calls, 1, 'no overlapping partial request');
        releases.shift()();
        await wait(60);
        assert.equal(calls, 2, 'exactly one queued (latest) partial runs next');
        assert.equal(maxConcurrent, 1, 'partials never overlapped');
        releases.shift()();
        await wait(30);
        assert.ok(h.interims.some(t => t.includes('partial')), JSON.stringify(h.interims));
    } finally {
        releases.forEach(r => r());
        h.controller.stop({ disableConverse: true, cancelled: true });
        h.machine.endSession();
    }
});

test('preview 429: cooldown, automatic recovery, final unaffected', async () => {
    let calls = 0;
    const h = previewHarness({
        preview: { previewCooldownMs: 150 },
        fetchImpl: async () => {
            calls += 1;
            if (calls === 1) return Response.json({ success: false }, { status: 429 });
            return Response.json({ success: true, text: 'recovered words here' });
        }
    });
    try {
        await h.controller.start({ converse: true });
        h.emit({ type: 'speech-start' });
        await wait(60);
        const req = h.snapshotRequests().at(-1);
        h.emit({
            type: 'utterance-snapshot', requestId: req.requestId,
            pcm16: pcm(900), sampleRate: 16000, durationMs: 900, voicedMs: 800
        });
        await wait(50);
        assert.equal(calls, 1);
        assert.ok(h.telemetryEvents.some(e => e.event === 'preview_429'));
        const requestsDuringCooldown = h.snapshotRequests().length;
        await wait(60);
        assert.equal(h.snapshotRequests().length, requestsDuringCooldown, 'no preview spend during cooldown');
        // Automatic recovery while the same utterance continues.
        await wait(160);
        assert.ok(h.snapshotRequests().length > requestsDuringCooldown, 'preview resumes after cooldown, no reload');
        const req2 = h.snapshotRequests().at(-1);
        h.emit({
            type: 'utterance-snapshot', requestId: req2.requestId,
            pcm16: pcm(1500), sampleRate: 16000, durationMs: 1500, voicedMs: 1400
        });
        await wait(50);
        assert.ok(h.interims.includes('recovered words here'), JSON.stringify(h.interims));
        // Final transcript unaffected by the earlier 429.
        h.emit({
            type: 'speech-segment', pcm16: pcm(1600), sampleRate: 16000,
            durationMs: 1600, voicedMs: 1500, peak: 0.2, meanRms: 0.05
        });
        await wait(60);
        assert.deepEqual(h.finals, ['recovered words here']);
    } finally {
        h.controller.stop({ disableConverse: true, cancelled: true });
        h.machine.endSession();
    }
});

test('preview disable respected by preview and candidate partials', async () => {
    let calls = 0;
    const h = previewHarness({
        preview: { previewEnabled: false },
        fetchImpl: async () => {
            calls += 1;
            return Response.json({ success: true, text: 'should not be spent' });
        }
    });
    try {
        await h.controller.start({ converse: true });
        h.emit({ type: 'speech-start' });
        await wait(80);
        assert.equal(h.snapshotRequests().length, 0, 'no preview snapshot when disabled');
        // Candidate (barge-in) partial also respects the disable.
        h.machine.transition('GENERATING');
        h.controller.setProcessing(true);
        h.emit({ type: 'speech-candidate', candidateState: 'thinking', voicedRmsP70: 0.028, voicedRmsP90: 0.03, nearFrames: 4 });
        await wait(120);
        assert.equal(h.snapshotRequests().length, 0, 'candidate partial spends nothing when disabled');
        assert.equal(calls, 0);
    } finally {
        h.controller.stop({ disableConverse: true, cancelled: true });
        h.machine.endSession();
    }
});

/* ---------------- Item 12: long dictation ---------------- */

function recorderEnv() {
    const names = ['navigator', 'window', 'MediaRecorder', 'FileReader'];
    const saved = new Map(names.map(n => [n, Object.getOwnPropertyDescriptor(globalThis, n)]));
    const recordings = [];
    class Recorder {
        static isTypeSupported(type) { return type === 'audio/webm'; }
        constructor(stream) {
            this.stream = stream; this.mimeType = 'audio/webm';
            this.state = 'inactive'; recordings.push(this);
        }
        start() { this.state = 'recording'; }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => {
                this.ondataavailable?.({ data: new Blob(['recorded audio segment']) });
                this.onstop?.();
            });
        }
    }
    class Reader {
        readAsDataURL() {
            queueMicrotask(() => { this.result = 'data:audio/webm;base64,YXVkaW8='; this.onloadend?.(); });
        }
    }
    const track = { enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } };
    const stream = { active: true, getTracks: () => [track], getAudioTracks: () => [track] };
    for (const [name, value] of Object.entries({
        navigator: { mediaDevices: { getUserMedia: async () => stream } },
        window: {}, MediaRecorder: Recorder, FileReader: Reader
    })) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    return {
        recordings,
        restore() {
            for (const [name, descriptor] of saved) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else delete globalThis[name];
            }
        }
    };
}

test('long dictation: auto-segments, sequential append in order, partials while recording', async () => {
    assert.ok(DICTATION_SEGMENT_MS >= 60000 && DICTATION_SEGMENT_MS <= 90000);
    assert.ok(DICTATION_SEGMENT_BYTES <= 3.5 * 1024 * 1024);
    assert.ok(Math.ceil(DICTATION_SEGMENT_BYTES / 3) * 4 < 4000000, 'base64 segment fits request budget');
    assert.equal(shouldSegmentDictation({ elapsedMs: 75000, bytes: 0 }), true);
    assert.equal(shouldSegmentDictation({ elapsedMs: 1000, bytes: DICTATION_SEGMENT_BYTES }), true);
    assert.equal(appendSegmentTranscript('First.', 'Second.'), 'First. Second.');

    const env = recorderEnv();
    const partials = [];
    const finals = [];
    const errors = [];
    let calls = 0;
    let concurrent = 0;
    let maxConcurrent = 0;
    const recorder = createWhisperRecorder({
        segmentMs: 40,
        segmentRetryDelayMs: 5,
        fetch: async () => {
            calls += 1;
            const myCall = calls;
            concurrent += 1;
            maxConcurrent = Math.max(maxConcurrent, concurrent);
            // First segment is slowest: order must still be recording order.
            await wait(myCall === 1 ? 70 : 5);
            concurrent -= 1;
            return Response.json({ success: true, text: `Segment ${myCall}.` });
        },
        onPartialTranscript: text => partials.push({ text, recording: recorder.isRecording() }),
        onTranscribed: text => finals.push(text),
        onError: error => errors.push(error)
    });
    try {
        await recorder.start();
        await wait(150);
        assert.ok(env.recordings.length >= 3, `rolled over segments, got ${env.recordings.length}`);
        assert.ok(partials.length >= 1, 'partial transcript published before stop');
        assert.ok(partials.some(p => p.recording), 'transcript updates while still recording');
        recorder.stop();
        await wait(150);
        assert.deepEqual(errors, []);
        assert.equal(finals.length, 1);
        const numbers = finals[0].match(/\d+/g).map(Number);
        assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b), 'appended in order');
        assert.ok(numbers.length >= 3, finals[0]);
        assert.equal(maxConcurrent, 1, 'segment transcription is sequential');
    } finally {
        recorder.cancel();
        env.restore();
    }
});

test('long dictation: one segment failure preserves completed text with retry UX', async () => {
    const env = recorderEnv();
    const finals = [];
    const errors = [];
    const interims = [];
    let calls = 0;
    const controller = createSpeechInputController({
        Recognition: null,
        dictationSegmentMs: 40,
        dictationSegmentRetryDelayMs: 5,
        fetch: async () => {
            calls += 1;
            if (calls === 2 || calls === 3) {
                return Response.json({ success: false }, { status: 500 }); // segment 2 + its retry
            }
            const texts = { 1: 'First part saved.', 4: 'Third part saved.' };
            return Response.json({ success: true, text: texts[calls] || 'More words saved.' });
        },
        onInterim: text => interims.push(text),
        onFinal: (text, event) => { if (event.settled && text) finals.push(text); },
        onError: message => errors.push(message)
    });
    try {
        await controller.start();
        await wait(190);
        controller.stop();
        await wait(200);
        assert.ok(finals.length >= 1, JSON.stringify({ finals, errors }));
        assert.match(finals.at(-1), /First part saved\./, 'completed segment preserved');
        assert.match(finals.at(-1), /Third part saved\./, 'later segment still appended');
        assert.ok(errors.some(m => /earlier words are saved/i.test(m) && /tap the microphone/i.test(m)),
            `clear retry UX, got ${JSON.stringify(errors)}`);
        assert.ok(interims.some(t => t.includes('First part')), 'bar/composer saw partials during recording');
    } finally {
        controller.stop({ cancelled: true });
        env.restore();
    }
});

test('native restart handoff dedupe: overlap and revised word, no lost words', async () => {
    assert.equal(
        mergeRestartTranscript('I was going to the store', 'to the store tomorrow'),
        'I was going to the store tomorrow');
    assert.equal(
        mergeRestartTranscript('I was going to the store', 'to the shop tomorrow'),
        'I was going to the shop tomorrow');
    assert.equal(mergeTranscriptSegment('I was going to the store', 'to the shop tomorrow'),
        'I was going to the shop tomorrow');
    assert.equal(mergeRestartTranscript('Hello world.', 'hello world today'), 'Hello world. today');
    assert.equal(mergeRestartTranscript('First thought.', 'Second thought.'), 'First thought. Second thought.');

    class Recognition {
        static instances = [];
        constructor() { Recognition.instances.push(this); }
        start() { this.onstart?.(); }
        stop() { this.onend?.(); }
        abort() { this.onend?.(); }
    }
    const finals = [];
    const controller = createSpeechInputController({
        Recognition,
        onFinal: (text, event) => { if (event.settled) finals.push(text); }
    });
    try {
        await controller.start();
        const result = text => ({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
        const first = Recognition.instances.at(-1);
        first.onresult(result('I was going to the store'));
        first.onend(); // iOS-style restart
        await wait(280);
        const second = Recognition.instances.at(-1);
        assert.notEqual(second, first);
        second.onresult(result('to the shop tomorrow'));
        controller.stop();
        await wait(20);
        assert.deepEqual(finals, ['I was going to the shop tomorrow']);
    } finally {
        controller.stop({ cancelled: true });
    }
});

test('dictation caps: warning before hard stop, words preserved (native + recorder)', async () => {
    assert.match(dictationCapWarningMessage(15 * 60000), /15-minute limit soon.*saved/i);
    assert.match(dictationCapReachedMessage(15 * 60000), /stopped at the 15-minute limit.*saved/i);

    class Recognition {
        static instances = [];
        constructor() { Recognition.instances.push(this); }
        start() { this.onstart?.(); }
        stop() { this.onend?.(); }
        abort() { this.onend?.(); }
    }
    const notices = [];
    const finals = [];
    const controller = createSpeechInputController({
        Recognition,
        dictationMaxDurationMs: 260,
        dictationCapWarnBeforeMs: 120,
        onNotice: message => notices.push(message),
        onFinal: (text, event) => { if (event.settled && text) finals.push(text); }
    });
    try {
        await controller.start();
        Recognition.instances.at(-1).onresult({
            resultIndex: 0,
            results: [Object.assign([{ transcript: 'Words before the cap' }], { isFinal: true })]
        });
        await wait(420);
        assert.ok(notices.some(m => /will stop/i.test(m)), JSON.stringify(notices));
        assert.ok(notices.some(m => /stopped at/i.test(m)), JSON.stringify(notices));
        assert.deepEqual(finals, ['Words before the cap'], 'cap stop preserves words');
        assert.equal(controller.getState().mode, 'idle');
    } finally {
        controller.stop({ cancelled: true });
    }

    const env = recorderEnv();
    const recorderNotices = [];
    const recorderFinals = [];
    const recorder = createWhisperRecorder({
        segmentMs: 10000,
        maxDurationMs: 140,
        fetch: async () => Response.json({ success: true, text: 'Recorder cap words.' }),
        onCapWarning: m => recorderNotices.push(m),
        onCapReached: m => recorderNotices.push(m),
        onTranscribed: text => recorderFinals.push(text),
        onError: () => {}
    });
    try {
        await recorder.start();
        await wait(300);
        assert.ok(recorderNotices.some(m => /will stop/i.test(m)), JSON.stringify(recorderNotices));
        assert.ok(recorderNotices.some(m => /stopped at/i.test(m)), JSON.stringify(recorderNotices));
        assert.deepEqual(recorderFinals, ['Recorder cap words.']);
    } finally {
        recorder.cancel();
        env.restore();
    }
});
