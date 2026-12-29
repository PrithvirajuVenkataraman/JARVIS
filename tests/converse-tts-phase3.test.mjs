import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import fs from 'node:fs';
import ttsHandler, {
    sanitizeTtsInput,
    parsePcmSampleRate,
    wrapPcm16InWav,
    resolveTtsProviderOrder,
    resolveTtsLanguageCode,
    resetTtsProviderCooldowns
} from '../api/tts.js';
import { resolveRequestPath } from '../api/_lib/api-router.js';
import { createConverseTtsPlayer } from '../app/converse-tts-player.js';

function createMockRes() {
    const res = new EventEmitter();
    res.headers = new Map();
    res.statusCode = 200;
    res.body = null;
    res.writableEnded = false;
    res.setHeader = (k, v) => res.headers.set(String(k).toLowerCase(), v);
    res.getHeader = k => res.headers.get(String(k).toLowerCase());
    res.status = code => { res.statusCode = code; return res; };
    res.json = obj => { res.body = obj; res.writableEnded = true; return res; };
    res.send = buf => { res.body = buf; res.writableEnded = true; return res; };
    res.end = buf => { if (buf !== undefined) res.body = buf; res.writableEnded = true; return res; };
    return res;
}

function workletHarness() {
    const code = fs.readFileSync(new URL('../app/converse-vad-worklet.js', import.meta.url), 'utf8');
    let Processor;
    const context = {
        sampleRate: 16000,
        Float32Array, Int16Array, Math, Number, Object, Array,
        AudioWorkletProcessor: class { constructor() { this.port = { postMessage() {}, onmessage: null }; } },
        registerProcessor(_name, Ctor) { Processor = Ctor; }
    };
    vm.runInNewContext(code, context);
    const proc = new Processor({ processorOptions: { sourceSampleRate: 16000, gateOpen: true } });
    proc.sent = [];
    proc.port.postMessage = msg => proc.sent.push(msg);
    return proc;
}

function feedFrames(proc, ms, amp) {
    const total = Math.round((ms / 1000) * 16000);
    const chunk = 128;
    for (let offset = 0; offset < total; offset += chunk) {
        const samples = new Float32Array(Math.min(chunk, total - offset));
        for (let i = 0; i < samples.length; i++) samples[i] = amp * Math.sin((offset + i) * 0.23);
        proc.process([[samples]]);
    }
}

test('api/tts helpers sanitize markdown/stage tags, select providers by language, and wrap Gemini PCM16 into valid RIFF WAV', () => {
    const cleaned = sanitizeTtsInput('**[cheerful]** Check `code` and [docs](https://example.com)!\n```js\nalert(1);\n```');
    assert.equal(cleaned, 'Check code and docs!');
    assert.equal(parsePcmSampleRate('audio/L16;codec=pcm;rate=24000'), 24000);
    assert.equal(parsePcmSampleRate('audio/pcm;rate=16000'), 16000);
    assert.equal(parsePcmSampleRate('unknown', 22050), 22050);

    const pcm = Buffer.alloc(640, 1);
    const wav = wrapPcm16InWav(pcm, 24000);
    assert.equal(wav.length, 44 + 640);
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wav.readUInt32LE(24), 24000);
    assert.equal(wav.readUInt32LE(40), 640);

    assert.deepEqual(resolveTtsProviderOrder({ language: 'en-US', hasGroq: true, hasGemini: true }), ['groq', 'gemini']);
    assert.deepEqual(resolveTtsProviderOrder({ language: 'ar-SA', hasGroq: true, hasGemini: true }), ['groq', 'gemini']);
    assert.deepEqual(resolveTtsProviderOrder({ language: 'ta-IN', hasGroq: true, hasGemini: true }), ['gemini']);
    assert.deepEqual(resolveTtsProviderOrder({ language: 'ta-IN', hasGroq: true, hasGemini: false }), []);
    assert.equal(resolveRequestPath({ headers: { 'x-matched-path': '/api/[...path]' }, url: '/api/tts' }), '/api/tts');

    // Converse speaks English by default: Gemini TTS language is pinned,
    // never inferred from names/location; a reply the user actually asked
    // for in another script still speaks that language.
    assert.equal(resolveTtsLanguageCode('Hey Prithvi, you are in Bengaluru. How are you?', 'en-US'), 'en-US');
    assert.equal(resolveTtsLanguageCode('Hello there.', ''), 'en-US');
    assert.equal(resolveTtsLanguageCode('வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்?', 'en-US'), 'ta-IN');
    assert.equal(resolveTtsLanguageCode('Hello there.', 'ta-IN'), 'ta-IN');
    assert.equal(resolveTtsLanguageCode('Hello there.', 'not a language!!'), 'en-US');
});

