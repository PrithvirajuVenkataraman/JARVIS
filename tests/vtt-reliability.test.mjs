import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanSpeechFillers, cleanPostStopTranscript, mergeTranscriptSegment, createWhisperRecorder, createSpeechInputController } from '../app/speech-input.js';
import { createDictationDraft } from '../app/dictation-session.js';
import { createWaveformEnvelope } from '../app/dictation-waveform.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 10));
test('time-domain envelope gates silence and background noise, tracks louder speech, and recovers immediately', () => {
    const meter = createWaveformEnvelope();
    const samples = amplitude => Float32Array.from({ length: 1024 }, (_, i) => 0.01 + amplitude * Math.sin(i * 0.16));
    const level = amplitude => meter(samples(amplitude), 33).level;
    assert.equal(level(0), 0);
    for (let i = 0; i < 28; i++) level(0.0075);
    assert.equal(level(0.0075), 0);
    const quiet = level(0.019);
    const normal = level(0.09);
    const loud = level(0.45);
    assert.ok(quiet > 0 && quiet < normal && normal < loud && loud <= 1);
    assert.ok(level(0) > 0, 'The envelope releases smoothly after speech');
    for (let i = 0; i < 18; i++) level(0);
    assert.equal(level(0), 0);
    assert.equal(level(0), 0);
    assert.ok(level(0.019) > 0);
});
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function stream() {
    const track = { enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } };
    return { active: true, track, getTracks: () => [track], getAudioTracks: () => [track] };
}
async function recorderEnvironment(run) {
    const names = ['navigator', 'window', 'MediaRecorder', 'FileReader', 'fetch'];
    const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    const tracks = [], recordings = [], requests = [];
    const env = { tracks, recordings, requests, encoded: 'YXVkaW8=', getUserMedia: async () => { const value = stream(); tracks.push(value); return value; }, respond: async () => Response.json({ success: true, text: 'Recognized words.' }) };
    class Recorder {
        static isTypeSupported(type) { return type === 'audio/webm'; }
        constructor(value) { this.stream = value; this.mimeType = 'audio/webm'; this.state = 'inactive'; recordings.push(this); }
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; queueMicrotask(() => { this.ondataavailable?.({ data: new Blob(['recorded audio']) }); this.onstop?.(); }); }
    }
    class Reader {
        readAsDataURL() { queueMicrotask(() => { this.result = `data:audio/webm;base64,${env.encoded}`; this.onloadend?.(); }); }
    }
    for (const [name, value] of Object.entries({ navigator: { mediaDevices: { getUserMedia: (...args) => env.getUserMedia(...args) } }, window: {}, MediaRecorder: Recorder, FileReader: Reader, fetch: async (...args) => { requests.push(args); return env.respond(...args); } })) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    try { await run(env); }
    finally { for (const value of tracks) value.getTracks().forEach(track => track.stop()); for (const [name, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; } }
}

test('speech cleanup preserves recognized Unicode and meaningful bracketed content', () => {
    for (const text of ['வணக்கம் நண்பரே', 'नमस्ते दुनिया', 'ಕನ್ನಡದಲ್ಲಿ ಹೇಳಿ', '你好世界']) assert.equal(cleanSpeechFillers(text), text);
    assert.equal(cleanSpeechFillers('explain f(x) and [1, 2]'), 'Explain f(x) and [1, 2]');
    assert.equal(cleanSpeechFillers('[noise] (cough) ...'), '');
    assert.equal(cleanSpeechFillers('i am ill and need my id'), 'I am ill and need my ID');
});

test('cancel during the microphone permission request releases the late stream and never starts recording', async () => recorderEnvironment(async env => {
    const permission = deferred(); env.getUserMedia = () => permission.promise;
    const recorder = createWhisperRecorder(); const starting = recorder.start();
    recorder.cancel();
    const granted = stream(); permission.resolve(granted);
    try { assert.equal(await starting, false); assert.equal(granted.track.readyState, 'ended'); assert.equal(env.recordings.length, 0); }
    finally { recorder.cancel(); granted.track.stop(); }
}));

test('cancel ignores the asynchronous final audio chunk instead of uploading it', async () => recorderEnvironment(async env => {
    const results = [];
    const recorder = createWhisperRecorder({ onTranscribed: text => results.push(text) });
    try { await recorder.start(); recorder.cancel(); await tick(); assert.equal(env.requests.length, 0); assert.deepEqual(results, []); assert.equal(env.tracks[0].track.readyState, 'ended'); }
    finally { recorder.cancel(); }
}));

test('a canceled transcription aborts its request and cannot publish a late result', async () => recorderEnvironment(async env => {
    const pending = deferred(), results = [];
    env.respond = () => pending.promise;
    const recorder = createWhisperRecorder({ onTranscribed: text => results.push(text) });
    try {
        await recorder.start(); recorder.stop(); await tick(); assert.equal(env.requests.length, 1);
        const signal = env.requests[0][1].signal;
        recorder.cancel(); pending.resolve(Response.json({ success: true, text: 'Obsolete result.' })); await tick();
        assert.equal(signal?.aborted, true); assert.deepEqual(results, []);
    } finally { recorder.cancel(); }
}));

