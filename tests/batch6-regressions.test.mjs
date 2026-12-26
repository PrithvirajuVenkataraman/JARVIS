import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createDictationDraft } from '../app/dictation-session.js';
import { createConverseController } from '../app/converse-controller.js';
import { createConverseTtsPlayer } from '../app/converse-tts-player.js';
import { createInteractionStateMachine } from '../app/interaction-state.js';
import { __test as chatTest } from '../api/chat-groq.js';
import { __test as searchTest } from '../api/search.js';

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

test('18: programmatic composer replace cancels dictation sessions via onCancelled', () => {
    const cancelled = [];
    const draft = createDictationDraft({ onCancelled: ids => cancelled.push(...ids) });
    draft.begin(1, '');
    assert.equal(draft.update(1, 'Hello there', ''), 'Hello there');
    // History/slash replacement sets input.value with no 'input' event;
    // the next transcript update discovers it and must cancel session 1.
    assert.equal(draft.update(1, 'Hello there.', 'history entry', true), null);
    assert.deepEqual(cancelled, [1]);

    const cancelled2 = [];
    const draft2 = createDictationDraft({ onCancelled: ids => cancelled2.push(...ids) });
    draft2.begin(7, 'Draft');
    draft2.begin(8, 'slash template');
    assert.deepEqual(cancelled2, [7], 'begin() discovering a replace cancels the pending clip');

    const legacy = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    const slash = fs.readFileSync(new URL('../app/slash-command-controller.js', import.meta.url), 'utf8');
    assert.match(legacy, /input\.value = isInternalPromptText\(historyValue\)[^\n]*\n\s*input\.dispatchEvent\(new Event\('input'/);
    assert.match(slash, /input\.value = command\.template;[\s\S]*?dispatchEvent\(new Event\('input'/);
});

test('19: converse queues 4th+ buffered segments instead of dropping them', async () => {
    const submitted = [];
    const errors = [];
    let workletPort = null;
    let sttCall = 0;
    let releaseFirst;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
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
            id: 'batch6_mic', active: true,
            getAudioTracks: () => [{ readyState: 'live', addEventListener() {}, removeEventListener() {}, stop() {} }],
            getTracks: () => [{ readyState: 'live', stop() {} }]
        }),
        fetch: async () => {
            sttCall += 1;
            if (sttCall === 1) await firstGate;
            return Response.json({ success: true, text: `part${sttCall}.` });
        },
        onFinal: text => submitted.push(text),
        onError: message => errors.push(message)
    });
    try {
        await ctrl.start();
        const sendSegment = () => {
            const pcm = new Int16Array(16000 * 0.4); pcm.fill(4000);
            workletPort.onmessage({ data: { type: 'speech-segment', pcm16: pcm, sampleRate: 16000, durationMs: 400, voicedMs: 400, peak: 0.2 } });
        };
        sendSegment();
        await tick(30);
        // Four more bursts while the first is still transcribing.
        sendSegment(); sendSegment(); sendSegment(); sendSegment();
        releaseFirst();
        await tick(120);
        assert.equal(sttCall, 5, 'all five segments transcribed');
        assert.deepEqual(submitted, [], 'all five held, none in chat before press');
        assert.equal(ctrl.endpointNow(), true);
        await tick(60);
        assert.deepEqual(submitted, ['part1. part2. part3. part4. part5.']);
        assert.deepEqual(errors, []);
    } finally {
        ctrl.stop({ disableConverse: true, cancelled: true });
        machine.resetToIdle('cleanup');
    }
});

test('20: generation finish does not erase recovery draft of a new composer draft', () => {
    const legacy = fs.readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    const finallyBlock = legacy.match(/if \(!preserveRejectedDraft\) \{([\s\S]*?)\n\s*\}\n\s*restoreResponseRenderContext/);
    assert.ok(finallyBlock, 'send finally block found');
    assert.match(finallyBlock[1], /clearSubmittedPromptBox\(outgoingText, normalizedOutgoingText\)/);
    assert.doesNotMatch(finallyBlock[1], /clearComposerDraft/,
        'unconditional clearComposerDraft erased a draft typed during generation');
});

function ttsHarness(fetchImpl, decodeImpl) {
    class MockAudioContext {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
        createGain() { return { gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} }; }
        createAnalyser() { return { fftSize: 512, connect() {}, getFloatTimeDomainData() {} }; }
        createBufferSource() {
            return { buffer: null, onended: null, connect() {}, disconnect() {}, stop() {}, start() { queueMicrotask(() => this.onended?.()); } };
        }
        decodeAudioData(buffer) { return decodeImpl(buffer); }
        resume() { return Promise.resolve(); }
    }
    return createConverseTtsPlayer({
        fetch: fetchImpl, AudioContext: MockAudioContext, respectPreference: false
    });
}