test('api/tts serves Groq WAV audio, falls back to Gemini PCM->WAV on Groq failure, and returns fallbackToBrowser when unconfigured', async t => {
    const saved = { ...process.env };
    t.after(() => {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    });

    // 1) No keys -> graceful 503 fallbackToBrowser
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_API_KEYS;
    delete process.env.GROQ_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.JARVIS_NEURAL_TTS;
    const resMissing = createMockRes();
    await ttsHandler({ method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.210' }, body: { text: 'Hello world.' } }, resMissing);
    assert.equal(resMissing.statusCode, 503);
    assert.equal(resMissing.body?.fallbackToBrowser, true);

    // 2) Groq success -> binary audio/wav with provider header
    process.env.GROQ_API_KEY = 'groq-tts-fixture';
    process.env.GEMINI_API_KEY = 'gemini-tts-fixture';
    const fakeWav = wrapPcm16InWav(Buffer.alloc(320, 2), 24000);
    t.mock.method(globalThis, 'fetch', async url => {
        if (String(url).includes('api.groq.com')) {
            return new Response(fakeWav, { status: 200, headers: { 'content-type': 'audio/wav' } });
        }
        throw new Error(`Unexpected fetch: ${url}`);
    });
    const resGroq = createMockRes();
    await ttsHandler({ method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.211' }, body: { text: 'Hello from Groq.' } }, resGroq);
    assert.equal(resGroq.statusCode, 200);
    assert.equal(resGroq.getHeader('content-type'), 'audio/wav');
    assert.equal(resGroq.getHeader('x-jarvis-tts-provider'), 'groq');
    assert.ok(Buffer.isBuffer(resGroq.body) && resGroq.body.length === fakeWav.length);

    // 3) Groq 429 -> seamless failover to Gemini TTS with PCM16 wrapped into WAV
    const fakePcmBase64 = Buffer.alloc(480, 3).toString('base64');
    let geminiRequestBody = null;
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('api.groq.com')) return new Response('rate limit', { status: 429, headers: { 'retry-after': '7' } });
        geminiRequestBody = JSON.parse(init.body);
        return Response.json({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: fakePcmBase64 } }] } }]
        });
    };
    const resGemini = createMockRes();
    await ttsHandler({ method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.212' }, body: { text: 'Fallback to Gemini.' } }, resGemini);
    assert.equal(resGemini.statusCode, 200);
    assert.equal(resGemini.getHeader('x-jarvis-tts-provider'), 'gemini');
    assert.equal(resGemini.body.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(resGemini.body.length, 44 + 480);
    assert.equal(
        geminiRequestBody.generationConfig.speechConfig.languageCode,
        'en-US',
        'Gemini TTS must pin languageCode so English replies are not read in another language'
    );

    // 4) Groq 400 cools down when Gemini fallback is configured; Gemini 400 retries once with verbatim transcript framing
    resetTtsProviderCooldowns();
    let groqCalls = 0;
    const geminiPrompts = [];
    globalThis.fetch = async (url, init) => {
        if (String(url).includes('api.groq.com')) {
            groqCalls++;
            return new Response('bad request', { status: 400 });
        }
        const body = JSON.parse(init.body);
        const promptText = body.contents[0].parts[0].text;
        geminiPrompts.push(promptText);
        if (geminiPrompts.length === 1) {
            return Response.json({ error: { message: 'Model tried to generate text, but it should only be used for TTS.' } }, { status: 400 });
        }
        return Response.json({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: fakePcmBase64 } }] } }]
        });
    };
    const resRetry = createMockRes();
    await ttsHandler({ method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.213' }, body: { text: 'Hello, this is a quick voice check.' } }, resRetry);
    assert.equal(resRetry.statusCode, 200);
    assert.equal(resRetry.getHeader('x-jarvis-tts-provider'), 'gemini');
    assert.equal(groqCalls, 1);
    assert.equal(geminiPrompts.length, 2);
    assert.match(geminiPrompts[1], /Read aloud verbatim without replying/);

    // Subsequent English turn skips cooled-down Groq immediately
    const resCooldown = createMockRes();
    await ttsHandler({ method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.214' }, body: { text: 'Second turn check.' } }, resCooldown);
    assert.equal(resCooldown.statusCode, 200);
    assert.equal(groqCalls, 1);
    resetTtsProviderCooldowns();
});

test('converse-tts-player prefetches, emits live output waveform & AEC reference, ducks smoothly, and circuit-breaks on 429', async () => {
    const fakeWav = wrapPcm16InWav(Buffer.alloc(320, 1), 24000);
    const fetches = [];
    const outputLevels = [];
    const ttsRefs = [];
    const gainHistory = [];
    let lastSource = null;
    let failStart = false;

    class MockAudioContext {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
        resume() { this.state = 'running'; return Promise.resolve(); }
        createGain() {
            return {
                gain: {
                    value: 1,
                    cancelScheduledValues() {},
                    setValueAtTime(v) { this.value = v; gainHistory.push(['set', v]); },
                    linearRampToValueAtTime(v) { this.value = v; gainHistory.push(['ramp', v]); }
                },
                connect() {}, disconnect() {}
            };
        }
        createAnalyser() {
            return {
                fftSize: 512,
                connect() {}, disconnect() {},
                getFloatTimeDomainData(buf) { for (let i = 0; i < buf.length; i++) buf[i] = 0.25 * Math.sin(i * 0.2); }
            };
        }
        async decodeAudioData() { return { duration: 0.4 }; }
        createBufferSource() {
            const src = {
                buffer: null,
                onended: null,
                connect() {}, disconnect() {},
                start() {
                    if (failStart) throw new Error('audio device unavailable');
                    lastSource = src;
                },
                stop() { if (this.onended) this.onended(); }
            };
            return src;
        }
    }

    const prevRaf = globalThis.requestAnimationFrame;
    const prevCaf = globalThis.cancelAnimationFrame;
    const rafQueue = [];
    globalThis.requestAnimationFrame = cb => { rafQueue.push(cb); return rafQueue.length; };
    globalThis.cancelAnimationFrame = () => {};

    try {
        let respondMode = 'ok';
        const player = createConverseTtsPlayer({
            AudioContext: MockAudioContext,
            respectPreference: false,
            onOutputLevel: info => outputLevels.push(info),
            onTtsReference: info => ttsRefs.push(info),
            fetch: async (_url, init) => {
                const payload = JSON.parse(init.body);
                fetches.push(payload.text);
                if (respondMode === '429') {
                    return new Response(JSON.stringify({ error: { code: 'rate_limited' }, fallbackToBrowser: true }), {
                        status: 429,
                        headers: { 'retry-after': '10' }
                    });
                }
                return new Response(fakeWav, { status: 200, headers: { 'content-type': 'audio/wav', 'x-jarvis-tts-provider': 'groq' } });
            }
        });

        // Prefetch second sentence cleanly without duplicating HTTP requests
        player.prefetch('Second sentence.', 'en-US');
        let ended = false;
        const ok = player.enqueue('First sentence.', { language: 'en-US', onEnd: () => { ended = true; } });
        assert.equal(ok, true);
        await new Promise(r => setTimeout(r, 25));
        assert.equal(player.isPlaying(), true);
        assert.ok(ttsRefs.some(r => r.active && r.rms > 0.05), 'Must emit live AEC reference RMS while speaking');
        if (rafQueue.length) rafQueue.shift()(16);
        assert.ok(outputLevels.some(l => l.speaking && l.level > 0.3), 'Must emit live output waveform levels');

        // Soft duck / restore on tentative barge-in
        assert.equal(player.softDuck(), true);
        assert.equal(player.isDucked(), true);
        assert.ok(gainHistory.some(([op, val]) => op === 'ramp' && val < 0.2));
        assert.equal(player.restoreDuck(), true);
        assert.equal(player.isDucked(), false);

        // Finish first segment -> enqueue second hits prefetch cache (only 1 fetch for 'Second sentence.')
        lastSource?.onended?.();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(ended, true);
        player.enqueue('Second sentence.', { language: 'en-US' });
        await new Promise(r => setTimeout(r, 25));
        assert.equal(fetches.filter(t => t === 'Second sentence.').length, 1);

        // Stop fades & resets AEC reference cleanly
        player.stop('interrupted');
        assert.equal(player.isPlaying(), false);
        assert.equal(ttsRefs.at(-1).active, false);

        // A source can fail to start on a later turn even after decoding.
        failStart = true;
        const callbacks = [];
        player.enqueue('Another reply.', {
            onStart: () => callbacks.push('started'),
            onEnd: () => callbacks.push('ended'),
            onError: result => callbacks.push(result)
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(callbacks, [{ ok: false, code: 'audio_start_failed', fallbackToBrowser: true }]);
        assert.equal(player.isPlaying(), false);
        failStart = false;

        // 429 opens circuit breaker so caller falls back to browser SpeechSynthesis
        respondMode = '429';
        let errored = false;
        player.enqueue('Trigger limit.', { onError: () => { errored = true; } });
        await new Promise(r => setTimeout(r, 25));
        assert.equal(errored, true);
        assert.equal(player.isAvailable(), false, 'Circuit breaker must cool down after 429');
        player.resetCircuitBreaker();
        assert.equal(player.isAvailable(), true);
    } finally {
        if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
        if (prevCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCaf;
    }
});

test('Worklet adapts barge-in threshold dynamically using instantaneous tts-reference RMS', () => {
    const proc = workletHarness();
    proc.port.onmessage({ data: { type: 'gate', open: true, interruptible: true } });

    // During a LOUD AI syllable (ttsRefRms = 0.25), moderate speaker bleed (0.045) must NOT self-interrupt
    proc.port.onmessage({ data: { type: 'tts-reference', active: true, rms: 0.25 } });
    feedFrames(proc, 260, 0.045 * Math.SQRT2);
    assert.equal(proc.sent.filter(m => m.type === 'speech-start').length, 0, 'Speaker bleed during loud AI syllable must be rejected');

    // During a QUIET AI pause (ttsRefRms = 0.002), the exact same user voice (0.045) DOES break through cleanly!
    proc.sent.length = 0;
    proc.port.onmessage({ data: { type: 'tts-reference', active: true, rms: 0.002 } });
    // Near-field confirm needs 18 near frames (360ms) in TTS monitoring:
    // candidate hold first, cancel only once confirmed near.
    feedFrames(proc, 260, 0.045 * Math.SQRT2);
    assert.equal(proc.sent.filter(m => m.type === 'speech-start').length, 0, 'Candidate must hold before confirming');
    feedFrames(proc, 240, 0.045 * Math.SQRT2);
    assert.equal(proc.sent.filter(m => m.type === 'speech-start').length, 1, 'Sustained user interjection during quiet AI pause must break through');
});
