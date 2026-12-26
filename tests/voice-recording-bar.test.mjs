import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createVoiceRecordingBar, formatRecordingTime, isConverseCenterTap } from '../app/voice-recording-bar.js';
import { createWaveformPath, createDictationWaveform } from '../app/dictation-waveform.js';
import { installSpeechInputUI } from '../app/speech-input.js';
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
    'voice-bar-stop', 'voice-bar-send', 'voice-recording-waveform',
    'converse-live-orb', 'converse-live-mic-btn', 'converse-live-resume-btn'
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

    bar.update({ mode: 'converse', phase: 'thinking', frozenMs: 4_000, settled: 'A question' });
    assert.equal(els['voice-recording-bar'].dataset.mode, 'converse');
    assert.equal(els['voice-bar-state-label'].textContent, 'Thinking…');
    assert.equal(els['voice-bar-delete'].disabled, true);
    assert.equal(els['voice-bar-send'].disabled, true);
    assert.equal(els['voice-bar-stop'].disabled, false, 'stop/interrupt stays live');
    assert.equal(els['voice-bar-stop'].getAttribute('aria-label'), 'Stop and end voice mode');

    bar.update({ mode: 'converse', phase: 'speaking', frozenMs: 4_000 });
    assert.equal(els['voice-bar-state-label'].textContent, 'Speaking…');
    assert.equal(els['voice-bar-delete'].disabled, true);
    assert.equal(els['voice-bar-send'].disabled, true);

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

