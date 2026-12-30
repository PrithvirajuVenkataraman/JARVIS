import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createConverseController, isBackchannelOnlyTranscript } from '../app/converse-controller.js';
import {
    normalizeNearFieldMode, nearFieldGateForState, updateLearnedUserLevel,
    decideBargeInCandidate, echoTokenOverlap, createVoicedRmsHistogram,
    createMediaRecorderFallback
} from '../app/converse-audio-pipeline.js';
import { cleanSpeechFillers } from '../app/speech-input.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// RMS-normalised speech-like synth: sine amplitude = rms * sqrt(2).
function workletHarness(opts = {}) {
    let Ctor;
    class Base { constructor() { this.sent = []; this.port = { postMessage: msg => this.sent.push(msg) }; } }
    vm.runInNewContext(fs.readFileSync('app/converse-vad-worklet.js', 'utf8'), {
        AudioWorkletProcessor: Base, sampleRate: 16000,
        registerProcessor: (_name, type) => { Ctor = type; },
        Float32Array, Int16Array, Uint32Array
    });
    return new Ctor({ processorOptions: { sourceSampleRate: 16000, gateOpen: true, ...opts } });
}
function feedRms(processor, ms, rms) {
    const amp = rms * Math.SQRT2;
    for (let frame = 0; frame < ms / 20; frame++) {
        const samples = Float32Array.from({ length: 320 },
            (_, i) => amp * Math.sin(2 * Math.PI * 180 * (i + frame * 320) / 16000));
        processor.process([[samples]]);
    }
}
const types = p => p.sent.filter(m => m.type !== 'telemetry').map(m => m.type);

test('near-field gates: balanced/strict/off tables and uncalibrated floors', () => {
    assert.equal(normalizeNearFieldMode('strict'), 'strict');
    assert.equal(normalizeNearFieldMode('off'), 'off');
    assert.equal(normalizeNearFieldMode('bogus'), 'balanced');
    assert.equal(nearFieldGateForState('listening', { nearFieldMode: 'balanced' }), 0.016);
    assert.equal(nearFieldGateForState('thinking', { nearFieldMode: 'balanced' }), 0.024);
    assert.equal(nearFieldGateForState('tts', { nearFieldMode: 'balanced' }), 0.028);
    assert.equal(nearFieldGateForState('listening', { nearFieldMode: 'strict' }), 0.024);
    assert.equal(nearFieldGateForState('thinking', { nearFieldMode: 'strict' }), 0.034);
    assert.equal(nearFieldGateForState('tts', { nearFieldMode: 'strict' }), 0.040);
    // Calibrated 0.08: learned term below absolute floors in balanced.
    assert.equal(nearFieldGateForState('thinking', { nearFieldMode: 'balanced', userLevelRms: 0.08 }), 0.024);
    // Loud user 0.2 thinking strict: 0.2 / 10^(8/20) = 0.0796 dominates.
    assert.ok(Math.abs(nearFieldGateForState('thinking', { nearFieldMode: 'strict', userLevelRms: 0.2 }) - 0.0796) < 0.001);
    // Echo term added in TTS only.
    assert.ok(nearFieldGateForState('tts', { nearFieldMode: 'balanced', echoOffset: 0.02 }) > 0.047);
    assert.equal(nearFieldGateForState('listening', { nearFieldMode: 'balanced', echoOffset: 0.02 }), 0.016);
    // Off is legacy exactly.
    assert.equal(nearFieldGateForState('thinking', { nearFieldMode: 'off', existingThreshold: 0.018 }), 0.018);
    // Stale margin boost widens.
    assert.ok(nearFieldGateForState('listening', { nearFieldMode: 'balanced', userLevelRms: 0.2, nearFieldMarginBoostDb: 3 })
        < nearFieldGateForState('listening', { nearFieldMode: 'balanced', userLevelRms: 0.2 }));
});

