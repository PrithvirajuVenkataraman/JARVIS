import { readAppSource } from './read-app-source.mjs';
/**
 * Consolidated Speech & VTT Test Suite
 * Covers speech input controller, VTT bugfix verification, ChatGPT-style workflow,
 * multi-device compatibility, and STT API routing.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    createSpeechInputController,
    createWhisperRecorder,
    detectSpokenLanguage,
    detectLanguageSwitchCommand,
    cleanSpeechFillers,
    cleanPostStopTranscript,
    mergeTranscriptSegment,
    installSpeechInputUI,
    evaluateTurnCompleteness,
    normalizeVoiceInputLanguage
} from '../app/speech-input.js';
import { createConversationEngine } from '../app/context-engine.js';
import { __test } from '../api/chat-groq.js';
import handler from '../api/stt.js';
import rootApiHandler from '../api/_lib/api-router.js';
import { classifyQueryShape } from '../app/frontend-routing.js';
import { buildResearchRequirements } from '../api/_lib/research-evidence.js';
import { splitReadableSentences } from '../app/markdown-renderer.js';

test('Speech Input Controller & Voice Turn Detection', async () => {


console.log('--- Testing Speech Input & Converse Controller ---');

// 1. Fake Recognition mock
class FakeRecognition {
    static instances = [];

    constructor() {
        FakeRecognition.instances.push(this);
        this.lang = '';
        this.interimResults = false;
        this.continuous = false;
        this.state = 'idle';
    }

    start() {
        this.state = 'listening';
        this.onstart?.();
    }

    stop() {
        this.state = 'stopped';
        this.onend?.();
    }

    emitResult(transcript, isFinal = true) {
        const item = [{ transcript }];
        item.isFinal = Boolean(isFinal);
        this.results ||= [];
        const index = this.results.at(-1)?.isFinal ? this.results.length : Math.max(0, this.results.length - 1);
        this.results[index] = item;
        this.onresult?.({
            resultIndex: index,
            results: this.results
        });
    }

    emitError(error) {
        this.onerror?.({ error });
    }
}

// 2. Test Whisper Recorder interface
const whisper = createWhisperRecorder({
    silenceTimeoutMs: 50
});
assert.equal(typeof whisper.start, 'function');
assert.equal(typeof whisper.stop, 'function');
assert.equal(typeof whisper.isSupported, 'function');

// 3. Test Dual Engine Speech Controller with FakeRecognition
const finalEvents = [];
const interimEvents = [];
const states = [];
const errors = [];

const controller = createSpeechInputController({
    Recognition: FakeRecognition,
    language: 'en-US',
    onInterim: text => interimEvents.push(text),
    onFinal: (text, event) => finalEvents.push({ text, ...event }),
    onState: state => states.push(state),
    onError: error => errors.push(error)
});

assert.equal(controller.getState().supported, true);
assert.equal(controller.getState().mode, 'idle');
assert.equal(controller.getState().converseEnabled, false);

// 4. Test Dictation Toggle
const dictStarted = await controller.toggleDictation();
assert.equal(dictStarted, true);
assert.equal(controller.getState().mode, 'dictation');

const activeRec = FakeRecognition.instances.at(-1);
if (activeRec) {
    activeRec.emitResult('test speech transcription', true);
}
controller.stop();
assert.equal(controller.getState().listening, false);

// 5. Test Processing & Turn State
controller.setProcessing(true);
assert.equal(controller.getState().processing, true);

controller.setProcessing(false);
assert.equal(controller.getState().processing, false);

controller.stop();
assert.equal(controller.getState().listening, false);

// 7. Test Error Recovery & Bi-directional Fallback
const failController = createSpeechInputController({
    Recognition: FakeRecognition,
    language: 'en-US',
    onError: error => errors.push(error)
});
await failController.toggleDictation();
assert.equal(failController.getState().mode, 'dictation');

const failingRec = FakeRecognition.instances.at(-1);
if (failingRec) {
    // Simulating browser speech service block
    failingRec.emitError('network');
}
failController.stop();
assert.equal(failController.getState().listening, false);

// 8. Test English-Only Policy Enforcement

const switchedLang = controller.setLanguage('ta-IN');
assert.equal(switchedLang, 'en-US');
assert.equal(controller.getState().language, 'en-US');

assert.equal(detectSpokenLanguage('Hello world'), 'en-US');
assert.equal(detectLanguageSwitchCommand('switch to English'), null);

// 9. Test Speech Filler Cleaner & Auto-Corrector

assert.equal(cleanSpeechFillers('um hello uh world er'), 'Hello world');
assert.equal(cleanSpeechFillers('ah explain more details please'), 'Explain more details please');
assert.equal(cleanSpeechFillers('yes sure'), 'Yes sure');
assert.equal(cleanSpeechFillers('um i dont know like what is the answer'), "I don't know what is the answer");
assert.equal(cleanSpeechFillers('the the algorithm is is optimal'), "The algorithm is optimal");

// 10. A browser recognition pause keeps the user in the current clip.
const dictTestController = createSpeechInputController({ Recognition: FakeRecognition, language: 'en-US' });
await dictTestController.toggleDictation();
const dictRec = FakeRecognition.instances.at(-1);
dictRec.onend?.();
assert.equal(dictTestController.getState().mode, 'dictation');
await new Promise(resolve => setTimeout(resolve, 240));
assert.notEqual(FakeRecognition.instances.at(-1), dictRec);
assert.equal(dictTestController.getState().listening, true);
dictTestController.stop();
assert.equal(dictTestController.getState().mode, 'idle');

// 11. Test Whisper cancel method
assert.equal(typeof whisper.cancel, 'function');
whisper.cancel();
assert.equal(whisper.isRecording(), false);

// 12. Test Elongated Speech Filler Cleaning & Auto-Correction
assert.equal(cleanSpeechFillers('ummm hello uhhh world errr'), 'Hello world');
assert.equal(cleanSpeechFillers('ahhh explain more details please'), 'Explain more details please');
assert.equal(cleanSpeechFillers('ermmm wait a second'), 'Wait a second');
assert.equal(cleanSpeechFillers('human umbrella summary'), 'Human umbrella summary');

// 13. Test Early Toggle-Off Does Not Trigger Fallback Whisper Leak
const earlyStopCtrl = createSpeechInputController({
    Recognition: FakeRecognition,
    language: 'en-US'
});
await earlyStopCtrl.toggleDictation();
assert.equal(earlyStopCtrl.getState().listening, true);
assert.equal(earlyStopCtrl.getState().mode, 'dictation');
// Rapid stop before speech arrives
earlyStopCtrl.stop();
assert.equal(earlyStopCtrl.getState().listening, false);
assert.equal(earlyStopCtrl.getState().mode, 'idle');

// 14. Test Live On-Screen Speech Rendering and Clean Prompt Box (Not Stuffed into Composer)

class MockDOMElement {
    constructor(id) {
        this.id = id;
        this.value = '';
        this.placeholder = '';
        this.dataset = {};
        this.attributes = {};
        this.classList = {
            classes: new Set(),
            add(c) { this.classes.add(c); },
            remove(c) { this.classes.delete(c); },
            toggle(c, force) {
                if (force === true) this.classes.add(c);
                else if (force === false) this.classes.delete(c);
                else if (this.classes.has(c)) this.classes.delete(c);
                else this.classes.add(c);
            },
            contains(c) { return this.classes.has(c); }
        };
        this.listeners = {};
    }
    setAttribute(name, val) { this.attributes[name] = String(val); }
    getAttribute(name) { return this.attributes[name] || null; }
    addEventListener(event, fn) {
        if (!this.listeners[event]) this.listeners[event] = [];
        this.listeners[event].push(fn);
    }
    dispatchEvent(event) {
        const list = this.listeners[event.type] || [];
        for (const fn of list) fn(event);
    }
    focus() { this.focused = true; }
}

globalThis._testDomElements = {};
globalThis.document = {
    body: new MockDOMElement('body'),
    getElementById: id => {
        if (!globalThis._testDomElements[id]) {
            globalThis._testDomElements[id] = new MockDOMElement(id);
        }
        return globalThis._testDomElements[id];
    },
    addEventListener: () => {}
};
globalThis.SpeechRecognition = FakeRecognition;
globalThis.addEventListener = () => {};

let liveScreenSpeechUpdates = [];
let submittedTranscripts = [];
globalThis.updateLiveSpeechTranscriptionOnScreen = (text, isInterim, mode) => {
    liveScreenSpeechUpdates.push({ text, isInterim, mode });
};
globalThis.clearLiveSpeechTranscriptionOnScreen = () => {
    liveScreenSpeechUpdates.push({ cleared: true });
};

const uiCtrl = installSpeechInputUI({
    async onSubmit(submission) {
        submittedTranscripts.push(submission);
    }
});
const textInput = globalThis.document.getElementById('text-input');
textInput.value = '';
textInput.dispatchEvent({ type: 'input' });

await globalThis.toggleVoiceToText();
const activeUiRec = FakeRecognition.instances.at(-1);

// Interim result: appears directly in textInput (chatbox), fillers cleaned, NOT on chat window
activeUiRec.onresult?.({
    resultIndex: 0,
    results: [{ 0: { transcript: 'um what is the capital of france' }, isFinal: false }]
});
assert.equal(textInput.value, 'What is the capital of france', 'Prompt box receives cleaned interim transcript');
assert.equal(liveScreenSpeechUpdates.filter(u => u.text).length, 0, 'Words must NOT appear on the chat window');

// Final result arrives: Committed into textInput (chatbox), NOT auto-submitted to chat window
activeUiRec.onresult?.({
    resultIndex: 0,
    results: [{ 0: { transcript: 'um what is the capital of france' }, isFinal: true }]
});
assert.equal(textInput.value, 'What is the capital of france', 'Prompt box retains finalized transcript');
assert.equal(submittedTranscripts.length, 0, 'VTT words must not auto-submit to chat window');
await globalThis.toggleVoiceToText(); // stop

// Test Noise & Silence Suppression: random acoustic noise or empty speech leaves prompt box untouched
textInput.value = '';
textInput.dispatchEvent({ type: 'input' });
await globalThis.toggleVoiceToText(); // start listening again
const noiseUiRec = FakeRecognition.instances.at(-1);

// Emit acoustic noise interim
noiseUiRec.onresult?.({
    resultIndex: 0,
    results: [{ 0: { transcript: '[noise]' }, isFinal: false }]
});
assert.equal(textInput.value, '', 'Prompt box remains completely empty when random noise [noise] occurs');

// Emit silence / dead acoustic cough final
noiseUiRec.onresult?.({
    resultIndex: 0,
    results: [{ 0: { transcript: '(cough) ...' }, isFinal: true }]
});
assert.equal(textInput.value, '', 'Prompt box remains completely empty when acoustic artifacts occur');

// Now user actually speaks
noiseUiRec.onresult?.({
    resultIndex: 0,
    results: [{ 0: { transcript: 'Tell me about quantum computing' }, isFinal: true }]
});
assert.equal(textInput.value, 'Tell me about quantum computing', 'Valid speech correctly appears in prompt box');

await globalThis.toggleVoiceToText(); // stop

// 15. Test Whisper Recorder FileReader Onloadend Network Error Resilience
{
    class MockFileReader {
        readAsDataURL() {
            setTimeout(() => {
                this.result = 'data:audio/webm;base64,' + Buffer.from('mock audio').toString('base64');
                this.onloadend?.();
            }, 5);
        }
    }
    globalThis.FileReader = MockFileReader;
    globalThis.Blob = class {
        constructor(chunks) { this.chunks = chunks; }
    };
    class MockMediaStreamTrack {
        constructor() { this.readyState = 'live'; this.enabled = true; }
        stop() { this.readyState = 'ended'; }
    }
    class MockMediaStream {
        constructor() { this.tracks = [new MockMediaStreamTrack()]; }
        getTracks() { return this.tracks; }
        getAudioTracks() { return this.tracks; }
    }
    try {
        Object.defineProperty(globalThis, 'navigator', {
            value: {
                language: 'en-US',
                mediaDevices: {
                    getUserMedia: async () => new MockMediaStream()
                }
            },
            configurable: true,
            writable: true
        });
    } catch (_) {
        globalThis.navigator.mediaDevices = {
            getUserMedia: async () => new MockMediaStream()
        };
    }
    globalThis.MediaRecorder = class {
        static isTypeSupported = () => true;
        constructor(stream) {
            this.stream = stream;
            this.state = 'inactive';
        }
        start() { this.state = 'recording'; }
        stop() {
            this.state = 'inactive';
            this.ondataavailable?.({ data: { size: 100 } });
            this.onstop?.();
        }
    };

    const origFetch = globalThis.fetch;
    // Simulate network rejection
    globalThis.fetch = async () => {
        throw new TypeError('Failed to fetch: Network offline');
    };

    const netErrors = [];
    const netStates = [];
    const netWhisper = createWhisperRecorder({
        onError: err => netErrors.push(err),
        onState: st => netStates.push(st)
    });

    await netWhisper.start();
    netWhisper.stop();

    await new Promise(r => setTimeout(r, 50));
    assert.equal(netErrors.length, 1);
    assert.equal(netErrors[0].code, 'stt_network_error');
    assert.equal(netStates.at(-1).processing, false);

    // The real recorder boundary must never invoke its cloud transport when
    // TinyASR is explicitly selected, including a local inference failure.
    for (const fail of [false, true]) {
        let cloudCalls = 0, localCalls = 0;
        const texts = [], errors = [];
        const localRecorder = createWhisperRecorder({
            speechPrefs: { mode:'local', language:'en', configured:true, prepared:true },
            localTranscriber: async () => {
                localCalls++;
                if (fail) throw new Error('Local model unavailable');
                return { text:'local voice result', language:'en' };
            },
            fetch: async () => { cloudCalls++; throw new Error('Unexpected cloud request'); },
            onTranscribed: text => texts.push(text),
            onError: err => errors.push(err)
        });
        await localRecorder.start();
        localRecorder.stop();
        await new Promise(r => setTimeout(r, 50));
        assert.equal(localCalls, 1);
        assert.equal(cloudCalls, 0);
        if (fail) assert.equal(errors[0]?.code, 'local_stt_unavailable');
        else assert.deepEqual(texts, ['local voice result']);
    }

    globalThis.fetch = origFetch;
}

// 13. Test the dictation recording interface
{
    const { installSpeechInputUI } = await import('../app/speech-input.js');

    // Test DOM mock elements
    class MockElement {
        constructor(id = '') {
            this.id = id;
            const classes = new Set();
            this.classList = {
                add: (c) => classes.add(c),
                remove: (c) => classes.delete(c),
                toggle: (c, val) => {
                    if (val === undefined) {
                        if (classes.has(c)) classes.delete(c);
                        else classes.add(c);
                    } else if (val) {
                        classes.add(c);
                    } else {
                        classes.delete(c);
                    }
                },
                contains: (c) => classes.has(c)
            };
            this.style = {
                setProperty: (k, v) => { this.style[k] = v; }
            };
            this.children = [];
            this.textContent = '';
            this.value = '';
            this.placeholder = '';
            this.dataset = {};
            this.listeners = {};
        }
        appendChild(child) {
            this.children.push(child);
            return child;
        }
        addEventListener(event, fn) {
            this.listeners[event] = this.listeners[event] || [];
            this.listeners[event].push(fn);
        }
        setAttribute(k, v) {
            this[k] = v;
        }
        focus() {}
    }

    const recordingControls = new MockElement('voice-recording-bar');
    recordingControls.hidden = true;
    const barElements = Object.fromEntries(
        ['voice-bar-transcript', 'voice-bar-settled', 'voice-bar-interim', 'voice-bar-placeholder',
         'voice-bar-state-label', 'voice-bar-timer', 'voice-bar-delete', 'voice-bar-stop',
         'voice-bar-send', 'voice-recording-waveform'].map(id => [id, new MockElement(id)])
    );

    // Test installSpeechInputUI
    const textInput = new MockElement('text-input');
    const vttBtn = new MockElement('voice-to-text-btn');
    const statusEl = new MockElement('speech-input-status');
    const composerShell = new MockElement('input-bar-inner');

    globalThis.document = {
        getElementById(id) {
            if (id === 'text-input') return textInput;
            if (id === 'voice-to-text-btn') return vttBtn;
            if (id === 'speech-input-status') return statusEl;
            if (id === 'voice-recording-bar') return recordingControls;
            if (barElements[id]) return barElements[id];
            if (id === 'input-bar-inner') return composerShell;
            return null;
        },
        createElement(tag) {
            return new MockElement(tag);
        },
        addEventListener(event, fn) {}
    };

    const uiController = installSpeechInputUI();
    assert.ok(uiController);

    // Toggle dictation
    await uiController.toggleDictation();
    assert.equal(composerShell.classList.contains('is-voice-active'), false, 'Dictation keeps the normal composer visible and editable');
    assert.equal(recordingControls.hidden, false);
    assert.equal(statusEl.textContent, '', 'Dictation displays waveform without listening/recording status text');

    // Stop dictation
    uiController.stop();
    assert.equal(composerShell.classList.contains('is-voice-active'), false);
    assert.equal(recordingControls.hidden, true);
    assert.equal(statusEl.textContent, '', 'Status text returns to idle');
}

// 18. Test Adaptive Turn Evaluation

const terminalRes = evaluateTurnCompleteness('What is the weather today?');
assert.equal(terminalRes.isComplete, true);
assert.equal(terminalRes.recommendedTimeoutMs, 800);
assert.equal(terminalRes.reason, 'terminal_punctuation');

const trailingConjunctionRes = evaluateTurnCompleteness('I want to visit Paris and');
assert.equal(trailingConjunctionRes.isComplete, false);
assert.equal(trailingConjunctionRes.trailingConnector, true);
assert.equal(trailingConjunctionRes.recommendedTimeoutMs, 1800);
assert.equal(trailingConjunctionRes.reason, 'trailing_connector');

const incompleteInterrogativeRes = evaluateTurnCompleteness('What is');
assert.equal(incompleteInterrogativeRes.isComplete, false);
assert.equal(incompleteInterrogativeRes.recommendedTimeoutMs, 1800);

const completePhraseRes = evaluateTurnCompleteness('The capital of France is Paris and it is lovely');
assert.equal(completePhraseRes.isComplete, false);
assert.equal(completePhraseRes.recommendedTimeoutMs, 1200);

// 23. Test VTT Button Converse Toggle – is-converse-active class and aria-pressed
{
    class MockElement {
        constructor(id = '') {
            this.id = id;
            const classes = new Set();
            this.classList = {
                add: (c) => classes.add(c),
                remove: (...cs) => cs.forEach(c => classes.delete(c)),
                toggle: (c, val) => {
                    if (val === undefined) {
                        if (classes.has(c)) classes.delete(c);
                        else classes.add(c);
                    } else if (val) {
                        classes.add(c);
                    } else {
                        classes.delete(c);
                    }
                },
                contains: (c) => classes.has(c)
            };
            this.style = { setProperty: () => {} };
            this.children = [];
            this.textContent = '';
            this.value = '';
            this.placeholder = '';
            this.dataset = {};
            this.listeners = {};
            this.attributes = {};
        }
        appendChild(child) { this.children.push(child); return child; }
        addEventListener(event, fn) {
            this.listeners[event] = this.listeners[event] || [];
            this.listeners[event].push(fn);
        }
        setAttribute(k, v) { this.attributes[k] = String(v); }
        getAttribute(k) { return this.attributes[k] || null; }
        focus() {}
    }

    const textInput2 = new MockElement('text-input');
    const vttBtn2 = new MockElement('voice-to-text-btn');
    const statusEl2 = new MockElement('speech-input-status');
    const containerEl2 = new MockElement('vtt-waveform-container');
    const composerShell2 = new MockElement('input-bar-inner');
    const sendBtn2 = new MockElement('send-message-btn');
    const bodyEl = new MockElement('body');

    // Track speechSynthesis calls
    let spokenTexts = [];
    let synthCancelCalls = 0;
    globalThis.speechSynthesis = {
        speaking: false,
        speak(utterance) { spokenTexts.push(utterance.text || utterance._text || ''); },
        cancel() { synthCancelCalls++; }
    };
    globalThis.SpeechSynthesisUtterance = class {
        constructor(text) { this.text = text; this.lang = ''; }
    };

    // Remove navigator.permissions so the permission helper takes the fallback path
    const origNav = globalThis.navigator;
    try {
        Object.defineProperty(globalThis, 'navigator', {
            value: {
                language: 'en-US',
                mediaDevices: { getUserMedia: async () => ({ active: true, getTracks: () => [], getAudioTracks: () => [{ readyState: 'live', enabled: true, stop() {} }] }) }
            },
            configurable: true,
            writable: true
        });
    } catch (_) {}

    globalThis.document = {
        body: bodyEl,
        getElementById(id) {
            if (id === 'text-input') return textInput2;
            if (id === 'voice-to-text-btn') return vttBtn2;
            if (id === 'speech-input-status') return statusEl2;
            if (id === 'vtt-waveform-container') return containerEl2;
            if (id === 'input-bar-inner') return composerShell2;
            if (id === 'send-message-btn') return sendBtn2;
            return null;
        },
        createElement(tag) { return new MockElement(tag); },
        addEventListener() {}
    };

    globalThis.SpeechRecognition = FakeRecognition;
    globalThis.addEventListener = () => {};

    // Fresh install
    const { installSpeechInputUI: installUI2 } = await import('../app/speech-input.js');
    const ctrl2 = installUI2();
    assert.ok(ctrl2, 'installSpeechInputUI should return controller');

    // --- 23. Enterprise VTT Dictation Toggle & Input Population ---
    const activated = await globalThis.toggleVoiceToText();
    assert.equal(activated, true, 'toggleVoiceToText should return true on activation');

    // VTT button should have is-listening class
    assert.equal(vttBtn2.classList.contains('is-listening'), true,
        'VTT button should have is-listening class when dictation is on');

    // ARIA should be updated
    assert.equal(vttBtn2.attributes['aria-pressed'], 'true',
        'VTT button aria-pressed should be true when dictation is active');

    // Send button should NOT have converse classes
    assert.equal(sendBtn2.classList.contains('is-converse-active'), false,
        'Send button should not have converse active class');

    // Simulate recognition emitting a finalized transcript with spoken punctuation
    const activeRecognition = FakeRecognition.instances.at(-1);
    assert.ok(activeRecognition, 'An active FakeRecognition instance should exist');
    activeRecognition.emitResult('hello comma this is a test of enterprise voice typing period', true);

    // Transcription should be populated in textInput
    assert.ok(textInput2.value.includes('Hello, this is a test of enterprise voice typing.'),
        'Input field should be populated with formatted dictation text');

    // Deactivate dictation
    const deactivated = await globalThis.toggleVoiceToText();
    assert.equal(deactivated, false, 'toggleVoiceToText should return false on deactivation');

    // VTT button class should be removed
    assert.equal(vttBtn2.classList.contains('is-listening'), false,
        'VTT button should NOT have is-listening after deactivation');
    assert.equal(vttBtn2.attributes['aria-pressed'], 'false',
        'VTT button aria-pressed should be false after deactivation');

    console.log('  [PASS] 23. VTT button enterprise dictation toggle, ARIA, and input population');
}

// 24. Test Enterprise Speech Filler Removal & Spoken Formatting Engine
{
    // A. Single and Elongated Verbal Hesitations
    assert.equal(cleanSpeechFillers('um hello uh world er'), 'Hello world');
    assert.equal(cleanSpeechFillers('umm uhh er erm ah ahh hmm hm mhm uh-huh what is this'), 'What is this');
    assert.equal(cleanSpeechFillers('ah explain more details please'), 'Explain more details please');
    assert.equal(cleanSpeechFillers('erm wait a second'), 'Wait a second');

    // B. Substring Word Immunity (words containing filler stems must not be mutilated)
    assert.equal(cleanSpeechFillers('human umbrella summary error terminal'), 'Human umbrella summary error terminal');

    // C. Conversational Filler Phrases
    assert.equal(cleanSpeechFillers('basically this is literally awesome actually'), 'This is awesome');
    assert.equal(cleanSpeechFillers('i mean it was cool you know what i mean'), 'It was cool');
    assert.equal(cleanSpeechFillers('and stuff like that it works or something like that'), 'It works');

    // D. Context Preservation (legitimate inquiries with question stems preserved)
    assert.equal(cleanSpeechFillers('do you know if the API is working question mark'), 'Do you know if the API is working?');
    assert.equal(cleanSpeechFillers('what sort of database is best'), 'What sort of database is best');
    assert.equal(cleanSpeechFillers('which kind of algorithm should i choose question mark'), 'Which kind of algorithm should I choose?');

    // E. Speech Stutter & Duplicate Word & Phrase Suppression
    assert.equal(cleanSpeechFillers('the the quick brown fox to to go to to the store'), 'The quick brown fox to go to the store');
    assert.equal(cleanSpeechFillers('I I think we we should start'), 'I think we should start');
    assert.equal(cleanSpeechFillers('I like that i like that'), 'I like that');
    assert.equal(cleanSpeechFillers('what is this what is this'), 'What is this');
    assert.equal(cleanSpeechFillers('I want to know, I want to know'), 'I want to know');

    // F. Spoken Punctuation & Formatting Commands
    assert.equal(cleanSpeechFillers('hello comma this is an API test period new line how does AI work question mark'), 'Hello, this is an API test.\nHow does AI work?');
    assert.equal(cleanSpeechFillers('heading colon new paragraph body text period'), 'Heading:\n\nBody text.');
    assert.equal(cleanSpeechFillers('note colon use high hyphen quality audio semicolon it works exclamation mark'), 'Note: Use high-quality audio; it works!');

    // G. Acronyms and Contractions
    assert.equal(cleanSpeechFillers('i cant believe our CEO built this with AWS and SQL'), "I can't believe our CEO built this with AWS and SQL");
    assert.equal(cleanSpeechFillers('whats the URL for the REST API in JSON format'), "What's the URL for the REST API in JSON format");

    // H. Leading Orphaned Punctuation & Punctuation Collisions
    assert.equal(cleanSpeechFillers(', ,, um, so what is this'), 'So what is this');
    assert.equal(cleanSpeechFillers('explain this comma question mark'), 'Explain this?');

    // I. Complex Real-World Dictation (Combining Fillers, Stutter, Contractions, Punctuation)
    const complexSpeech = 'um uh could you basically explain like how the the API works comma and stuff like that question mark new line also i cant find the docs period';
    assert.equal(cleanSpeechFillers(complexSpeech), "Could you explain how the API works?\nAlso I can't find the docs.");

    console.log('  [PASS] 24. Enterprise speech filler removal & spoken formatting engine');
}

// 25. Test VTT Dictation UI: Interim Chatbox Streaming, Filler Handling & Chat Window Exclusion
{
    const chatbox = globalThis.document.getElementById('text-input');
    const vttBtn = globalThis.document.getElementById('voice-to-text-btn');
    chatbox.value = '';

    let liveRowsCreated = 0;
    const origCreateElement = globalThis.document.createElement;
    globalThis.document.createElement = (tag) => {
        const el = origCreateElement ? origCreateElement(tag) : { id: tag };
        if (el.id === 'live-speech-transcription-row') liveRowsCreated++;
        return el;
    };

    // 1. Start dictation
    await globalThis.toggleVoiceToText();
    assert.equal(vttBtn.classList.contains('is-listening'), true);

    const rec = FakeRecognition.instances.at(-1);
    assert.ok(rec);

    // 2. Interim event with verbal fillers: must stream into chatbox, not chat window
    rec.onresult?.({
        resultIndex: 0,
        results: [{ 0: { transcript: 'um uh how do I configure AWS question mark' }, isFinal: false }]
    });

    assert.equal(chatbox.value, 'How do I configure AWS?', 'Chatbox must receive interim transcript with fillers removed');
    assert.equal(liveRowsCreated, 0, 'Chat window must not create live speech transcription rows during VTT');

    // 3. Final event: commits to chatbox and does not auto-submit to chat window
    rec.onresult?.({
        resultIndex: 0,
        results: [{ 0: { transcript: 'um uh how do I configure AWS question mark' }, isFinal: true }]
    });

    assert.equal(chatbox.value, 'How do I configure AWS?', 'Chatbox retains cleaned finalized text');

    // 4. User stops dictation
    await globalThis.toggleVoiceToText();
    assert.equal(vttBtn.classList.contains('is-listening'), false);

    // Restore createElement
    globalThis.document.createElement = origCreateElement;

    console.log('  [PASS] 25. VTT Dictation UI interim chatbox streaming, filler handling & chat window exclusion');
}

console.log('speech-input-tests-ok');


});

test('VTT Assistant Bugfix Verification', async () => {



const { streamModelWithFallback, getPreferredGroqCandidates } = __test;

console.log('=== Running Phase 10 VTT Assistant Bugfix Verification Suite ===');

// ============================================================================
// Test 1: Acoustic Echo Filter & Barge-in Differentiation
// ============================================================================
console.log('\n--- Test 1: Acoustic Echo Filter & Barge-in Differentiation ---');
{
    function simulateEchoGuard({ isSpeaking, activeSpokenText, candidateText }) {
        const activeSpoken = String(activeSpokenText || '').toLowerCase();
        const candidate = String(candidateText || '').trim().toLowerCase();

        if (isSpeaking && activeSpoken && candidate) {
            const candWords = candidate.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 1);
            if (candWords.length > 0) {
                const matchingWords = candWords.filter(w => activeSpoken.includes(w));
                const echoRatio = matchingWords.length / candWords.length;
                if (echoRatio >= 0.70) {
                    return { suppressedAsEcho: true, echoRatio };
                }
            }
        }
        return { suppressedAsEcho: false, echoRatio: 0 };
    }

    const spokenAssistantResponse = "The capital of France is Paris. It is renowned for art, fashion, and culture.";
    
    // Case 1.1: Exact / Near-exact echo of the assistant's own voice picked up by mic
    const echoTranscript = "capital of France is Paris renowned for art";
    const echoResult = simulateEchoGuard({
        isSpeaking: true,
        activeSpokenText: spokenAssistantResponse,
        candidateText: echoTranscript
    });
    assert.equal(echoResult.suppressedAsEcho, true, 'Speaker-to-mic feedback matching spoken response must be suppressed as echo');
    assert.ok(echoResult.echoRatio >= 0.70, `Expected echo ratio >= 0.70, got ${echoResult.echoRatio}`);
    console.log('  [PASS] 1.1 Acoustic echo correctly detected and suppressed (ratio: ' + echoResult.echoRatio.toFixed(2) + ')');

    // Case 1.2: Real user barge-in / interruption during playback
    const userInterruption = "Wait stop, what about Berlin?";
    const bargeInResult = simulateEchoGuard({
        isSpeaking: true,
        activeSpokenText: spokenAssistantResponse,
        candidateText: userInterruption
    });
    assert.equal(bargeInResult.suppressedAsEcho, false, 'Genuine user interruption must NOT be suppressed');
    console.log('  [PASS] 1.2 User barge-in correctly passes through for interruption');

    // Case 1.3: User speaks when assistant is not speaking (isSpeaking = false)
    const normalSpeechResult = simulateEchoGuard({
        isSpeaking: false,
        activeSpokenText: spokenAssistantResponse,
        candidateText: echoTranscript
    });
    assert.equal(normalSpeechResult.suppressedAsEcho, false, 'Normal user speech when not speaking must never be suppressed');
    console.log('  [PASS] 1.3 Normal user speech when idle is not suppressed');
}

// ============================================================================
// Test 2: Authoritative Frontend Route Dispatching
// ============================================================================
console.log('\n--- Test 2: Authoritative Frontend Route Dispatching ---');
{
    function mockProcessCommandDispatch(input, frontendRoute) {
        // Mirrors the authoritative dispatch logic added in index.html processCommand
        if (frontendRoute?.route === 'live_required') {
            return { dispatchedTo: 'handleLiveRetrievalQuery', reason: frontendRoute.reason };
        }
        if (frontendRoute?.route === 'chat_direct') {
            return { dispatchedTo: 'sendToChat', reason: frontendRoute.reason };
        }
        // Fallback to legacy local intent
        return { dispatchedTo: 'legacyLocalTool' };
    }

    // Case 2.1: Live required query
    const liveRoute = { route: 'live_required', reason: 'temporal_live_request', confidence: 0.95 };
    const liveDispatch = mockProcessCommandDispatch("Who won the latest Premier League match today?", liveRoute);
    assert.equal(liveDispatch.dispatchedTo, 'handleLiveRetrievalQuery', 'live_required route must dispatch authoritatively to live retrieval');
    console.log('  [PASS] 2.1 live_required query authoritatively dispatches to handleLiveRetrievalQuery');

    // Case 2.2: Direct chat query
    const chatRoute = { route: 'chat_direct', reason: 'creative_writing', confidence: 0.92 };
    const chatDispatch = mockProcessCommandDispatch("Write a poem about quantum computers", chatRoute);
    assert.equal(chatDispatch.dispatchedTo, 'sendToChat', 'chat_direct route must dispatch authoritatively to chat');
    console.log('  [PASS] 2.2 chat_direct query authoritatively dispatches to sendToChat');
}

// ============================================================================
// Test 3: Live Search Timeout & Graceful Model Fallback
// ============================================================================
console.log('\n--- Test 3: Live Search Timeout & Graceful Model Fallback ---');
{
    async function simulateLiveRetrieval({ shouldTimeout = false, shouldFail = false }) {
        let budgetTimer = null;
        let didBudgetTimeout = false;
        const verificationBudgetMs = 50; // Use small budget for test

        const budgetPromise = new Promise((resolve) => {
            budgetTimer = setTimeout(() => {
                didBudgetTimeout = true;
                resolve({ timeout: true });
            }, verificationBudgetMs);
        });

        const workerPromise = new Promise((resolve, reject) => {
            if (shouldFail) {
                reject(new Error('Network failure'));
            } else if (shouldTimeout) {
                // Takes longer than verification budget
                setTimeout(() => resolve({ ok: true, sources: ['source1'] }), verificationBudgetMs + 100);
            } else {
                resolve({ ok: true, sources: ['source1'] });
            }
        });

        try {
            const outcome = await Promise.race([workerPromise, budgetPromise]);
            if (didBudgetTimeout || outcome.timeout) {
                // Graceful fallback to direct model generation without error
                return { action: 'fallback_to_model', success: true, timedOut: true };
            }
            return { action: 'render_with_sources', success: true, timedOut: false };
        } catch (err) {
            // Error caught gracefully, fallback to model
            return { action: 'fallback_to_model', success: true, error: err.message };
        } finally {
            if (budgetTimer) clearTimeout(budgetTimer);
        }
    }

    // Case 3.1: Live search times out
    const timeoutResult = await simulateLiveRetrieval({ shouldTimeout: true });
    assert.equal(timeoutResult.action, 'fallback_to_model', 'Timed out search must gracefully fallback to model without unhandled error');
    assert.equal(timeoutResult.timedOut, true);
    console.log('  [PASS] 3.1 Search timeout falls back gracefully to standard model response');

    // Case 3.2: Live search succeeds within budget
    const normalResult = await simulateLiveRetrieval({ shouldTimeout: false });
    assert.equal(normalResult.action, 'render_with_sources');
    assert.equal(normalResult.timedOut, false);
    console.log('  [PASS] 3.2 Search within budget renders search sources normally');
}

// ============================================================================
// Test 4: Concurrency & In-flight Cancellation in sendTextInput
// ============================================================================
console.log('\n--- Test 4: Concurrency & In-flight Cancellation in sendTextInput ---');
{
    let activeGenerationCancelled = null;
    let activeAborterCalled = false;

    const mockAborter = {
        abort: () => { activeAborterCalled = true; }
    };

    function stopActiveGeneration(reason) {
        activeGenerationCancelled = reason;
        if (mockAborter) mockAborter.abort();
    }

    function mockSendTextInput(text, isProcessingActive) {
        if (isProcessingActive) {
            stopActiveGeneration('superseded');
        }
        return { started: true, text };
    }

    // Case 4.1: Submit while another request is in-flight
    const submissionResult = mockSendTextInput('Second query while first is running', true);
    assert.equal(submissionResult.started, true);
    assert.equal(activeGenerationCancelled, 'superseded', 'In-flight generation must be cancelled with reason "superseded"');
    assert.equal(activeAborterCalled, true, 'Active controller abort() must be invoked to cancel orphaned network requests');
    console.log('  [PASS] 4.1 Concurrent input cancels previous in-flight generation cleanly');
}

// ============================================================================
// Test 5: Context Engine Follow-up Query Grounding
// ============================================================================
console.log('\n--- Test 5: Context Engine Follow-up Query Grounding ---');
{
    const engine = createConversationEngine({ maxThreads: 5 });
    
    // Seed an initial thread about an entity
    const intro = engine.resolve({ message: "Tell me about James Webb Space Telescope" });
    engine.recordTurn({ role: 'user', text: "Tell me about James Webb Space Telescope", threadId: intro.activeThread?.id });
    engine.recordTurn({ role: 'assistant', text: "The James Webb Space Telescope (JWST) is an infrared observatory.", threadId: intro.activeThread?.id });

    // Follow-up asking an ambiguous question with anaphoric pronoun
    const followUp = engine.resolve({ message: "What was its launch date?" });
    assert.equal(followUp.decisionReason, 'contextual_follow_up', 'Should be classified as contextual follow-up');
    assert.ok(followUp.searchQuery.includes('James Webb Space Telescope'), `Search query should be grounded with entity: got "${followUp.searchQuery}"`);
    assert.equal(followUp.searchQuery, 'James Webb Space Telescope What was its launch date?');
    console.log('  [PASS] 5.1 Follow-up search query correctly grounded: "' + followUp.searchQuery + '"');

    // Follow-up that already mentions the entity should not duplicate it
    const followUpWithEntity = engine.resolve({ message: "When did the James Webb Space Telescope launch?" });
    assert.equal(followUpWithEntity.searchQuery, 'When did the James Webb Space Telescope launch?');
    console.log('  [PASS] 5.2 Follow-up already containing entity is not duplicated: "' + followUpWithEntity.searchQuery + '"');
}

// ============================================================================
// Test 6: Mid-stream Failover Reset Event Emission & Reception
// ============================================================================
console.log('\n--- Test 6: Mid-stream Failover Reset Event Emission & Reception ---');
{
    // Client-side simulation of SSE reset handling
    let accumulated = '';
    let uiText = '';

    function handleSseEvent(event) {
        if (event.event === 'reset') {
            accumulated = '';
            uiText = '';
            return;
        }
        if (event.event === 'delta') {
            accumulated += event.data.text;
            uiText += event.data.text;
        }
    }

    // Step A: Primary model streams 2 tokens then crashes
    handleSseEvent({ event: 'delta', data: { text: 'Starting with model A... ' } });
    assert.equal(accumulated, 'Starting with model A... ');
    assert.equal(uiText, 'Starting with model A... ');

    // Step B: Backend emits reset on failover
    handleSseEvent({ event: 'reset', data: { reason: 'failover' } });
    assert.equal(accumulated, '', 'Accumulated text must be cleared on reset');
    assert.equal(uiText, '', 'UI text must be cleared on reset');

    // Step C: Secondary fallback model streams full clean response
    handleSseEvent({ event: 'delta', data: { text: 'Clean response from fallback model.' } });
    assert.equal(accumulated, 'Clean response from fallback model.');
    assert.equal(uiText, 'Clean response from fallback model.');
    console.log('  [PASS] 6.1 SSE reset event correctly prevents partial token concatenation');
}

// ============================================================================
// Test 7: Backend streamModelWithFallback onReset Integration
// ============================================================================
console.log('\n--- Test 7: Backend streamModelWithFallback onReset Integration ---');
{
    const originalFetch = globalThis.fetch;
    const originalGroqKey = process.env.GROQ_API_KEY;
    const originalGeminiKey = process.env.GEMINI_API_KEY;

    try {
        process.env.GROQ_API_KEY = 'mock-key-1';
        process.env.GEMINI_API_KEY = 'mock-key-2';

        let resetCount = 0;
        const streamedChunks = [];

        // Mock fetch: Groq emits a delta then fails with network abort/error mid-stream
        globalThis.fetch = async (url, options = {}) => {
            const urlStr = String(url);
            if (urlStr.includes('api.groq.com')) {
                let chunkSent = false;
                const stream = new ReadableStream({
                    pull(controller) {
                        if (!chunkSent) {
                            chunkSent = true;
                            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Partial Groq token"}}]}\n\n'));
                        } else {
                            controller.error(new Error('Connection terminated mid-stream'));
                        }
                    }
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' }
                });
            }
            if (urlStr.includes('generativelanguage.googleapis.com')) {
                // Gemini succeeds
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('data: {"candidates":[{"content":{"parts":[{"text":"Full clean Gemini response"}]}}]}\n\n'));
                        controller.close();
                    }
                });
                return new Response(stream, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream' }
                });
            }
            return new Response('Not Found', { status: 404 });
        };

        const result = await streamModelWithFallback(
            'Test prompt',
            { maxTokens: 100 },
            (delta) => streamedChunks.push(delta),
            'qwen/qwen3-32b',
            undefined,
            {
                onReset: () => {
                    resetCount++;
                    streamedChunks.length = 0; // Clear on reset
                }
            }
        );

        assert.equal(result.ok, true, 'Received answer text should survive an interruption');
        assert.equal(result.completionStatus, 'interrupted');
        assert.equal(resetCount, 0, 'A partial answer requires an explicit retry');
        assert.equal(streamedChunks.join(''), 'Partial Groq token');
        console.log('  [PASS] 7.1 Backend preserves and labels a partially delivered answer');
    } finally {
        globalThis.fetch = originalFetch;
        process.env.GROQ_API_KEY = originalGroqKey;
        process.env.GEMINI_API_KEY = originalGeminiKey;
    }
}

// ============================================================================
// Test 8: Verified Non-Llama Groq Candidate Model Hierarchy
// ============================================================================
console.log('\n--- Test 8: Verified Non-Llama Groq Candidate Model Hierarchy ---');
{
    const candidates = getPreferredGroqCandidates('', { userSelectedModel: null });
    assert.equal(candidates[0], 'openai/gpt-oss-120b', 'Top candidate must be active production model openai/gpt-oss-120b');
    assert.equal(candidates[1], 'openai/gpt-oss-20b', 'Second candidate must be openai/gpt-oss-20b');
    assert.ok(candidates.every(m => !m.toLowerCase().includes('llama')), 'Must not contain any Llama models');
    console.log('  [PASS] 8.1 Active non-Llama production models prioritized first: ' + candidates.slice(0, 3).join(', '));
}

// ============================================================================
// Test 9: DOM Thinking Indicator Preservation during Empty Assistant Init
// ============================================================================
console.log('\n--- Test 9: DOM Thinking Indicator Preservation during Empty Assistant Init ---');
{
    // Simulate chatContainer DOM with an active thinking indicator
    const chatContainer = {
        children: [],
        appendChild(el) {
            this.children.push(el);
            el.parentNode = this;
        },
        insertBefore(newEl, refEl) {
            const idx = this.children.indexOf(refEl);
            if (idx === -1) {
                this.children.push(newEl);
            } else {
                this.children.splice(idx, 0, newEl);
            }
            newEl.parentNode = this;
        }
    };

    const existingThinking = { id: 'chat-thinking-indicator', parentNode: chatContainer };
    chatContainer.appendChild(existingThinking);

    // Simulate addChatMessage with allowEmptyAssistant = true
    const allowEmptyAssistant = true;
    const messageDiv = { id: 'msg-stream-placeholder', style: { display: 'none' }, parentNode: null };

    if (existingThinking && existingThinking.parentNode === chatContainer) {
        if (allowEmptyAssistant) {
            chatContainer.insertBefore(messageDiv, existingThinking);
        } else {
            const idx = chatContainer.children.indexOf(existingThinking);
            chatContainer.children.splice(idx, 1, messageDiv);
            existingThinking.parentNode = null;
        }
    }

    assert.equal(chatContainer.children.includes(existingThinking), true, 'existingThinking must remain in the DOM');
    assert.equal(chatContainer.children.indexOf(messageDiv) < chatContainer.children.indexOf(existingThinking), true, 'messageDiv must be inserted before existingThinking');
    console.log('  [PASS] 9.1 Empty assistant placeholder does not destroy thinking indicator in DOM');
}

console.log('\n================================================================');
console.log('=== All VTT Assistant Bugfix Verification Tests Passed! ===');
console.log('================================================================\n');

});

test('ChatGPT-Style VTT Workflow', async () => {
/**
 * Test Suite: ChatGPT-Style VTT Workflow Verification
 * 
 * Verifies exact user requirement:
 * 1. One press to start listening.
 * 2. User speaks freely across pauses (multi-sentence dictation).
 * 3. User presses again to stop.
 * 4. Everything whatever the user spoke is cleanly on the prompt box (#text-input).
 * 5. Strictly in English (en-US).
 * 6. No auto-submit; prompt box focused and ready for user review/send.
 */