test('finishing a clip transcribes it once and releases the microphone', async () => recorderEnvironment(async env => {
    const results = [], recorder = createWhisperRecorder({ onTranscribed: text => results.push(text) });
    try { await recorder.start(); recorder.stop(); await tick(); assert.deepEqual(results, ['Recognized words.']); assert.equal(env.tracks[0].track.readyState, 'ended'); }
    finally { recorder.cancel(); }
}));

class Recognition {
    static instances = [];
    constructor() { Recognition.instances.push(this); }
    start() { this.onstart?.(); }
    stop() { this.onend?.(); }
    abort() { this.onend?.(); }
}

test('a native speech pause keeps the clip open and retains words across a recognition restart', async () => {
    const finals = [];
    const controller = createSpeechInputController({ Recognition, onFinal: (text, event) => { if (event.settled) finals.push(text); } });
    const result = text => ({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    try {
        await controller.start();
        const first = Recognition.instances.at(-1);
        first.onresult(result('First thought.'));
        first.onend();
        await new Promise(resolve => setTimeout(resolve, 240));
        const second = Recognition.instances.at(-1);
        assert.notEqual(second, first);
        assert.equal(controller.getState().listening, true);
        second.onresult(result('Second thought.'));
        controller.stop();
        assert.deepEqual(finals, ['First thought. Second thought.']);
    } finally { controller.stop({ cancelled: true }); }
});

test('dictation recovers from missing native end events without accepting stale callbacks', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const finals = [];
    const controller = createSpeechInputController({
        Recognition, onFinal: (text, event) => { if (event.settled) finals.push(text); }
    });
    try {
        await controller.start();
        for (const [error, text] of [['aborted', 'First thought.'], ['no-speech', 'Second thought.']]) {
            const previous = Recognition.instances.at(-1);
            const lateEnd = previous.onend;
            previous.onresult({ resultIndex: 0, results: [[{ transcript: text }]] });
            previous.onerror({ error });
            t.mock.timers.tick(1000);
            t.mock.timers.tick(500);
            const next = Recognition.instances.at(-1);
            assert.notEqual(next, previous);
            lateEnd();
            assert.equal(typeof next.onresult, 'function');
        }
        controller.stop();
        assert.deepEqual(finals, ['First thought. Second thought.']);
    } finally { controller.stop({ cancelled: true }); }
});

test('an empty native result during Stop cannot erase the last interim words', async () => {
    class FlushRecognition extends Recognition {
        stop() { this.onresult({ resultIndex: 0, results: [] }); this.onend(); }
    }
    const finals = [];
    const controller = createSpeechInputController({
        Recognition: FlushRecognition, onFinal: (text, event) => { if (event.settled) finals.push(text); }
    });
    await controller.start();
    Recognition.instances.at(-1).onresult({ resultIndex: 0, results: [[{ transcript: 'Keep this phrase' }]] });
    controller.stop();
    assert.deepEqual(finals, ['Keep this phrase']);
});

test('empty or stalled recorder completion cancels pending Send and allows another clip', { timeout: 2000 }, async () => recorderEnvironment(async env => {
    const errors = [], finals = [];
    const controller = createSpeechInputController({
        Recognition: null, transcriptionTimeoutMs: 100,
        onError: message => errors.push(message),
        onFinal: text => { if (text) finals.push(text); }
    });
    try {
        for (const empty of [true, false]) {
            await controller.start();
            const recorder = env.recordings.at(-1);
            recorder.stop = function () { this.state = 'inactive'; if (empty) this.onstop(); };
            assert.equal(await controller.prepareSubmit(), false);
            assert.equal(controller.getState().pendingCount, 0);
            assert.equal(env.tracks.at(-1).track.readyState, 'ended');
        }
        assert.match(errors[0], /no speech/i);
        assert.match(errors[1], /timed out/i);
        assert.equal(env.requests.length, 0);
        await controller.start();
        assert.equal(await controller.prepareSubmit(), true);
        assert.deepEqual(finals, ['Recognized words.']);
    } finally { controller.stop({ cancelled: true }); }
}));

test('permission denial is terminal and does not open a second microphone capture', async () => recorderEnvironment(async env => {
    const errors = [], controller = createSpeechInputController({ Recognition, onError: error => errors.push(error) });
    try {
        await controller.toggleDictation(); Recognition.instances.at(-1).onerror({ error: 'not-allowed' }); await tick();
        assert.equal(env.tracks.length, 0); assert.equal(controller.getState().mode, 'idle'); assert.match(errors[0], /permission was denied/);
    } finally { controller.stop({ disableConverse: true, cancelled: true }); }
}));

test('dictation hands off to the recorder when native recognition never starts', async () => recorderEnvironment(async env => {
    class StalledRecognition extends Recognition { start() {} }
    const results = [];
    const controller = createSpeechInputController({
        Recognition: StalledRecognition, shareRecognitionTrack: true, nativeStartTimeoutMs: 20,
        onFinal: (text, event) => { if (event.settled) results.push(text); }
    });
    try {
        await controller.toggleDictation();
        assert.equal(controller.getState().starting, true);
        const deadline = Date.now() + 1000;
        while (!env.recordings.length && Date.now() < deadline) await tick();
        assert.equal(env.tracks.length, 1);
        assert.equal(env.recordings.length, 1);
        assert.equal(env.recordings[0].stream, env.tracks[0]);
        assert.equal(controller.getState().listening, true);
        controller.stop();
        await controller.prepareSubmit();
        assert.deepEqual(results, ['Recognized words.']);
    } finally { controller.stop({ cancelled: true }); }
}));

test('recognition-service failure switches to recording without its abort event ending dictation', async () => recorderEnvironment(async env => {
    const controller = createSpeechInputController({ Recognition });
    try {
        await controller.toggleDictation(); Recognition.instances.at(-1).onerror({ error: 'network' }); await tick();
        assert.equal(controller.getState().mode, 'dictation'); assert.equal(controller.getState().listening, true); assert.equal(env.recordings.length, 1);
    } finally { controller.stop({ disableConverse: true, cancelled: true }); }
}));

test('shared-track native recognition hands the same microphone to the existing recorder on fallback', async () => recorderEnvironment(async env => {
    const streams = [];
    class TrackRecognition extends Recognition { start(track) { this.track = track; super.start(); } }
    const controller = createSpeechInputController({ Recognition: TrackRecognition, shareRecognitionTrack: true, onCaptureStream: value => streams.push(value) });
    try {
        await controller.start();
        const recognition = Recognition.instances.at(-1);
        assert.equal(recognition.track, env.tracks[0].track);
        recognition.onerror({ error: 'network' });
        await tick();
        assert.equal(env.tracks.length, 1);
        assert.equal(env.recordings[0].stream, env.tracks[0]);
        assert.equal(streams.find(Boolean), env.tracks[0]);
        controller.cancelDictation();
        await tick();
        assert.equal(env.tracks[0].track.readyState, 'ended');
        assert.equal(env.requests.length, 0);
    } finally { controller.stop({ cancelled: true }); }
}));

test('cancel while shared microphone permission is pending releases a later grant', async () => recorderEnvironment(async env => {
    const permission = deferred();
    env.getUserMedia = () => permission.promise;
    const before = Recognition.instances.length;
    const controller = createSpeechInputController({ Recognition, shareRecognitionTrack: true });
    const start = controller.start();
    controller.cancelDictation();
    const granted = stream();
    permission.resolve(granted);
    assert.equal(await start, false);
    assert.equal(granted.track.readyState, 'ended');
    assert.equal(Recognition.instances.length, before);
}));

test('oversized audio is rejected locally without a Vercel request', async () => recorderEnvironment(async env => {
    env.encoded = 'A'.repeat(4_000_000); const errors = [];
    const recorder = createWhisperRecorder({ onError: error => errors.push(error) });
    try { await recorder.start(); recorder.stop(); await tick(); assert.equal(env.requests.length, 0); assert.equal(errors[0].code, 'audio_too_large'); }
    finally { recorder.cancel(); }
}));

test('Converse MediaRecorder fallback preserves persistent stream across turns while dictation stays manual', async () => recorderEnvironment(async env => {
    const prevAudioContext = globalThis.AudioContext;
    const prevMediaRecorder = globalThis.MediaRecorder;
    let signalLevel = 0;
    globalThis.MediaRecorder = class ConverseFakeRecorder {
        static isTypeSupported(type) { return type === 'audio/webm'; }
        constructor(value) { this.stream = value; this.mimeType = 'audio/webm'; this.state = 'inactive'; env.recordings.push(this); }
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; queueMicrotask(() => { this.ondataavailable?.({ data: new Blob([new Uint8Array(512).fill(42)]) }); this.onstop?.(); }); }
    };
    globalThis.AudioContext = class FakeAudioContext {
        constructor() { this.state = 'running'; this.sampleRate = 48000; this.destination = {}; }
        resume() { this.state = 'running'; return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() {
            return {
                fftSize: 1024,
                smoothingTimeConstant: 0.25,
                connect() {},
                disconnect() {},
                getFloatTimeDomainData(arr) {
                    for (let i = 0; i < arr.length; i++) arr[i] = signalLevel * Math.sin(i * 0.2);
                    return arr;
                }
            };
        }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    };
    const results = [];
    const controller = createSpeechInputController({
        Recognition: null,
        onFinal: (text, event) => results.push({ text, ...event })
    });
    try {
        const started = await controller.toggleConverse();
        assert.equal(started, true);
        assert.equal(env.recordings.length, 1);
        signalLevel = 0.25;
        await new Promise(r => setTimeout(r, 550));
        signalLevel = 0;
        // Allow ample headroom for silence debounce + async STT on loaded CI runners.
        const deadline = Date.now() + 4500;
        while (!controller.getState().hasHeldTranscript && Date.now() < deadline) { await new Promise(r => setTimeout(r, 30)); }
        assert.equal(controller.getState().hasHeldTranscript, true, 'fallback transcript held, not in chat');
        assert.equal(results.length, 0, 'silence alone never submits');
        assert.equal(controller.endpointNow(), true, 'reactor press sends held transcript');
        await new Promise(r => setTimeout(r, 60));
        assert.equal(results.length, 1);
        assert.equal(results[0].source, 'converse');
        assert.equal(results[0].autoSubmit, true);
        assert.equal(env.tracks[0].track.readyState, 'live', 'persistent microphone stream stays live across Converse turns');
        assert.equal(env.tracks.length, 1, 'Converse never reacquires microphone between turns');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
        assert.equal(env.tracks[0].track.readyState, 'ended', 'microphone track stops only on explicit Converse teardown');
        if (prevAudioContext === undefined) delete globalThis.AudioContext;
        else globalThis.AudioContext = prevAudioContext;
        globalThis.MediaRecorder = prevMediaRecorder;
    }
}));

test('a failed fallback terminates cleanly instead of cycling back to failed browser recognition', async () => recorderEnvironment(async env => {
    const errors = [], controller = createSpeechInputController({ Recognition, onError: error => errors.push(error) });
    env.respond = async () => Response.json({ success: false, fallbackToBrowser: true }, { status: 503 });
    try {
        await controller.toggleDictation(); const instances = Recognition.instances.length;
        Recognition.instances.at(-1).onerror({ error: 'network' }); await tick();
        env.recordings[0].stop(); await tick();
        assert.equal(Recognition.instances.length, instances); assert.equal(controller.getState().mode, 'idle'); assert.equal(controller.getState().listening, false); assert.match(errors[0], /temporarily unavailable/);
    } finally { controller.stop({ disableConverse: true, cancelled: true }); }
}));

test('word-by-word VTT deduplicates punctuation drift and runs post-stop cleanup before committing final text', async () => {
    assert.equal(mergeTranscriptSegment('Hello world.', 'hello world today'), 'Hello world. today');
    assert.equal(cleanPostStopTranscript('um i want to i want to deploy this'), 'I want to deploy this');

    const interims = [];
    const finals = [];
    const states = [];
    class StreamingRecognition {
        static instances = [];
        constructor() { StreamingRecognition.instances.push(this); }
        start() { this.onstart?.(); }
        stop() {}
        emit(text, isFinal) {
            this.results ||= [];
            const index = this.results.at(-1)?.isFinal ? this.results.length : Math.max(0, this.results.length - 1);
            this.results[index] = { isFinal, 0: { transcript: text } };
            this.onresult?.({ resultIndex: index, results: this.results });
        }
    }
    const controller = createSpeechInputController({
        Recognition: StreamingRecognition,
        postStopCleanupMs: 40,
        onInterim: text => interims.push(text),
        onFinal: text => finals.push(text),
        onState: state => states.push({ listening: state.listening, transcribing: state.transcribing })
    });
    try {
        await controller.toggleDictation();
        const rec = StreamingRecognition.instances.at(-1);
        rec.emit('hello', false);
        rec.emit('hello world.', true);
        rec.emit('today', false);
        assert.deepEqual(interims, ['Hello', 'Hello world.', 'Hello world. Today']);

        controller.stop();
        assert.equal(controller.getState().listening, false);
        assert.equal(controller.getState().transcribing, true);
        rec.emit('um uh today period', true);
        await new Promise(resolve => setTimeout(resolve, 65));
        assert.equal(controller.getState().transcribing, false);
        assert.equal(finals.at(-1), 'Hello world. Today.');
    } finally {
        controller.stop({ cancelled: true });
    }
});

class DrainingRecognition {
    static instances = [];
    constructor() { this.results = []; DrainingRecognition.instances.push(this); }
    start() { this.onstart?.(); }
    stop() {}
    abort() { this.aborted = true; this.onend?.(); }
    emit(text, isFinal = false) {
        const index = this.results.at(-1)?.isFinal ? this.results.length : Math.max(0, this.results.length - 1);
        this.results[index] = { isFinal, 0: { transcript: text } };
        this.onresult?.({ resultIndex: index, results: this.results });
    }
}

test('Stop preserves the visible interim tail even when the browser never sends its final result', async () => {
    const finals = [];
    const controller = createSpeechInputController({ Recognition: DrainingRecognition, postStopCleanupMs: 15, onFinal: text => finals.push(text) });
    try {
        await controller.toggleDictation(); const rec = DrainingRecognition.instances.at(-1);
        rec.emit('First thought.', true); rec.emit('second thought', false);
        controller.stop(); await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(finals.at(-1), 'First thought. Second thought');
        assert.equal(controller.getState().finishing, false);
        assert.equal(rec.aborted, true);
    } finally { controller.stop({ cancelled: true }); }
});

test('cumulative or repeated WebSpeech results and long >12-word repeats never print twice in the prompt box', async () => {
    const finals = [];
    const longUtterance = 'can you explain what happens when multiple services run concurrently on one thread today';
    assert.equal(mergeTranscriptSegment(longUtterance, longUtterance), longUtterance);
    assert.equal(cleanPostStopTranscript(`${longUtterance}. ${longUtterance}`), 'Can you explain what happens when multiple services run concurrently on one thread today');
    const controller = createSpeechInputController({ Recognition: DrainingRecognition, postStopCleanupMs: 15, onFinal: text => finals.push(text) });
    try {
        await controller.toggleDictation(); const rec = DrainingRecognition.instances.at(-1);
        // Simulate Android Chrome emitting overlapping/cumulative finalized segments across results[0] and results[1]
        rec.emit('What is the', true);
        rec.emit('what is the weather forecast today please', true);
        controller.stop(); await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(finals.at(-1), 'What is the weather forecast today please');
    } finally { controller.stop({ cancelled: true }); }
});

test('an immediate restart drains the preceding native result and assigns the next clip a distinct identity', async () => {
    const draft = createDictationDraft(); let value = 'Draft:';
    const ids = [];
    const controller = createSpeechInputController({
        Recognition: DrainingRecognition, postStopCleanupMs: 100,
        onSessionStart({ sessionId }) { ids.push(sessionId); draft.begin(sessionId, value); },
        onInterim(text, event) { value = draft.update(event.sessionId, text, value) ?? value; },
        onFinal(text, event) { value = draft.update(event.sessionId, text, value, event.settled) ?? value; }
    });
    try {
        await controller.toggleDictation(); const first = DrainingRecognition.instances.at(-1);
        first.emit('first', false); controller.stop(); await controller.toggleDictation();
        assert.equal(value, 'Draft: First');
        first.emit('first thought.', true); first.onend(); await tick();
        const second = DrainingRecognition.instances.at(-1); assert.notEqual(second, first);
        second.emit('second thought.', true); controller.stop(); second.onend();
        assert.equal(value, 'Draft: First thought. Second thought.');
        assert.equal(new Set(ids).size, 2);
    } finally { controller.stop({ cancelled: true }); }
});

test('recorded clips finish independently and compose in capture order when responses arrive backwards', async () => recorderEnvironment(async env => {
    const first = deferred(), second = deferred(); let calls = 0, value = 'Keep this:';
    env.respond = () => ++calls === 1 ? first.promise : second.promise;
    const draft = createDictationDraft();
    const controller = createSpeechInputController({ Recognition: null,
        onSessionStart({ sessionId }) { draft.begin(sessionId, value); },
        onFinal(text, event) { value = draft.update(event.sessionId, text, value, event.settled) ?? value; }
    });
    try {
        await controller.toggleDictation(); controller.stop(); await tick();
        const firstSignal = env.requests[0][1].signal;
        await controller.toggleDictation(); controller.stop(); await tick();
        assert.equal(firstSignal.aborted, false); assert.equal(env.requests.length, 2);
        assert.equal(env.tracks.every(item => item.track.readyState === 'ended'), true);
        second.resolve(Response.json({ success: true, text: 'Second thought.' })); await tick();
        assert.equal(value, 'Keep this: Second thought.');
        first.resolve(Response.json({ success: true, text: 'First thought.' })); await tick();
        assert.equal(value, 'Keep this: First thought. Second thought.');
        assert.equal(controller.getState().pendingCount, 0);
    } finally { controller.stop({ cancelled: true }); }
}));

test('an older fallback failure cannot stop a newer native recording', async () => recorderEnvironment(async env => {
    const pending = deferred(), errors = [];
    env.respond = () => pending.promise;
    const controller = createSpeechInputController({ Recognition: DrainingRecognition, onError: message => errors.push(message) });
    try {
        await controller.toggleDictation(); DrainingRecognition.instances.at(-1).onerror({ error: 'network' }); await tick();
        controller.stop(); await tick(); await controller.toggleDictation();
        pending.resolve(Response.json({ success: false, fallbackToBrowser: true }, { status: 503 })); await tick();
        assert.equal(controller.getState().mode, 'dictation'); assert.equal(controller.getState().listening, true);
        assert.equal(errors.length, 1);
    } finally { controller.stop({ cancelled: true }); }
}));

test('cancellation invalidates all pending clips and a late permission grant without publishing stale text', async () => recorderEnvironment(async env => {
    const pending = deferred(), permission = deferred(), finals = [];
    env.respond = () => pending.promise;
    const controller = createSpeechInputController({ Recognition: null, onFinal: text => finals.push(text) });
    try {
        await controller.toggleDictation(); controller.stop(); await tick();
        const signal = env.requests[0][1].signal;
        env.getUserMedia = () => permission.promise;
        const starting = controller.toggleDictation(); controller.stop({ releaseStream: true });
        const lateStream = stream(); permission.resolve(lateStream); await starting;
        pending.resolve(Response.json({ success: true, text: 'Stale words.' })); await tick();
        assert.equal(lateStream.track.readyState, 'ended'); assert.equal(signal.aborted, true);
        assert.deepEqual(finals, []); assert.equal(controller.getState().pendingCount, 0);
    } finally { controller.stop({ cancelled: true }); }
}));

test('assistant processing updates do not clear pending transcription or a recording identity', async () => recorderEnvironment(async env => {
    const pending = deferred(); env.respond = () => pending.promise;
    const controller = createSpeechInputController({ Recognition: null });
    try {
        await controller.toggleDictation(); controller.stop(); await tick();
        controller.setProcessing(false);
        assert.equal(controller.getState().transcribing, true);
        pending.resolve(Response.json({ success: true, text: 'Completed words.' })); await tick();
        assert.equal(controller.getState().transcribing, false);
    } finally { controller.stop({ cancelled: true }); }
}));

test('Send finishes capture and waits for transcription, with duplicate clicks coalesced', async () => recorderEnvironment(async env => {
    const pending = deferred(), finals = []; env.respond = () => pending.promise;
    const controller = createSpeechInputController({ Recognition: null, onFinal: text => finals.push(text) });
    try {
        await controller.toggleDictation(); const sending = controller.prepareSubmit(); await tick();
        assert.equal(controller.getState().listening, false);
        assert.equal(controller.getState().submissionPending, true);
        assert.equal(await controller.prepareSubmit(), false);
        pending.resolve(Response.json({ success: true, text: 'Complete this thought.' }));
        assert.equal(await sending, true); assert.deepEqual(finals, ['Complete this thought.']);
        assert.equal(controller.getState().submissionPending, false);
    } finally { controller.stop({ cancelled: true }); }
}));

test('editing or starting another recording cancels the queued Send without cancelling unrelated finished text', async () => recorderEnvironment(async env => {
    const pending = deferred(); env.respond = () => pending.promise;
    const controller = createSpeechInputController({ Recognition: null });
    try {
        await controller.toggleDictation(); const sending = controller.prepareSubmit(); await tick();
        await controller.toggleDictation();
        pending.resolve(Response.json({ success: true, text: 'First recording.' }));
        assert.equal(await sending, false); assert.equal(controller.getState().listening, true);
        const secondSend = controller.prepareSubmit(); controller.stop({ cancelled: true });
        assert.equal(await secondSend, false);
    } finally { controller.stop({ cancelled: true }); }
}));

test('a transcription timeout cancels queued Send even without AbortSignal.any', { timeout: 2000 }, async t => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    t.after(() => Object.defineProperty(AbortSignal, 'any', descriptor));
    await recorderEnvironment(async env => {
        env.respond = async (_url, init) => ({
            json: () => new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
            })
        });
        const errors = [], controller = createSpeechInputController({ Recognition: null, transcriptionTimeoutMs: 20, onError: message => errors.push(message) });
        try {
            await controller.toggleDictation();
            assert.equal(await controller.prepareSubmit(), false);
            assert.match(errors[0], /timed out/);
            assert.equal(controller.getState().pendingCount, 0);
            assert.equal(env.tracks.every(item => item.track.readyState === 'ended'), true);
        } finally { controller.stop({ cancelled: true }); }
    });
});


