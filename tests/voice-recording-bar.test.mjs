import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createVoiceRecordingBar, formatRecordingTime } from '../app/voice-recording-bar.js';
import { createWaveformPath, createDictationWaveform } from '../app/dictation-waveform.js';
import { installSpeechInputUI, installConverseLongPress } from '../app/speech-input.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class MockElement {
    constructor(id = '') {
        this.id = id;
        const classes = new Set();
        this.classList = {
            add: (...cs) => cs.forEach(c => classes.add(c)),
            remove: (...cs) => cs.forEach(c => classes.delete(c)),
            toggle: (c, val) => {
                if (val === undefined) {
                    if (classes.has(c)) classes.delete(c); else classes.add(c);
                } else if (val) classes.add(c); else classes.delete(c);
            },
            contains: c => classes.has(c)
        };
        this.style = { setProperty: (k, v) => { this.style[k] = v; } };
        this.dataset = {};
        this.attributes = {};
        this.listeners = {};
        this.children = [];
        this.textContent = '';
        this.value = '';
        this.hidden = false;
        this.disabled = false;
        this.scrollHeight = 120;
        this.scrollTop = 0;
        this.selectionStart = 0;
    }
    addEventListener(event, fn) {
        (this.listeners[event] ||= []).push(fn);
    }
    dispatchEvent(event) {
        for (const fn of this.listeners[event.type] || []) fn(event);
        return true;
    }
    click() {
        if (this.disabled) return;
        for (const fn of this.listeners.click || []) fn({ type: 'click' });
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    appendChild(child) { this.children.push(child); return child; }
    contains(child) {
        return this.children.some(c => c === child || c.contains?.(child));
    }
    remove() { this.removed = true; }
    querySelectorAll() { return []; }
    focus() {
        globalThis.__activeElement = this;
        if (globalThis.document) globalThis.document.activeElement = this;
    }
    setSelectionRange(start) { this.selectionStart = start; }
}

const BAR_IDS = [
    'text-input', 'voice-to-text-btn', 'speech-input-status', 'input-bar-inner',
    'send-message-btn', 'voice-recording-bar', 'voice-bar-transcript',
    'voice-bar-settled', 'voice-bar-interim', 'voice-bar-placeholder',
    'voice-bar-state-label', 'voice-bar-timer', 'voice-bar-delete',
    'voice-bar-stop', 'voice-bar-send', 'voice-recording-waveform'
];

function installDom() {
    const elements = Object.fromEntries(BAR_IDS.map(id => [id, new MockElement(id)]));
    elements['voice-recording-bar'].hidden = true;
    const body = new MockElement('body');
    const docListeners = {};
    globalThis.document = {
        body,
        activeElement: null,
        listeners: docListeners,
        getElementById: id => elements[id] || null,
        createElement: tag => new MockElement(tag),
        querySelector: () => null,
        addEventListener(event, fn) { (docListeners[event] ||= []).push(fn); }
    };
    elements['input-bar-inner'].appendChild(elements['text-input']);
    elements['input-bar-inner'].appendChild(elements['voice-to-text-btn']);
    elements['input-bar-inner'].appendChild(elements['send-message-btn']);
    for (const id of ['voice-bar-delete', 'voice-bar-stop', 'voice-bar-send']) {
        elements['voice-recording-bar'].appendChild(elements[id]);
    }
    globalThis.addEventListener = () => {};
    globalThis.innerWidth = 400;
    globalThis.innerHeight = 800;
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.requestAnimationFrame = fn => setTimeout(() => fn(performance.now()), 5);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);
    globalThis.JarvisConverseTts = {};
    globalThis.autoResizeComposerTextarea = () => {};
    globalThis.toggleSendButton = () => {};
    globalThis.handleComposerInput = () => {};
    globalThis.updateComposerPlaceholder = () => {};
    globalThis.updateLiveConverseOverlay = () => {};
    globalThis.isConverseSpeechActive = () => false;
    delete globalThis.endConverseMode;
    globalThis.__activeElement = null;
    return elements;
}

class FakeRecognition {
    static instances = [];
    constructor() { FakeRecognition.instances.push(this); this.results = []; }
    start() { this.onstart?.(); }
    stop() { this.onend?.(); }
    abort() { this.onend?.(); }
    emit(text, isFinal = false) {
        const index = this.results.at(-1)?.isFinal ? this.results.length : Math.max(0, this.results.length - 1);
        const result = [{ transcript: text }];
        result.isFinal = isFinal;
        this.results[index] = result;
        this.onresult?.({ resultIndex: index, results: this.results });
    }
}

function barText(els) {
    return `${els['voice-bar-settled'].textContent}${els['voice-bar-interim'].textContent}`.trim();
}