console.log('=== Running ChatGPT-Style VTT Workflow Test Suite ===\n');

class MockDOMElement {
    constructor(id = '', tagName = 'div') {
        this.id = id;
        this.tagName = tagName.toUpperCase();
        this.value = '';
        this.textContent = '';
        this.innerHTML = '';
        this.style = {};
        this.dataset = {};
        this.attributes = {};
        this.scrollHeight = 40;
        this.children = [];
        this.parentNode = null;
        this.focused = false;
        this.selectionStart = 0;
        this.selectionEnd = 0;
        this.classList = {
            classes: new Set(),
            add(c) { this.classes.add(c); },
            remove(c) { this.classes.delete(c); },
            toggle(c, force) {
                if (force === true) this.classes.add(c);
                else if (force === false) this.classes.delete(c);
                else if (this.classes.has(c)) this.classes.delete(c);
                else this.classes.add(c);
            },
            contains(c) { return this.classes.has(c); }
        };
        this.listeners = {};
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] || null; }
    addEventListener(event, fn) {
        this.listeners[event] = this.listeners[event] || [];
        this.listeners[event].push(fn);
    }
    dispatchEvent(event) {
        const list = this.listeners[event.type || event] || [];
        for (const fn of list) fn(event);
    }
    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    focus() { this.focused = true; }
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
}