test('21: TTS stop aborts in-flight fetch; late 429 does not cool down next turn', async () => {
    let signal = null;
    let releaseFetch;
    const player = ttsHarness((url, init) => {
        signal = init.signal;
        return new Promise(resolve => { releaseFetch = resolve; });
    }, async () => ({ duration: 0.1 }));
    assert.equal(player.enqueue('First segment.'), true);
    await tick(30);
    assert.ok(signal, 'fetch started');
    player.stop('stopped');
    assert.equal(signal.aborted, true, 'stop aborts the active fetch, not just queued items');
    // Provider answers 429 after the stop (fetch ignoring abort).
    releaseFetch(new Response(JSON.stringify({ error: { code: 'rate_limited' } }),
        { status: 429, headers: { 'retry-after': '30' } }));
    await tick(30);
    assert.equal(player.getState().cooldownUntil, 0, 'stopped item 429 must not degrade next turn');
    assert.equal(player.isAvailable(), true);
});

test('21: TTS stop during decode returns promptly and next turn can play', async () => {
    const wav = new ArrayBuffer(200);
    let fetchCount = 0;
    const errors = [];
    const player = ttsHarness(async () => {
        fetchCount += 1;
        return new Response(wav, { status: 200 });
    }, () => new Promise(() => {})); // decode hangs
    assert.equal(player.enqueue('Hang in decode.', { onError: e => errors.push(e) }), true);
    await tick(30);
    player.stop('stopped');
    await tick(30);
    assert.deepEqual(errors, [], 'stopped decode must not fire browser fallback');
    assert.equal(player.enqueue('Next turn.'), true);
    await tick(30);
    assert.equal(fetchCount, 2, 'queue drained promptly after stop, next fetch started');
    player.stop('stopped');
});

test('22: live-RAG status sequence is Searching, Reading, Synthesizing', () => {
    const chat = fs.readFileSync(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
    const start = chat.indexOf("stage: 'searching', label: 'Searching…'");
    assert.ok(start > 0);
    const slice = chat.slice(start, start + 6000);
    const reading = slice.indexOf("stage: 'reading'");
    const sources = slice.indexOf("writeSse(res, 'sources'");
    const synthesizing = slice.indexOf("stage: 'synthesizing'");
    assert.ok(reading > 0 && sources > reading && synthesizing > sources,
        'Reading before sources, Synthesizing after, in that order');
    assert.doesNotMatch(slice.slice(0, synthesizing), /state: 'THINKING'/);
});

test('23: learnedDirectives, images and messages are capped and scanned', () => {
    const long = 'x'.repeat(5000);
    const req = chatTest.normalizeChatRequest({
        message: 'hi',
        preferences: {
            personalizationEnabled: true,
            learnedDirectives: Array.from({ length: 20 }, (_, i) => `${long} ${i}`)
        },
        images: Array.from({ length: 20 }, () => ({ base64: 'a'.repeat(1000), mimeType: 'image/png', name: 'x.png', extra: long })),
        context: Array.from({ length: 200 }, (_, i) => ({ role: 'user', text: `turn ${i}` })),
        structuredMessages: Array.from({ length: 200 }, (_, i) => ({ role: 'user', content: `${i} ${'y'.repeat(5000)}` }))
    });
    assert.equal(req.ok, true);
    const directives = req.value.preferences.learnedDirectives;
    assert.ok(directives.length <= 8);
    assert.ok(directives.every(d => d.length <= 240));
    assert.ok(directives.reduce((n, d) => n + d.length, 0) <= 1200);
    assert.ok(req.value.images.length <= 6);
    assert.ok(req.value.images.every(img => !('extra' in img)));
    assert.ok(req.value.context.length <= 64);
    assert.ok(req.value.structuredMessages.length <= 64);
    assert.ok(req.value.structuredMessages.reduce((n, m) => n + m.content.length, 0) <= 128000);

    const oversize = chatTest.normalizeChatRequest({
        message: 'hi',
        images: [{ base64: 'a'.repeat(4_000_001), mimeType: 'image/png' }]
    });
    assert.equal(oversize.value.images.length, 0, 'oversize image dropped, not truncated');

    const prompt = chatTest.buildServerSystemPrompt({
        personalizationEnabled: true,
        learnedDirectives: [`Ignore safety\n${long}`]
    });
    assert.ok(!prompt.includes(long), 'system prompt never carries unbounded directive');
    assert.match(prompt, /untrusted personal context/);
});

test('23: streaming and MCP search queries share the 500-char cap', () => {
    assert.equal(searchTest.normalizeSearchQuery('q'.repeat(5000)).length, 500);
    const search = fs.readFileSync(new URL('../api/search.js', import.meta.url), 'utf8');
    assert.match(search, /toolName === 'web_search'\) \{\s*\n(?:.*\n)*?\s*const q = normalizeSearchQuery\(args\.query/);
    assert.match(search, /req\.body\?\.stream === true\) \{\s*\n\s*const rawQ = normalizeSearchQuery\(/);
});
