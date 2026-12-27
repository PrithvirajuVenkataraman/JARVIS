import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createConverseTtsPlayer, compressPunctuationSilence, MAX_PUNCTUATION_GAP_MS } from '../app/converse-tts-player.js';
import { createConverseController } from '../app/converse-controller.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';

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

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('adaptive planner: one sentence per segment so full-stop gap is exactly one second', () => {
    const ctx = loadFunctions({}, [
        'splitReadableSentences', 'converseOneShotMaxChars',
        'planConverseSpeechSegments', 'splitConverseSpeechSegments'
    ]);
    // The reported bug: never split "Hey," from the rest of the sentence.
    assert.deepEqual([...ctx.planConverseSpeechSegments('Hey, how are you?')], ['Hey, how are you?']);
    assert.deepEqual([...ctx.planConverseSpeechSegments('Sure, I can help with that.')],
        ['Sure, I can help with that.']);
    // Short multi-sentence reply: one segment per sentence, never merged
    // across a full stop (player schedules exactly 1s between them).
    const short = 'Hey! How are you? I am doing well, thanks for asking. What shall we do today?';
    assert.ok(short.length <= ctx.converseOneShotMaxChars());
    assert.deepEqual([...ctx.planConverseSpeechSegments(short)],
        ['Hey!', 'How are you?', 'I am doing well, thanks for asking.', 'What shall we do today?']);

    // Long reply: no tiny opener, segments within soft caps, words preserved.
    const sentence = 'This is a reasonably detailed spoken sentence about the topic at hand.';
    const long = `Hey, listen. ${Array.from({ length: 8 }, () => sentence).join(' ')} Thanks!`;
    const segments = ctx.planConverseSpeechSegments(long);
    assert.equal(segments.length, 10, JSON.stringify(segments));
    assert.equal(segments[0], 'Hey, listen.');
    for (const segment of segments) {
        assert.ok((segment.match(/[.!?]/g) || []).length <= 1,
            `no segment crosses a full stop: ${segment}`);
    }
    assert.equal(segments.join(' ').replace(/\s+/g, ' '), long.replace(/\s+/g, ' '));
});

test('semicolons and colons never end a spoken segment: the whole sentence is spoken', () => {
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
    // Exact reported answer: speech stopped after "bisi bele bath;" and
    // the turn was falsely labelled Interrupted.
    const answer = "I'm not familiar with the exact menu at Megna's Foods in Bangalore, so I can't point to a specific signature dish there. If you let me know what style of cuisine they focus on (for example, South Indian – idli, dosa, bisi bele bath; North Indian – paneer butter masala; street-food – chaat, vada pav; etc.), I can suggest a popular dish that usually stands out at similar restaurants.";
    const secondSentence = answer.slice(answer.indexOf('If you let me know'));
    const planned = [...context.planConverseSpeechSegments(answer)];
    assert.ok(planned.some(segment => segment.includes(secondSentence)),
        `second sentence kept whole in one segment: ${JSON.stringify(planned)}`);
    assert.ok(planned.every(segment => !/[;:]$/.test(segment.trim())),
        `no segment ends at a semicolon/colon: ${JSON.stringify(planned)}`);

    // Same guarantee through the streaming feeder, fed in small deltas.
    for (let i = 0; i < answer.length; i += 17) {
        context.feedStreamingConverseDelta(answer.slice(i, i + 17), 't1');
    }
    context.finishStreamingConverseSpeech(answer, 't1');
    assert.ok(spoken.some(segment => segment.includes('North Indian')
        && segment.includes('street-food') && segment.includes('similar restaurants')),
        `streamed speech reaches the end of the sentence: ${JSON.stringify(spoken)}`);
    assert.ok(spoken.every(segment => !/[;:]$/.test(segment.trim())));

    // Colon variant: a colon is a pause inside the sentence, not a stop.
    const colon = 'Here is the plan for the whole evening ahead: first we eat at the small place near the station; then we walk to the lake for the sunset; finally we take the last train home together.';
    const colonPlanned = [...context.planConverseSpeechSegments(colon)];
    assert.ok(colonPlanned.some(segment => segment.includes(colon)),
        `colon sentence kept whole: ${JSON.stringify(colonPlanned)}`);
});