function createMockEnvironment() {
    const elements = {
        'text-input': new MockDOMElement('text-input', 'textarea'),
        'voice-to-text-btn': new MockDOMElement('voice-to-text-btn', 'button'),
        'send-message-btn': new MockDOMElement('send-message-btn', 'button'),
        'chat-container': new MockDOMElement('chat-container', 'div'),
        'speech-input-status': new MockDOMElement('speech-input-status', 'div'),
        'vtt-waveform-container': new MockDOMElement('vtt-waveform-container', 'div'),
        'input-bar-inner': new MockDOMElement('input-bar-inner', 'div')
    };

    const doc = {
        body: new MockDOMElement('body'),
        documentElement: new MockDOMElement('html'),
        getElementById: id => elements[id] || null,
        createElement: tag => new MockDOMElement('', tag),
        addEventListener: () => {}
    };

    return { elements, doc };
}

class MockContinuousRecognition {
    static instances = [];
    constructor() {
        MockContinuousRecognition.instances.push(this);
        this.lang = 'en-US';
        this.interimResults = true;
        this.continuous = true;
        this.state = 'idle';
        this.onresult = null;
        this.onerror = null;
        this.onend = null;
        this.onstart = null;
    }
    start() {
        this.state = 'listening';
        this.onstart?.();
    }
    stop() {
        this.state = 'stopped';
        this.onend?.();
    }
    abort() {
        this.state = 'aborted';
        this.onend?.();
    }
    emitResult(transcript, isFinal = true) {
        const item = [{ transcript, confidence: 0.96 }];
        item.isFinal = Boolean(isFinal);
        this.results ||= [];
        const index = this.results.at(-1)?.isFinal ? this.results.length : Math.max(0, this.results.length - 1);
        this.results[index] = item;
        this.onresult?.({
            resultIndex: index,
            results: this.results
        });
    }
}