test('learned level: seed, poison guard, down/up caps, histogram p70', () => {
    assert.deepEqual(updateLearnedUserLevel(0, 0.08, { voicedMs: 1000 }),
        { level: 0.08, accepted: true, reason: 'seed' });
    assert.equal(updateLearnedUserLevel(0, 0.08, { voicedMs: 400 }).accepted, false);
    const poison = updateLearnedUserLevel(0.08, 0.015, { voicedMs: 2000 });
    assert.equal(poison.accepted, false);
    assert.equal(poison.level, 0.08);
    const down = updateLearnedUserLevel(0.08, 0.04, { voicedMs: 1000 });
    assert.ok(down.accepted && down.level >= 0.08 / Math.pow(10, 2 / 20) - 1e-9, 'down move capped at -2dB');
    const up = updateLearnedUserLevel(0.04, 0.35, { voicedMs: 1000 });
    assert.ok(up.level <= 0.04 * Math.pow(10, 4 / 20) + 1e-9, 'up move capped at +4dB');
    const hist = createVoicedRmsHistogram();
    for (let i = 0; i < 70; i++) hist.add(0.05);
    for (let i = 0; i < 30; i++) hist.add(0.005);
    assert.ok(Math.abs(hist.percentile(0.7) - 0.05) < 0.01, 'p70 not diluted by quiet frames');
});

test('candidate decision: far intelligible TV never confirms; backchannel/echo/deadline reject', () => {
    const base = { nearFieldMode: 'balanced', state: 'thinking', userLevelRms: 0.08 };
    assert.equal(decideBargeInCandidate({ ...base, candidateP90: 0.05 }).decision, 'confirm');
    assert.equal(decideBargeInCandidate({
        ...base, candidateP90: 0.02, transcript: 'breaking news from the studio tonight', intelligible: true
    }).decision, 'reject', 'far TV transcript is intelligible but far');
    assert.equal(decideBargeInCandidate({ ...base, candidateP90: 0.03 }).decision, 'hold');
    assert.equal(decideBargeInCandidate({
        ...base, candidateP90: 0.03, transcript: 'yeah', intelligible: true, backchannelOnly: true
    }).reason, 'backchannel');
    assert.equal(decideBargeInCandidate({
        ...base, candidateP90: 0.03, transcript: 'the answer is forty two', intelligible: true, echoOverlap: 0.9
    }).reason, 'echo_similar');
    assert.equal(decideBargeInCandidate({ ...base, candidateP90: 0.03, deadlineExceeded: true }).reason, 'deadline');
    assert.equal(decideBargeInCandidate({
        ...base, candidateP90: 0.03, transcript: 'wait stop that', intelligible: true, echoOverlap: 0
    }).decision, 'confirm');
    // TTS state: loudness alone never confirms — speaker echo is loud.
    // A loud candidate whose transcript matches the spoken reply is
    // echo, and a loud candidate with no transcript yet must hold for
    // the partial instead of cancelling the reply (false Interrupted).
    const tts = { nearFieldMode: 'balanced', state: 'tts', userLevelRms: 0.08, candidateP90: 0.09 };
    assert.equal(decideBargeInCandidate(tts).decision, 'hold',
        'loud TTS candidate without transcript holds, never level-confirms');
    assert.equal(decideBargeInCandidate({
        ...tts, transcript: 'bisi bele bath north indian', intelligible: true, echoOverlap: 0.95
    }).reason, 'echo_similar', 'loud echo transcript rejected despite near level');
    assert.equal(decideBargeInCandidate({
        ...tts, transcript: 'wait stop that', intelligible: true, echoOverlap: 0
    }).decision, 'confirm', 'loud genuine barge-in still confirms');
    assert.ok(echoTokenOverlap('the answer is forty two', 'the answer is forty two today') >= 0.7);
    assert.equal(isBackchannelOnlyTranscript('mhm'), true);
    assert.equal(cleanSpeechFillers('mhm'), '', 'filler strip hides mhm, hence raw check');
});

