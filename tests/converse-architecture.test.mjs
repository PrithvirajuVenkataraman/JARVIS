import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import {
    createAdaptiveVadEngine,
    encodePcm16ToWav,
    resampleFloat32To16k,
    validateSpeechSegment
} from '../app/converse-audio-pipeline.js';
import { createConverseAudioSession } from '../app/converse-audio-session.js';
import { createConverseController } from '../app/converse-controller.js';
import { createInteractionStateMachine, InteractionState } from '../app/interaction-state.js';

/**
 * Generates realistic formant-modulated human speech PCM (non-oscillator single sine)
 * with syllabic amplitude envelopes, fundamental pitch drift, and consonant bursts.
 */
function synthesizeSpeechSamples(durationMs, sampleRate = 16000, amplitude = 0.28, seedOffset = 0) {
    const length = Math.round((sampleRate * durationMs) / 1000);
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        const t = i / sampleRate;
        const syllableEnv = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.8 * t + seedOffset);
        const f0 = 135 + 18 * Math.sin(2 * Math.PI * 1.4 * t);
        const harm1 = Math.sin(2 * Math.PI * f0 * t);
        const harm2 = 0.6 * Math.sin(2 * Math.PI * (f0 * 3.1) * t);
        const harm3 = 0.35 * Math.sin(2 * Math.PI * (f0 * 6.4) * t);
        // Consonant aspiration micro-modulation
        const fricative = 0.12 * Math.sin(i * 1.71 + seedOffset) * Math.sin(2 * Math.PI * 7.2 * t);
        out[i] = Math.max(-0.95, Math.min(0.95, amplitude * syllableEnv * (0.5 * harm1 + 0.3 * harm2 + 0.2 * harm3) + fricative));
    }
    return out;
}

function synthesizeNoiseSamples(durationMs, sampleRate = 16000, rmsTarget = 0.008) {
    const length = Math.round((sampleRate * durationMs) / 1000);
    const out = new Float32Array(length);
    let state = 1337;
    for (let i = 0; i < length; i++) {
        state = (state * 1664525 + 1013904223) >>> 0;
        const white = ((state / 0xffffffff) - 0.5) * 2;
        const hum = 0.4 * Math.sin((2 * Math.PI * 60 * i) / sampleRate);
        out[i] = rmsTarget * (white * 1.3 + hum);
    }
    return out;
}

function concatFloat32(...arrays) {
    const total = arrays.reduce((sum, a) => sum + a.length, 0);
    const out = new Float32Array(total);
    let offset = 0;
    for (const a of arrays) {
        out.set(a, offset);
        offset += a.length;
    }
    return out;
}

function feedVadFrames(vad, samples, frameSamples = 320) {
    const events = [];
    for (let off = 0; off + frameSamples <= samples.length; off += frameSamples) {
        const res = vad.processFrame(samples.subarray(off, off + frameSamples));
        if (res.type === 'speech-start' || res.type === 'speech-segment' || res.type === 'speech-rejected') {
            events.push(res);
        }
    }
    return events;
}