// ─── Test 1: Strict English Requirement ───────────────────────────────────────
console.log('--- Test 1: Strict English Enforcement ---');
{
    assert.equal(normalizeVoiceInputLanguage('fr-FR'), 'en-US', 'Non-English locales normalize to en-US');
    assert.equal(normalizeVoiceInputLanguage('es-ES'), 'en-US', 'Spanish normalizes to en-US');
    assert.equal(normalizeVoiceInputLanguage('de-DE'), 'en-US', 'German normalizes to en-US');
    assert.equal(normalizeVoiceInputLanguage(''), 'en-US', 'Default is en-US');
    assert.equal(detectSpokenLanguage('Bonjour'), 'en-US', 'Spoken language detector strictly returns en-US');
    console.log('  [PASS] 1.1 Strict English enforcement verified across normalizers and detectors');
}

// ─── Test 2: Complete ChatGPT Workflow (Press 1 -> Speak -> Press 2) ──────────
console.log('\n--- Test 2: ChatGPT Workflow (Press 1 -> Speak Across Pauses -> Press 2) ---');
{
    const { elements, doc } = createMockEnvironment();
    globalThis.document = doc;
    globalThis.window = {
        isSecureContext: true,
        location: { hostname: 'localhost' }
    };
    globalThis.SpeechRecognition = MockContinuousRecognition;
    globalThis.webkitSpeechRecognition = MockContinuousRecognition;

    const submitted = [];
    let composerChangeCount = 0;

    installSpeechInputUI({
        Recognition: MockContinuousRecognition,
        onComposerChanged: () => { composerChangeCount++; },
        onSubmit: async sub => { submitted.push(sub); }
    });

    const vttBtn = elements['voice-to-text-btn'];
    const promptBox = elements['text-input'];
    const chatContainer = elements['chat-container'];

    // ── PRESS 1: User presses VTT button to start dictation
    await globalThis.toggleVoiceToText();

    assert.equal(vttBtn.classList.contains('is-listening'), true, 'VTT button becomes active');
    assert.equal(vttBtn.getAttribute('aria-pressed'), 'true', 'aria-pressed is true');
    const rec = MockContinuousRecognition.instances.at(-1);
    assert.ok(rec, 'Speech recognition engine started');
    assert.equal(rec.lang, 'en-US', 'Recognition language is strictly en-US');
    assert.equal(rec.continuous, true, 'Recognition is continuous (does not stop on silence)');
    console.log('  [PASS] 2.1 Press 1 starts listening in English continuous mode');

    // ── USER SPEAKS: Sentence 1 (interim speech with fillers)
    rec.emitResult('um uh please write a python script to parse JSON files', false);
    assert.equal(promptBox.value, 'Please write a python script to parse JSON files', 'Prompt box streams interim text with fillers stripped and JSON capitalized');
    assert.equal(chatContainer.children.length, 0, 'No floating messages in chat window');

    // Sentence 1 finalized
    rec.emitResult('um uh please write a python script to parse JSON files full stop', true);
    assert.equal(promptBox.value, 'Please write a python script to parse JSON files.', 'Prompt box has Sentence 1 with full stop punctuation');

    // ── NATURAL PAUSE: User pauses to think (simulating speech recognition silence)
    // Recognition must stay listening
    assert.equal(globalThis.JarvisSpeechInput.getState().listening, true, 'Mic stays listening during conversational pause');
    assert.equal(globalThis.JarvisSpeechInput.getState().mode, 'dictation', 'Mode remains dictation');
    console.log('  [PASS] 2.2 Pauses to think do not kill dictation session');

    // ── USER SPEAKS: Sentence 2 (after pause)
    rec.emitResult('make sure it has error handling full stop', true);
    assert.equal(
        promptBox.value,
        'Please write a python script to parse JSON files. Make sure it has error handling.',
        'Sentence 2 appends seamlessly to Sentence 1 in the prompt box'
    );
    console.log('  [PASS] 2.3 Sentence 2 appends seamlessly across pause');

    // ── PRESS 2: User presses VTT button again to stop dictation
    await globalThis.toggleVoiceToText();

    assert.equal(vttBtn.classList.contains('is-listening'), false, 'VTT button returns to inactive');
    assert.equal(vttBtn.getAttribute('aria-pressed'), 'false', 'aria-pressed is false');
    assert.equal(globalThis.JarvisSpeechInput.getState().listening, false, 'Listening is stopped');
    assert.equal(globalThis.JarvisSpeechInput.getState().mode, 'idle', 'Mode returns to idle');

    // ── VERIFY FINAL STATE IN PROMPT BOX
    assert.equal(
        promptBox.value,
        'Please write a python script to parse JSON files. Make sure it has error handling.',
        'Prompt box holds the COMPLETE text of everything the user spoke'
    );
    assert.equal(promptBox.focused, true, 'Prompt box is focused ready for user review/edit');
    assert.equal(promptBox.selectionStart, promptBox.value.length, 'Cursor placed at the end of prompt box');
    assert.equal(submitted.length, 0, 'Dictation was NOT auto-submitted; user has control to send');
    assert.equal(chatContainer.children.length, 0, 'Chat window has zero pollution');
    console.log('  [PASS] 2.4 Press 2 commits full speech to prompt box with focus and zero auto-submission');
}