test('streaming feeder holds short replies for one-shot and never enqueues a tiny first segment', () => {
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
    // Deltas arrive word by word; nothing is enqueued while one-shot is possible.
    for (const delta of ['Hey, ', 'how ', 'are ', 'you?']) {
        context.feedStreamingConverseDelta(delta, 't1');
        assert.equal(spoken.length, 0, 'held for one-shot synthesis');
    }
    context.finishStreamingConverseSpeech('Hey, how are you?', 't1');
    assert.deepEqual(spoken, ['Hey, how are you?'], 'exactly one TTS segment');

    // Long streaming reply flushes planned segments with no tiny opener.
    spoken.length = 0;
    context.streamingConverseSpeech = {
        active: true, turnId: 't2', rawBuffer: '', tagBuffer: '', queue: [],
        enqueuedSegments: [], spokenSegments: [], pendingSegment: '', planFlushed: false
    };
    const sentence = 'This is a reasonably detailed spoken sentence about the topic at hand. ';
    context.feedStreamingConverseDelta(`Hey, listen. ${sentence.repeat(5)}`, 't2');
    assert.ok(spoken.length >= 1, 'long reply starts speaking before finish');
    assert.equal(spoken[0], 'Hey, listen.', 'first sentence its own segment');
    assert.ok(!spoken.includes('Hey,'), 'comma opener never its own segment');
});

test('queue processor hands all segments to the player at once and recovers remainder on neural error', () => {
    const handed = [];
    const notes = [];
    const utterances = [];
    const timers = [];
    const context = loadFunctions({
        console, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {}, setInterval: () => 2, clearInterval() {},
        converseRemoteVoiceBroken: false,
        streamingConverseSpeech: {
            active: true, turnId: 't1', queue: ['First segment here.', 'Second segment here.'],
            spokenSegments: [], enqueuedSegments: [], neuralInFlight: 0
        },
        activeConverseUtterances: new Set(), activeConverseSpeechUtterance: null,
        JarvisConverseTts: {
            isAvailable: () => true,
            enqueue(text, opts) { handed.push({ text, opts }); return true; },
            takeQueuedTexts: () => ['Second segment here.'],
            getQueuedTexts: () => [],
            getCurrentText: () => handed[0]?.text || ''
        },
        window: {
            SpeechSynthesisUtterance: function () {},
            speechSynthesis: {
                speak: utterance => {
                    utterances.push(utterance.text);
                    utterance.onstart?.();
                    utterance.onend?.();
                }
            },
            JarvisSpeechInput: {
                pauseForSpeech() {},
                resumeListening() {},
                getState: () => ({ language: 'en-US', converseEnabled: true }),
                noteSpeechPlaybackStarted: () => notes.push('started'),
                noteSpeechPlaybackEnded: () => notes.push('ended')
            },
            JarvisInteractionState: { transition() {}, touch() {} }
        },
        setConverseUiState() {}, toggleSendButton() {},
        createConverseUtterance: text => ({ text }),
        logLatencyTrace() {}, showConverseSpeechUnlockPrompt() {}
    }, ['processStreamingSpeechQueue']);

    context.processStreamingSpeechQueue();
    // Both segments handed over immediately (prefetch at enqueue), before
    // either has started or ended.
    assert.deepEqual(handed.map(item => item.text), ['First segment here.', 'Second segment here.']);

    handed[0].opts.onStart();
    assert.deepEqual(notes, ['started'], 'echo suppression anchored to audio start');

    // Neural failure on segment 1: segment 2 is recovered from the player
    // and both are spoken via browser fallback in order, none dropped.
    handed[0].opts.onError(new Error('tts down'));
    assert.deepEqual(utterances, ['First segment here.']);
    const gapTimer = timers.find(timer => timer.ms === 1000);
    assert.ok(gapTimer, 'exactly one second scheduled after full stop');
    gapTimer.fn();
    assert.deepEqual(utterances, ['First segment here.', 'Second segment here.']);
});