test('VTT waveform animates smoothly with byte-sample fallback, silent sink, and native track retry', async () => {
    const { createDictationWaveform, createWaveformPath } = await import('../app/dictation-waveform.js');

    // Rolling waveform bars decay gracefully on brief pauses instead of instant wipe
    const wavePath = createWaveformPath();
    const activeSvg = wavePath(0.6);
    assert.ok(activeSvg.includes('V'), 'Expected vertical bars when voice level > 0');
    const pausedSvg = wavePath(0);
    assert.ok(pausedSvg.includes('V'), 'Expected trailing bars to linger smoothly on brief syllable pause');

    const faster = createWaveformPath();
    const slower = createWaveformPath();
    for (let sample = 0; sample < 80; sample++) faster(0.7, 16);
    for (let sample = 0; sample < 40; sample++) slower(0.7, 32);
    faster(0.35, 16);
    assert.equal(faster(0, 16), slower(0, 32), 'Equal elapsed audio must render the same waveform at different frame rates');
    let quiet;
    for (let sample = 0; sample < 40; sample++) quiet = slower(0, 32);
    assert.equal(quiet, 'M0 20H320');

    // createDictationWaveform works with suspended->running AudioContext and getByteTimeDomainData fallback, and stops under prefers-reduced-motion
    const savedGlobals = {
        matchMedia: globalThis.matchMedia,
        AudioContext: globalThis.AudioContext,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame
    };
    const pathAttrs = [];
    const mockPath = { setAttribute: (k, v) => { if (k === 'd') pathAttrs.push(v); } };
    let sinkConnected = false;
    let stateChangeCb = null;
    class MockAudioContext {
        constructor() { this.state = 'suspended'; this.destination = {}; }
        createMediaStreamSource() { return { connect: () => {}, disconnect: () => {} }; }
        createAnalyser() {
            return {
                fftSize: 1024,
                connect: () => {},
                disconnect: () => {},
                getByteTimeDomainData: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = (i % 2 === 0) ? 200 : 56; }
            };
        }
        createGain() { return { gain: { value: 1 }, connect: () => { sinkConnected = true; }, disconnect: () => {} }; }
        addEventListener(ev, cb) { if (ev === 'statechange') stateChangeCb = cb; }
        removeEventListener() {}
        async resume() { this.state = 'running'; stateChangeCb?.(); }
        async close() { this.state = 'closed'; }
    }
    let rafTimer = null;
    let motionListener = null;
    const motionState = { matches: false, addEventListener: (ev, cb) => { if (ev === 'change') motionListener = cb; }, removeEventListener: () => { motionListener = null; } };
    globalThis.matchMedia = () => motionState;
    globalThis.AudioContext = MockAudioContext;
    globalThis.requestAnimationFrame = (fn) => { rafTimer = setTimeout(() => fn(performance.now() + 100), 5); return 1; };
    globalThis.cancelAnimationFrame = () => { if (rafTimer) clearTimeout(rafTimer); };

    try {
        const viz = createDictationWaveform(mockPath);
        viz.start(stream());
        await new Promise(resolve => setTimeout(resolve, 35));
        assert.equal(sinkConnected, true, 'Analyser must connect through silent GainNode sink to destination');
        assert.ok(pathAttrs.some(d => d !== 'M0 20H320' && d.includes('V')), 'Expected waveform SVG path bars to update when speaking');
        motionState.matches = true;
        motionListener?.();
        assert.equal(pathAttrs.at(-1), 'M0 20H320');
        motionState.matches = false;
        motionListener?.();
        await new Promise(resolve => setTimeout(resolve, 35));
        assert.ok(pathAttrs.at(-1) !== 'M0 20H320' && pathAttrs.at(-1).includes('V'));
        viz.stop();
        assert.equal(pathAttrs.at(-1), 'M0 20H320');
    } finally {
        for (const [k, v] of Object.entries(savedGlobals)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
    }

    // Native SpeechRecognition retries rec.start() without track if start(track) throws
    await recorderEnvironment(async env => {
        class RejectTrackRecognition {
            static instances = [];
            constructor() { this.starts = []; RejectTrackRecognition.instances.push(this); }
            start(track) {
                this.starts.push(track);
                if (track) throw new TypeError('Track argument unsupported');
                this.onstart?.();
            }
            stop() { this.onend?.(); }
            abort() { this.onend?.(); }
        }
        const controller = createSpeechInputController({ Recognition: RejectTrackRecognition, shareRecognitionTrack: true });
        try {
            await controller.start();
            const rec = RejectTrackRecognition.instances.at(-1);
            assert.equal(rec.starts.length, 2);
            assert.equal(rec.starts[1], undefined);
            assert.equal(controller.getState().listening, true);
            assert.equal(env.recordings.length, 0);
        } finally {
            controller.stop({ cancelled: true });
        }
    });
});