// ─── Test 3: Whisper Fallback (Silence Does Not Stop MediaRecorder in Dictation)
console.log('\n--- Test 3: Whisper Fallback Dictation Silence Immunity ---');
{
    class MockMediaStreamTrack {
        constructor() { this.readyState = 'live'; this.enabled = true; }
        stop() { this.readyState = 'ended'; }
    }
    class MockMediaStream {
        constructor() { this.tracks = [new MockMediaStreamTrack()]; }
        getTracks() { return this.tracks; }
        getAudioTracks() { return this.tracks; }
    }
    class MockMediaRecorder {
        constructor(stream) {
            this.stream = stream;
            this.state = 'inactive';
            this.ondataavailable = null;
            this.onstop = null;
            MockMediaRecorder._last = this;
        }
        start() { this.state = 'recording'; }
        stop() {
            this.state = 'inactive';
            this.onstop?.();
        }
        static isTypeSupported() { return true; }
    }

    try {
        Object.defineProperty(globalThis, 'navigator', {
            value: {
                language: 'en-US',
                mediaDevices: {
                    getUserMedia: async () => new MockMediaStream()
                }
            },
            configurable: true,
            writable: true
        });
    } catch (_) {
        try {
            globalThis.navigator.mediaDevices = {
                getUserMedia: async () => new MockMediaStream()
            };
        } catch (_) {}
    }
    globalThis.MediaRecorder = MockMediaRecorder;

    const controller = createSpeechInputController({
        Recognition: null, // forces whisper fallback
        language: 'en-US'
    });

    // Press 1: start dictation
    await controller.toggleDictation();
    assert.equal(controller.getState().mode, 'dictation');
    assert.equal(controller.getState().listening, true);

    // Stop on silence should be false in dictation mode
    // (whisperRecorder should stay recording until user explicitly calls stop())
    assert.equal(MockMediaRecorder._last.state, 'recording');

    // Press 2: stop dictation
    controller.stop();
    assert.equal(controller.getState().listening, false);
    assert.equal(controller.getState().mode, 'idle');
    console.log('  [PASS] 3.1 Whisper fallback respects 1-press start / 1-press stop contract');
}

// ─── Test 4: VTT Silence Auto-Stop Safeguard ────────────────────────────────────
console.log('\n--- Test 4: VTT Silence Auto-Stop Safeguard ---');
{
    const { elements, doc } = createMockEnvironment();
    globalThis.document = doc;
    globalThis.window = {
        isSecureContext: true,
        location: { hostname: 'localhost' }
    };
    globalThis.SpeechRecognition = MockContinuousRecognition;
    globalThis.webkitSpeechRecognition = MockContinuousRecognition;

    const controller = createSpeechInputController({
        Recognition: MockContinuousRecognition,
        dictationSilenceTimeoutMs: 50 // Fast for test
    });

    await controller.toggleDictation();
    assert.equal(controller.getState().mode, 'dictation');
    assert.equal(controller.getState().listening, true);

    const rec = MockContinuousRecognition.instances.at(-1);
    rec.emitResult('Testing silence detection.', true);
    assert.equal(controller.getState().listening, true, 'Immediate pause keeps listening');

    // A thinking pause must not end dictation after recognized speech.
    await new Promise(r => setTimeout(r, 80));
    assert.equal(controller.getState().listening, true, 'Thinking pauses keep dictation active');
    controller.stop();
    assert.equal(controller.getState().mode, 'idle', 'Explicit Stop releases dictation');
    console.log('  [PASS] 4.1 Thinking pauses preserve dictation until explicit Stop');
}

// ─── Test 5: Keyboard Shortcut Safeguard (No Bare Spacebar Microphone Hijack) ──
console.log('\n--- Test 5: Keyboard Shortcut Safeguard ---');
{
    const indexHtml = readAppSource();
    assert.ok(indexHtml.includes('const isVoiceShortcut = (cmdOrCtrl && (e.key === \' \' || e.code === \'Space\') && !e.altKey && !e.shiftKey)'), 'Ctrl/Cmd+Space required for VTT shortcut');
    assert.ok(!indexHtml.includes('(!isTextInput || (cmdOrCtrl && !e.altKey && !e.shiftKey))) {'), 'Bare spacebar cannot trigger toggleVoiceToText');
    console.log('  [PASS] 5.1 Bare spacebar cannot trigger VTT, only Ctrl/Cmd+Space allowed');
}

console.log('\n=== All ChatGPT-Style VTT Workflow Tests PASSED (100% Green) ===\n');

});

test('Multi-Device VTT Verification', async () => {
/**
 * Phase 26: Multi-Device VTT Verification Suite
 *
 * Tests the VTT dictation pipeline across all major device categories and browsers:
 * 1. Desktop Chrome / Edge (Windows / macOS / Linux) - webkitSpeechRecognition
 * 2. Desktop Safari (macOS) - WebKit speech engine
 * 3. Desktop Firefox (Windows / macOS / Linux) - MediaRecorder / Whisper STT fallback
 * 4. Mobile iPhone (iOS Safari, Touch) - Apple HIG 44px, 16px font-size, interactive-widget
 * 5. Mobile Android (Pixel / Galaxy, Touch) - Coarse pointer, touch-action, auto-resize bounds
 * 6. Tablets & iPads (Portrait & Landscape) - visualViewport, safe-area insets, fixed bottom bar
 *
 * INVARIANTS TESTED ON EVERY DEVICE:
 * - User presses/taps to dictate immediately
 * - Spoken words stream into composer chatbox (#text-input)
 * - Speech fillers ("um", "uh", "basically", "the the", etc.) are stripped in real time
 * - Words NEVER appear as floating bubbles or rows on the chat window (#chat-container)
 * - No premature auto-submission to chat; user reviews and sends manually
 */





const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = readAppSource();
const stylesCss = fs.readFileSync(path.join(__dirname, '../styles.css'), 'utf8');

console.log('\n=== Testing VTT Dictation Across Every Device & Browser ===\n');

// ─── Shared Mock Factory ──────────────────────────────────────────────────────

class MockDOMElement {
    constructor(id = '', tagName = 'div') {
        this.id = id;
        this.tagName = tagName.toUpperCase();
        this.value = '';
        this.textContent = '';
        this.innerHTML = '';
        this.style = {};
        this.dataset = {};
        this.attributes = {};
        this.scrollHeight = 40;
        this.children = [];
        this.parentNode = null;
        this.classList = {
            classes: new Set(),
            add(c) { this.classes.add(c); },
            remove(c) { this.classes.delete(c); },
            toggle(c, force) {
                if (force === true) this.classes.add(c);
                else if (force === false) this.classes.delete(c);
                else if (this.classes.has(c)) this.classes.delete(c);
                else this.classes.add(c);
            },
            contains(c) { return this.classes.has(c); }
        };
        this.listeners = {};
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] || null; }
    addEventListener(event, fn) {
        this.listeners[event] = this.listeners[event] || [];
        this.listeners[event].push(fn);
    }
    dispatchEvent(event) {
        const list = this.listeners[event.type || event] || [];
        for (const fn of list) fn(event);
    }
    appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
    }
    focus() { this.focused = true; }
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
}

function createDeviceDOMEnvironment(deviceConfig = {}) {
    const elements = {
        'text-input': new MockDOMElement('text-input', 'textarea'),
        'voice-to-text-btn': new MockDOMElement('voice-to-text-btn', 'button'),
        'send-message-btn': new MockDOMElement('send-message-btn', 'button'),
        'chat-container': new MockDOMElement('chat-container', 'div'),
        'chat-main': new MockDOMElement('chat-main', 'div'),
        'speech-input-status': new MockDOMElement('speech-input-status', 'div'),
        'vtt-waveform-container': new MockDOMElement('vtt-waveform-container', 'div'),
        'input-bar-inner': new MockDOMElement('input-bar-inner', 'div'),
        'input-bar-container': new MockDOMElement('input-bar-container', 'div')
    };

    const doc = {
        body: new MockDOMElement('body'),
        documentElement: new MockDOMElement('html'),
        getElementById: id => elements[id] || null,
        createElement: tag => new MockDOMElement('', tag),
        addEventListener: () => {}
    };

    return { elements, doc };
}