test('worklet TTS echo: loud speaker bleed without a reference level cannot self-interrupt at a punctuation pause', () => {
    // Browser-speech fallback has no TTS reference signal, and the
    // neural reference dips near zero at a semicolon pause. Loud echo
    // for ~300ms must not promote; sustained genuine voice still does.
    const tts = workletHarness({ interruptible: true, userLevelRms: 0.08 });
    feedRms(tts, 300, 0.09);
    assert.equal(types(tts).filter(t => t === 'speech-start').length, 0,
        'loud echo burst does not cancel the reply');
    feedRms(tts, 320, 0.09);
    assert.equal(types(tts).filter(t => t === 'speech-start').length, 1,
        'sustained genuine voice still barges in');
});

test('worklet calibrated 0.08: far 0.015 TV never starts in thinking/listening; TTS ducks and restores', () => {
    const thinking = workletHarness({ bargeIn: true, userLevelRms: 0.08 });
    feedRms(thinking, 2000, 0.015); feedRms(thinking, 600, 0);
    assert.equal(types(thinking).filter(t => t === 'speech-start').length, 0);
    assert.equal(types(thinking).filter(t => t === 'speech-segment').length, 0);

    const listening = workletHarness({ userLevelRms: 0.08 });
    feedRms(listening, 2000, 0.015); feedRms(listening, 600, 0);
    assert.equal(types(listening).length, 0, 'no start, no segment, no preview source');

    const tts = workletHarness({ interruptible: true, userLevelRms: 0.08 });
    feedRms(tts, 2000, 0.025); feedRms(tts, 600, 0);
    assert.ok(types(tts).includes('speech-tentative'), 'possible speech ducks');
    assert.ok(types(tts).includes('speech-candidate-rejected'), 'far candidate rejected');
    assert.ok(types(tts).includes('speech-tentative-cancelled'), 'duck restored');
    assert.equal(types(tts).filter(t => t === 'speech-start').length, 0);
    // Suppression: same-level TV does not re-duck immediately.
    tts.sent.length = 0;
    feedRms(tts, 1000, 0.025);
    assert.equal(types(tts).filter(t => t === 'speech-tentative').length, 0);
});

test('worklet near confirms fast, loud faster, burst only tentative, hysteresis dips survive', () => {
    const near = workletHarness({ bargeIn: true, userLevelRms: 0.08 });
    let startAt = null;
    for (let ms = 20; ms <= 1000; ms += 20) {
        feedRms(near, 20, 0.05);
        if (types(near).includes('speech-start')) { startAt = ms; break; }
    }
    assert.ok(startAt !== null && startAt <= 500, `near confirm ${startAt}ms`);

    const loud = workletHarness({ bargeIn: true, userLevelRms: 0.08 });
    startAt = null;
    for (let ms = 20; ms <= 1000; ms += 20) {
        feedRms(loud, 20, 0.07);
        if (types(loud).includes('speech-start')) { startAt = ms; break; }
    }
    assert.ok(startAt !== null && startAt <= 200, `loud confirm ${startAt}ms`);

    const burst = workletHarness({ bargeIn: true, userLevelRms: 0.08 });
    feedRms(burst, 120, 0.05); feedRms(burst, 600, 0);
    assert.ok(types(burst).includes('speech-tentative'));
    assert.ok(types(burst).includes('speech-candidate-rejected'));
    assert.equal(types(burst).filter(t => t === 'speech-start').length, 0);

    const dip = workletHarness({ userLevelRms: 0.08 });
    feedRms(dip, 60, 0.05); feedRms(dip, 100, 0.012); feedRms(dip, 800, 0.05); feedRms(dip, 1900, 0);
    const seg = dip.sent.find(m => m.type === 'speech-segment');
    assert.ok(seg, 'hysteresis dip still segments');
    assert.ok(seg.voicedRmsP70 > 0.03, `p70 ${seg.voicedRmsP70}`);
});