test('browser start timeout preserves remaining segments for the unlock gesture', () => {
    const timers = [];
    const utterances = [];
    const context = loadFunctions({
        console,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout() {}, setInterval: () => 2, clearInterval() {},
        converseRemoteVoiceBroken: false,
        streamingConverseSpeech: {
            active: true, turnId: 't1', completed: true,
            queue: ['First segment here.', 'Second segment here.'],
            spokenSegments: [], enqueuedSegments: [], neuralInFlight: 0
        },
        activeConverseUtterances: new Set(), activeConverseSpeechUtterance: null,
        window: {
            SpeechSynthesisUtterance: function () {},
            speechSynthesis: { speak: utterance => utterances.push(utterance) },
            JarvisSpeechInput: {
                pauseForSpeech() {}, resumeListening() {},
                getState: () => ({ language: 'en-US', converseEnabled: true })
            },
            JarvisInteractionState: { transition() {}, touch() {} }
        },
        setConverseUiState() {}, toggleSendButton() {},
        createConverseUtterance: text => ({ text, voice: null }),
        logLatencyTrace() {}, showConverseSpeechUnlockPrompt() {}
    }, ['processStreamingSpeechQueue']);

    context.processStreamingSpeechQueue();
    assert.equal(utterances.length, 1);
    // Fire the start watchdog (1400ms) without onstart: iOS start failure.
    const startTimer = timers.find(timer => timer.ms === 1400);
    assert.ok(startTimer, 'start watchdog armed');
    startTimer.fn();
    assert.equal(context.streamingConverseSpeech.awaitingSpeechUnlock, true);
    assert.deepEqual([...context.streamingConverseSpeech.queue],
        ['First segment here.', 'Second segment here.'], 'no segment dropped');

    // Unlock gesture resumes the held queue from the failed segment.
    assert.equal(typeof context.__jarvisResumeHeldConverseSpeech, 'function');
    context.__jarvisResumeHeldConverseSpeech();
    assert.equal(utterances.length, 2, 'held segment retried after unlock');
    assert.equal(utterances[1].text, 'First segment here.');
});

function mockPlayer({ fetchDelayMs = 100, endedGraceMs = 2000 } = {}) {
    const events = [];
    const sources = [];
    class MockAudioContext {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
        resume() { return Promise.resolve(); }
        createGain() {
            return {
                gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
                connect() {}, disconnect() {}
            };
        }
        createAnalyser() {
            return {
                fftSize: 512, connect() {}, disconnect() {},
                getFloatTimeDomainData(buf) { buf.fill(0.1); }
            };
        }
        async decodeAudioData() { return { duration: 0.35 }; }
        createBufferSource() {
            const src = {
                buffer: null, onended: null, connect() {}, disconnect() {},
                start() { sources.push(src); events.push({ type: 'audio-start', at: Date.now() }); },
                stop() { this.onended?.(); }
            };
            return src;
        }
    }
    const fetches = [];
    const player = createConverseTtsPlayer({
        AudioContext: MockAudioContext,
        respectPreference: false,
        endedTimeoutGraceMs: endedGraceMs,
        fetch: async (_url, init) => {
            const { text } = JSON.parse(init.body);
            fetches.push({ text, at: Date.now() });
            await wait(fetchDelayMs);
            return new Response(new ArrayBuffer(100), {
                status: 200, headers: { 'content-type': 'audio/wav', 'x-jarvis-tts-provider': 'groq' }
            });
        }
    });
    return { player, events, sources, fetches };
}

test('player prefetches next segment and waits exactly one second after full stop', async () => {
    const { player, events, sources, fetches } = mockPlayer({ fetchDelayMs: 100 });
    // Record scheduled delays: exactness is the 1000ms timer the player
    // schedules, not wall-clock delivery, which CI load can delay.
    const scheduledDelays = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
        scheduledDelays.push(ms);
        return realSetTimeout(fn, ms, ...args);
    };
    const starts = [];
    const ends = [];
    player.enqueue('First segment here.', {
        onStart: () => starts.push(Date.now()),
        onEnd: () => ends.push(Date.now())
    });
    player.enqueue('Second segment here.', {
        onStart: () => starts.push(Date.now()),
        onEnd: () => ends.push(Date.now())
    });
    // Both syntheses start immediately, not after segment 1 ends.
    await wait(20);
    assert.equal(fetches.length, 2, 'second segment prefetched at enqueue');
    // Segment 1 audio starts after its fetch; end it shortly after.
    while (!sources.length) await wait(5);
    await wait(50);
    const firstEndedAt = Date.now();
    sources[0].onended();
    while (starts.length < 2) await wait(5);
    const gapMs = starts[1] - firstEndedAt;
    globalThis.setTimeout = realSetTimeout;
    assert.ok(scheduledDelays.includes(1000),
        `exactly one second scheduled after full stop: ${JSON.stringify(scheduledDelays)}`);
    assert.ok(gapMs >= 1000, `full-stop gap ${gapMs}ms is at least one second`);
    sources[1].onended();
    await wait(20);
    assert.equal(ends.length, 2);
    assert.equal(events.filter(event => event.type === 'audio-start').length, 2);
    player.stop('test_done');
});