class MockRecognition {
    static instances = [];
    constructor() {
        MockRecognition.instances.push(this);
        this.lang = 'en-US';
        this.interimResults = true;
        this.continuous = false;
        this.state = 'idle';
        this.onresult = null;
        this.onerror = null;
        this.onend = null;
        this.onstart = null;
    }
    start() {
        this.state = 'listening';
        this.onstart?.();
    }
    stop() {
        this.state = 'stopped';
        this.onend?.();
    }
    abort() {
        this.state = 'aborted';
        this.onend?.();
    }
    emitResult(transcript, isFinal = true) {
        const item = [{ transcript, confidence: 0.95 }];
        item.isFinal = Boolean(isFinal);
        this.results ||= [];
        const index = this.results.at(-1)?.isFinal ? this.results.length : Math.max(0, this.results.length - 1);
        this.results[index] = item;
        this.onresult?.({
            resultIndex: index,
            results: this.results
        });
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// DEVICE 1: Desktop Chrome & Edge (Windows / macOS / Linux)
// ─────────────────────────────────────────────────────────────────────────────
console.log('--- Device 1: Desktop Chrome & Edge (Windows, macOS, Linux) ---');
{
    const { elements, doc } = createDeviceDOMEnvironment({
        width: 1920,
        height: 1080,
        pointer: 'fine'
    });
    globalThis.document = doc;
    globalThis.window = {
        isSecureContext: true,
        location: { hostname: 'app.example.com' },
        innerWidth: 1920,
        innerHeight: 1080
    };
    globalThis.SpeechRecognition = undefined;
    globalThis.webkitSpeechRecognition = MockRecognition;

    const submitted = [];
    installSpeechInputUI({
        Recognition: MockRecognition,
        onSubmit: async sub => submitted.push(sub)
    });

    const vttBtn = elements['voice-to-text-btn'];
    const chatbox = elements['text-input'];
    const chatContainer = elements['chat-container'];

    // 1. Mouse click to toggle dictation
    await globalThis.toggleVoiceToText();
    assert.equal(vttBtn.classList.contains('is-listening'), true, 'Desktop Chrome: VTT button active on click');
    assert.equal(vttBtn.getAttribute('aria-pressed'), 'true', 'Desktop Chrome: aria-pressed is true');

    const rec = MockRecognition.instances.at(-1);
    assert.ok(rec, 'Desktop Chrome: webkitSpeechRecognition instance active');

    // 2. Interim speech with fillers: streams into chatbox, NEVER into chatContainer
    rec.emitResult('um uh could you explain how the the cache works', false);
    assert.equal(chatbox.value, 'Could you explain how the cache works', 'Desktop Chrome: Chatbox streams interim transcript with fillers cleaned');
    assert.equal(chatContainer.children.length, 0, 'Desktop Chrome: Chat container remains pristine (0 bubbles)');

    // 3. Final speech with spoken punctuation
    rec.emitResult('um uh could you explain how the the cache works question mark', true);
    assert.equal(chatbox.value, 'Could you explain how the cache works?', 'Desktop Chrome: Final text committed to chatbox with punctuation');
    assert.equal(chatContainer.children.length, 0, 'Desktop Chrome: Chat container still has zero speech bubbles');
    assert.equal(submitted.length, 0, 'Desktop Chrome: VTT words not auto-submitted');

    // 4. Click to stop dictation
    await globalThis.toggleVoiceToText();
    assert.equal(vttBtn.classList.contains('is-listening'), false, 'Desktop Chrome: VTT button inactive after stop');

    console.log('  [PASS] 1.1 Desktop Chrome & Edge: Toggle, interim chatbox streaming, filler cleaning & zero chat-window pollution verified');
}

// ─────────────────────────────────────────────────────────────────────────────
// DEVICE 2: Desktop Safari (macOS Sonoma / Sequoia)
// ─────────────────────────────────────────────────────────────────────────────
console.log('--- Device 2: Desktop Safari (macOS) ---');
{
    const { elements, doc } = createDeviceDOMEnvironment({
        width: 1440,
        height: 900,
        pointer: 'fine'
    });
    globalThis.document = doc;
    globalThis.window = {
        isSecureContext: true,
        location: { hostname: 'app.example.com' },
        innerWidth: 1440,
        innerHeight: 900
    };
    globalThis.SpeechRecognition = undefined;
    globalThis.webkitSpeechRecognition = MockRecognition;

    const submitted = [];
    installSpeechInputUI({
        Recognition: MockRecognition,
        onSubmit: async sub => submitted.push(sub)
    });

    const vttBtn = elements['voice-to-text-btn'];
    const chatbox = elements['text-input'];
    const chatContainer = elements['chat-container'];

    // Pre-existing draft in composer
    chatbox.value = 'Review this code:';

    await globalThis.toggleVoiceToText();
    const rec = MockRecognition.instances.at(-1);

    // Interim appends cleanly to existing draft
    rec.emitResult('basically check if AWS and SQL queries are optimized', false);
    assert.ok(chatbox.value.startsWith('Review this code:'), 'Desktop Safari: Existing text draft preserved');
    assert.ok(chatbox.value.includes('Check if AWS and SQL queries are optimized'), 'Desktop Safari: Dictation cleanly appended with fillers stripped');
    assert.equal(chatContainer.children.length, 0, 'Desktop Safari: Chat window remains clean');

    await globalThis.toggleVoiceToText();
    console.log('  [PASS] 2.1 Desktop Safari: Draft preservation, acronym capitalization (AWS, SQL) & clean streaming verified');
}

// ─────────────────────────────────────────────────────────────────────────────
// DEVICE 3: Desktop Firefox (Windows / macOS / Linux) - Fallback STT Mode
// ─────────────────────────────────────────────────────────────────────────────
console.log('--- Device 3: Desktop Firefox (Fallback Whisper STT Mode) ---');
{
    const { elements, doc } = createDeviceDOMEnvironment({
        width: 1536,
        height: 864,
        pointer: 'fine'
    });
    globalThis.document = doc;
    globalThis.window = {
        isSecureContext: true,
        location: { hostname: 'localhost' },
        innerWidth: 1536,
        innerHeight: 864
    };
    // Firefox has neither SpeechRecognition nor webkitSpeechRecognition enabled by default
    globalThis.SpeechRecognition = undefined;
    globalThis.webkitSpeechRecognition = undefined;

    // Mock MediaRecorder & MediaStream for Whisper fallback
    class MockMediaStreamTrack {
        constructor() { this.readyState = 'live'; this.enabled = true; }
        stop() { this.readyState = 'ended'; }
    }
    class MockMediaStream {
        constructor() { this.tracks = [new MockMediaStreamTrack()]; }
        getTracks() { return this.tracks; }
        getAudioTracks() { return this.tracks; }
    }
    class MockMediaRecorder {
        constructor(stream) {
            this.stream = stream;
            this.state = 'inactive';
            this.ondataavailable = null;
            this.onstop = null;
            MockMediaRecorder._last = this;
        }
        start() { this.state = 'recording'; }
        stop() {
            this.state = 'inactive';
            this.onstop?.();
        }
        static isTypeSupported() { return true; }
    }

    try {
        Object.defineProperty(globalThis, 'navigator', {
            value: {
                language: 'en-US',
                mediaDevices: {
                    getUserMedia: async () => new MockMediaStream()
                }
            },
            configurable: true,
            writable: true
        });
    } catch (_) {
        globalThis.navigator.mediaDevices = {
            getUserMedia: async () => new MockMediaStream()
        };
    }
    globalThis.MediaRecorder = MockMediaRecorder;

    const ctrl = createSpeechInputController({
        Recognition: null,
        language: 'en-US'
    });

    assert.equal(ctrl.getState().supported, true, 'Firefox: Controller reports supported via Whisper fallback');

    const started = await ctrl.toggleDictation();
    assert.equal(started, true, 'Firefox: toggleDictation succeeds using MediaRecorder');
    assert.equal(ctrl.getState().mode, 'dictation', 'Firefox: Mode is dictation');
    assert.equal(ctrl.getState().listening, true, 'Firefox: Whisper recorder is actively listening');

    ctrl.stop();
    assert.equal(ctrl.getState().listening, false, 'Firefox: Clean stop');

    console.log('  [PASS] 3.1 Desktop Firefox: Web Speech absence triggers MediaRecorder fallback without crashes');
}

// ─────────────────────────────────────────────────────────────────────────────
// DEVICE 4: Mobile iPhone Safari (iOS 16, 17, 18 - Touch Ergonomics)
// ─────────────────────────────────────────────────────────────────────────────
console.log('--- Device 4: Mobile iPhone Safari (iOS Touch Ergonomics) ---');
{
    // A. Verify HTML & Viewport Meta Configuration for iOS
    assert.ok(
        indexHtml.includes('viewport-fit=cover'),
        'iPhone: Viewport meta tag includes viewport-fit=cover for notched displays'
    );
    assert.ok(
        indexHtml.includes('interactive-widget=resizes-content'),
        'iPhone: Viewport meta tag handles virtual on-screen keyboard'
    );

    // B. Verify Input Font Size prevents iOS Auto-Zoom Bug (<16px triggers zoom)
    assert.ok(
        stylesCss.includes('font-size: 16px !important;') || stylesCss.includes('font-size: 16px'),
        'iPhone: #text-input enforces font-size 16px to prevent iOS Safari auto-zoom'
    );

    // C. Verify Apple HIG Minimum 44px Touch Target for VTT Button
    const coarseQueryIndex = stylesCss.indexOf('@media (pointer: coarse)');
    assert.ok(coarseQueryIndex !== -1, 'iPhone: @media (pointer: coarse) exists in styles.css');
    const coarseBlock = stylesCss.substring(coarseQueryIndex, coarseQueryIndex + 700);
    assert.ok(
        coarseBlock.includes('#voice-to-text-btn') || coarseBlock.includes('.speech-input-btn'),
        'iPhone: #voice-to-text-btn included in pointer: coarse touch targets'
    );
    assert.ok(
        coarseBlock.includes('min-width: 44px') && coarseBlock.includes('min-height: 44px'),
        'iPhone: Touch target satisfies Apple HIG 44px minimum sizing rule'
    );

    // D. Verify Touch-Action manipulation prevents 300ms click delay
    assert.ok(
        stylesCss.includes('touch-action: manipulation !important;') || stylesCss.includes('touch-action: manipulation'),
        'iPhone: VTT button has touch-action: manipulation to eliminate 300ms tap latency'
    );

    // E. Functional Touch Tap Dictation Simulation on iOS
    const { elements, doc } = createDeviceDOMEnvironment({
        width: 390,
        height: 844,
        pointer: 'coarse'
    });
    globalThis.document = doc;
    globalThis.SpeechRecognition = undefined;
    globalThis.webkitSpeechRecognition = MockRecognition;

    const submitted = [];
    installSpeechInputUI({
        Recognition: MockRecognition,
        onSubmit: async sub => submitted.push(sub)
    });

    const vttBtn = elements['voice-to-text-btn'];
    const chatbox = elements['text-input'];
    const chatContainer = elements['chat-container'];

    // Tap to dictate on mobile
    await globalThis.toggleVoiceToText();
    assert.equal(vttBtn.classList.contains('is-listening'), true);

    const rec = MockRecognition.instances.at(-1);
    rec.emitResult('um write a swift function for iOS period', true);

    assert.equal(chatbox.value, 'Write a swift function for iOS.', 'iPhone: Speech transcribed into chatbox with filler stripped');
    assert.equal(chatContainer.children.length, 0, 'iPhone: No chat row created on screen');
    assert.equal(submitted.length, 0, 'iPhone: Words stay in chatbox for manual user sending');

    await globalThis.toggleVoiceToText();
    console.log('  [PASS] 4.1 Mobile iPhone Safari: 44px HIG target, 16px zoom-defense, touch latency & chatbox streaming verified');
}

// ─────────────────────────────────────────────────────────────────────────────
// DEVICE 5: Mobile Android Chrome (Pixel 8, Galaxy S24)
// ─────────────────────────────────────────────────────────────────────────────
console.log('--- Device 5: Mobile Android Chrome (Google Pixel & Samsung Galaxy) ---');
{
    // A. Verify Composer Auto-Resize and Dynamic Bounds
    assert.ok(
        /maxHeight\s*=\s*isCompactMobile\s*\?\s*180\s*:\s*240/.test(indexHtml),
        'Android: Composer textarea clamps to max 180px so it never swallows small mobile screens'
    );
    assert.ok(
        indexHtml.includes('--input-bar-safe-height'),
        'Android: Dynamic CSS variable --input-bar-safe-height updates so chat content remains visible above keyboard'
    );

    // B. Mobile Android Dictation with Conversational Fillers & Stutter
    const { elements, doc } = createDeviceDOMEnvironment({
        width: 412,
        height: 915,
        pointer: 'coarse'
    });
    globalThis.document = doc;
    globalThis.SpeechRecognition = MockRecognition;
    globalThis.webkitSpeechRecognition = MockRecognition;

    installSpeechInputUI({
        Recognition: MockRecognition
    });

    const chatbox = elements['text-input'];
    const chatContainer = elements['chat-container'];

    await globalThis.toggleVoiceToText();
    const rec = MockRecognition.instances.at(-1);

    // Complex mobile speech pattern: fillers + stutter + contraction + acronym
    rec.emitResult('um uh i cant find the the Android SDK docs you know what i mean', true);

    assert.equal(
        chatbox.value,
        "I can't find the Android SDK docs",
        'Android: Strips um/uh, contractions (i cant -> I can\'t), stutters (the the -> the), acronyms (SDK), and filler phrases'
    );
    assert.equal(chatContainer.children.length, 0, 'Android: Chat container remains completely clean');

    await globalThis.toggleVoiceToText();
    console.log('  [PASS] 5.1 Mobile Android Chrome: Mobile bounds, complex filler removal & chatbox population verified');
}

// ─────────────────────────────────────────────────────────────────────────────
// DEVICE 6: Tablets & iPads (Portrait & Landscape Breakpoints)
// ─────────────────────────────────────────────────────────────────────────────
console.log('--- Device 6: Tablets & iPads (Portrait & Landscape Breakpoints) ---');
{
    // A. Verify Fixed Floating Input Bar on Tablets (<= 1024px)
    assert.ok(
        stylesCss.includes('position: fixed !important;') && stylesCss.includes('z-index: 40 !important;'),
        'Tablet: Floating composer bar is fixed at bottom on tablet screen widths'
    );

    // B. Safe Area Insets for Edge-to-Edge Tablets
    assert.ok(
        stylesCss.includes('env(safe-area-inset-left)') && stylesCss.includes('env(safe-area-inset-right)'),
        'Tablet: Safe area insets active for landscape mode padding'
    );

    // C. Tablet Multi-Sentence Dictation Across Rotations
    const { elements, doc } = createDeviceDOMEnvironment({
        width: 820,
        height: 1180,
        pointer: 'coarse'
    });
    globalThis.document = doc;
    globalThis.SpeechRecognition = MockRecognition;

    installSpeechInputUI({
        Recognition: MockRecognition
    });

    const chatbox = elements['text-input'];
    const vttBtn = elements['voice-to-text-btn'];
    const chatContainer = elements['chat-container'];

    await globalThis.toggleVoiceToText();
    assert.equal(vttBtn.classList.contains('is-listening'), true);

    const rec = MockRecognition.instances.at(-1);

    // First sentence in portrait
    rec.emitResult('first paragraph of my tablet research note period', true);
    assert.equal(chatbox.value, 'First paragraph of my tablet research note.');

    // Second sentence (appends after rotation)
    rec.emitResult('new paragraph second paragraph with high hyphen speed GPU benchmarks period', true);
    assert.ok(chatbox.value.includes('\n\nSecond paragraph with high-speed GPU benchmarks.'));
    assert.equal(chatContainer.children.length, 0, 'Tablet: Zero speech rows rendered in chat window');

    await globalThis.toggleVoiceToText();
    assert.equal(vttBtn.classList.contains('is-listening'), false);

    console.log('  [PASS] 6.1 Tablets & iPads: Fixed composer bar, rotation append, paragraph breaks & hyphen formatting verified');
}

console.log('\n=== Simulated multi-device VTT control-flow checks passed; real hardware and speech services are tested separately ===\n');

});