test('worklet uncalibrated floors, strict boundary, off legacy', () => {
    const uncalFar = workletHarness({ bargeIn: true });
    feedRms(uncalFar, 1000, 0.018); feedRms(uncalFar, 400, 0);
    assert.equal(types(uncalFar).filter(t => t === 'speech-start').length, 0, '0.018 thinking rejected balanced');

    const uncalNear = workletHarness({ bargeIn: true });
    feedRms(uncalNear, 600, 0.03);
    assert.equal(types(uncalNear).filter(t => t === 'speech-start').length, 1, '0.03 thinking accepted');

    const strict = workletHarness({ bargeIn: true, nearFieldMode: 'strict' });
    feedRms(strict, 1000, 0.03); feedRms(strict, 400, 0);
    assert.equal(types(strict).filter(t => t === 'speech-start').length, 0, 'strict thinking floor 0.034');
    const strictNear = workletHarness({ bargeIn: true, nearFieldMode: 'strict' });
    feedRms(strictNear, 600, 0.04);
    assert.equal(types(strictNear).filter(t => t === 'speech-start').length, 1);

    const off = workletHarness({ nearFieldMode: 'off', userLevelRms: 0.08 });
    feedRms(off, 800, 0.015); feedRms(off, 1900, 0);
    assert.equal(types(off).filter(t => t === 'speech-segment').length, 1, 'off keeps legacy listening sensitivity');
});

function controllerHarness({ fetchPlan = [], candidatePartialMs = 60, candidateDeadlineMs = 400, spokenText = '', speechOptions = {} } = {}) {
    const machine = createInteractionStateMachine();
    const events = [], submissions = [], interims = [];
    let node;
    class Context {
        constructor() { this.state = 'running'; this.sampleRate = 16000; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
        addEventListener() {} removeEventListener() {} resume() { return Promise.resolve(); } close() { return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }
    class Node {
        constructor() { node = this; this.messages = []; this.port = { postMessage: msg => this.messages.push(msg) }; }
        connect() {} disconnect() {}
    }
    const controller = createConverseController({
        stateMachine: machine, AudioContext: Context, AudioWorkletNode: Node, frameStallMs: 0,
        maxSttRetries: 0, continuationGraceMs: 0, candidatePartialMs, candidateDeadlineMs,
        ...speechOptions,
        cleanTranscript: text => cleanSpeechFillers(text, { preserveSteering: true }),
        getActiveSpokenText: () => spokenText,
        acquireMicrophone: async () => {
            const track = {
                readyState: 'live', id: 'mic1', addEventListener() {}, removeEventListener() {}, stop() {},
                getSettings: () => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })
            };
            return { active: true, id: 'stream1', getAudioTracks: () => [track], getTracks: () => [track] };
        },
        onTentativeInterrupt: () => events.push('duck'),
        onTentativeInterruptCancelled: () => events.push('restore'),
        onInterrupt: () => events.push('cancel'),
        onBackchannelResume: () => { events.push('backchannel_resume'); return true; },
        onInterim: text => interims.push(text),
        fetch: async (url, options) => {
            events.push('stt');
            const next = fetchPlan.shift();
            return next ? next(url, options) : Response.json({ success: true, text: 'hello there friend' });
        },
        onFinal: text => { submissions.push(text); machine.transition('LISTENING'); }
    });
    return { machine, events, submissions, interims, controller, node: () => node };
}
const segmentMsg = (p70, voicedMs = 1000) => ({
    type: 'speech-segment', pcm16: new Int16Array(16000).fill(2000), sampleRate: 16000,
    durationMs: 1200, voicedMs, peak: 0.2, meanRms: p70, voicedRmsP70: p70, voicedRmsP90: p70 * 1.1
});

test('controller candidate hold never cancels; reject/deadline restores and generation continues', async () => {
    const h = controllerHarness({ candidatePartialMs: 5000, candidateDeadlineMs: 250 });
    try {
        await h.controller.start();
        h.machine.transition('GENERATING');
        h.controller.setProcessing(true);
        h.node().port.onmessage({ data: { type: 'speech-tentative', candidateState: 'thinking', voicedRmsP90: 0.025, nearFrames: 1 } });
        h.node().port.onmessage({ data: { type: 'speech-candidate', candidateState: 'thinking', voicedRmsP90: 0.025, nearFrames: 1 } });
        assert.equal(h.controller.getState().candidateHold, true);
        assert.deepEqual(h.events, ['duck'], 'hold ducks only, no cancel');
        await wait(350);
        assert.equal(h.controller.getState().candidateHold, false);
        assert.ok(h.events.includes('restore'), 'deadline reject restores');
        assert.ok(!h.events.includes('cancel'), 'generation never cancelled unconfirmed');
        assert.ok(h.node().messages.some(m => m.type === 'discard-utterance'), 'candidate audio discarded + suppression');
        assert.equal(h.machine.getState(), 'GENERATING', 'no LISTENING corruption during hold');
    } finally { h.controller.stop({ disableConverse: true }); h.machine.endSession(); }
});