test('Adaptive VAD handles fan noise, rejects keyboard clicks & silence, preserves natural pauses, and encodes valid 16kHz RIFF WAV', () => {
    const vad = createAdaptiveVadEngine({
        preSpeechBufferMs: 300,
        minSpeechDurationMs: 250,
        endOfSpeechSilenceMs: 800,
        maxUtteranceDurationMs: 60000
    });

    // 1. Steady background fan noise (1200ms) + keyboard transient click (40ms) -> 0 speech segments
    const fan = synthesizeNoiseSamples(1200, 16000, 0.012);
    const click = synthesizeSpeechSamples(40, 16000, 0.35);
    const tailNoise = synthesizeNoiseSamples(1000, 16000, 0.012);
    const noiseAndClickEvents = feedVadFrames(vad, concatFloat32(fan, click, tailNoise));
    assert.equal(noiseAndClickEvents.filter(e => e.type === 'speech-segment').length, 0, 'fan noise + keyboard click must never emit speech-segment');

    // 2. Real utterance with 350ms natural mid-sentence pause (< 800ms hang) + 900ms trailing silence -> single unified segment
    const preContext = synthesizeNoiseSamples(400, 16000, 0.004);
    const part1 = synthesizeSpeechSamples(420, 16000, 0.26, 0.2);
    const midPause = synthesizeNoiseSamples(350, 16000, 0.003);
    const part2 = synthesizeSpeechSamples(520, 16000, 0.24, 1.1);
    const trailingSilence = synthesizeNoiseSamples(920, 16000, 0.002);

    const speechEvents = feedVadFrames(vad, concatFloat32(preContext, part1, midPause, part2, trailingSilence));
    const segments = speechEvents.filter(e => e.type === 'speech-segment');
    assert.equal(segments.length, 1, 'mid-utterance 350ms pause stays one utterance');

    const seg = segments[0];
    assert.ok(seg.durationMs >= 1400, 'includes pre-speech buffer (~300ms) + spoken segments');
    assert.equal(validateSpeechSegment(seg).valid, true);

    const wav = encodePcm16ToWav(seg.pcm16, 16000);
    assert.equal(wav.mimeType, 'audio/wav');
    assert.equal(wav.sampleRate, 16000);
    const view = new DataView(wav.bytes.buffer);
    assert.equal(String.fromCharCode(wav.bytes[0], wav.bytes[1], wav.bytes[2], wav.bytes[3]), 'RIFF');
    assert.equal(String.fromCharCode(wav.bytes[8], wav.bytes[9], wav.bytes[10], wav.bytes[11]), 'WAVE');
    assert.equal(view.getUint16(20, true), 1, 'PCM format tag = 1');
    assert.equal(view.getUint16(22, true), 1, 'mono channel count = 1');
    assert.equal(view.getUint32(24, true), 16000, 'WAV header sampleRate = 16000');
    assert.equal(view.getUint16(34, true), 16, 'WAV header 16-bit PCM');
    assert.equal(view.getUint32(40, true), seg.pcm16.byteLength, 'WAV data chunk length matches PCM');

    // Resampling 48kHz -> 16kHz preserves duration within 1 frame
    const speech48k = synthesizeSpeechSamples(500, 48000, 0.25);
    const resampled16k = resampleFloat32To16k(speech48k, 48000);
    assert.ok(Math.abs(resampled16k.length - 8000) <= 32, '48kHz -> 16kHz 500ms produces ~8000 samples');
});