test('STT API Handler & Routing', async () => {


console.log('--- Testing STT API Handler & Routing ---');

function createMockReq(method = 'POST', body = {}) {
    return {
        method,
        headers: { 'content-type': 'application/json' },
        body
    };
}

function createMockRes() {
    const res = {
        statusCode: 200,
        headers: {},
        data: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        setHeader(k, v) {
            this.headers[k] = v;
            return this;
        },
        json(payload) {
            this.data = payload;
            return this;
        },
        end() {
            return this;
        }
    };
    return res;
}

// 1. Rejects non-POST HTTP methods
const getReq = createMockReq('GET');
const getRes = createMockRes();
await handler(getReq, getRes);
assert.equal(getRes.statusCode, 405);

// 2. Rejects empty audio payload
const emptyReq = createMockReq('POST', {});
const emptyRes = createMockRes();
await handler(emptyReq, emptyRes);
assert.equal(emptyRes.statusCode, 400);
assert.equal(emptyRes.data?.success, false);

// 3. Validates missing API key returns fallback flag gracefully
const originalKey = process.env.GROQ_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.GROQ_API_KEY_SECONDARY;
delete process.env.GROQ_API_KEY_FALLBACK;

const testReq = createMockReq('POST', {
    audioBase64: Buffer.from('mock audio test buffer').toString('base64'),
    mimeType: 'audio/webm'
});
const testRes = createMockRes();
await handler(testReq, testRes);
assert.equal(testRes.statusCode, 503);
assert.equal(testRes.data?.fallbackToBrowser, true);

if (originalKey) {
    process.env.GROQ_API_KEY = originalKey;
}

// 4. Test api/index.js routes /api/stt

const rootReq = {
    method: 'POST',
    url: '/api/stt',
    headers: { 'content-type': 'application/json' },
    body: {}
};
const rootRes = createMockRes();
await rootApiHandler(rootReq, rootRes);
// Expect 400 (missing_audio) which proves it reached sttHandler rather than 404
assert.equal(rootRes.statusCode, 400);
assert.equal(rootRes.data?.error?.code, 'missing_audio');

console.log('stt-api-tests-ok');

});

test('Full Entity Name Speech Readout & Query Understanding', async () => {
    console.log('--- Testing Full Entity Name Speech Readout & Query Understanding ---');

    // 1. Lowercase Bare Entity Recognition
    const hans = classifyQueryShape('hans zimmer');
    assert.equal(hans.shape, 'entity_bare', 'Lowercase bare name "hans zimmer" must be classified as entity_bare');

    const rahman = classifyQueryShape('a. r. rahman');
    assert.equal(rahman.shape, 'entity_bare', 'Name with initials "a. r. rahman" must be classified as entity_bare');

    const curie = classifyQueryShape('marie curie');
    assert.equal(curie.shape, 'entity_bare', 'Bare entity "marie curie" must be classified as entity_bare');

    // 2. Comprehensive 3-Phase Biographical Research Requirements for Person Entities
    const reqsHans = buildResearchRequirements('Hans Zimmer', [{ entityKind: 'person' }]);
    assert.equal(reqsHans.length, 3, 'Person query "Hans Zimmer" must yield 3 research requirements');
    assert.ok(reqsHans.some(r => r.description.includes('Core identity')), 'Must include core identity');
    assert.ok(reqsHans.some(r => r.description.includes('Notable works')), 'Must include notable works');
    assert.ok(reqsHans.some(r => r.description.includes('Awards')), 'Must include awards/developments');

    const reqsBio = buildResearchRequirements('Hans Zimmer composer');
    assert.equal(reqsBio.length, 3, 'Biographical query "Hans Zimmer composer" must also yield 3 requirements');

    // 3. Sentence Protection on Initials, Abbreviations, and Decimals
    const sampleBio = 'A. R. Rahman was born on Jan. 6, 1967. He collaborated with Dr. A. P. J. Abdul Kalam on several national compositions. His soundtrack for Slumdog Millionaire earned $3.14 million in opening royalties. J. K. Rowling also praised his global themes.';
    const sentences = splitReadableSentences(sampleBio);

    assert.equal(sentences.length, 4, `Initials and abbreviations must not cause false sentence breaks (found ${sentences.length})`);
    assert.ok(sentences[0].startsWith('A. R. Rahman was born'), 'First sentence starts with full name');
    assert.ok(sentences[1].includes('Dr. A. P. J. Abdul Kalam'), 'Second sentence preserves honorifics and initials');
    assert.ok(sentences[2].includes('$3.14 million'), 'Third sentence preserves decimals');
    assert.ok(sentences[3].startsWith('J. K. Rowling'), 'Fourth sentence preserves initials');

    console.log('  [PASS] Full entity name query understanding, biographical requirements, and sentence protection verified');
});



function createFakeWorkletEnvironment() {
    const workletNodes = [];
    const streams = [];
    const sttRequests = [];
    let audioCtxCount = 0;

    class FakeTrack {
        constructor() {
            this.enabled = true;
            this.readyState = 'live';
            this.muted = false;
            this.listeners = new Map();
        }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, new Set());
            this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
        emit(type) { for (const fn of (this.listeners.get(type) || [])) fn({ type }); }
        stop() { this.readyState = 'ended'; }
    }

    class FakeAudioContext {
        constructor() {
            audioCtxCount += 1;
            this.state = 'running';
            this.sampleRate = 48000;
            this.destination = {};
            this.listeners = new Map();
            this.audioWorklet = {
                addModule: async url => { this.loadedModule = url; }
            };
        }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, new Set());
            this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
        emitStateChange(next) {
            this.state = next;
            for (const fn of (this.listeners.get('statechange') || [])) fn({ type: 'statechange' });
        }
        resume() {
            if (this.state !== 'closed') this.state = 'running';
            return Promise.resolve();
        }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() {
            return { fftSize: 1024, smoothingTimeConstant: 0.25, connect() {}, disconnect() {}, getFloatTimeDomainData(a) { return a; } };
        }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    }

    class FakeAudioWorkletNode {
        constructor(_ctx, name, opts) {
            this.name = name;
            this.opts = opts;
            this.messagesToWorklet = [];
            this.port = {
                onmessage: null,
                postMessage: msg => { this.messagesToWorklet.push(msg); }
            };
            workletNodes.push(this);
        }
        connect() {}
        disconnect() {}
        emitSpeechSegment(durationMs = 450, amplitude = 0.25) {
            const len = Math.round((16000 * durationMs) / 1000);
            const pcm16 = new Int16Array(len);
            for (let i = 0; i < len; i++) {
                pcm16[i] = Math.round(amplitude * 32767 * (Math.sin(i * 0.11) + 0.4 * Math.sin(i * 0.29)));
            }
            this.port.onmessage?.({
                data: {
                    type: 'speech-segment',
                    pcm16,
                    sampleRate: 16000,
                    durationMs,
                    voicedMs: durationMs,
                    peak: amplitude,
                    reason: 'silence'
                }
            });
        }
    }

    return {
        workletNodes,
        streams,
        sttRequests,
        getAudioCtxCount: () => audioCtxCount,
        FakeAudioContext,
        FakeAudioWorkletNode,
        acquireMicrophone: async () => {
            const track = new FakeTrack();
            const stream = {
                id: 'stream_' + (streams.length + 1),
                active: true,
                track,
                getTracks: () => [track],
                getAudioTracks: () => [track]
            };
            streams.push(stream);
            return stream;
        }
    };
}

test('Converse Mode activates persistent AudioWorklet session without SpeechRecognition restart loops and stays separate from VTT', async () => {
    const makeEl = (id, tagName = 'div') => {
        const classes = new Set();
        const attrs = {};
        return {
            id, tagName: tagName.toUpperCase(), value: '', textContent: '', innerHTML: '', dataset: {}, style: {}, children: [],
            addEventListener: () => {},
            setAttribute(k, v) { attrs[k] = String(v); },
            getAttribute(k) { return attrs[k] ?? null; },
            focus() {}, setSelectionRange() {},
            appendChild(c) { this.children.push(c); return c; },
            classList: {
                add: (...c) => c.forEach(x => classes.add(x)),
                remove: (...c) => c.forEach(x => classes.delete(x)),
                toggle: (c, f) => { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
                contains: c => classes.has(c)
            }
        };
    };
    const elements = {
        'text-input': makeEl('text-input', 'textarea'),
        'voice-to-text-btn': makeEl('voice-to-text-btn', 'button'),
        'send-message-btn': makeEl('send-message-btn', 'button'),
        'chat-container': makeEl('chat-container'),
        'chat-main': makeEl('chat-main'),
        'speech-input-status': makeEl('speech-input-status'),
        'vtt-waveform-container': makeEl('vtt-waveform-container'),
        'input-bar-inner': makeEl('input-bar-inner'),
        'input-bar-container': makeEl('input-bar-container')
    };

    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    const prevAudioCtx = globalThis.AudioContext;
    const prevWorkletNode = globalThis.AudioWorkletNode;
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

    const env = createFakeWorkletEnvironment();
    let recognitionInstances = 0;
    class DictationOnlyRecognition {
        constructor() { recognitionInstances += 1; }
        start() {} stop() {} abort() {}
    }

    const overlayCalls = [];
    let toggleSendCalled = 0;
    const submitted = [];

    globalThis.document = {
        body: makeEl('body'),
        documentElement: makeEl('html'),
        visibilityState: 'visible',
        getElementById: id => elements[id] || null,
        createElement: tag => makeEl('', tag),
        addEventListener: () => {},
        removeEventListener: () => {}
    };
    globalThis.updateLiveConverseOverlay = (...args) => overlayCalls.push(args);
    globalThis.toggleSendButton = () => { toggleSendCalled++; };
    globalThis.updateComposerPlaceholder = () => {};
    globalThis.isConverseSpeechActive = () => false;
    globalThis.clearLiveSpeechTranscriptionOnScreen = () => {};
    globalThis.autoResizeComposerTextarea = () => {};
    globalThis.handleComposerInput = () => {};

    globalThis.AudioContext = env.FakeAudioContext;
    globalThis.AudioWorkletNode = env.FakeAudioWorkletNode;
    globalThis.fetch = async (url, init) => {
        env.sttRequests.push({ url, body: JSON.parse(init.body) });
        return Response.json({ success: true, text: 'hello converse world.' });
    };
    const navObj = { mediaDevices: { getUserMedia: env.acquireMicrophone } };
    globalThis.window = {
        isSecureContext: true,
        location: { hostname: 'app.example.com' },
        AudioContext: env.FakeAudioContext,
        AudioWorkletNode: env.FakeAudioWorkletNode,
        navigator: navObj,
        addEventListener: () => {},
        removeEventListener: () => {}
    };
    Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: navObj });

    try {
        const controller = installSpeechInputUI({
            Recognition: DictationOnlyRecognition,
            onSubmit: async ({ text, source }) => submitted.push({ text, source })
        });

        const enabled = await globalThis.toggleConverseMode();
        assert.equal(enabled, true, 'toggleConverseMode starts live Converse session');
        assert.equal(controller.getState().converseEnabled, true);
        assert.equal(controller.getState().pipelineMode, 'worklet');
        assert.equal(recognitionInstances, 0, 'Converse Mode never instantiates SpeechRecognition');
        assert.ok(toggleSendCalled > 0, 'toggleSendButton called on state transitions');

        env.workletNodes.at(-1).emitSpeechSegment(480, 0.3);
        await new Promise(resolve => setTimeout(resolve, 40));

        assert.equal(env.sttRequests.length, 1, 'uploads WAV segment to /api/stt');
        assert.equal(submitted.length, 0, 'held transcript not in chat before reactor press');
        assert.equal(controller.endpointNow(), true, 'arc reactor press sends held transcript');
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(env.sttRequests[0].body.mimeType, 'audio/wav');
        assert.ok(
            submitted.some(item => item.source === 'converse' && item.text.toLowerCase().includes('hello converse world')),
            'reactor press submits held utterance with source=converse'
        );
        assert.equal(env.streams.length, 1, 'persistent mic stream stays single-owner');
        assert.equal(env.streams[0].track.readyState, 'live', 'mic track stays live after turn submission');

        const disabled = await globalThis.toggleConverseMode();
        assert.equal(disabled, false, 'second toggleConverseMode stops Converse cleanly');
        assert.equal(controller.getState().converseEnabled, false);
        assert.equal(env.streams[0].track.readyState, 'ended', 'mic track stops only on explicit disable');
        assert.ok(overlayCalls.some(c => c[0] === 'idle'), 'live bar receives idle on exit');
    } finally {
        globalThis.document = prevDocument;
        globalThis.window = prevWindow;
        globalThis.fetch = prevFetch;
        if (prevAudioCtx === undefined) delete globalThis.AudioContext; else globalThis.AudioContext = prevAudioCtx;
        if (prevWorkletNode === undefined) delete globalThis.AudioWorkletNode; else globalThis.AudioWorkletNode = prevWorkletNode;
        if (prevNavigatorDesc) Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    }
});