test('controller ambiguous partial: backchannel and echo reject, near intelligible confirms', async () => {
    for (const [name, partialText, spoken, expect] of [
        ['backchannel', 'yeah', '', 'reject'],
        ['echo', 'the answer is forty two', 'the answer is forty two today', 'reject'],
        ['near', 'wait stop that please', '', 'confirm']
    ]) {
        const h = controllerHarness({
            candidatePartialMs: 30, candidateDeadlineMs: 5000, spokenText: spoken,
            fetchPlan: [() => Response.json({ success: true, text: 'calibration turn here' }), () => Response.json({ success: true, text: partialText })]
        });
        try {
            await h.controller.start();
            // Calibrate learned level 0.08 via a submitted turn.
            h.node().port.onmessage({ data: { type: 'speech-start' } });
            h.node().port.onmessage({ data: segmentMsg(0.08) });
            await wait(30);
            assert.equal(h.controller.endpointNow(), true, `${name} reactor press submits calibration`);
            await wait(30);
            assert.equal(h.controller.getState().userLevelRms, 0.08, name);
            h.events.length = 0;
            h.machine.transition('GENERATING');
            h.controller.setProcessing(true);
            h.node().port.onmessage({ data: { type: 'speech-candidate', candidateState: 'thinking', voicedRmsP70: 0.028, voicedRmsP90: 0.03, nearFrames: 4 } });
            await wait(80);
            const snapReq = h.node().messages.find(m => m.type === 'snapshot');
            assert.ok(snapReq, `${name} partial snapshot requested`);
            h.node().port.onmessage({ data: {
                type: 'utterance-snapshot', requestId: snapReq.requestId,
                pcm16: new Int16Array(8000).fill(1000), sampleRate: 16000,
                durationMs: 500, voicedMs: 400, voicedRmsP70: 0.028, voicedRmsP90: 0.03, nearFrames: 6
            } });
            await wait(50);
            if (expect === 'reject') {
                assert.ok(h.node().messages.some(m => m.type === 'discard-utterance'), name);
                assert.ok(!h.events.includes('cancel'), name);
            } else {
                assert.ok(h.node().messages.some(m => m.type === 'confirm-candidate'), name);
            }
        } finally { h.controller.stop({ disableConverse: true }); h.machine.endSession(); }
    }
});

test('controller learning on press, far segment drop without STT, poison guard, no preview render', async () => {
    const h = controllerHarness({
        fetchPlan: [
            () => Response.json({ success: true, text: 'first real turn here' }),
            () => Response.json({ success: true, text: 'second quieter turn here' }),
            () => Response.json({ success: true, text: 'mhm' })
        ]
    });
    try {
        await h.controller.start();
        h.node().port.onmessage({ data: { type: 'speech-start' } });
        h.node().port.onmessage({ data: segmentMsg(0.08) });
        await wait(30);
        assert.equal(h.submissions.length, 0, 'held until press');
        assert.equal(h.controller.endpointNow(), true);
        await wait(30);
        assert.equal(h.submissions.length, 1);
        assert.equal(h.controller.getState().userLevelRms, 0.08);

        // Far segment dropped before STT.
        h.controller.resumeListening({ ignoreProcessing: true });
        const sttBefore = h.events.filter(e => e === 'stt').length;
        h.node().port.onmessage({ data: segmentMsg(0.006) });
        await wait(30);
        assert.equal(h.events.filter(e => e === 'stt').length, sttBefore, 'far segment never reaches STT');
        assert.equal(h.submissions.length, 1);

        // Poison sample (0.02, >12dB below) submits on press but does not teach.
        h.node().port.onmessage({ data: { type: 'speech-start' } });
        h.node().port.onmessage({ data: segmentMsg(0.02) });
        await wait(30);
        assert.equal(h.controller.endpointNow(), true);
        await wait(30);
        assert.equal(h.submissions.length, 2);
        assert.equal(h.controller.getState().userLevelRms, 0.08, 'poison guard holds level');

        // No preview exists: speaking requests no snapshot and interim
        // never carries words, far voice or near.
        h.controller.resumeListening({ ignoreProcessing: true });
        h.node().port.onmessage({ data: { type: 'speech-start' } });
        await wait(150);
        assert.equal(h.node().messages.filter(m => m.type === 'snapshot').length, 0,
            'no preview snapshot requested');
        assert.ok(h.interims.every(text => text === ''), 'interim never renders transcript');
    } finally { h.controller.stop({ disableConverse: true }); h.machine.endSession(); }
});