test('Whisper dictation maps non-JSON 413 responses safely and VTT stops active Converse TTS immediately', async () => recorderEnvironment(async () => {
    const prevFetch = globalThis.fetch;
    const errors = [];
    globalThis.fetch = async () => new Response('Request Entity Too Large', { status: 413, headers: { 'content-type': 'text/plain' } });
    const rec = createWhisperRecorder({
        onError: err => errors.push(err)
    });
    try {
        await rec.start('en-US');
        await rec.stop();
        await tick();
        assert.ok(errors.some(e => e.code === 'audio_too_large'), 'Expected non-JSON 413 proxy body to map to audio_too_large');
    } finally {
        rec.cancel();
        globalThis.fetch = prevFetch;
    }

    let stoppedSpeechReason = null;
    const prevStopConverseSpeech = globalThis.stopConverseSpeech;
    const prevAudioContext = globalThis.AudioContext;
    globalThis.AudioContext = class TestAudioContext {
        constructor() { this.state = 'running'; this.sampleRate = 48000; this.destination = {}; }
        resume() { this.state = 'running'; return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 1024, smoothingTimeConstant: 0.25, connect() {}, disconnect() {}, getFloatTimeDomainData() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    };
    globalThis.stopConverseSpeech = reason => { stoppedSpeechReason = reason; };
    const controller = createSpeechInputController({ Recognition: null });
    try {
        await controller.start({ converse: true });
        assert.equal(controller.getState().converseEnabled, true);
        await controller.toggleDictation();
        assert.equal(stoppedSpeechReason, 'dictation_started');
        assert.equal(controller.getState().converseEnabled, false);
        assert.equal(controller.getState().mode, 'dictation');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
        if (prevAudioContext === undefined) delete globalThis.AudioContext;
        else globalThis.AudioContext = prevAudioContext;
        if (prevStopConverseSpeech === undefined) delete globalThis.stopConverseSpeech;
        else globalThis.stopConverseSpeech = prevStopConverseSpeech;
    }
}));

test('stop keeps shared microphone live until recognition flushes and ignores aborted error without fallback', async () => recorderEnvironment(async env => {
    let activeRec = null;
    class DeferredEndRecognition {
        constructor() { activeRec = this; }
        start(track) { this.track = track; this.onstart?.(); }
        stop() { /* intentionally delay onend to emulate native flush */ }
        abort() { this.onend?.(); }
    }
    const controller = createSpeechInputController({ Recognition: DeferredEndRecognition, shareRecognitionTrack: true, postStopCleanupMs: 120 });
    try {
        await controller.toggleDictation();
        const sharedTrack = env.tracks[0].track;
        assert.equal(sharedTrack.readyState, 'live');
        // aborted error must NOT hijack into MediaRecorder fallback
        activeRec.onerror({ error: 'aborted' });
        await tick();
        assert.equal(env.recordings.length, 0);
        // stop() must keep shared track live while native recognition flushes final hypotheses
        controller.stop();
        assert.equal(sharedTrack.readyState, 'live');
        // settle releases the track once recognition ends
        activeRec.onend();
        assert.equal(sharedTrack.readyState, 'ended');
    } finally { controller.stop({ cancelled: true }); }
}));


test('dictation waveform animates pulse() when AudioContext stays suspended and auto-gains quiet mic RMS', async () => {
    const { createDictationWaveform } = await import('../app/dictation-waveform.js');
    // Adaptive auto-gain lifts quiet laptop speech (RMS ~0.035) to a clearly visible level (>0.35)
    const meter = createWaveformEnvelope();
    const quietAmp = 0.035 * Math.SQRT2;
    const quietSamples = Float32Array.from({ length: 1024 }, (_, i) => quietAmp * Math.sin(i * 0.16));
    let lastLevel = 0;
    for (let i = 0; i < 4; i++) lastLevel = meter(quietSamples, 33).level;
    assert.ok(lastLevel > 0.35, `Expected quiet mic auto-gain > 0.35, got ${lastLevel}`);

    // pulse() must still animate when AudioContext remains suspended after async mic start (e.g. iOS Safari)
    const prevCtx = globalThis.AudioContext;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCaf = globalThis.cancelAnimationFrame;
    const prevMatchMedia = globalThis.matchMedia;
    const paths = [];
    const queue = [];
    let rafId = 0;
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.requestAnimationFrame = cb => { queue.push(cb); return ++rafId; };
    globalThis.cancelAnimationFrame = () => {};
    globalThis.AudioContext = class SuspendedAudioContext {
        constructor() { this.state = 'suspended'; this.destination = {}; }
        addEventListener() {} removeEventListener() {}
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 2048, connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
        resume() { return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
    };
    try {
        const mockPath = { setAttribute(name, value) { if (name === 'd') paths.push(value); } };
        const viz = createDictationWaveform(mockPath);
        viz.start(stream());
        await tick();
        viz.pulse(0.65);
        assert.ok(queue.length > 0, 'pulse() must schedule a frame while AudioContext stays suspended');
        queue.shift()(16);
        queue.shift()(40);
        assert.ok(paths.some(d => d !== 'M0 20H320'), 'pulse() must draw visible bars when suspended');
        viz.stop();
    } finally {
        if (prevCtx === undefined) delete globalThis.AudioContext; else globalThis.AudioContext = prevCtx;
        if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
        if (prevCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCaf;
        if (prevMatchMedia === undefined) delete globalThis.matchMedia; else globalThis.matchMedia = prevMatchMedia;
    }
});

test('draft: typing while a clip transcribes preserves typed and pending words in order', () => {
    // Recorder fallback: no interim text yet, user types after the draft.
    const draft = createDictationDraft();
    draft.begin(1, 'Draft');
    draft.noteExternalEdit('Draft typed note');
    assert.equal(draft.update(1, 'Whisper words.', 'Draft typed note', true),
        'Draft Whisper words. typed note');
    // No prefix and no interim yet: typing a new draft into the empty
    // composer cancels the pending clip instead of merging with it.
    const bare = createDictationDraft();
    bare.begin(1, '');
    assert.deepEqual(bare.noteExternalEdit('hello'), [1]);
    assert.equal(bare.update(1, 'Whisper words.', 'hello', true), null);
    // Interim visible, user appends, final revises the interim portion.
    const interim = createDictationDraft();
    interim.begin(1, '');
    assert.equal(interim.update(1, 'Hello there', ''), 'Hello there');
    interim.noteExternalEdit('Hello there friend');
    assert.equal(interim.update(1, 'Hello there.', 'Hello there friend', true),
        'Hello there. friend');
    // Backspacing typed text shrinks only the external slot.
    const shrink = createDictationDraft();
    shrink.begin(1, 'Draft');
    shrink.noteExternalEdit('Draft typed');
    shrink.noteExternalEdit('Draft typ');
    assert.equal(shrink.update(1, 'Words.', 'Draft typ', true), 'Draft Words. typ');
    // Wholesale replace means the user took over the draft: the
    // pending clip is cancelled and its late final never appends.
    const replaced = createDictationDraft();
    replaced.begin(1, '');
    replaced.update(1, 'Hello there', '');
    assert.deepEqual(replaced.noteExternalEdit('Replacement'), [1]);
    assert.equal(replaced.update(1, 'Hello there.', 'Replacement', true), null);
    // Appends cancel nothing.
    const appended = createDictationDraft();
    appended.begin(2, 'Draft');
    assert.deepEqual(appended.noteExternalEdit('Draft typed'), []);
});

test('cancelDictation(sessionId) kills only that clip; the overlapping clip still lands', async () => recorderEnvironment(async env => {
    const first = deferred(), second = deferred(); let calls = 0, value = 'Keep:';
    env.respond = () => ++calls === 1 ? first.promise : second.promise;
    const draft = createDictationDraft();
    const ids = [];
    const controller = createSpeechInputController({ Recognition: null,
        onSessionStart({ sessionId }) { ids.push(sessionId); draft.begin(sessionId, value); },
        onFinal(text, event) { value = draft.update(event.sessionId, text, value, event.settled) ?? value; },
        onCancel(cancelled) { value = draft.discard(cancelled, value); }
    });
    try {
        await controller.toggleDictation(); controller.stop(); await tick();
        await controller.toggleDictation(); controller.stop(); await tick();
        assert.equal(controller.getState().pendingCount, 2);
        assert.deepEqual(controller.getState().pendingSessionIds, ids);
        controller.cancelDictation(ids[0]);
        assert.equal(controller.getState().pendingCount, 1, 'only the named clip cancelled');
        second.resolve(Response.json({ success: true, text: 'Second thought.' })); await tick();
        assert.equal(value, 'Keep: Second thought.');
        first.resolve(Response.json({ success: true, text: 'First thought.' })); await tick();
        assert.equal(value, 'Keep: Second thought.', 'cancelled clip never lands late');
    } finally { controller.stop({ cancelled: true }); }
}));