test('bar unit: timer format, phases, labels, disabled states, focus, reduced motion', () => {
    assert.equal(formatRecordingTime(0), '00:00');
    assert.equal(formatRecordingTime(61_500), '01:01');
    assert.equal(formatRecordingTime(3_661_000), '61:01');

    const els = Object.fromEntries(BAR_IDS.map(id => [id, new MockElement(id)]));
    let now = 1_000_000;
    let tick = null;
    const calls = [];
    const bar = createVoiceRecordingBar({
        root: els['voice-recording-bar'],
        transcript: els['voice-bar-transcript'],
        settled: els['voice-bar-settled'],
        interim: els['voice-bar-interim'],
        placeholder: els['voice-bar-placeholder'],
        stateLabel: els['voice-bar-state-label'],
        timer: els['voice-bar-timer'],
        deleteButton: els['voice-bar-delete'],
        stopButton: els['voice-bar-stop'],
        sendButton: els['voice-bar-send'],
        now: () => now,
        setInterval: fn => { tick = fn; return { unref() {} }; },
        clearInterval: () => { tick = null; },
        reducedMotion: true,
        onDelete: () => calls.push('delete'),
        onStop: () => calls.push('stop'),
        onSend: () => calls.push('send')
    });
    assert.equal(els['voice-recording-bar'].dataset.reducedMotion, 'true');

    bar.update({ mode: 'dictation', phase: 'starting', startedAt: now, placeholder: 'Listening…', returnFocusTo: els['text-input'] });
    assert.equal(els['voice-recording-bar'].hidden, false);
    assert.equal(globalThis.__activeElement, els['voice-recording-bar'], 'focus lands on the bar');
    assert.equal(els['voice-bar-delete'].disabled, false, 'delete enabled while starting');
    assert.equal(els['voice-bar-stop'].disabled, true);
    assert.equal(els['voice-bar-send'].disabled, true);
    assert.equal(els['voice-bar-placeholder'].textContent, 'Listening…');

    bar.update({ mode: 'dictation', phase: 'recording', startedAt: now, settled: 'Hello', interim: 'there', canSend: true, hasUtterance: true });
    assert.equal(barText(els), 'Hello there');
    assert.equal(els['voice-bar-send'].disabled, false);
    assert.equal(els['voice-bar-send'].getAttribute('aria-label'), 'Send dictation');
    assert.equal(els['voice-bar-stop'].getAttribute('aria-label'), 'Stop recording and keep text');
    now += 65_000;
    tick();
    assert.equal(els['voice-bar-timer'].textContent, '01:05');
    assert.equal(els['voice-bar-timer'].getAttribute('aria-label'), 'Recording time 01:05');

    bar.update({ mode: 'dictation', phase: 'transcribing', frozenMs: 65_000, settled: 'Hello there' });
    assert.equal(els['voice-bar-state-label'].textContent, 'Transcribing…');
    assert.equal(els['voice-bar-delete'].disabled, false, 'delete cancels transcription');
    assert.equal(els['voice-bar-stop'].disabled, true);
    assert.equal(els['voice-bar-send'].disabled, true);
    assert.equal(tick, null, 'timer frozen: no ticker');

    bar.update({ mode: 'dictation', phase: 'recording', startedAt: now, settled: 'Hello there', canSend: true });
    assert.equal(els['voice-bar-state-label'].textContent, '');
    els['voice-bar-stop'].click();
    assert.deepEqual(calls, ['stop']);
    bar.hide();
    assert.equal(els['voice-recording-bar'].hidden, true);
    assert.equal(globalThis.__activeElement, els['text-input'], 'focus returns on end');
});

test('waveform: centre-weighted thick bars, setLevel holds then settles', async () => {
    const path = createWaveformPath();
    let d = '';
    for (let i = 0; i < 60; i++) d = path(0.8, 24);
    const bars = [...d.matchAll(/M([\d.]+) ([\d.]+)V([\d.]+)/g)]
        .map(m => ({ x: Number(m[1]), height: Number(m[3]) - Number(m[2]) }));
    assert.ok(bars.length > 20);
    const centre = bars.reduce((a, b) => (Math.abs(b.x - 160) < Math.abs(a.x - 160) ? b : a));
    const edge = bars[0];
    assert.ok(centre.height > edge.height * 1.8, `centre ${centre.height} vs edge ${edge.height}`);

    const attrs = [];
    const mockPath = { setAttribute: (k, v) => { if (k === 'd') attrs.push(v); } };
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.requestAnimationFrame = fn => setTimeout(() => fn(performance.now()), 2);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);
    const viz = createDictationWaveform(mockPath);
    viz.setLevel(0.9);
    await wait(60);
    assert.ok(attrs.some(value => value.includes('V')), 'setLevel drives bars without a stream');
    viz.setLevel(0);
    for (let i = 0; i < 60 && attrs.at(-1) !== 'M0 20H320'; i++) await wait(25);
    assert.equal(attrs.at(-1), 'M0 20H320', 'settles back to the dotted baseline');
    viz.stop();
});