test('controller backchannel mhm resumes without learning or submitting', async () => {
    const h = controllerHarness({
        fetchPlan: [
            () => Response.json({ success: true, text: 'a real first turn' }),
            () => Response.json({ success: true, text: 'mhm' })
        ]
    });
    try {
        await h.controller.start();
        h.node().port.onmessage({ data: { type: 'speech-start' } });
        h.node().port.onmessage({ data: segmentMsg(0.08) });
        await wait(30);
        assert.equal(h.controller.endpointNow(), true);
        await wait(30);
        assert.equal(h.controller.getState().userLevelRms, 0.08);
        h.machine.transition('SPEAKING');
        h.controller.pauseForSpeech();
        h.node().port.onmessage({ data: { type: 'speech-start' } });
        h.node().port.onmessage({ data: segmentMsg(0.03, 400) });
        await wait(40);
        assert.ok(h.events.includes('backchannel_resume'));
        assert.equal(h.submissions.length, 1, 'mhm not submitted');
        assert.equal(h.controller.getState().userLevelRms, 0.08, 'backchannel does not teach');
    } finally { h.controller.stop({ disableConverse: true }); h.machine.endSession(); }
});

test('MediaRecorder fallback parity: far candidate rejected, near confirms, stats reported', async () => {
    let level = 0;
    const events = [], segments = [];
    class Recorder {
        static isTypeSupported() { return true; }
        constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
        start() { this.state = 'recording'; }
        stop() {
            this.state = 'inactive';
            this.ondataavailable?.({ data: new Blob([new Uint8Array(512)]) });
            this.onstop?.();
        }
    }
    const analyser = {
        fftSize: 2048,
        getFloatTimeDomainData(buf) { buf.fill(level); }
    };
    const stream = { active: true, getAudioTracks: () => [{ readyState: 'live' }] };
    const fallback = createMediaRecorderFallback({
        stream, analyserNode: analyser, MediaRecorder: Recorder,
        getVadConfig: () => ({ nearFieldMode: 'balanced', userLevelRms: 0.08 }),
        onSpeechTentative: () => events.push('tentative'),
        onSpeechCandidate: () => events.push('candidate'),
        onSpeechCandidateRejected: info => events.push(`rejected:${info.reason}`),
        onSpeechTentativeCancelled: () => events.push('restore'),
        onSpeechStart: info => events.push(`start:${info.voicedRmsP70?.toFixed(3)}`),
        onSegment: seg => segments.push(seg),
        onTelemetry() {}, onError() {}
    });
    try {
        fallback.start();
        fallback.setGate(true, { bargeIn: 'thinking' });
        level = 0.023; // candidate entry, below near gate 0.024
        await wait(650);
        assert.ok(events.includes('candidate'), JSON.stringify(events));
        assert.ok(events.some(e => e.startsWith('rejected:')), JSON.stringify(events));
        assert.ok(!events.some(e => e.startsWith('start:')), 'far fallback never starts');
        level = 0;
        await wait(80);
        events.length = 0;
        fallback.setGate(true, { bargeIn: 'thinking' });
        level = 0.05;
        await wait(500);
        assert.ok(events.some(e => e.startsWith('start:')), JSON.stringify(events));
        level = 0;
        await wait(2100);
        assert.equal(segments.length, 1);
        assert.ok(segments[0].voicedRmsP70 > 0.03, 'fallback segment p70 reported');
    } finally { fallback.dispose(); }
});