test('converse-vad-worklet.js executes continuously in AudioWorkletProcessor VM with echo suppression, gate flushing, and max cap', () => {
    const workletCode = fs.readFileSync('app/converse-vad-worklet.js', 'utf8');
    let RegisteredCtor = null;
    class BaseAudioWorkletProcessor {
        constructor() {
            this.sent = [];
            this.port = {
                onmessage: null,
                postMessage: msg => this.sent.push(msg)
            };
        }
    }
    const sandbox = {
        AudioWorkletProcessor: BaseAudioWorkletProcessor,
        sampleRate: 48000,
        registerProcessor: (name, ctor) => {
            assert.equal(name, 'converse-vad-processor');
            RegisteredCtor = ctor;
        },
        Float32Array,
        Int16Array
    };
    vm.runInNewContext(workletCode, sandbox, { filename: 'converse-vad-worklet.js' });
    assert.ok(RegisteredCtor, 'worklet registers converse-vad-processor');

    const proc = new RegisteredCtor({
        processorOptions: {
            sourceSampleRate: 48000,
            gateOpen: true,
            preSpeechBufferMs: 300,
            minSpeechDurationMs: 250,
            endOfSpeechSilenceMs: 800,
            maxUtteranceDurationMs: 1200,
            postTtsEchoSuppressionMs: 240
        }
    });

    const pushAudio48k = (float32, quantumSize = 128) => {
        for (let off = 0; off < float32.length; off += quantumSize) {
            const end = Math.min(float32.length, off + quantumSize);
            const slice = float32.subarray(off, end);
            proc.process([[slice]]);
        }
    };

    // 1. Gate open with 240ms post-TTS echo suppression discards speaker bleed immediately after TTS
    proc.port.onmessage({ data: { type: 'gate', open: true, echoSuppressionMs: 240 } });
    const echoBleed = synthesizeSpeechSamples(220, 48000, 0.35);
    const silenceAfterEcho = synthesizeNoiseSamples(900, 48000, 0.001);
    pushAudio48k(concatFloat32(echoBleed, silenceAfterEcho));
    assert.equal(proc.sent.filter(m => m.type === 'speech-segment').length, 0, 'post-TTS echo suppression blocks speaker echo');

    // 2. Gate close mid-speech flushes utterance cleanly with zero segment emitted
    const halfUtterance = synthesizeSpeechSamples(450, 48000, 0.3);
    pushAudio48k(halfUtterance);
    proc.port.onmessage({ data: { type: 'gate', open: false } });
    assert.ok(proc.sent.some(m => m.type === 'speech-cancelled'), 'closing gate mid-speech cancels partial utterance');
    assert.equal(proc.sent.filter(m => m.type === 'speech-segment').length, 0);

    // 3. Real long utterance hitting maxUtteranceDurationMs (1200ms) force-commits bounded 16kHz segment cleanly
    proc.port.onmessage({ data: { type: 'gate', open: true, echoSuppressionMs: 0 } });
    pushAudio48k(synthesizeSpeechSamples(1500, 48000, 0.28));
    const segments = proc.sent.filter(m => m.type === 'speech-segment');
    assert.equal(segments.length, 1, 'max utterance cap force-commits bounded segment');
    assert.equal(segments[0].reason, 'max_duration');
    assert.equal(segments[0].sampleRate, 16000);
});

test('JarvisInteractionState acts as sole authority and keeps jarvis:assistant-processing active across GENERATING and SPEAKING', () => {
    const prevGlobalTarget = globalThis.dispatchEvent;
    const dispatched = [];
    const fakeTarget = {
        addEventListener() {},
        dispatchEvent(ev) { dispatched.push({ type: ev.type, detail: ev.detail }); }
    };

    const machine = createInteractionStateMachine({ windowRef: fakeTarget, watchdogMs: 120 });
    try {
        assert.equal(InteractionState.OFF, 'OFF');
        assert.equal(InteractionState.INITIALIZING, 'INITIALIZING');
        assert.equal(InteractionState.MUTED, 'MUTED');
        assert.equal(InteractionState.RECOVERING, 'RECOVERING');

        const sTok = machine.startSession({ mode: 'converse' });
        assert.equal(sTok, 1);
        assert.equal(machine.getState(), 'INITIALIZING');

        machine.transition('LISTENING');
        assert.equal(machine.isProcessing(), false);

        machine.transition('TRANSCRIBING');
        assert.equal(machine.isProcessing(), true);

        machine.transition('GENERATING');
        assert.equal(machine.isProcessing(), true);

        machine.transition('SPEAKING');
        assert.equal(machine.isSpeaking(), true);
        assert.equal(machine.isProcessing(), true, 'SPEAKING MUST remain active so assistant-processing never drops early');
        assert.equal(machine.resetToIdle('send_complete'), 'SPEAKING', 'send_complete must not flatten active SPEAKING');

        const duringSpeakingEvents = dispatched.filter(e => e.type === 'jarvis:assistant-processing' && e.detail.active === false);
        const speakingIndex = dispatched.findIndex(e => e.type === 'jarvis:interaction-state' && e.detail.state === 'SPEAKING');
        assert.ok(speakingIndex >= 0);
        const falseAfterSpeaking = dispatched.slice(speakingIndex).filter(e => e.type === 'jarvis:assistant-processing' && e.detail.active === false);
        assert.equal(falseAfterSpeaking.length, 0, 'assistant-processing { active: false } never emitted during SPEAKING');
        assert.ok(duringSpeakingEvents.length > 0, 'LISTENING transition emitted active: false cleanly before SPEAKING');

        machine.transition('LISTENING');
        assert.equal(machine.isProcessing(), false);
        assert.equal(dispatched.at(-1).detail.active, false, 'assistant-processing { active: false } emitted once LISTENING resumes');

        machine.endSession('manual_off');
        assert.equal(machine.getState(), 'OFF');
    } finally {
        machine.resetToIdle('test_cleanup');
        globalThis.dispatchEvent = prevGlobalTarget;
    }
});