test('converse: transcript in chat bubble only, not bar, delete discards utterance and keeps listening', async () => {
    const submits = [];
    const { els, fake, bubble, controller } = await startConverse({
        sttTexts: ['hello converse'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        assert.equal(els['voice-recording-bar'].dataset.mode, 'converse');
        assert.equal(els['voice-recording-bar'].dataset.phase, 'recording');
        assert.equal(els['voice-bar-placeholder'].textContent, '');
        assert.equal(els['voice-bar-timer'].textContent, '00:00');
        assert.equal(els['voice-bar-send'].disabled, true, 'nothing to send yet');
        assert.equal(els['voice-bar-delete'].disabled, true, 'nothing to discard yet');
        assert.equal(els['voice-bar-stop'].disabled, false);
        assert.equal(els['voice-bar-stop'].getAttribute('aria-label'), 'End voice mode');

        const firstStart = controller.getState().utteranceStartedAt;
        fake.speechStart();
        assert.ok(controller.getState().utteranceStartedAt > 0);
        assert.notEqual(controller.getState().utteranceStartedAt, firstStart);
        assert.equal(els['voice-bar-delete'].disabled, false);
        assert.equal(els['voice-bar-send'].disabled, false);
        await wait(140);
        fake.snapshot();
        await wait(30);
        assert.equal(bubble.text, 'Hello converse');
        assert.equal(barText(els), '', 'transcript in chat bubble only, not bar');

        els['voice-bar-delete'].click();
        assert.deepEqual(fake.calls.discard, [{ suppressGateRms: 0, suppressMs: 0 }],
            'discard applies no far-voice suppression');
        assert.equal(controller.getState().converseEnabled, true, 'still in Converse');
        assert.equal(controller.getState().listening, true, 'still listening');
        assert.equal(controller.getState().utteranceActive, false);
        assert.equal(submits.length, 0, 'discarded utterance never submits');
        assert.equal(bubble.text, null, 'bubble cleared');
        assert.equal(barText(els), '');
        assert.equal(els['voice-bar-placeholder'].textContent, '');
        assert.equal(els['voice-bar-timer'].textContent, '00:00', 'timer reset');
        assert.equal(els['voice-bar-send'].disabled, true);
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: send endpoints immediately and bypasses the fragment hold', async () => {
    const submits = [];
    const { els, fake, machine, controller } = await startConverse({
        sttTexts: ['tell me about this because'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        fake.speechStart();
        els['voice-bar-send'].click();
        assert.equal(fake.calls.flush, 1, 'flushSpeech endpoints without silence');
        await wait(60);
        assert.equal(submits.length, 1, 'force-submit bypasses continuation hold');
        assert.equal(submits[0].text, 'Tell me about this because');
        assert.equal(els['voice-recording-bar'].dataset.phase, 'thinking');
        assert.equal(els['voice-bar-state-label'].textContent, 'Thinking…');
        assert.equal(els['voice-bar-delete'].disabled, true);
        assert.equal(els['voice-bar-send'].disabled, true);
        assert.equal(els['voice-bar-stop'].disabled, false);
        const frozen = els['voice-bar-timer'].textContent;
        await wait(300);
        assert.equal(els['voice-bar-timer'].textContent, frozen, 'timer frozen at endpoint');

        machine.transition('LISTENING');
        controller.resumeListening({ reason: 'test_reply_done' });
        await wait(10);
        assert.equal(els['voice-bar-timer'].textContent, '00:00', 'timer resets for the next turn');
        assert.equal(els['voice-recording-bar'].dataset.phase, 'recording');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: held fragment sends immediately from the bar', async () => {
    const submits = [];
    const { els, fake, controller } = await startConverse({
        sttTexts: ['I want to go and'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        fake.speechStart();
        fake.segment();
        await wait(60);
        assert.equal(submits.length, 0, 'fragment held for continuation');
        assert.equal(controller.getState().hasPendingFragment, true);
        assert.equal(barText(els), '', 'held fragment transcript stays in chat, not bar');
        assert.equal(els['voice-bar-send'].disabled, false);
        els['voice-bar-send'].click();
        await wait(40);
        assert.equal(submits.length, 1, 'fragment submitted without the grace wait');
        assert.equal(submits[0].text, 'I want to go and');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: speaking label disables delete/send, stop ends voice mode', async () => {
    const submits = [];
    const { els, fake, machine, controller } = await startConverse({
        sttTexts: ['a question please'],
        onSubmit: async submission => { submits.push(submission); }
    });
    try {
        fake.speechStart();
        fake.segment();
        await wait(60);
        assert.equal(submits.length, 1);
        globalThis.isConverseSpeechActive = () => true;
        machine.transition('SPEAKING');
        controller.noteSpeechPlaybackStarted();
        await wait(10);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'speaking');
        assert.equal(els['voice-bar-state-label'].textContent, 'Speaking…');
        assert.equal(els['voice-bar-delete'].disabled, true);
        assert.equal(els['voice-bar-send'].disabled, true);
        assert.equal(els['voice-bar-stop'].disabled, false);

        els['voice-bar-stop'].click();
        assert.equal(controller.getState().converseEnabled, false, 'stop ends Converse');
        assert.equal(els['voice-recording-bar'].hidden, true);
        assert.equal(globalThis.__activeElement, els['send-message-btn'], 'focus returns to voice-mode button');
    } finally {
        globalThis.isConverseSpeechActive = () => false;
        controller.stop({ disableConverse: true, cancelled: true });
    }
});

test('converse: muted outranks speaking in bar phase, label and overlay state', async () => {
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
        globalThis.isConverseSpeechActive = () => true;
        machine.transition('SPEAKING');
        controller.noteSpeechPlaybackStarted();
        await wait(10);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'speaking');

        // Mute while the reply is still speaking: every surface must read
        // Muted (previously the legacy bar said Speaking and dropped the
        // mic toggle's muted indication).
        controller.stop({ keepStream: true, mute: true });
        await wait(10);
        assert.equal(controller.getState().muted, true);
        assert.equal(controller.getState().converseEnabled, true);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'muted');
        assert.equal(els['voice-bar-state-label'].textContent, 'Muted');
        assert.equal(overlayStates.at(-1), 'muted');

        controller.resumeListening({ unmute: true, preserveProcessing: true });
        await wait(10);
        assert.equal(controller.getState().muted, false);
        assert.equal(els['voice-recording-bar'].dataset.phase, 'speaking',
            'unmuting during the reply returns to Speaking, not Listening');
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

test('markup and styles: shared bar contract', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const css = fs.readFileSync('app/core-ux.css', 'utf8');
    const speech = fs.readFileSync('app/speech-input.js', 'utf8');
    const bootstrap = fs.readFileSync('app/bootstrap.js', 'utf8');

    assert.match(html, /id="voice-recording-bar"[^>]*data-mode="dictation"/);
    assert.match(html, /id="voice-bar-timer"[^>]*role="timer"/);
    assert.match(html, /id="voice-bar-interim"[^>]*aria-live="off"/);
    assert.ok(html.indexOf('id="voice-bar-transcript"') < html.indexOf('voice-bar-controls'),
        'transcript region sits above the bar');
    assert.ok(html.indexOf('id="converse-live-mic-btn"') > html.indexOf('id="voice-recording-bar"')
        && html.indexOf('id="converse-live-mic-btn"') < html.indexOf('id="input-bar-inner"'),
        'mute toggle preserved inside the recording bar');
    assert.ok(!html.includes('dictation-controls'), 'old overlay removed');
    // One bar only: the legacy converse-live-bar (second bar, third
    // transcript copy, duplicate aria-live region, split controls) is gone;
    // orb/interrupt/mute/resume all live inside the recording bar.
    for (const gone of ['id="converse-live-bar"', 'id="converse-live-transcript"', 'id="converse-live-state-label"']) {
        assert.ok(!html.includes(gone), `${gone} removed`);
    }
    const barHtml = html.slice(html.indexOf('id="voice-recording-bar"'), html.indexOf('id="input-bar-inner"'));
    for (const id of ['converse-live-orb', 'converse-live-interrupt-btn', 'converse-live-resume-btn', 'converse-live-mic-btn']) {
        assert.ok(barHtml.includes(`id="${id}"`), `${id} inside the single bar`);
    }
    assert.equal((barHtml.match(/aria-live="polite"/g) || []).length, 1,
        'exactly one polite live region in the bar (settled transcript)');
    assert.ok(!/id="voice-bar-state-label"[^>]*role="status"/.test(barHtml),
        'state label is not a second live region');
    const legacy = fs.readFileSync('app/legacy-runtime.js', 'utf8');
    assert.ok(!legacy.includes('converse-live-bar') && !legacy.includes('converse-live-transcript'),
        'legacy runtime no longer renders the duplicate bar/transcript');
    assert.match(legacy, /const resolvedState = isRecovering \? 'recovering'\s*: isMuted \? 'muted'\s*: isSpeaking \? 'speaking'/,
        'legacy orb precedence: muted outranks speaking');
    assert.match(legacy, /interruptBtn\.classList\.toggle\('hidden', isRecovering \|\| \(!isSpeaking && !isThinking\)\)/,
        'interrupt stays available while muted during a reply');
    assert.match(legacy, /__jarvisEscapeConsumedByChrome = true/,
        'legacy Escape flags chrome-closed presses so voice survives');
    assert.ok(!legacy.includes('JarvisSpeechInput?.stop({ disableConverse: true });\n                const helpModal'),
        'legacy Escape no longer stops voice alongside closing Settings');
    assert.match(legacy, /input\.getClientRects\(\)\.length === 0\) return;/,
        'composer resize skipped while display:none during dictation');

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

    assert.match(bootstrap, /speech-input\.js\?v=2\.4\.7/);
    assert.match(bootstrap, /onSendRequested\(\) \{\s*return globalThis\.sendTextInput\?\.\(\);/);
    for (const mod of ['dictation-session', 'dictation-waveform', 'voice-recording-bar', 'converse-controller', 'converse-tts-player']) {
        assert.ok(speech.includes(`${mod}.js?v=2.4.7`), `${mod} cache-busted`);
    }
});

test('compact Converse bar: delete | stop | Mute, no timer/wave/send; tap-centre endpoint', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const css = fs.readFileSync('app/core-ux.css', 'utf8');
    const speech = fs.readFileSync('app/speech-input.js', 'utf8');
    const barHtml = html.slice(html.indexOf('id="voice-recording-bar"'), html.indexOf('id="input-bar-inner"'));
    const order = ['voice-bar-delete', 'voice-bar-stop', 'converse-live-mic-btn']
        .map(id => barHtml.indexOf(`id="${id}"`));
    assert.ok(order[0] < order[1] && order[1] < order[2], 'delete, then stop, then Mute rightmost');
    assert.match(css, /data-mode="converse"[^}]*border-radius:999px/, 'compact pill bar');
    assert.match(css, /data-mode="converse"\] :is\(\.voice-bar-timer,\.voice-bar-waveform-wrap,\.voice-bar-send,\.voice-bar-transcript\) \{ display:none; \}/,
        'Converse hides timer, waves, send and transcript preview');
    assert.match(css, /data-mode="dictation"\] :is\(#converse-live-interrupt-btn,#converse-live-resume-btn,#converse-live-mic-btn\) \{ display:none; \}/,
        'dictation keeps its own controls, no Mute');
    assert.ok(!html.includes('voice-bar-head') && !html.includes('voice-bar-aux'), 'old two-row head removed');
    // Tap-centre geometry: centre counts, edges/scrolls/long-press do not.
    const base = { width: 400, height: 800, movedPx: 2, durationMs: 120 };
    assert.equal(isConverseCenterTap({ ...base, x: 200, y: 400 }), true);
    assert.equal(isConverseCenterTap({ ...base, x: 40, y: 400 }), false, 'left edge');
    assert.equal(isConverseCenterTap({ ...base, x: 200, y: 760 }), false, 'bottom edge');
    assert.equal(isConverseCenterTap({ ...base, x: 200, y: 400, movedPx: 80 }), false, 'scroll');
    assert.equal(isConverseCenterTap({ ...base, x: 200, y: 400, durationMs: 900 }), false, 'long press');
    assert.match(speech, /isConverseCenterTap\(\{/, 'tap-centre wired in speech input');
    assert.match(speech, /!state\.listening \|\| !\(state\.utteranceActive/, 'only while listening with utterance');
    assert.match(speech, /isConverseSpeechActive/, 'never while bot speaking');
    assert.match(speech, /Listening · tap centre when done/, 'discoverable hint in compact bar');
});