test('worklet normal-volume interruption is heard while TTS reference is loud, echo alone is not', () => {
    // Regression: echo offset was 0.45x output level and double-counted
    // in the near gate, so a normal voice never even opened a candidate
    // while JARVIS spoke loudly.
    const echoOnly = workletHarness({ interruptible: true, userLevelRms: 0.08 });
    echoOnly.port.onmessage({ data: { type: 'tts-reference', active: true, rms: 0.15 } });
    feedRms(echoOnly, 900, 0.03);
    assert.equal(types(echoOnly).filter(t => t === 'speech-start').length, 0,
        'speaker echo alone does not self-interrupt');

    const user = workletHarness({ interruptible: true, userLevelRms: 0.08 });
    user.port.onmessage({ data: { type: 'tts-reference', active: true, rms: 0.15 } });
    feedRms(user, 700, 0.05);
    assert.equal(types(user).filter(t => t === 'speech-start').length, 1,
        'normal-volume sustained voice barges in over loud TTS');
});

test('worklet candidate survives a natural inter-word pause', () => {
    const thinking = workletHarness({ bargeIn: true, userLevelRms: 0.08 });
    feedRms(thinking, 200, 0.05);
    feedRms(thinking, 200, 0);
    feedRms(thinking, 500, 0.05);
    assert.equal(types(thinking).filter(t => t === 'speech-start').length, 1,
        '"wait... stop that" phrasing confirms instead of candidate_ended reject');
});

test('Automatic TinyASR timeout leaves enough time for Whisper candidate fallback; Local only never uploads', async () => {
    for (const mode of ['auto', 'local']) {
        let localBudget = 0;
        const h = controllerHarness({
            candidatePartialMs: 30, candidateDeadlineMs: 5000,
            speechOptions: {
                previewFetchTimeoutMs: 1000,
                speechPrefs: { mode, prepared: true, language: 'en' },
                localTranscriber: (_blob, {timeoutMs}) => {
                    localBudget = timeoutMs;
                    return new Promise(() => {});
                }
            },
            fetchPlan: [async (_url, {signal, body}) => {
                assert.equal(JSON.parse(body).partial, 'candidate');
                // More than the old 100 ms fallback reserve.
                await wait(250);
                if (signal.aborted) throw new Error('Cloud fallback aborted');
                return Response.json({ success: true, text: 'wait stop that please' });
            }]
        });
        try {
            await h.controller.start();
            h.machine.transition('GENERATING');
            h.controller.setProcessing(true);
            h.node().port.onmessage({ data: { type: 'speech-candidate', candidateState: 'thinking', voicedRmsP70: 0.018, voicedRmsP90: 0.02, nearFrames: 4 } });
            await wait(80);
            const snapReq = h.node().messages.find(m => m.type === 'snapshot');
            assert.ok(snapReq);
            h.node().port.onmessage({ data: {
                type: 'utterance-snapshot', requestId: snapReq.requestId,
                pcm16: new Int16Array(8000).fill(1000), sampleRate: 16000,
                durationMs: 500, voicedMs: 400, voicedRmsP70: 0.018, voicedRmsP90: 0.02, nearFrames: 6
            } });
            await wait(1250);
            if (mode === 'auto') {
                assert.ok(localBudget > 0 && localBudget <= 400, 'local attempt reserves the cloud budget');
                assert.ok(h.events.includes('stt'), 'Whisper candidate fallback used');
                assert.ok(h.node().messages.some(m => m.type === 'confirm-candidate'), 'fallback can confirm real interruption');
            } else {
                assert.ok(localBudget > 400, 'strict mode can use the larger local budget');
                assert.ok(!h.events.includes('stt'), 'Local only never sends candidate audio to Whisper');
            }
        } finally { h.controller.stop({ disableConverse: true }); h.machine.endSession(); }
    }
});