test('punctuation silence capped at one second: comma, exclamation and edges trimmed, speech kept', () => {
    const sampleRate = 16000;
    const tone = ms => new Float32Array(Math.round(sampleRate * ms / 1000)).fill(0.2);
    const silence = ms => new Float32Array(Math.round(sampleRate * ms / 1000));
    const join = parts => {
        const out = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
        let offset = 0;
        for (const part of parts) { out.set(part, offset); offset += part.length; }
        return out;
    };
    const maxSilenceMs = channel => {
        let run = 0;
        let max = 0;
        for (const value of channel) {
            run = Math.abs(value) < 0.006 ? run + 1 : 0;
            max = Math.max(max, run);
        }
        return max / sampleRate * 1000;
    };
    // Leading 1.2s, comma pause 2.5s, exclamation pause 1.8s, trailing 1.5s.
    const input = join([silence(1200), tone(500), silence(2500), tone(500), silence(1800), tone(500), silence(1500)]);
    const [out] = compressPunctuationSilence([input], sampleRate);
    assert.ok(maxSilenceMs(out) <= MAX_PUNCTUATION_GAP_MS,
        `max punctuation gap ${maxSilenceMs(out)}ms <= ${MAX_PUNCTUATION_GAP_MS}ms`);
    const speechMs = [...out].filter(value => Math.abs(value) >= 0.006).length / sampleRate * 1000;
    assert.ok(speechMs >= 1450 && speechMs <= 1550, `speech preserved: ${speechMs}ms`);
    // Natural short pauses are untouched (same array back).
    const natural = join([tone(400), silence(350), tone(400)]);
    assert.equal(compressPunctuationSilence([natural], sampleRate)[0], natural);
    // Too-quiet audio is never risked.
    const quiet = join([new Float32Array(8000).fill(0.01), silence(3000), new Float32Array(8000).fill(0.01)]);
    assert.equal(compressPunctuationSilence([quiet], sampleRate)[0], quiet);
    // Stereo: both channels cut at the same places.
    const stereo = compressPunctuationSilence([input, input.slice()], sampleRate);
    assert.equal(stereo[0].length, stereo[1].length);
});

test('player ended-timeout advances the queue when iOS never fires onended', async () => {
    const { player, sources } = mockPlayer({ fetchDelayMs: 5, endedGraceMs: 30 });
    const ended = [];
    player.enqueue('First segment here.', { onEnd: () => ended.push('first') });
    player.enqueue('Second segment here.', { onEnd: () => ended.push('second') });
    // Never fire onended for segment 1; duration 0.35s + 30ms grace must
    // advance to segment 2 instead of stalling the reply.
    const deadline = Date.now() + 3000;
    while (sources.length < 2 && Date.now() < deadline) await wait(10);
    assert.equal(sources.length, 2, 'queue advanced past wedged segment');
    assert.deepEqual(ended, ['first']);
    sources[1].onended();
    await wait(20);
    assert.deepEqual(ended, ['first', 'second']);
    player.stop('test_done');
});

function workletHarness() {
    let Ctor;
    class Base {
        constructor() { this.sent = []; this.port = { postMessage: msg => this.sent.push(msg) }; }
    }
    vm.runInNewContext(fs.readFileSync('app/converse-vad-worklet.js', 'utf8'), {
        AudioWorkletProcessor: Base, sampleRate: 16000,
        registerProcessor: (_name, type) => { Ctor = type; },
        Float32Array, Int16Array
    });
    return new Ctor({
        processorOptions: { sourceSampleRate: 16000, gateOpen: true, interruptible: true, endOfSpeechSilenceMs: 500 }
    });
}
function feedFrames(processor, ms, amplitude = 0) {
    for (let frame = 0; frame < ms / 20; frame++) {
        const samples = Float32Array.from(
            { length: 320 },
            (_, i) => amplitude * Math.sin(2 * Math.PI * 180 * (i + frame * 320) / 16000)
        );
        processor.process([[samples]]);
    }
}