test('ConverseAudioSession acquires AudioContext & getUserMedia synchronously on gesture, handles health recovery, and tears down cleanly', async () => {
    const callOrder = [];
    let trackStops = 0;
    let fakeCtx = null;

    class GestureAudioContext {
        constructor() {
            this.state = 'suspended';
            this.sampleRate = 48000;
            this.destination = {};
            this.listeners = new Map();
            this.audioWorklet = {
                addModule: async () => {}
            };
            fakeCtx = this;
            callOrder.push('AudioContext:new');
        }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, new Set());
            this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
        resume() { callOrder.push('AudioContext:resume'); this.state = 'running'; return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }

    class GestureWorkletNode {
        constructor() { this.port = { onmessage: null, postMessage() {} }; }
        connect() {}
        disconnect() {}
    }

    const fakeTrack = {
        readyState: 'live',
        muted: false,
        listeners: new Map(),
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, new Set());
            this.listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); },
        stop() { trackStops += 1; this.readyState = 'ended'; }
    };

    const recoveryEvents = [];
    const navRef = { audioSession: { type: 'auto' } };
    const session = createConverseAudioSession({
        navigatorRef: navRef,
        AudioContext: GestureAudioContext,
        AudioWorkletNode: GestureWorkletNode,
        frameStallMs: 0,
        acquireMicrophone: () => {
            callOrder.push('getUserMedia');
            return Promise.resolve({
                id: 'persistent_mic_1',
                active: true,
                getAudioTracks: () => [fakeTrack],
                getTracks: () => [fakeTrack]
            });
        },
        onRecoveryRequired: info => recoveryEvents.push(info)
    });

    const activationPromise = session.activateFromGesture();
    // Verify synchronous invocation in exact initial call stack
    assert.deepEqual(callOrder.slice(0, 3), ['AudioContext:new', 'AudioContext:resume', 'getUserMedia']);
    assert.equal(navRef.audioSession.type, 'play-and-record');

    const res = await activationPromise;
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'worklet');

    // Simulate OS interrupting AudioContext where resume requires fresh gesture
    fakeCtx.state = 'interrupted';
    fakeCtx.resume = () => Promise.resolve();
    for (const fn of fakeCtx.listeners.get('statechange') || []) fn({ type: 'statechange' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(recoveryEvents.length, 1);

    // User taps "Tap to Resume" gesture
    fakeCtx.resume = () => { fakeCtx.state = 'running'; return Promise.resolve(); };
    const recovered = await session.resumeFromGesture();
    assert.equal(recovered, true);
    assert.equal(trackStops, 0, 'stream tracks never stopped during recovery when still live');

    session.teardown('test_done');
    assert.equal(trackStops, 1, 'tracks released once on teardown');
    assert.equal(navRef.audioSession.type, 'auto', 'navigator.audioSession.type restored on teardown');
});