test('controller candidate deadline waits for a slow partial verdict, deadline reject does not suppress user level', async () => {
    const slow = controllerHarness({
        candidatePartialMs: 30, candidateDeadlineMs: 200,
        fetchPlan: [async () => { await wait(500); return Response.json({ success: true, text: 'wait stop that please' }); }]
    });
    try {
        await slow.controller.start();
        slow.machine.transition('GENERATING');
        slow.controller.setProcessing(true);
        slow.node().port.onmessage({ data: { type: 'speech-candidate', candidateState: 'thinking', voicedRmsP70: 0.018, voicedRmsP90: 0.02, nearFrames: 4 } });
        await wait(80);
        const snapReq = slow.node().messages.find(m => m.type === 'snapshot');
        assert.ok(snapReq, 'partial snapshot requested');
        slow.node().port.onmessage({ data: {
            type: 'utterance-snapshot', requestId: snapReq.requestId,
            pcm16: new Int16Array(8000).fill(1000), sampleRate: 16000,
            durationMs: 500, voicedMs: 400, voicedRmsP70: 0.018, voicedRmsP90: 0.02, nearFrames: 6
        } });
        await wait(800);
        assert.ok(slow.node().messages.some(m => m.type === 'confirm-candidate'),
            'slow partial verdict still confirms instead of deadline reject');
        assert.ok(!slow.node().messages.some(m => m.type === 'discard-utterance'),
            'genuine interruption audio is not discarded');
    } finally { slow.controller.stop({ disableConverse: true }); slow.machine.endSession(); }

    const deadline = controllerHarness({ candidatePartialMs: 5000, candidateDeadlineMs: 150 });
    try {
        await deadline.controller.start();
        deadline.machine.transition('GENERATING');
        deadline.controller.setProcessing(true);
        deadline.node().port.onmessage({ data: { type: 'speech-candidate', candidateState: 'thinking', voicedRmsP90: 0.05, nearFrames: 4 } });
        await wait(300);
        const discard = deadline.node().messages.find(m => m.type === 'discard-utterance');
        assert.ok(discard, 'deadline reject discards candidate');
        assert.equal(discard.suppressGateRms, 0,
            'deadline reject must not suppress the user voice level on retry');
    } finally { deadline.controller.stop({ disableConverse: true }); deadline.machine.endSession(); }
});

test('settings wiring, cache version, no upper Converse interrupt control', () => {
    const settings = fs.readFileSync('app/features/settings-runtime.js', 'utf8');
    assert.match(settings, /Background Voices/);
    assert.match(settings, /Ignore TV and far-away voices in Voice mode/);
    assert.match(settings, /setVoicePreference\?\.\('nearFieldMode'/);
    const legacy = fs.readFileSync('app/legacy-runtime.js', 'utf8');
    assert.match(legacy, /nearFieldMode/);
    assert.match(legacy, /setConverseVadConfig\?\.\(\{ nearFieldMode: next\.nearFieldMode \}\)/);
    // No upper Converse window: no interrupt button; the blinking
    // rightmost composer button stops Converse in every phase.
    assert.ok(!legacy.includes('converse-live-interrupt-btn'));
    assert.match(legacy, /replyBusy\) \{ stopActiveGeneration\('manual'\); return; \}/);
    assert.match(legacy, /JarvisSpeechInput\?\.endpointNow\?\.\(\);/);
    for (const file of ['app/bootstrap.js', 'app/speech-input.js']) {
        assert.match(fs.readFileSync(file, 'utf8'), /2\.5\.1/, file);
    }
    for (const file of ['app/converse-controller.js', 'app/converse-audio-session.js']) {
        assert.match(fs.readFileSync(file, 'utf8'), /2\.4\.8/, file);
    }
    assert.match(fs.readFileSync('app/converse-audio-session.js', 'utf8'), /getSettings/);
});