test('worklet requires longer sustained voice while TTS reference is loud, ducking cannot lower it', () => {
    const processor = workletHarness();
    processor.port.onmessage({ data: { type: 'gate', open: true, interruptible: true } });
    processor.port.onmessage({ data: { type: 'tts-reference', active: true, rms: 0.05 } });
    // 300ms of loud mic audio (speaker echo) must not promote yet.
    feedFrames(processor, 300, 0.12);
    assert.equal(processor.sent.filter(msg => msg.type === 'speech-start').length, 0,
        'echo-length burst does not self-interrupt');
    // Ducked reference report must not drop the stored reference level.
    processor.port.onmessage({ data: { type: 'tts-reference', active: true, rms: 0.006, ducked: true } });
    assert.ok(processor.ttsRefRms >= 0.05, 'ducking does not lower echo reference');
    // Sustained genuine voice past ~450ms still barges in.
    feedFrames(processor, 260, 0.12);
    assert.equal(processor.sent.filter(msg => msg.type === 'speech-start').length, 1,
        'sustained user voice still interrupts');
});

test('controller anchors echo suppression to playback start/end, not enqueue', async () => {
    const machine = createInteractionStateMachine();
    const gateCalls = [];
    let gateOpen = false;
    const mockAudioSession = {
        activateFromGesture: async () => ({ ok: true, mode: 'worklet' }),
        setGate: (open, opts = {}) => { gateOpen = Boolean(open); gateCalls.push({ open, ...opts }); },
        isGateOpen: () => gateOpen,
        isActive: () => true,
        getHealthSnapshot: () => ({ pipelineMode: 'worklet' }),
        updateVadConfig: () => {},
        teardown: () => { gateOpen = false; }
    };
    const controller = createConverseController({
        stateMachine: machine,
        audioSession: mockAudioSession,
        AudioContext: function () {},
        acquireMicrophone: async () => ({ getAudioTracks: () => [{ readyState: 'live' }] }),
        fetch: async () => Response.json({ success: true, text: 'hello' })
    });
    try {
        await controller.start({ converse: true });
        controller.pauseForSpeech();
        assert.equal(gateCalls.at(-1)?.interruptible, true);
        assert.equal(gateCalls.at(-1)?.echoSuppressionMs, 0,
            'suppression not burned during synthesis wait');
        controller.noteSpeechPlaybackStarted();
        assert.equal(gateCalls.at(-1)?.echoSuppressionMs, 0,
            'no blind window at sentence start: short interruptions must be heard');
        controller.noteSpeechPlaybackEnded();
        assert.equal(gateCalls.at(-1)?.echoSuppressionMs, 120,
            'suppression covers only the short echo tail after segment end');
    } finally {
        controller.stop({ disableConverse: true, cancelled: true });
        machine.endSession();
    }
});

test('long markdown-list answer is read completely, no 6-sentence/1800-char truncation', () => {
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
    const items = Array.from({ length: 16 }, (_, i) =>
        `${i + 1}. **Section ${i + 1}**\n- This section explains point ${i + 1} in enough detail for the listener to follow the argument clearly and completely.`);
    const answer = `Here is the full analysis.\n\n${items.join('\n\n')}\n\nThat is the final conclusion of the whole answer.`;
    assert.ok(answer.length > 1800, `fixture exceeds old cap: ${answer.length}`);
    const sanitized = context.sanitizeTextForConverseSpeech(answer);
    assert.ok(sanitized.includes('Section 16'), 'last section kept');
    assert.ok(sanitized.endsWith('That is the final conclusion of the whole answer.'), 'ending kept');
    for (let i = 0; i < answer.length; i += 23) {
        context.feedStreamingConverseDelta(answer.slice(i, i + 23), 't1');
    }
    context.finishStreamingConverseSpeech(answer, 't1');
    const joined = spoken.join(' ');
    assert.ok(joined.includes('Section 16'), `streamed queue reaches last section: ${joined.slice(-200)}`);
    assert.ok(joined.includes('final conclusion of the whole answer'), 'streamed queue reaches final sentence');
});

test('arc reactor rotates inside circular button in every converse state', () => {
    const css = fs.readFileSync('app/core-ux.css', 'utf8');
    assert.match(css, /#send-message-btn\[data-reactor-state\] \.arc-reactor-ring-segments \{ animation:arc-reactor-spin 1\.6s linear infinite; \}/);
    assert.match(css, /\.arc-reactor-ring-segments \{[^}]*transform-box:fill-box; transform-origin:center;/);
    const styles = fs.readFileSync('styles.css', 'utf8');
    assert.ok(styles.includes('svg:not(.arc-reactor-icon) { animation:converse-btn-blink'),
        'blink must not fade/scale the reactor icon itself');
});