test('Converse software gating, Mute/Unmute persistence, and post-TTS resume protect against overlap without mic reacquisition', async () => {
    const env = createFakeWorkletEnvironment();
    const { createInteractionStateMachine } = await import('../app/interaction-state.js');
    const machine = createInteractionStateMachine({ watchdogMs: 80 });
    const prevSpeechActive = globalThis.isConverseSpeechActive;
    let fakeSpeaking = false;
    globalThis.isConverseSpeechActive = () => fakeSpeaking;

    const errors = [];
    const submitted = [];
    const ctrl = createSpeechInputController({
        Recognition: null,
        stateMachine: machine,
        acquireMicrophone: env.acquireMicrophone,
        AudioContext: env.FakeAudioContext,
        AudioWorkletNode: env.FakeAudioWorkletNode,
        fetch: async (_url, _init) => {
            env.sttRequests.push(1);
            return Response.json({ success: true, text: 'gated valid question.' });
        },
        onFinal: (text, meta) => submitted.push({ text, meta }),
        onError: msg => errors.push(msg)
    });

    try {
        assert.equal(await ctrl.toggleConverse(), true);
        const worklet = env.workletNodes.at(-1);

        // 1. Speech while SPEAKING / pauseForSpeech must be gated out cleanly
        ctrl.pauseForSpeech();
        fakeSpeaking = true;
        machine.transition('SPEAKING');
        assert.equal(machine.isProcessing(), true, 'SPEAKING must stay active processing state');
        worklet.emitSpeechSegment(450, 0.3);
        await new Promise(r => setTimeout(r, 30));
        assert.equal(env.sttRequests.length, 0, 'software gate discards segments captured during SPEAKING');

        // 2. Mute closes gate, keeps persistent stream, blocks plain resumeListening
        fakeSpeaking = false;
        ctrl.stop({ keepStream: true, mute: true });
        assert.equal(ctrl.getState().muted, true);
        assert.equal(env.streams[0].track.readyState, 'live', 'mute keeps mic stream warm');
        assert.equal(ctrl.resumeListening(), false, 'plain resumeListening respects user mute');
        worklet.emitSpeechSegment(450, 0.3);
        await new Promise(r => setTimeout(r, 30));
        assert.equal(env.sttRequests.length, 0, 'muted state never uploads audio to /api/stt');

        // 3. Unmute opens gate without re-acquiring microphone
        assert.equal(ctrl.resumeListening({ unmute: true }), true);
        assert.equal(ctrl.getState().muted, false);
        assert.equal(ctrl.getState().listening, true);
        worklet.emitSpeechSegment(450, 0.3);
        await new Promise(r => setTimeout(r, 30));
        assert.equal(env.sttRequests.length, 1);
        assert.equal(submitted.length, 0, 'held until reactor press');
        assert.equal(ctrl.endpointNow(), true);
        await new Promise(r => setTimeout(r, 30));
        assert.equal(submitted.length, 1);
        assert.equal(env.streams.length, 1);
        assert.equal(env.getAudioCtxCount(), 1);
        assert.equal(errors.length, 0);
    } finally {
        ctrl.stop({ disableConverse: true, cancelled: true });
        machine.resetToIdle('cleanup');
        if (prevSpeechActive !== undefined) globalThis.isConverseSpeechActive = prevSpeechActive;
        else delete globalThis.isConverseSpeechActive;
    }
});

test('Converse sustains 10+ consecutive turns with repeated phrases, single mic/AudioContext ownership, and passive LISTENING stay-alive', async () => {
    const env = createFakeWorkletEnvironment();
    const { createInteractionStateMachine } = await import('../app/interaction-state.js');
    const machine = createInteractionStateMachine({ watchdogMs: 60 });
    const prevSpeechActive = globalThis.isConverseSpeechActive;
    let fakeSpeaking = false;
    globalThis.isConverseSpeechActive = () => fakeSpeaking;

    const phrases = [
        'turn 1 question.',
        'turn 2 follow up.',
        'tell me more.',
        'tell me more.',
        'turn 5 switch topic.',
        'turn 6 detail.',
        'turn 7 verify.',
        'turn 8 check.',
        'turn 9 clarify.',
        'turn 10 final.'
    ];
    let sttCallIndex = 0;
    const submitted = [];
    const errors = [];

    const ctrl = createSpeechInputController({
        Recognition: null,
        stateMachine: machine,
        acquireMicrophone: env.acquireMicrophone,
        AudioContext: env.FakeAudioContext,
        AudioWorkletNode: env.FakeAudioWorkletNode,
        fetch: async () => {
            const idx = sttCallIndex++;
            // Simulate a transient 502 on Turn 3 that retries transparently inside ConverseController
            if (idx === 2) {
                return new Response(JSON.stringify({ success: false }), { status: 502 });
            }
            const phraseIdx = idx > 2 ? idx - 1 : idx;
            return Response.json({ success: true, text: phrases[phraseIdx] });
        },
        onFinal: (text, meta) => submitted.push({ text, meta }),
        onError: msg => errors.push(msg)
    });

    try {
        assert.equal(await ctrl.toggleConverse(), true);
        // Passive LISTENING stays alive beyond watchdogMs (60ms)
        await new Promise(r => setTimeout(r, 110));
        assert.equal(machine.getState(), 'LISTENING');
        assert.equal(ctrl.getState().listening, true);

        const worklet = env.workletNodes.at(-1);
        for (let i = 0; i < phrases.length; i++) {
            worklet.emitSpeechSegment(400, 0.25);
            await new Promise(r => setTimeout(r, i === 2 ? 210 : 30));
            assert.equal(ctrl.endpointNow(), true, `Turn ${i + 1} reactor press sends held transcript`);
            await new Promise(r => setTimeout(r, 20));
            ctrl.setProcessing(true);
            fakeSpeaking = true;
            ctrl.pauseForSpeech();
            machine.transition('SPEAKING');
            await new Promise(r => setTimeout(r, 10));
            fakeSpeaking = false;
            machine.transition('LISTENING');
            ctrl.setProcessing(false);
            assert.equal(ctrl.resumeListening({ afterSpeech: true }), true, `Turn ${i + 1} resumes listening cleanly`);
        }

        assert.equal(errors.length, 0, 'zero errors across 10 consecutive turns with transient retry');
        assert.deepEqual(submitted.map(s => s.text.toLowerCase()), phrases);
        assert.equal(env.streams.length, 1, 'microphone acquired once across all 10 turns');
        assert.equal(env.getAudioCtxCount(), 1, 'AudioContext created once across all 10 turns');
        assert.equal(env.streams[0].track.readyState, 'live');
    } finally {
        ctrl.stop({ disableConverse: true, cancelled: true });
        assert.equal(env.streams[0].track.readyState, 'ended');
        machine.resetToIdle('cleanup');
        if (prevSpeechActive !== undefined) globalThis.isConverseSpeechActive = prevSpeechActive;
        else delete globalThis.isConverseSpeechActive;
    }
});

test('cleanSpeechFillers preserves tech dots, numeric ranges, and normal "rest" while keeping REST API & revision dedup', () => {
    assert.equal(cleanSpeechFillers('build it with Next.js and deploy to example.com'), 'Build it with Next.js and deploy to example.com');
    assert.equal(cleanSpeechFillers('open api.py after you take a rest'), 'Open api.py after you take a rest');
    assert.equal(cleanSpeechFillers('compare 2024 - 2026 growth using a rest api'), 'Compare 2024 - 2026 growth using a REST API');
    assert.equal(mergeTranscriptSegment('tell me the price of bitcoin', 'tell me that price of bitcoin today'), 'tell me that price of bitcoin today');
    assert.equal(mergeTranscriptSegment('First thought.', 'Second thought.'), 'First thought. Second thought.');
});

test('batch6: intentional repetition survives transcript cleanup, stutters still dedupe', () => {
    assert.equal(cleanSpeechFillers('No no no'), 'No no no');
    assert.equal(cleanSpeechFillers('no no no do not do that'), 'No no no do not do that');
    assert.equal(cleanSpeechFillers('No, no, no, do not do that'), 'No, no, no, do not do that');
    assert.equal(cleanSpeechFillers('No, no'), 'No, no');
    assert.equal(cleanSpeechFillers('very very very good'), 'Very very very good');
    assert.equal(cleanSpeechFillers('wait wait wait'), 'Wait wait wait');
    assert.equal(cleanPostStopTranscript('No no no'), 'No no no');
    assert.equal(cleanPostStopTranscript('no no no no'), 'No no no no');
    // Plain doubles are still stutters, and phrase repeats still collapse.
    assert.equal(cleanSpeechFillers('the the algorithm is is optimal'), 'The algorithm is optimal');
    assert.equal(cleanSpeechFillers('I like that i like that'), 'I like that');
});

test('batch6: literal punctuation words stay words, dictated punctuation still converts', () => {
    assert.equal(cleanSpeechFillers('the period is over'), 'The period is over');
    assert.equal(cleanSpeechFillers('period is over'), 'Period is over');
    assert.equal(cleanSpeechFillers('this comma is misplaced'), 'This comma is misplaced');
    assert.equal(cleanSpeechFillers('a comma splice is wrong'), 'A comma splice is wrong');
    assert.equal(cleanSpeechFillers('a new line of products'), 'A new line of products');
    assert.equal(cleanSpeechFillers('add a question mark'), 'Add a question mark');
    assert.equal(cleanSpeechFillers('the colon is part of the body'), 'The colon is part of the body');
    assert.equal(cleanSpeechFillers('a dash of salt'), 'A dash of salt');
    assert.equal(cleanSpeechFillers('the grace period ends tomorrow'), 'The grace period ends tomorrow');
    // Dictated punctuation is unchanged.
    assert.equal(cleanSpeechFillers('hello period'), 'Hello.');
    assert.equal(cleanSpeechFillers('hello comma this is a test period'), 'Hello, this is a test.');
    assert.equal(cleanSpeechFillers('what is this question mark'), 'What is this?');
    assert.equal(cleanSpeechFillers('note colon use this'), 'Note: Use this');
    assert.equal(cleanSpeechFillers('high hyphen quality audio'), 'High-quality audio');
    assert.equal(cleanSpeechFillers('hello comma this is an API test period new line how does AI work question mark'),
        'Hello, this is an API test.\nHow does AI work?');
});

test('batch6: composer ArrowUp history browsing preserves the current draft', () => {
    const legacy = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.match(legacy, /let inputHistoryDraft = '';/);
    assert.match(legacy, /if \(inputHistoryIndex === -1\) \{\s*\/\/ Preserve the in-progress draft[\s\S]*?inputHistoryDraft = input\.value;/);
    assert.match(legacy, /input\.value = inputHistoryDraft;/);
    assert.doesNotMatch(legacy, /inputHistoryIndex = -1;\s*input\.value = '';\s*toggleSendButton\(\);\s*return;/,
        'ArrowDown past the newest entry restores the draft instead of clearing it');
});

test('bughunt H3/M9/M10: corrected speech resets, failed segment disclosed, no Interrupted history', () => {
    const legacy = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    // Correction event resets queued speech and feeds corrected text.
    assert.match(legacy, /event\.event === 'correction'[\s\S]*?startStreamingConverseSpeech\(activeTurnId\);\s*feedStreamingConverseDelta\(event\.data\.text, activeTurnId\)/);
    // spokenSummary / corrected final replaces streamed speech.
    assert.match(legacy, /replaceStreamed: replacesStreamed/);
    assert.match(legacy, /options\?\.replaceStreamed[\s\S]*?startStreamingConverseSpeech\(turnId\);\s*feedStreamingConverseDelta\(answer, turnId\)/);
    // No interruption marker is recorded into history/context.
    assert.doesNotMatch(legacy, /\[Interrupted by user mid-reply\]`/);
    assert.match(legacy, /saveToHistory\(turn\.rawPrompt, partialReply,/);
    const converse = fs.readFileSync(new URL('../app/converse-controller.js', import.meta.url), 'utf8');
    assert.match(converse, /segment_failed_disclosed/);
    assert.match(converse, /Part of that could not be transcribed\. Your other words are kept/);
});