test('ConverseController enforces 429 cooldown and 401/403 auto-mute without infinite error loops', async () => {
    let statusToReturn = 429;
    let fetchCalls = 0;
    const errors = [];
    const machine = createInteractionStateMachine();

    let workletPort = null;
    class CtrlAudioContext {
        constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
        addEventListener() {} removeEventListener() {}
        resume() { return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class CtrlWorkletNode {
        constructor() {
            this.port = { onmessage: null, postMessage() {} };
            workletPort = this.port;
        }
        connect() {} disconnect() {}
    }

    const ctrl = createConverseController({
        stateMachine: machine,
        AudioContext: CtrlAudioContext,
        AudioWorkletNode: CtrlWorkletNode,
        frameStallMs: 0,
        acquireMicrophone: async () => ({
            id: 'ctrl_stream',
            active: true,
            getAudioTracks: () => [{ readyState: 'live', stop() {} }],
            getTracks: () => [{ readyState: 'live', stop() {} }]
        }),
        fetch: async () => {
            fetchCalls += 1;
            return new Response(JSON.stringify({ error: { code: 'err', message: `Status ${statusToReturn}` } }), { status: statusToReturn });
        },
        onError: msg => errors.push(msg)
    });

    try {
        await ctrl.start();
        const pcm16 = new Int16Array(16000 * 0.4);
        pcm16.fill(4000);
        workletPort.onmessage({ data: { type: 'speech-segment', pcm16, sampleRate: 16000, durationMs: 400, voicedMs: 400, peak: 0.2 } });
        await new Promise(r => setTimeout(r, 40));

        assert.equal(fetchCalls, 1);
        assert.match(errors[0], /Status 429/);
        // Immediate follow-up while on 429 cooldown must be gated cleanly
        assert.equal(ctrl.getState().listening, false);

        // Next, unmute/clear cooldown path via 401 test
        ctrl.stop({ disableConverse: true, cancelled: true });
        statusToReturn = 401;
        await ctrl.start();
        workletPort.onmessage({ data: { type: 'speech-segment', pcm16, sampleRate: 16000, durationMs: 400, voicedMs: 400, peak: 0.2 } });
        await new Promise(r => setTimeout(r, 40));
        assert.equal(ctrl.getState().muted, true, '401/403 credential failure auto-mutes Converse instead of spinning');
    } finally {
        ctrl.stop({ disableConverse: true, cancelled: true });
        machine.resetToIdle('cleanup');
    }
});

test('converse-vad-worklet.js survives NaN/Infinity PCM driver glitches without poisoning noise floor', () => {
    const workletCode = fs.readFileSync('app/converse-vad-worklet.js', 'utf8');
    let RegisteredCtor = null;
    class BaseAudioWorkletProcessor {
        constructor() {
            this.sent = [];
            this.port = { onmessage: null, postMessage: msg => this.sent.push(msg) };
        }
    }
    const sandbox = {
        AudioWorkletProcessor: BaseAudioWorkletProcessor,
        sampleRate: 48000,
        registerProcessor: (_n, ctor) => { RegisteredCtor = ctor; },
        Float32Array,
        Int16Array
    };
    vm.runInNewContext(workletCode, sandbox);
    const proc = new RegisteredCtor({ processorOptions: { sourceSampleRate: 16000, gateOpen: true, endOfSpeechSilenceMs: 500 } });

    const badBuf = new Float32Array(320);
    badBuf.fill(Number.NaN);
    proc.process([[badBuf]]);
    assert.equal(Number.isFinite(proc.noiseFloorRms), true, 'NaN PCM frames must never poison adaptive noiseFloorRms');

    const speech = synthesizeSpeechSamples(420, 16000, 0.25);
    const tail = synthesizeNoiseSamples(600, 16000, 0.002);
    const combined = concatFloat32(speech, tail);
    for (let off = 0; off + 128 <= combined.length; off += 128) {
        proc.process([[combined.subarray(off, off + 128)]]);
    }
    assert.ok(proc.sent.some(m => m.type === 'speech-segment'), 'speech still recognized cleanly after NaN driver glitch');
});

test('createMediaRecorderFallback supports getByteTimeDomainData (legacy Safari/WebKit) and dynamic getVadConfig', async () => {
    const { createMediaRecorderFallback } = await import('../app/converse-audio-pipeline.js');
    const listeners = {};
    let currentBytePeak = 128;
    const analyserNode = {
        fftSize: 256,
        getByteTimeDomainData(out) {
            for (let i = 0; i < out.length; i++) {
                out[i] = i % 2 === 0 ? currentBytePeak : 128;
            }
        }
    };
    class FakeMediaRecorder {
        static isTypeSupported(mime) { return mime === 'audio/mp4'; }
        constructor(_stream, opts) {
            this.mimeType = opts?.mimeType || 'audio/mp4';
            this.state = 'inactive';
            listeners.instance = this;
        }
        start() { this.state = 'recording'; }
        stop() {
            this.state = 'inactive';
            const chunk = new Blob([new Uint8Array(512)], { type: this.mimeType });
            this.ondataavailable?.({ data: chunk });
            this.onstop?.();
        }
    }
    const segments = [];
    let silenceMs = 300;
    const fb = createMediaRecorderFallback({
        stream: { active: true },
        analyserNode,
        MediaRecorder: FakeMediaRecorder,
        getVadConfig: () => ({ endOfSpeechSilenceMs: silenceMs, minSpeechDurationMs: 100 }),
        onSegment: s => segments.push(s)
    });
    fb.setGate(true);
    assert.equal(fb.start(), true);
    currentBytePeak = 210; // strong voiced input via byte-only analyser
    await new Promise(r => setTimeout(r, 180));
    currentBytePeak = 128; // silence -> triggers dynamic 300ms silenceMs cutoff
    await new Promise(r => setTimeout(r, 420));
    fb.dispose();
    assert.equal(segments.length, 1);
    assert.equal(segments[0].mimeType, 'audio/mp4');
});

test('ConverseAudioSession falls back to MediaRecorder after repeated worklet stalls and ConverseController recovers from watchdog_timeout', async () => {
    const machine = createInteractionStateMachine();
    let workletAttempts = 0;
    class StallAudioContext {
        constructor() {
            this.state = 'running';
            this.sampleRate = 48000;
            this.destination = {};
            this.audioWorklet = { addModule: async () => {} };
        }
        addEventListener() {}
        removeEventListener() {}
        resume() { return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 256, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class SilentWorkletNode {
        constructor() {
            workletAttempts += 1;
            this.port = { onmessage: null, postMessage() {} };
        }
        connect() {}
        disconnect() {}
    }
    class BackupRecorder {
        static isTypeSupported() { return true; }
        constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; this.onstop?.(); }
    }

    const ctrl = createConverseController({
        stateMachine: machine,
        AudioContext: StallAudioContext,
        AudioWorkletNode: SilentWorkletNode,
        MediaRecorder: BackupRecorder,
        frameStallMs: 0,
        acquireMicrophone: async () => ({
            id: 'resilient_mic',
            active: true,
            getAudioTracks: () => [{ readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} }],
            getTracks: () => [{ readyState: 'live', stop() {} }]
        })
    });

    try {
        await ctrl.start();
        assert.equal(ctrl.getState().pipelineMode, 'worklet');
        assert.equal(workletAttempts, 1);

        // Simulate 2 worklet stalls -> session automatically downgrades to mediarecorder without dropping mic
        await ctrl.getAudioSession().verifyAndRepairHealth({ reason: 'worklet_stalled' });
        await ctrl.getAudioSession().verifyAndRepairHealth({ reason: 'worklet_stalled' });
        assert.equal(ctrl.getState().pipelineMode, 'mediarecorder');

        // Simulate interaction-state watchdog forcing IDLE -> Converse automatically reopens listening
        ctrl.pauseForSpeech();
        machine.transition('GENERATING', { turnId: 'hung_turn' });
        assert.equal(ctrl.getState().listening, false);
        machine.resetToIdle('watchdog_timeout');
        assert.equal(ctrl.getState().listening, true, 'watchdog_timeout must restore LISTENING while Converse is active');
    } finally {
        ctrl.stop({ disableConverse: true, cancelled: true });
        machine.resetToIdle('cleanup');
    }
});

test('Converse defaults use natural silence/echo windows, latch workletDisabled on addModule failure, and preserve partial multi-segment transcripts', async () => {
    const { CONVERSE_VAD_DEFAULTS } = await import('../app/converse-audio-pipeline.js');
    assert.equal(CONVERSE_VAD_DEFAULTS.endOfSpeechSilenceMs, 1100, 'balanced pause waits for complete utterance');
    assert.equal(CONVERSE_VAD_DEFAULTS.postTtsEchoSuppressionMs, 420);

    let addModuleCalls = 0;
    class BrokenWorkletAudioContext {
        constructor() {
            this.state = 'running';
            this.sampleRate = 48000;
            this.destination = {};
            this.audioWorklet = { addModule: async () => { addModuleCalls += 1; throw new Error('worklet unavailable'); } };
        }
        addEventListener() {} removeEventListener() {}
        resume() { return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 256, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class FallbackRecorder {
        static isTypeSupported() { return true; }
        constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; this.onstop?.(); }
    }
    const session = createConverseAudioSession({
        AudioContext: BrokenWorkletAudioContext,
        AudioWorkletNode: class {},
        MediaRecorder: FallbackRecorder,
        frameStallMs: 0,
        acquireMicrophone: async () => ({
            id: 'broken_worklet_mic',
            active: true,
            getAudioTracks: () => [{ readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} }],
            getTracks: () => [{ readyState: 'live', stop() {} }]
        })
    });
    try {
        const res1 = await session.activateFromGesture();
        assert.equal(res1.mode, 'mediarecorder');
        assert.equal(addModuleCalls, 1);
        await session.verifyAndRepairHealth({ reason: 'manual_check' });
        assert.equal(addModuleCalls, 1, 'workletDisabled must stay latched after addModule failure');
    } finally {
        session.teardown('test_done');
    }

    const submitted = [];
    const seenBodies = [];
    let sttCall = 0;
    let workletPort = null;
    class GoodAudioContext {
        constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
        addEventListener() {} removeEventListener() {}
        resume() { return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 256, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class GoodWorkletNode {
        constructor() { this.port = { onmessage: null, postMessage() {} }; workletPort = this.port; }
        connect() {} disconnect() {}
    }
    const machine = createInteractionStateMachine();
    const ctrl = createConverseController({
        stateMachine: machine,
        AudioContext: GoodAudioContext,
        AudioWorkletNode: GoodWorkletNode,
        frameStallMs: 0,
        acquireMicrophone: async () => ({
            id: 'multi_seg_mic',
            active: true,
            getAudioTracks: () => [{ readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} }],
            getTracks: () => [{ readyState: 'live', stop() {} }]
        }),
        fetch: async (_url, init) => {
            seenBodies.push(JSON.parse(init.body));
            sttCall += 1;
            if (sttCall === 1) return Response.json({ success: true, text: 'Tell me about Mars.' });
            return new Response(JSON.stringify({ error: { message: 'Temporary error' } }), { status: 500 });
        },
        onFinal: text => submitted.push(text)
    });
    try {
        await ctrl.start();
        const pcm1 = new Int16Array(16000 * 0.4); pcm1.fill(4000);
        const pcm2 = new Int16Array(16000 * 0.4); pcm2.fill(4000);
        workletPort.onmessage({ data: { type: 'speech-segment', pcm16: pcm1, sampleRate: 16000, durationMs: 400, voicedMs: 400, peak: 0.2 } });
        await new Promise(r => setTimeout(r, 15));
        workletPort.onmessage({ data: { type: 'speech-segment', pcm16: pcm2, sampleRate: 16000, durationMs: 400, voicedMs: 400, peak: 0.2 } });
        await new Promise(r => setTimeout(r, 320));
        assert.equal(seenBodies[0].filterHallucinations, true);
        assert.equal(submitted.length, 0, 'held until reactor press');
        assert.equal(ctrl.getState().hasHeldTranscript, true,
            'valid first segment transcript held when a later continuation fails');
        assert.equal(ctrl.endpointNow(), true);
        await new Promise(r => setTimeout(r, 40));
        assert.ok(submitted.length >= 1, 'press submits the preserved transcript');
        assert.match(submitted[0], /Mars/i);
    } finally {
        ctrl.stop({ disableConverse: true, cancelled: true });
        machine.resetToIdle('cleanup');
    }
});