test('dictation: interim visible only in bar, composer hidden, delete restores prior draft', async () => {
    const els = installDom();
    FakeRecognition.instances = [];
    globalThis.SpeechRecognition = FakeRecognition;
    els['text-input'].value = 'Typed draft';
    const controller = installSpeechInputUI({ onSendRequested: () => {} });
    try {
        await controller.toggleDictation();
        const rec = FakeRecognition.instances.at(-1);
        rec.emit('hello there', false);
        assert.equal(els['text-input'].value, 'Typed draft Hello there', 'composer text visible');
        assert.equal(els['voice-recording-bar'].hidden, false);
        assert.equal(els['voice-recording-bar'].dataset.mode, 'dictation');
        assert.equal(els['voice-recording-bar'].dataset.phase, 'recording');
        assert.equal(barText(els), 'Hello there', 'interim mirrored above the bar');
        assert.match(els['voice-bar-timer'].textContent, /^00:0\d$/);
        assert.equal(els['voice-bar-delete'].getAttribute('aria-label'), 'Delete recording');
        assert.equal(els['voice-bar-send'].disabled, false);
        assert.equal(globalThis.__activeElement, els['voice-recording-bar']);

        els['voice-bar-delete'].click();
        assert.equal(els['text-input'].value, 'Typed draft', 'prior draft restored');
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(controller.getState().mode, 'idle');
        assert.equal(globalThis.__activeElement, els['text-input']);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('dictation: stop keeps final text editable, send waits for final and fires once, empty send disabled', async () => {
    const els = installDom();
    FakeRecognition.instances = [];
    globalThis.SpeechRecognition = FakeRecognition;
    let sends = 0;
    const controller = installSpeechInputUI({ onSendRequested: () => { sends += 1; } });
    try {
        await controller.toggleDictation();
        assert.equal(els['voice-bar-send'].disabled, true, 'empty dictation cannot send');
        els['voice-bar-send'].click();
        assert.equal(sends, 0);
        let rec = FakeRecognition.instances.at(-1);
        rec.emit('keep this editable', false);
        els['voice-bar-stop'].click();
        assert.equal(els['text-input'].value, 'Keep this editable');
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(sends, 0, 'stop does not auto-send');
        assert.equal(globalThis.__activeElement, els['text-input']);
        assert.equal(els['text-input'].selectionStart, els['text-input'].value.length);

        els['text-input'].value = '';
        await controller.toggleDictation();
        rec = FakeRecognition.instances.at(-1);
        rec.emit('send this please', false);
        assert.equal(els['voice-bar-send'].disabled, false);
        // Final words flush only after prepareSubmit stops recognition.
        rec.stop = () => {
            queueMicrotask(() => {
                rec.emit('send this please now', true);
                rec.onend?.();
            });
        };
        els['voice-bar-send'].click();
        els['voice-bar-send'].click();
        await wait(60);
        assert.equal(sends, 1, 'send fires exactly once');
        assert.equal(els['text-input'].value, 'Send this please now', 'final transcript landed before send');
        assert.equal(els['voice-recording-bar'].hidden, true);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('dictation: starting phase and error phase keep delete live', async () => {
    const els = installDom();
    class StalledRecognition extends FakeRecognition {
        start() { /* never starts */ }
    }
    FakeRecognition.instances = [];
    globalThis.SpeechRecognition = StalledRecognition;
    const controller = installSpeechInputUI({});
    try {
        const starting = controller.toggleDictation();
        await wait(10);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'starting');
        assert.equal(els['voice-bar-delete'].disabled, false);
        assert.equal(els['voice-bar-stop'].disabled, true);
        assert.equal(els['voice-bar-send'].disabled, true);
        els['voice-bar-delete'].click();
        await starting;
        assert.equal(els['voice-recording-bar'].hidden, true);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }

    const els2 = installDom();
    FakeRecognition.instances = [];
    globalThis.SpeechRecognition = FakeRecognition;
    const controller2 = installSpeechInputUI({});
    try {
        await controller2.toggleDictation();
        FakeRecognition.instances.at(-1).onerror({ error: 'not-allowed' });
        await wait(10);
        assert.equal(els2['voice-recording-bar'].dataset.phase, 'error');
        assert.match(els2['voice-bar-placeholder'].textContent, /permission was denied/i);
        assert.equal(els2['voice-bar-delete'].disabled, false);
        assert.equal(els2['voice-bar-send'].disabled, true);
        els2['voice-bar-delete'].click();
        assert.equal(els2['voice-recording-bar'].hidden, true);
        assert.equal(globalThis.__activeElement, els2['text-input']);
    } finally {
        controller2.stop({ disableConverse: true, cancelled: true });
    }
});

function recorderGlobals({ fetchImpl }) {
    const tracks = [];
    const recordings = [];
    class Recorder {
        static isTypeSupported(type) { return type === 'audio/webm'; }
        constructor() { this.mimeType = 'audio/webm'; this.state = 'inactive'; recordings.push(this); }
        start() { this.state = 'recording'; }
        stop() {
            this.state = 'inactive';
            queueMicrotask(() => {
                this.ondataavailable?.({ data: new Blob(['recorded audio']) });
                this.onstop?.();
            });
        }
    }
    class Reader {
        readAsDataURL() {
            queueMicrotask(() => {
                this.result = 'data:audio/webm;base64,YXVkaW8=';
                this.onloadend?.();
            });
        }
    }
    delete globalThis.SpeechRecognition;
    delete globalThis.webkitSpeechRecognition;
    delete globalThis.AudioContext;
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true, writable: true,
        value: {
            userAgent: 'fixture',
            mediaDevices: {
                getUserMedia: async () => {
                    const track = { enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } };
                    tracks.push(track);
                    return { active: true, getTracks: () => [track], getAudioTracks: () => [track] };
                }
            }
        }
    });
    globalThis.MediaRecorder = Recorder;
    globalThis.FileReader = Reader;
    globalThis.fetch = fetchImpl;
    return { tracks, recordings };
}

test('dictation fallback: Listening placeholder, no fake interim, final lands on stop', async () => {
    const els = installDom();
    recorderGlobals({ fetchImpl: async () => Response.json({ success: true, text: 'Whisper words.' }) });
    const controller = installSpeechInputUI({});
    try {
        await controller.toggleDictation();
        await wait(10);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'recording');
        assert.equal(els['voice-bar-placeholder'].textContent, 'Listening…');
        assert.equal(barText(els), '', 'no invented interim text');
        assert.equal(els['voice-bar-send'].disabled, true);
        els['voice-bar-stop'].click();
        await wait(60);
        assert.equal(els['text-input'].value, 'Whisper words.');
        assert.equal(els['voice-recording-bar'].hidden, true);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('dictation transcribing: timer frozen, delete cancels the upload and restores draft', async () => {
    const els = installDom();
    let resolveFetch;
    recorderGlobals({
        fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; })
    });
    els['text-input'].value = 'Keep this';
    const controller = installSpeechInputUI({});
    try {
        await controller.toggleDictation();
        await wait(10);
        els['voice-bar-stop'].click();
        await wait(30);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'transcribing');
        assert.equal(els['voice-bar-state-label'].textContent, 'Transcribing…');
        assert.equal(els['voice-bar-delete'].disabled, false);
        assert.equal(els['voice-bar-stop'].disabled, true);
        assert.equal(els['voice-bar-send'].disabled, true);
        const frozen = els['voice-bar-timer'].textContent;
        await wait(300);
        assert.equal(els['voice-bar-timer'].textContent, frozen, 'timer frozen while transcribing');
        els['voice-bar-delete'].click();
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(els['text-input'].value, 'Keep this');
        resolveFetch(Response.json({ success: true, text: 'Late words.' }));
        await wait(40);
        assert.equal(els['text-input'].value, 'Keep this', 'cancelled transcription never lands');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

function fakeConverse() {
    let callbacks = null;
    let gate = false;
    let active = false;
    const calls = { flush: 0, discard: [], snapshotId: null };
    const segment = () => ({
        blob: new Blob(['audio-bytes']), mimeType: 'audio/wav',
        durationMs: 1200, voicedMs: 1000, voicedRmsP70: 0.05, voicedRmsP90: 0.08
    });
    const factory = opts => {
        callbacks = opts;
        return {
            activateFromGesture: async () => { active = true; gate = true; return { ok: true, mode: 'worklet' }; },
            isActive: () => active,
            isGateOpen: () => gate,
            setGate: open => { gate = Boolean(open); },
            getHealthSnapshot: () => ({ pipelineMode: 'worklet' }),
            getPipelineMode: () => 'worklet',
            discardCandidate: msg => { calls.discard.push(msg); return true; },
            flushSpeech: () => {
                calls.flush += 1;
                queueMicrotask(() => callbacks.onSpeechSegment(segment()));
            },
            teardown: () => { active = false; gate = false; },
            updateVadConfig: () => ({}),
            setTtsReference: () => true,
            requestUtteranceSnapshot: id => { calls.snapshotId = id; return true; },
            verifyAndRepairHealth: async () => true,
            resumeFromGesture: async () => true,
            getAudioContext: () => null,
            confirmCandidate: () => true
        };
    };
    return {
        factory, calls,
        speechStart: () => callbacks.onSpeechStart({}),
        segment: () => callbacks.onSpeechSegment(segment()),
        snapshot: () => callbacks.onUtteranceSnapshot({
            requestId: calls.snapshotId,
            pcm16: new Int16Array(16000).fill(1200),
            sampleRate: 16000, durationMs: 900, voicedMs: 800, voicedRmsP70: 0.05
        })
    };
}

async function startConverse({ sttTexts, onSubmit }) {
    const els = installDom();
    globalThis.AudioContext = class {};
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true, writable: true,
        value: { userAgent: 'fixture', mediaDevices: { getUserMedia: async () => ({}) } }
    });
    const fake = fakeConverse();
    const machine = createInteractionStateMachine();
    const bubble = { text: null, cleared: 0 };
    globalThis.updateLiveSpeechTranscriptionOnScreen = text => { bubble.text = text; };
    globalThis.clearLiveSpeechTranscriptionOnScreen = () => { bubble.text = null; bubble.cleared += 1; };
    const queue = [...sttTexts];
    const controller = installSpeechInputUI({
        createAudioSession: fake.factory,
        stateMachine: machine,
        previewFirstMs: 100,
        previewIntervalMs: 10_000,
        fetch: async () => Response.json({ success: true, text: queue.shift() || '' }),
        onSubmit
    });
    await controller.start({ converse: true });
    await wait(10);
    return { els, fake, machine, bubble, controller };
}

test('converse: arc reactor in rightmost button, transcript held out of chat until press, composer transforms, mic mutes red', async () => {
    const submits = [];
    const { els, fake, bubble, controller } = await startConverse({
        sttTexts: ['hello converse'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        assert.equal(els['voice-recording-bar'].hidden, true, 'no upper Converse window');
        assert.equal(els['send-message-btn'].dataset.reactorState, 'listening');
        assert.match(els['send-message-btn'].getAttribute('aria-label'), /Speak, then press to send/);
        assert.equal(els['input-bar-inner'].classList.contains('is-converse-mode'), true, 'composer transforms');
        assert.equal(els['send-message-btn'].classList.contains('is-converse-active'), true, 'rightmost button active/blinking');
                assert.equal(els['send-message-btn'].getAttribute('aria-pressed'), 'true');
        assert.equal(els['voice-to-text-btn'].classList.contains('is-converse-mic'), true);
        assert.equal(els['voice-to-text-btn'].classList.contains('is-converse-muted'), false);
        assert.equal(els['voice-to-text-btn'].getAttribute('aria-label'), 'Mute microphone');

        // Pressing with nothing spoken sends nothing.
        controller.endpointNow();
        await wait(20);
        assert.equal(submits.length, 0, 'empty reactor press is a no-op');

        fake.speechStart();
        await wait(140);
        fake.snapshot();
        await wait(30);
        assert.equal(bubble.text, null, 'transcript NOT in chat before reactor press');
        assert.equal(barText(els), '');
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(submits.length, 0);

        // Silence ends the segment and holds the transcript; no send.
        fake.segment();
        await wait(60);
        assert.equal(controller.getState().hasHeldTranscript, true, 'transcript held after silence');
        assert.equal(submits.length, 0, 'silence alone never sends');
        assert.equal(bubble.text, null, 'held transcript still not in chat');
        assert.equal(els['send-message-btn'].dataset.reactorState, 'held');
        assert.match(els['send-message-btn'].getAttribute('aria-label'), /Send voice message/);

        // Adjacent mic in Converse = mute/unmute, never dictation, and
        // muting preserves the held transcript.
        await globalThis.toggleVoiceToText();
        assert.equal(controller.getState().muted, true);
        assert.equal(controller.getState().converseEnabled, true, 'mute keeps Converse');
        assert.equal(controller.getState().mode, 'converse', 'mic did not start dictation');
        assert.equal(controller.getState().hasHeldTranscript, true, 'mute preserves held transcript');
        assert.equal(els['voice-to-text-btn'].classList.contains('is-converse-muted'), true, 'mic glows red when muted');
        assert.equal(els['voice-to-text-btn'].getAttribute('aria-label'), 'Unmute microphone');
        assert.equal(els['voice-to-text-btn'].getAttribute('aria-pressed'), 'true');
        assert.equal(els['send-message-btn'].classList.contains('is-converse-active'), true, 'rightmost keeps blinking while muted');
        assert.equal(els['send-message-btn'].dataset.reactorState, 'muted');
        assert.equal(els['voice-recording-bar'].hidden, true);

        // Reactor press while muted still sends held words to chat+reply.
        controller.endpointNow();
        await wait(40);
        assert.equal(submits.length, 1, 'reactor press sends held transcript');
        assert.equal(submits[0].text, 'Hello converse');
        assert.equal(controller.getState().hasHeldTranscript, false, 'hold cleared after send');
        controller.endpointNow();
        await wait(20);
        assert.equal(submits.length, 1, 'double press never resends');

        await globalThis.toggleVoiceToText();
        assert.equal(controller.getState().muted, false);
        assert.equal(els['voice-to-text-btn'].classList.contains('is-converse-muted'), false);
        assert.equal(els['voice-to-text-btn'].getAttribute('aria-label'), 'Mute microphone');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
    assert.equal(els['send-message-btn'].dataset.reactorState, undefined, 'reactor state clears when Converse ends');
});
test('converse: reactor tap endpoints immediately and bypasses the fragment hold', async () => {
    const submits = [];
    const { els, fake, machine, controller } = await startConverse({
        sttTexts: ['tell me about this because'],
        onSubmit: async submission => { submits.push(submission); }
    });
    const tapCentre = () => controller.endpointNow();
    try {
        fake.speechStart();
        tapCentre();
        assert.equal(fake.calls.flush, 1, 'reactor tap endpoints without silence');
        await wait(60);
        assert.equal(submits.length, 1, 'force-submit bypasses continuation hold');
        assert.equal(submits[0].text, 'Tell me about this because');
        assert.equal(els['voice-recording-bar'].hidden, true, 'no upper window while thinking');
        assert.equal(els['send-message-btn'].classList.contains('is-converse-active'), true,
            'rightmost reactor still blinks while thinking (tap stops reply)');
        assert.equal(els['input-bar-inner'].classList.contains('is-converse-mode'), true);

        machine.transition('LISTENING');
        controller.resumeListening({ reason: 'test_reply_done' });
        await wait(10);
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(controller.getState().listening, true);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: held transcript sends on reactor tap', async () => {
    const submits = [];
    const { els, fake, controller } = await startConverse({
        sttTexts: ['I want to go and'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        fake.speechStart();
        fake.segment();
        await wait(60);
        assert.equal(submits.length, 0, 'transcript held until press');
        assert.equal(controller.getState().hasPendingFragment, true);
        assert.equal(barText(els), '', 'held transcript in no bar and no chat');
        assert.equal(els['voice-recording-bar'].hidden, true);
        controller.endpointNow();
        await wait(40);
        assert.equal(submits.length, 1, 'held transcript submitted on reactor tap');
        assert.equal(submits[0].text, 'I want to go and');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: segments accumulate held, reactor press during speech or transcription sends combined', async () => {
    const submits = [];
    const { els, fake, controller } = await startConverse({
        sttTexts: ['first part', 'second part', 'third part'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        fake.speechStart();
        fake.segment();
        await wait(60);
        assert.equal(controller.getState().heldTranscriptText, 'First part');
        fake.speechStart();
        fake.segment();
        await wait(60);
        assert.equal(controller.getState().heldTranscriptText, 'First part Second part',
            'later segment accumulates into the held transcript');
        assert.equal(submits.length, 0);
        // Press while speaking again: flush + combined send.
        fake.speechStart();
        controller.endpointNow();
        assert.equal(fake.calls.flush, 1, 'press flushes live speech');
        await wait(60);
        assert.equal(submits.length, 1);
        assert.equal(submits[0].text, 'First part Second part Third part');
        assert.equal(controller.getState().hasHeldTranscript, false);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: speaking keeps composer transformed, toggle stops Converse and resets chrome', async () => {
    const submits = [];
    const { els, fake, machine, controller } = await startConverse({
        sttTexts: ['a question please'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        fake.speechStart();
        fake.segment();
        await wait(60);
        assert.equal(submits.length, 0, 'held until reactor press');
        controller.endpointNow();
        await wait(40);
        assert.equal(submits.length, 1);
        globalThis.isConverseSpeechActive = () => true;
        machine.transition('SPEAKING');
        controller.noteSpeechPlaybackStarted();
        await wait(10);
        assert.equal(els['voice-recording-bar'].hidden, true, 'no upper window while speaking');
        assert.equal(els['send-message-btn'].classList.contains('is-converse-active'), true,
            'rightmost reactor blinks while speaking; tap stops reply');
        assert.equal(els['voice-to-text-btn'].getAttribute('aria-label'), 'Mute microphone');
        assert.equal(els['send-message-btn'].dataset.reactorState, 'speaking');

        await controller.toggleConverse();
        assert.equal(controller.getState().converseEnabled, false, 'toggle ends Converse');
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(els['input-bar-inner'].classList.contains('is-converse-mode'), false, 'composer restored');
        assert.equal(els['send-message-btn'].classList.contains('is-converse-active'), false);
        assert.equal(els['voice-to-text-btn'].classList.contains('is-converse-mic'), false);
        assert.equal(els['voice-to-text-btn'].getAttribute('aria-label'), 'Voice typing (Dictation)',
            'mic is dictation again in normal mode');
        assert.equal(els['send-message-btn'].dataset.reactorState, undefined, 'reactor state cleared outside Converse');
    } finally {
        globalThis.isConverseSpeechActive = () => false;
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: muted while speaking glows red on mic and overlay state, unmute clears it', async () => {
    const { els, fake, machine, controller } = await startConverse({
        sttTexts: ['a question please'],
        onSubmit: async () => {}
    });
    const overlayStates = [];
    globalThis.updateLiveConverseOverlay = state => { overlayStates.push(state); };
    try {
        fake.speechStart();
        fake.segment();
        await wait(60);
        controller.endpointNow();
        await wait(40);
        globalThis.isConverseSpeechActive = () => true;
        machine.transition('SPEAKING');
        controller.noteSpeechPlaybackStarted();
        await wait(10);
        assert.equal(els['voice-recording-bar'].hidden, true);

        // Mute while the reply is still speaking: mic must read muted
        // (red glow) even though speech is playing.
        await globalThis.toggleVoiceToText();
        await wait(10);
        assert.equal(controller.getState().muted, true);
        assert.equal(controller.getState().converseEnabled, true);
        assert.equal(els['voice-to-text-btn'].classList.contains('is-converse-muted'), true);
        assert.equal(els['voice-to-text-btn'].getAttribute('aria-label'), 'Unmute microphone');
        assert.equal(overlayStates.at(-1), 'muted');
        assert.equal(els['voice-recording-bar'].hidden, true, 'no Muted status pill anywhere');

        await globalThis.toggleVoiceToText();
        await wait(10);
        assert.equal(controller.getState().muted, false);
        assert.equal(els['voice-to-text-btn'].classList.contains('is-converse-muted'), false);
    } finally {
        globalThis.isConverseSpeechActive = () => false;
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('dictation overlap: older clip finishing does not corrupt newer bar, delete is session-scoped', async () => {
    const els = installDom();
    const fetches = [];
    recorderGlobals({
        fetchImpl: () => new Promise(resolve => { fetches.push(resolve); })
    });
    const controller = installSpeechInputUI({});
    const resolveFetch = (index, text) => fetches[index](Response.json({ success: true, text }));
    try {
        // Clip A transcribing, clip B recording: deleting B (displayed)
        // must not kill A's pending transcription.
        await controller.toggleDictation();
        await wait(10);
        els['voice-bar-stop'].click();
        await wait(30);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'transcribing', els['voice-bar-placeholder'].textContent);
        await controller.toggleDictation();
        await wait(10);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'recording');
        assert.equal(barText(els), '');
        els['voice-bar-delete'].click();
        await wait(10);
        assert.equal(controller.getState().mode, 'idle', 'live clip B deleted');
        assert.equal(controller.getState().transcribing, true, 'clip A still transcribing');
        assert.equal(els['voice-recording-bar'].dataset.phase, 'transcribing',
            'bar falls back to the surviving clip');
        resolveFetch(0, 'First words.');
        await wait(40);
        assert.equal(els['text-input'].value, 'First words.', 'A words survive B delete');
        assert.equal(els['voice-recording-bar'].hidden, true);

        // Clip C finishing while clip D records: C lands in the composer
        // without overwriting D's bar transcript/placeholder.
        await controller.toggleDictation();
        await wait(10);
        els['voice-bar-stop'].click();
        await wait(30);
        await controller.toggleDictation();
        await wait(10);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'recording');
        resolveFetch(1, 'Third words.');
        await wait(40);
        assert.equal(els['text-input'].value, 'First words. Third words.');
        assert.equal(barText(els), '', 'newer clip bar not corrupted by older final');
        assert.equal(els['voice-bar-placeholder'].textContent, 'Listening…');
        assert.equal(controller.getState().mode, 'dictation', 'D still recording');
        els['voice-bar-stop'].click();
        await wait(30);
        resolveFetch(2, 'Fourth words.');
        await wait(40);
        assert.equal(els['text-input'].value, 'First words. Third words. Fourth words.');
        assert.equal(els['voice-recording-bar'].hidden, true);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('dictation: typing during transcribing keeps pending words, cursor and composer height', async () => {
    const els = installDom();
    let resolveFetch;
    recorderGlobals({
        fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; })
    });
    els['text-input'].value = 'Draft';
    const controller = installSpeechInputUI({});
    try {
        await controller.toggleDictation();
        await wait(10);
        let resizes = 0;
        globalThis.autoResizeComposerTextarea = () => { resizes += 1; };
        els['voice-bar-stop'].click();
        await wait(30);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'transcribing');
        assert.ok(resizes >= 1, 'composer resized when it reappears for transcribing');

        // User clicks into the composer and types while Whisper settles.
        els['text-input'].focus();
        els['text-input'].value = 'Draft typed note';
        els['text-input'].dispatchEvent({ type: 'input' });
        els['text-input'].selectionStart = 5;
        await wait(10);
        assert.equal(controller.getState().transcribing, true,
            'typing does not cancel the pending transcription');
        assert.equal(els['voice-recording-bar'].dataset.phase, 'transcribing');

        resolveFetch(Response.json({ success: true, text: 'Whisper words.' }));
        await wait(50);
        assert.equal(els['text-input'].value, 'Draft Whisper words. typed note',
            'pending transcript lands alongside typed words, neither lost');
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(globalThis.__activeElement, els['text-input']);
        assert.equal(els['text-input'].selectionStart, 5,
            'cursor not yanked to the end while typing');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('escape: open Settings/sidebar consumes the press, plain Escape ends voice', async () => {
    const els = installDom();
    FakeRecognition.instances = [];
    globalThis.SpeechRecognition = FakeRecognition;
    const controller = installSpeechInputUI({});
    const pressEscape = (extra = {}) => {
        for (const fn of globalThis.document.listeners.keydown || []) {
            fn({ key: 'Escape', target: { closest: () => null }, ...extra });
        }
    };
    try {
        await controller.toggleDictation();
        assert.equal(controller.getState().mode, 'dictation');
        // Settings modal open: Escape closes Settings, dictation survives.
        globalThis.document.querySelector = sel => (sel.includes('#help-modal') ? {} : null);
        pressEscape();
        assert.equal(controller.getState().mode, 'dictation', 'Settings Escape keeps dictation');
        globalThis.document.querySelector = () => null;
        // Legacy handler already closed chrome on this press.
        pressEscape({ __jarvisEscapeConsumedByChrome: true });
        assert.equal(controller.getState().mode, 'dictation', 'chrome-consumed Escape keeps dictation');
        // Sidebar docked open.
        globalThis.document.body.classList.add('sidebar-docked');
        pressEscape();
        assert.equal(controller.getState().mode, 'dictation', 'sidebar Escape keeps dictation');
        globalThis.document.body.classList.remove('sidebar-docked');
        // Nothing open: Escape ends dictation.
        pressEscape();
        assert.equal(controller.getState().mode, 'idle', 'plain Escape cancels dictation');
        assert.equal(els['voice-recording-bar'].hidden, true);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('bar focus: never steals from modal/other field, parks when focused button disables', () => {
    const els = Object.fromEntries(BAR_IDS.map(id => [id, new MockElement(id)]));
    const modalField = new MockElement('settings-field');
    const body = new MockElement('body');
    globalThis.document = { body, activeElement: modalField };
    globalThis.__activeElement = modalField;
    const bar = createVoiceRecordingBar({
        root: els['voice-recording-bar'],
        transcript: els['voice-bar-transcript'],
        settled: els['voice-bar-settled'],
        interim: els['voice-bar-interim'],
        placeholder: els['voice-bar-placeholder'],
        stateLabel: els['voice-bar-state-label'],
        timer: els['voice-bar-timer'],
        deleteButton: els['voice-bar-delete'],
        stopButton: els['voice-bar-stop'],
        sendButton: els['voice-bar-send'],
        claimFocusFrom: els['input-bar-inner'],
        reducedMotion: false
    });
    bar.update({ mode: 'dictation', phase: 'recording', startedAt: Date.now(), returnFocusTo: els['text-input'] });
    assert.equal(globalThis.__activeElement, modalField, 'bar appearing does not steal modal focus');
    bar.hide();
    assert.equal(globalThis.__activeElement, modalField, 'bar hiding does not steal modal focus');

    // Focus inside the bar on a button a phase change disables: park on root.
    globalThis.document.activeElement = body;
    bar.update({ mode: 'dictation', phase: 'recording', startedAt: Date.now(), canSend: true, hasUtterance: true, returnFocusTo: els['text-input'] });
    assert.equal(globalThis.__activeElement, els['voice-recording-bar'], 'unowned focus claimed by bar');
    els['voice-recording-bar'].appendChild(els['voice-bar-send']);
    els['voice-bar-send'].focus();
    bar.update({ mode: 'dictation', phase: 'transcribing', frozenMs: 1000, settled: 'Words' });
    assert.equal(els['voice-bar-send'].disabled, true);
    assert.equal(globalThis.__activeElement, els['voice-recording-bar'],
        'focus parked on bar instead of dropped to body');
    bar.hide();
    assert.equal(globalThis.__activeElement, els['text-input'], 'focus restored from inside bar');
});

test('markup and styles: dictation bar contract, arc reactor, no upper Converse window', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const css = fs.readFileSync('app/core-ux.css', 'utf8');
    const styles = fs.readFileSync('styles.css', 'utf8');
    const speech = fs.readFileSync('app/speech-input.js', 'utf8');
    const bootstrap = fs.readFileSync('app/bootstrap.js', 'utf8');
    const legacy = fs.readFileSync('app/legacy-runtime.js', 'utf8');

    assert.match(html, /id="voice-recording-bar"[^>]*data-mode="dictation"/);
    assert.match(html, /id="voice-bar-timer"[^>]*role="timer"/);
    assert.match(html, /id="voice-bar-interim"[^>]*aria-live="off"/);
    assert.ok(html.indexOf('id="voice-bar-transcript"') < html.indexOf('voice-bar-controls'),
        'transcript region sits above the bar');
    assert.ok(!html.includes('dictation-controls'), 'old overlay removed');
    // Upper Converse window completely gone: no orb/status pill, no
    // Stop/Mute/delete/resume controls above the composer.
    for (const gone of ['converse-live-orb', 'converse-live-interrupt-btn', 'converse-live-resume-btn',
        'converse-live-mic-btn', 'converse-live-mic-label', 'converse-live-bar',
        'converse-live-transcript', 'converse-live-state-label', 'voice-bar-converse-status']) {
        assert.ok(!html.includes(gone), `${gone} removed from markup`);
        assert.ok(!legacy.includes(gone), `${gone} removed from legacy runtime`);
        assert.ok(!speech.includes(gone), `${gone} removed from speech input`);
        assert.ok(!css.includes(gone), `${gone} removed from core css`);
    }
    const barHtml = html.slice(html.indexOf('id="voice-recording-bar"'), html.indexOf('id="input-bar-inner"'));
    for (const id of ['voice-bar-delete', 'voice-bar-timer', 'voice-recording-waveform', 'voice-bar-stop', 'voice-bar-send']) {
        assert.ok(barHtml.includes(`id="${id}"`), `dictation keeps ${id}`);
    }
    assert.equal((barHtml.match(/aria-live="polite"/g) || []).length, 1,
        'exactly one polite live region in the bar (settled transcript)');
    assert.ok(!/id="voice-bar-state-label"[^>]*role="status"/.test(barHtml),
        'state label is not a second live region');
    // Composer controls: mic adjacent to rightmost send/converse button.
    assert.ok(html.indexOf('id="voice-to-text-btn"') < html.indexOf('id="send-message-btn"'),
        'mic sits adjacent, left of the rightmost button');
    assert.match(legacy, /__jarvisEscapeConsumedByChrome = true/,
        'legacy Escape flags chrome-closed presses so voice survives');
    assert.ok(!legacy.includes('JarvisSpeechInput?.stop({ disableConverse: true });\n                const helpModal'),
        'legacy Escape no longer stops voice alongside closing Settings');
    assert.match(legacy, /input\.getClientRects\(\)\.length === 0\) return;/,
        'composer resize skipped while display:none during dictation');
    // Reactor tap sends while listening, stops reply while busy.
    assert.match(legacy, /replyBusy\) \{ stopActiveGeneration\('manual'\); return; \}/,
        'reactor tap stops reply while speaking/thinking');
    assert.match(legacy, /JarvisSpeechInput\?\.endpointNow\?\.\(\);/,
        'reactor tap sends held transcript while listening');
    assert.match(legacy, /if \(speechState\.converseEnabled\) \{[\s\S]*?is-converse-active/,
        'toggleSendButton keeps blinking Converse button over busy/text');
    assert.ok(!legacy.includes('wireConverseLiveBarControls'), 'upper-bar wiring removed');
    assert.ok(!speech.includes("'Interrupted'") && !legacy.includes('>Interrupted<'),
        'never an Interrupted label');

    assert.match(css, /grid-template-columns:44px auto minmax\(0,1fr\) 44px 44px/);
    assert.match(css, /\.voice-bar-btn \{[^}]*width:44px;[^}]*height:44px;/s);
    assert.match(css, /\.voice-bar-transcript \{[^}]*max-height:calc\(3 \* 1\.45em\)/s);
    assert.match(css, /font-variant-numeric:tabular-nums/);
    assert.match(css, /\.voice-bar-waveform path \{[^}]*stroke-width:3;/s);
    assert.match(css, /stroke-dasharray:0\.1 7/, 'dotted baseline visible at rest');
    assert.match(css, /env\(safe-area-inset-left\)/);
    assert.match(css, /body:not\(\.dark\) \.voice-recording-bar/);
    assert.match(css, /prefers-reduced-motion:reduce\) \{[\s\S]*?\.voice-bar-dots \{ display:flex/);
    assert.ok(!css.includes('is-dictating > :is(.composer-leading'),
        'composer is no longer hidden while dictating');
    assert.ok(!css.includes('data-mode="converse"'), 'no Converse bar styling remains');
    assert.ok(!css.includes('body:not(.dark) body'), 'no mangled selector from removed orb rules');
    assert.match(css, /^body #input-bar-inner :is\(\.composer-plus-btn,\.composer-web-btn,\.composer-think-btn,\.speech-input-btn,\.composer-send-btn\) \{ position:relative; min-width:44px; min-height:44px; width:44px; height:44px;/m,
        'composer button sizing rule intact, not trapped in a media query');
    // Transformed composer + red muted mic + blink through mute.
    assert.match(css, /#input-bar-inner\.is-converse-mode \{[^}]*border-color:rgba\(56,189,248/,
        'composer shell transforms in Converse');
    assert.match(css, /#voice-to-text-btn\.is-converse-muted \.vtt-mic-icon \{[^}]*stroke:#ef4444[^}]*drop-shadow\(0 0 7px rgba\(239,68,68/,
        'muted mic glows red');
    assert.match(styles, /#send-message-btn\.is-converse-active:not\(\.is-send-ready\):not\(\.composer-send-stop\)::before \{[^}]*animation:converse-btn-blink/,
        'rightmost button blinks in Converse');
    // Arc reactor inside rightmost button; nothing floats over chat.
    assert.ok(!html.includes('converse-arc-reactor'), 'no floating reactor element');
    // Static button ships data-mode="converse", so it must ship the
    // reactor icon itself and the runtime swap must not rely on a mode
    // change alone (Quality #316: icon never inserted, test not found).
    assert.match(html, /id="send-message-btn"[\s\S]*?class="arc-reactor-icon"/,
        'static send button contains the arc reactor icon');
    assert.match(legacy, /dataset\.mode !== 'converse' \|\| !sendBtn\.querySelector\('\.arc-reactor-icon'\)/,
        'converse icon swap also runs when the icon is missing');
    assert.ok(!css.includes('position:fixed; left:50%; top:50%'), 'no fixed centre overlay');
    assert.match(css, /#send-message-btn \.arc-reactor-icon/, 'reactor icon inside send button');
    assert.match(css, /#send-message-btn\[data-reactor-state="held"\]/, 'held state glows');
    assert.match(css, /arc-reactor-spin/, 'reactor rotates while thinking/speaking');
    assert.ok(!styles.includes('live-speech'), 'live transcript bubble styles removed');
    assert.ok(!legacy.includes('live-speech-bubble'), 'live transcript bubble never created');
    assert.match(legacy, /must NOT appear in\s+\/\/ chat before the arc reactor press/,
        'legacy live-transcript entry point never renders');
    assert.ok(!styles.includes('is-converse-muted'), 'mute no longer stops the blink');

    assert.match(bootstrap, /speech-input\.js\?v=2\.5\.1/);
    assert.match(bootstrap, /onSendRequested\(\) \{\s*return globalThis\.sendTextInput\?\.\(\);/);
    for (const mod of ['dictation-session', 'dictation-waveform', 'voice-recording-bar', 'converse-tts-player']) {
        assert.ok(speech.includes(`${mod}.js?v=2.5.0`), `${mod} cache-busted`);
    }
    assert.ok(speech.includes('converse-controller.js?v=2.5.1'), 'converse-controller cache-busted');
});

test('converse composer controls: reactor tap send/stop, long-press exit, no transcribing label', () => {
    const speech = fs.readFileSync('app/speech-input.js', 'utf8');
    const legacy = fs.readFileSync('app/legacy-runtime.js', 'utf8');
    assert.ok(!speech.includes('isConverseCenterTap'), 'no invisible tap-centre send');
    assert.match(speech, /installConverseLongPress\(sendBtn,/, 'long-press wired on reactor button');
    assert.match(speech, /button\.addEventListener\('pointerdown'/, 'gesture starts on pointerdown');
    assert.match(speech, /__jarvisConverseLongPressSuppressUntil/, 'long-press click suppressed');
    assert.match(speech, /endConverseMode\('manual'\)/, 'long-press exits Converse');
    assert.match(legacy, /replyBusy\) \{ stopActiveGeneration\('manual'\); return; \}/, 'tap while speaking/thinking stops reply');
    assert.match(legacy, /JarvisSpeechInput\?\.endpointNow\?\.\(\);/, 'tap while listening sends held transcript');
    assert.match(speech, /!isConverse && state\.transcribing/, 'no transcribing label in Converse');
    assert.match(speech, /hideVoiceBar\(\{ preserveConverse: true \}\)/, 'Converse hides the upper bar');
    assert.match(speech, /controller\.getState\(\)\.converseEnabled\) \{[\s\S]*?return toggleConverseMic\(\);/,
        'mic is mute toggle in Converse, dictation otherwise');
});

test('Converse hold ignores unrelated pointer events and suppresses its release click until a fresh gesture', async () => {
    const button = new MockElement('send-message-btn');
    const suppression = '__jarvisConverseLongPressSuppressUntil';
    const original = globalThis[suppression];
    let active = true;
    let exits = 0;
    const dispatch = (type, extra = {}) => button.dispatchEvent({
        type, isPrimary: true, button: 0, pointerId: 7,
        clientX: 10, clientY: 10, timeStamp: performance.now(), ...extra
    });
    try {
        installConverseLongPress(button, {
            isActive: () => active,
            endMode: () => { active = false; exits++; }
        });

        dispatch('pointerdown');
        dispatch('pointerleave', { pointerId: 1 });
        dispatch('pointerup', { pointerId: 1 });
        await wait(750);
        assert.equal(exits, 1, 'the original hold exits even when another pointer leaves');
        await wait(1000);
        dispatch('pointerup');
        assert.ok(Date.now() < globalThis[suppression], 'release remains suppressed past the old expiry');
        dispatch('pointerdown', { pointerId: 8 });
        assert.equal(globalThis[suppression], 0, 'the next independent press is allowed');

        active = true;
        dispatch('pointerdown', { timeStamp: 1000 });
        dispatch('pointerup', { timeStamp: 1651 });
        assert.equal(exits, 2, 'a completed hold survives a delayed timer');
        dispatch('keydown', { key: 'Enter' });
        assert.equal(globalThis[suppression], 0, 'keyboard activation is not suppressed');

        active = true;
        dispatch('pointerdown');
        dispatch('pointermove', { clientX: 30 });
        dispatch('pointerup');
        await wait(700);
        assert.equal(exits, 2, 'dragging does not exit voice mode');
        assert.ok(Date.now() < globalThis[suppression], 'a drag cannot submit as a tap');
    } finally {
        if (original === undefined) delete globalThis[suppression];
        else globalThis[suppression] = original;
    }
});
