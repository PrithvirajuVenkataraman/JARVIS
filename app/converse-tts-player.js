/**
 * Web Audio Streaming Neural TTS Player for JARVIS Converse Mode.
 * - Gapless prefetch queue for /api/tts WAV audio
 * - Real-time AI-voice output waveform RMS via AnalyserNode
 * - Instant AEC reference telemetry ({ active, rms }) to converse-vad-worklet.js
 * - Smooth gain ducking/restore for tentative barge-in (zero click/pop)
 * - Automatic circuit breaker & seamless fallback to browser SpeechSynthesis
 */

const DUCK_GAIN = 0.12;
const DUCK_RAMP_S = 0.035;
const RESTORE_RAMP_S = 0.09;
const STOP_FADE_S = 0.018;
const REF_INTERVAL_MS = 40;
const AUTH_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 12000;
// Punctuation-gap cap: no silence inside a spoken segment (comma,
// exclamation, sentence end, ellipsis) may exceed one second, and
// segment edges are trimmed so back-to-back segments do not stack
// trailing + leading silence into a longer hole.
export const MAX_PUNCTUATION_GAP_MS = 1000;
// Full stop (sentence end) gap before the next sentence: exactly
// one second, scheduled between segment end and next segment start.
export const FULL_STOP_GAP_MS = 1000;
const INTERNAL_GAP_KEEP_MS = 900;
const EDGE_SILENCE_KEEP_MS = 80;
const SILENCE_THRESHOLD = 0.006;
const SILENCE_WINDOW_MS = 10;

/**
 * Compress long silences in decoded TTS audio. Pure over channel
 * arrays so it is unit-testable without an AudioContext: internal
 * silent runs longer than the cap keep INTERNAL_GAP_KEEP_MS, leading
 * and trailing runs keep EDGE_SILENCE_KEEP_MS. Joins get a 5ms fade
 * so splicing never clicks. Returns the input unchanged (same arrays)
 * when nothing needs cutting.
 */
export function compressPunctuationSilence(channels, sampleRate, options = {}) {
    const maxGapMs = Math.max(100, Number(options.maxGapMs ?? MAX_PUNCTUATION_GAP_MS));
    const internalKeepMs = Math.min(maxGapMs, Math.max(50, Number(options.internalKeepMs ?? INTERNAL_GAP_KEEP_MS)));
    const edgeKeepMs = Math.max(0, Number(options.edgeKeepMs ?? EDGE_SILENCE_KEEP_MS));
    const threshold = Math.max(0.0001, Number(options.threshold ?? SILENCE_THRESHOLD));
    if (!Array.isArray(channels) || !channels.length || !(sampleRate > 0)) return channels;
    const length = Math.min(...channels.map(channel => channel?.length || 0));
    if (!length) return channels;
    // Too quiet to judge silence safely: never risk trimming speech.
    let globalPeak = 0;
    for (const channel of channels) {
        for (let i = 0; i < length; i++) {
            const value = Math.abs(channel[i] || 0);
            if (value > globalPeak) globalPeak = value;
        }
    }
    if (globalPeak < threshold * 4) return channels;
    const windowSamples = Math.max(1, Math.round(sampleRate * SILENCE_WINDOW_MS / 1000));
    const windowCount = Math.ceil(length / windowSamples);
    const silent = new Array(windowCount).fill(true);
    for (let w = 0; w < windowCount; w++) {
        const start = w * windowSamples;
        const end = Math.min(length, start + windowSamples);
        let peak = 0;
        for (const channel of channels) {
            for (let i = start; i < end; i++) {
                const value = Math.abs(channel[i] || 0);
                if (value > peak) peak = value;
                if (peak >= threshold) break;
            }
            if (peak >= threshold) break;
        }
        silent[w] = peak < threshold;
    }
    // Kept sample ranges: walk silent runs, keep only the allowed
    // portion of each over-long run.
    const keepRanges = [];
    let cursor = 0;
    let w = 0;
    while (w < windowCount) {
        if (!silent[w]) { w += 1; continue; }
        let runEnd = w;
        while (runEnd < windowCount && silent[runEnd]) runEnd += 1;
        const runStartSample = w * windowSamples;
        const runEndSample = Math.min(length, runEnd * windowSamples);
        const isEdge = w === 0 || runEnd >= windowCount;
        const keepMs = isEdge ? edgeKeepMs : internalKeepMs;
        const keepSamples = Math.round(sampleRate * keepMs / 1000);
        if (runEndSample - runStartSample > keepSamples) {
            // Keep the first keepSamples of the run (natural decay into
            // the pause), drop the rest.
            keepRanges.push([cursor, runStartSample + keepSamples]);
            cursor = runEndSample;
        }
        w = runEnd;
    }
    if (!keepRanges.length) return channels;
    keepRanges.push([cursor, length]);
    const fadeSamples = Math.max(1, Math.round(sampleRate * 0.005));
    return channels.map(channel => {
        const total = keepRanges.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
        const out = new Float32Array(total);
        let offset = 0;
        keepRanges.forEach(([a, b], rangeIndex) => {
            const count = Math.max(0, b - a);
            out.set(channel.subarray(a, b), offset);
            if (rangeIndex > 0 && count > 0 && offset > 0) {
                // Crossfade the join over the first fadeSamples.
                const fade = Math.min(fadeSamples, count, offset);
                for (let i = 0; i < fade; i++) {
                    const t = i / fade;
                    out[offset + i] = out[offset + i] * t + out[offset - 1] * (1 - t) * (1 - t);
                }
            }
            offset += count;
        });
        return out;
    });
}

function parseRetryAfterMs(headerValue, fallbackMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS) {
    const raw = String(headerValue ?? '').trim();
    if (!raw) return fallbackMs;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(60000, Math.max(5000, Math.round(seconds * 1000)));
    }
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) {
        return Math.min(60000, Math.max(5000, dateMs - Date.now()));
    }
    return fallbackMs;
}

function readNeuralTtsPreference() {
    try {
        const raw = globalThis.localStorage?.getItem('jarvis_voice_prefs_v1');
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && parsed.neuralTts === false) return false;
    } catch { /* default enabled */ }
    return true;
}

export function createConverseTtsPlayer(options = {}) {
    const fetchImpl = options.fetch || (typeof fetch === 'function' ? (...args) => fetch(...args) : null);
    const getSharedAudioContext = typeof options.getAudioContext === 'function' ? options.getAudioContext : null;
    const getAudioContextCtor = () => options.AudioContext || globalThis.AudioContext || globalThis.webkitAudioContext || null;
    const onOutputLevel = options.onOutputLevel || (() => {});
    const onTtsReference = options.onTtsReference || (() => {});
    const onStateChange = options.onStateChange || (() => {});
    const endpoint = options.endpoint || '/api/tts';
    // Prefetch the playing segment plus the next one (concurrency 2):
    // three parallel syntheses tripped provider 429s, which then forced
    // browser fallback for the whole turn.
    const maxPrefetch = Math.max(1, Math.min(4, Number(options.prefetchCount ?? 2)));
    const resumeTimeoutMs = Math.max(100, Number(options.resumeTimeoutMs ?? 1200));
    const decodeTimeoutMs = Math.max(100, Number(options.decodeTimeoutMs ?? 3000));
    // Server synthesis budget is 12s total (Groq attempt capped at 6s when
    // Gemini fallback is configured, see api/tts.js); the client must wait
    // long enough to receive that fallback instead of aborting at 6.5s and
    // dropping to browser speech mid-sentence.
    const fetchTimeoutMs = Math.max(2000, Number(options.fetchTimeoutMs ?? 13000));
    const endedTimeoutGraceMs = Math.max(0, Number(options.endedTimeoutGraceMs ?? 2000));

    let audioContext = null;
    let gainNode = null;
    let analyserNode = null;
    let timeDomainSamples = null;
    let activeSource = null;
    let rafId = null;
    let refTimer = null;
    let isPlayingFlag = false;
    let isDuckedFlag = false;
    let lastOutputRms = 0;
    let smoothedLevel = 0;
    let peakGain = 0.08;
    let lastEndedAt = 0;
    let cooldownUntil = 0;
    let consecutiveErrors = 0;
    let runSeq = 0;
    let draining = false;
    let lastProvider = '';
    let currentItem = null;
    // Item shifted out of the queue and currently fetching/decoding/
    // playing. stop() must abort this one too: it is in neither the
    // queue nor currentItem (set only once playback starts).
    let activeItem = null;
    const queue = [];
    const prefetchCache = new Map();
    const MAX_PREFETCH_CACHE = 2;
    const PREFETCH_TTL_MS = 30000;

    function prefetchKey(text, language = 'en-US', voice = '') {
        // Voice is part of the synthesis identity: the same text
        // prefetched for one voice must never be served for another.
        return `${String(language || 'en-US').trim().toLowerCase()}:${String(voice || '').trim()}:${String(text || '').trim()}`;
    }

    function raceTimeout(promise, ms) {
        let timer = null;
        return Promise.race([
            Promise.resolve(promise),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), ms);
            })
        ]).finally(() => { if (timer) clearTimeout(timer); });
    }

    async function resumeContextBounded(ctx) {
        if (!ctx || ctx.state === 'running' || ctx.state === 'closed') return ctx?.state === 'running';
        if (typeof ctx.resume !== 'function') return false;
        // iOS leaves the context 'interrupted' (not just 'suspended') after
        // calls/Siri/route changes, and resume() can hang forever there.
        // Bound it so the segment fails over to browser speech instead of
        // dying silently and taking every later turn with it.
        try { await raceTimeout(ctx.resume(), resumeTimeoutMs); } catch { /* check state below */ }
        return ctx.state === 'running';
    }

    function takePrefetched(text, language, voice) {
        const key = prefetchKey(text, language, voice);
        const entry = prefetchCache.get(key);
        if (!entry) return null;
        prefetchCache.delete(key);
        if (Date.now() - entry.at > PREFETCH_TTL_MS) {
            try { entry.abortController?.abort('expired'); } catch { /* ignored */ }
            return null;
        }
        return entry;
    }

    function ensureAudioGraph() {
        const shared = getSharedAudioContext?.() || null;
        if (shared && shared.state !== 'closed') {
            if (audioContext !== shared) {
                audioContext = shared;
                gainNode = audioContext.createGain();
                gainNode.gain.value = 1;
                analyserNode = typeof audioContext.createAnalyser === 'function' ? audioContext.createAnalyser() : null;
                if (analyserNode) {
                    analyserNode.fftSize = 512;
                    timeDomainSamples = new Float32Array(analyserNode.fftSize);
                    gainNode.connect(analyserNode);
                    analyserNode.connect(audioContext.destination);
                } else {
                    gainNode.connect(audioContext.destination);
                }
            }
            return audioContext;
        }
        const Ctor = getAudioContextCtor();
        if (!Ctor) return null;
        if (!audioContext || audioContext.state === 'closed') {
            audioContext = new Ctor();
            gainNode = audioContext.createGain();
            gainNode.gain.value = 1;
            analyserNode = typeof audioContext.createAnalyser === 'function' ? audioContext.createAnalyser() : null;
            if (analyserNode) {
                analyserNode.fftSize = 512;
                timeDomainSamples = new Float32Array(analyserNode.fftSize);
                gainNode.connect(analyserNode);
                analyserNode.connect(audioContext.destination);
            } else {
                gainNode.connect(audioContext.destination);
            }
        }
        return audioContext;
    }

    async function unlock() {
        const shared = getSharedAudioContext?.() || null;
        if (!shared) return false;
        const ctx = ensureAudioGraph();
        if (!ctx) return false;
        return resumeContextBounded(ctx);
    }

    function computeCurrentRms() {
        if (!analyserNode || !timeDomainSamples || !isPlayingFlag) return 0;
        try {
            if (typeof analyserNode.getFloatTimeDomainData === 'function') {
                analyserNode.getFloatTimeDomainData(timeDomainSamples);
            } else if (typeof analyserNode.getByteTimeDomainData === 'function') {
                const byteBuf = new Uint8Array(analyserNode.fftSize);
                analyserNode.getByteTimeDomainData(byteBuf);
                for (let i = 0; i < byteBuf.length; i++) timeDomainSamples[i] = (byteBuf[i] - 128) / 128;
            } else {
                return 0;
            }
            let sumSq = 0;
            for (let i = 0; i < timeDomainSamples.length; i++) {
                const s = timeDomainSamples[i];
                sumSq += s * s;
            }
            return Math.sqrt(sumSq / timeDomainSamples.length);
        } catch {
            return 0;
        }
    }

    function startMeters() {
        stopMeters(false);
        const tickRef = () => {
            if (!isPlayingFlag) return;
            const rms = computeCurrentRms();
            lastOutputRms = rms;
            // Analyser sits after the duck gain; report the un-ducked level
            // so ducking does not lower the VAD echo threshold and let the
            // speaker's own echo promote itself into a barge-in.
            const referenceRms = isDuckedFlag ? Math.min(1, rms / DUCK_GAIN) : rms;
            onTtsReference({ active: true, rms: referenceRms, ducked: isDuckedFlag });
        };
        tickRef();
        if (typeof setInterval === 'function') {
            refTimer = setInterval(tickRef, REF_INTERVAL_MS);
        }
        const raf = globalThis.requestAnimationFrame;
        if (typeof raf === 'function') {
            const draw = () => {
                if (!isPlayingFlag) return;
                const rms = computeCurrentRms();
                lastOutputRms = rms;
                if (rms > peakGain) peakGain += (Math.min(0.35, rms) - peakGain) * 0.25;
                else peakGain += (0.08 - peakGain) * 0.015;
                peakGain = Math.max(0.08, Math.min(0.35, peakGain));
                const target = Math.min(1, Math.sqrt(Math.max(0, rms - 0.002) / peakGain));
                smoothedLevel += (target - smoothedLevel) * (target > smoothedLevel ? 0.5 : 0.2);
                if (smoothedLevel < 0.015) smoothedLevel = 0;
                onOutputLevel({ level: smoothedLevel, rms, speaking: true, ducked: isDuckedFlag });
                rafId = raf(draw);
            };
            rafId = raf(draw);
        }
    }

    function stopMeters(resetRef = true) {
        if (rafId !== null) {
            globalThis.cancelAnimationFrame?.(rafId);
            rafId = null;
        }
        if (refTimer !== null) {
            clearInterval(refTimer);
            refTimer = null;
        }
        lastOutputRms = 0;
        smoothedLevel = 0;
        if (resetRef) {
            onTtsReference({ active: false, rms: 0, ducked: false });
            onOutputLevel({ level: 0, rms: 0, speaking: false, ducked: false });
        }
    }

    function isAvailable() {
        if (options.enabled === false) return false;
        if (options.respectPreference !== false && !readNeuralTtsPreference()) return false;
        if (!fetchImpl || !getAudioContextCtor()) return false;
        return Date.now() >= cooldownUntil;
    }

    function startPrefetch(item) {
        if (item.fetchPromise || item.cancelled) return;
        const cached = takePrefetched(item.text, item.language, item.voice);
        if (cached) {
            item.abortController = cached.abortController;
            item.fetchPromise = cached.fetchPromise;
            return;
        }
        const controller = new AbortController();
        item.abortController = controller;
        const timer = setTimeout(() => controller.abort('timeout'), fetchTimeoutMs);
        item.fetchPromise = (async () => {
            try {
                const res = await fetchImpl(endpoint, {
                    method: 'POST',
                    signal: controller.signal,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        text: item.text,
                        language: item.language || 'en-US',
                        ...(item.voice ? { voice: item.voice } : {})
                    })
                });
                if (!res.ok) {
                    const data = await res.json().catch(() => ({}));
                    const code = data?.error?.code || 'tts_unavailable';
                    // A stopped/cancelled item, or a speculative prefetch /
                    // later segment, must never trip the breaker and
                    // degrade the NEXT turn to browser speech. Only the
                    // first segment of a live turn owns the cooldown.
                    const ownsBreaker = !item.isPrefetchOnly && !item.cancelled && !controller.signal.aborted;
                    if (ownsBreaker) {
                        if (res.status === 429) {
                            cooldownUntil = Date.now() + parseRetryAfterMs(res.headers?.get?.('retry-after'));
                        } else if ([401, 403, 404, 503].includes(res.status) || code === 'api_key_missing' || code === 'tts_disabled') {
                            cooldownUntil = Date.now() + AUTH_COOLDOWN_MS;
                        } else {
                            consecutiveErrors += 1;
                            if (consecutiveErrors >= 2) cooldownUntil = Date.now() + 30000;
                        }
                    }
                    if (item.cancelled) return { aborted: true };
                    return { ok: false, status: res.status, code, fallbackToBrowser: data?.fallbackToBrowser !== false };
                }
                const arrayBuffer = await res.arrayBuffer();
                if (item.cancelled) return { aborted: true };
                if (!arrayBuffer || arrayBuffer.byteLength <= 44) {
                    return { ok: false, status: 502, code: 'empty_audio', fallbackToBrowser: true };
                }
                if (!item.isPrefetchOnly) consecutiveErrors = 0;
                const provider = String(res.headers?.get?.('x-jarvis-tts-provider') || 'neural');
                lastProvider = provider;
                return { ok: true, arrayBuffer, provider };
            } catch (err) {
                if (item.cancelled || controller.signal.aborted && controller.signal.reason !== 'timeout') {
                    return { aborted: true };
                }
                if (!item.isPrefetchOnly) {
                    consecutiveErrors += 1;
                    if (consecutiveErrors >= 2) cooldownUntil = Date.now() + 30000;
                }
                return { ok: false, status: controller.signal.reason === 'timeout' ? 504 : 0, code: err?.name || 'network_error', fallbackToBrowser: true };
            } finally {
                clearTimeout(timer);
            }
        })();
    }

    function schedulePrefetches() {
        for (let i = 0; i < Math.min(maxPrefetch, queue.length); i++) {
            startPrefetch(queue[i]);
        }
    }

    function setGainSmooth(targetValue, rampSeconds) {
        if (!gainNode || !audioContext) return;
        const now = Number(audioContext.currentTime) || 0;
        const param = gainNode.gain;
        try {
            if (typeof param.cancelScheduledValues === 'function') param.cancelScheduledValues(now);
            if (typeof param.setValueAtTime === 'function') param.setValueAtTime(param.value, now);
            if (typeof param.linearRampToValueAtTime === 'function') {
                param.linearRampToValueAtTime(targetValue, now + rampSeconds);
            } else {
                param.value = targetValue;
            }
        } catch {
            param.value = targetValue;
        }
    }

    function softDuck() {
        if (!isPlayingFlag || isDuckedFlag) return false;
        isDuckedFlag = true;
        setGainSmooth(DUCK_GAIN, DUCK_RAMP_S);
        onTtsReference({ active: true, rms: lastOutputRms * DUCK_GAIN, ducked: true });
        return true;
    }

    function restoreDuck() {
        if (!isDuckedFlag) return false;
        isDuckedFlag = false;
        setGainSmooth(1, RESTORE_RAMP_S);
        onTtsReference({ active: isPlayingFlag, rms: lastOutputRms, ducked: false });
        return true;
    }

    function stopActiveSource(fade = true) {
        const src = activeSource;
        activeSource = null;
        if (!src) return;
        src.onended = null;
        if (fade) setGainSmooth(0, STOP_FADE_S);
        try { src.stop(fade && audioContext ? (audioContext.currentTime || 0) + STOP_FADE_S + 0.004 : 0); } catch { /* already stopped */ }
        try { src.disconnect(); } catch { /* ignored */ }
    }

    function prefetch(text, language = 'en-US', voice = '') {
        const cleaned = String(text || '').trim();
        if (!cleaned || !isAvailable()) return false;
        const key = prefetchKey(cleaned, language, voice);
        if (prefetchCache.has(key)) return true;
        while (prefetchCache.size >= MAX_PREFETCH_CACHE) {
            const oldestKey = prefetchCache.keys().next().value;
            const oldest = prefetchCache.get(oldestKey);
            prefetchCache.delete(oldestKey);
            try { oldest?.abortController?.abort('evicted'); } catch { /* ignored */ }
        }
        const tempItem = { text: cleaned, language, voice, cancelled: false, fetchPromise: null, abortController: null, isPrefetchOnly: true };
        startPrefetch(tempItem);
        prefetchCache.set(key, { at: Date.now(), abortController: tempItem.abortController, fetchPromise: tempItem.fetchPromise });
        return true;
    }

    function stop(reason = 'stopped') {
        runSeq += 1;
        draining = false;
        // Abort the in-flight fetch/decode, not just queued items: the
        // active item was already shifted out of the queue, and a late
        // 429 from its fetch used to poison the next turn's cooldown.
        for (const item of [activeItem, currentItem]) {
            if (!item) continue;
            item.cancelled = true;
            try { item.abortController?.abort(reason); } catch { /* ignored */ }
        }
        activeItem = null;
        currentItem = null;
        isPlayingFlag = false;
        isDuckedFlag = false;
        while (queue.length) {
            const item = queue.shift();
            item.cancelled = true;
            try { item.abortController?.abort(reason); } catch { /* ignored */ }
        }
        if (reason !== 'replace') {
            for (const entry of prefetchCache.values()) {
                try { entry.abortController?.abort(reason); } catch { /* ignored */ }
            }
            prefetchCache.clear();
        }
        stopActiveSource(true);
        stopMeters(true);
        onStateChange({ playing: false, ducked: false, reason });
    }

    async function playDecodedItem(item, currentRun) {
        const ctx = ensureAudioGraph();
        if (!ctx) return { ok: false, code: 'audio_context_unavailable', fallbackToBrowser: true };
        await resumeContextBounded(ctx);
        if (item.cancelled || currentRun !== runSeq) return { aborted: true };
        if (ctx.state !== 'running') {
            return { ok: false, code: 'audio_context_suspended', fallbackToBrowser: true };
        }
        startPrefetch(item);
        const fetched = await item.fetchPromise;
        if (item.cancelled || currentRun !== runSeq) return { aborted: true };
        if (!fetched?.ok) return fetched || { ok: false, fallbackToBrowser: true };

        let decoded;
        try {
            // Slice to copy buffer because decodeAudioData may detach the ArrayBuffer.
            // decodeAudioData has no abort, so race it against the item's
            // abort signal: Stop returns promptly instead of waiting out
            // the decode (or its timeout) with the queue stalled.
            const signal = item.abortController?.signal;
            const aborted = new Promise((_, reject) => {
                if (!signal) return;
                if (signal.aborted) reject(Object.assign(new Error('aborted'), { code: 'aborted' }));
                else signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
            });
            decoded = await raceTimeout(Promise.race([ctx.decodeAudioData(fetched.arrayBuffer.slice(0)), aborted]), decodeTimeoutMs);
        } catch (err) {
            if (item.cancelled || currentRun !== runSeq || err?.code === 'aborted') return { aborted: true };
            return { ok: false, code: 'decode_failed', fallbackToBrowser: true };
        }
        if (item.cancelled || currentRun !== runSeq) return { aborted: true };

        // Cap punctuation silences inside this segment at one second
        // and trim its edges, whatever pause the provider synthesized.
        try {
            if (decoded && typeof decoded.getChannelData === 'function'
                && typeof ctx.createBuffer === 'function' && decoded.numberOfChannels > 0) {
                const channels = [];
                for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
                    channels.push(decoded.getChannelData(ch));
                }
                const compressed = compressPunctuationSilence(channels, decoded.sampleRate);
                if (compressed !== channels && compressed[0]?.length > 0
                    && compressed[0].length < decoded.length) {
                    const trimmed = ctx.createBuffer(
                        decoded.numberOfChannels, compressed[0].length, decoded.sampleRate);
                    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
                        if (typeof trimmed.copyToChannel === 'function') {
                            trimmed.copyToChannel(compressed[ch], ch);
                        } else {
                            trimmed.getChannelData(ch).set(compressed[ch]);
                        }
                    }
                    decoded = trimmed;
                }
            }
        } catch { /* play the provider audio as-is */ }

        const src = ctx.createBufferSource();
        src.buffer = decoded;
        if (gainNode) {
            setGainSmooth(isDuckedFlag ? DUCK_GAIN : 1, 0.008);
            src.connect(gainNode);
        } else {
            src.connect(ctx.destination);
        }
        // A rejected start must reach the browser speech fallback. Reporting
        // it as a completed segment silently drops this part of the reply.
        const ended = new Promise(resolve => { src.onended = resolve; });
        try {
            src.start(0);
        } catch {
            src.onended = null;
            try { src.disconnect(); } catch { /* already disconnected */ }
            return { ok: false, code: 'audio_start_failed', fallbackToBrowser: true };
        }
        activeSource = src;
        currentItem = item;
        isPlayingFlag = true;
        startMeters();
        onStateChange({ playing: true, ducked: isDuckedFlag, provider: fetched.provider });
        item.onStart?.({ provider: fetched.provider, duration: decoded?.duration || 0 });

        // iOS can interrupt the AudioContext mid-chunk so onended never
        // fires; bound the wait to expected duration + 2s and advance the
        // queue instead of stalling the rest of the reply indefinitely.
        const expectedMs = decoded?.duration > 0
            ? decoded.duration * 1000
            : Math.max(1000, String(item.text || '').length * 90);
        let endedTimer = null;
        const endedOutcome = await Promise.race([
            ended.then(() => 'ended'),
            new Promise(resolve => { endedTimer = setTimeout(() => resolve('timeout'), expectedMs + endedTimeoutGraceMs); })
        ]);
        if (endedTimer) clearTimeout(endedTimer);
        if (endedOutcome === 'timeout' && activeSource === src) {
            src.onended = null;
            try { src.stop(); } catch { /* already stopped */ }
        }
        if (currentItem === item) currentItem = null;
        if (activeSource === src) {
            activeSource = null;
            try { src.disconnect(); } catch { /* ignored */ }
        }
        if (item.cancelled || currentRun !== runSeq) return { aborted: true };
        lastEndedAt = Date.now();
        return { ok: true, provider: fetched.provider };
    }

    async function waitForFullStopGap(segmentEndedAt) {
        const monotonicNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now());
        const wallDeadline = segmentEndedAt + FULL_STOP_GAP_MS;
        const monotonicDeadline = monotonicNow()
            + Math.max(0, FULL_STOP_GAP_MS - (Date.now() - segmentEndedAt));
        // Schedule the full specified gap first; a timer can still wake
        // a millisecond early, so then re-check both deadlines and sleep
        // any remainder instead of trusting that one scheduled delay.
        await new Promise(resolve => setTimeout(resolve, FULL_STOP_GAP_MS));
        while (true) {
            const remainingMs = Math.max(
                wallDeadline - Date.now(),
                monotonicDeadline - monotonicNow()
            );
            if (remainingMs <= 0) return;
            await new Promise(resolve => setTimeout(resolve, Math.ceil(remainingMs)));
        }
    }

    async function drainQueue(currentRun) {
        if (draining) return;
        draining = true;
        try {
            while (queue.length && currentRun === runSeq) {
                schedulePrefetches();
                const item = queue.shift();
                if (item.cancelled) continue;
                activeItem = item;
                const result = await playDecodedItem(item, currentRun);
                if (activeItem === item) activeItem = null;
                if (result?.aborted || currentRun !== runSeq) return;
                if (result?.ok) {
                    const hasMore = queue.some(queued => !queued.cancelled);
                    if (!hasMore) {
                        // Clear playing state BEFORE the final onEnd: the
                        // legacy onEnd synchronously resumes listening, and
                        // the controller rejects that while isPlaying is
                        // still true — which left the gate stuck in
                        // interruptible monitoring and silenced every
                        // later turn. Intermediate segments keep playing.
                        isPlayingFlag = false;
                        isDuckedFlag = false;
                        stopMeters(true);
                        onStateChange({ playing: false, ducked: false, reason: 'queue_empty' });
                    }
                    const segmentEndedAt = lastEndedAt || Date.now();
                    item.onEnd?.({ provider: result.provider });
                    // Exactly one second after a full stop before the
                    // next sentence starts (segments are one sentence
                    // each, so a terminator here is a sentence end).
                    // Timers can wake a millisecond early, so wait to a
                    // deadline rather than trusting one scheduled delay.
                    if (hasMore && /[.!?]["')\]]*$/.test(String(item.text || '').trim())) {
                        await waitForFullStopGap(segmentEndedAt);
                        if (currentRun !== runSeq) return;
                    }
                } else {
                    isPlayingFlag = false;
                    isDuckedFlag = false;
                    stopMeters(true);
                    onStateChange({ playing: false, ducked: false, reason: 'error' });
                    item.onError?.(result);
                    return;
                }
            }
            if (currentRun === runSeq && isPlayingFlag) {
                isPlayingFlag = false;
                isDuckedFlag = false;
                stopMeters(true);
                onStateChange({ playing: false, ducked: false, reason: 'queue_empty' });
            }
        } catch (err) {
            // A superseded run (Stop + new turn) must not repaint state
            // or fire fallback over the new turn.
            if (currentRun !== runSeq) return;
            // Never let a segment die silently: any unexpected throw must
            // reach onError so browser fallback speaks the remainder.
            isPlayingFlag = false;
            isDuckedFlag = false;
            stopMeters(true);
            onStateChange({ playing: false, ducked: false, reason: 'error' });
            if (activeItem && currentRun === runSeq && !activeItem.cancelled) {
                activeItem.onError?.({ ok: false, code: err?.code || 'player_error', fallbackToBrowser: true });
            }
        } finally {
            if (currentRun === runSeq) { draining = false; activeItem = null; }
        }
    }

    function enqueue(text, opts = {}) {
        const cleaned = String(text || '').trim();
        if (!cleaned) return false;
        // New turn, breaker cooldown essentially over: don't let a stale
        // 429 from the previous turn force browser speech for this one.
        if (!isPlayingFlag && queue.length === 0 && cooldownUntil > Date.now()
            && cooldownUntil - Date.now() <= 1500) {
            cooldownUntil = 0;
            consecutiveErrors = 0;
        }
        if (!isAvailable()) return false;
        const item = {
            // First segment of a turn (nothing playing/queued/draining):
            // only its 429 trips the breaker. Later prefetched segments
            // falling back to browser must not poison the next turn.
            isPrefetchOnly: Boolean(currentItem) || queue.length > 0 || draining,
            text: cleaned,
            language: opts.language || 'en-US',
            voice: opts.voice || '',
            onStart: opts.onStart,
            onEnd: opts.onEnd,
            onError: opts.onError,
            cancelled: false,
            fetchPromise: null,
            abortController: null
        };
        queue.push(item);
        schedulePrefetches();
        if (!draining) void drainQueue(runSeq);
        return true;
    }

    function speak(text, opts = {}) {
        if (!isAvailable()) return false;
        stop('replace');
        return enqueue(text, opts);
    }

    function getQueuedTexts() {
        return queue.filter(item => !item.cancelled).map(item => item.text);
    }

    // Remove and return queued (not yet playing) segment texts in order,
    // cancelling their fetches. Used when synthesis fails so the caller can
    // speak the remainder through browser fallback without losing segments
    // that were handed to the player for prefetch.
    function takeQueuedTexts() {
        const texts = [];
        while (queue.length) {
            const item = queue.shift();
            if (!item.cancelled) texts.push(item.text);
            item.cancelled = true;
            try { item.abortController?.abort('taken_for_fallback'); } catch { /* ignored */ }
        }
        return texts;
    }

    return {
        unlock,
        isAvailable,
        enqueue,
        prefetch,
        speak,
        getQueuedTexts,
        takeQueuedTexts,
        getCurrentText: () => currentItem?.text || '',
        softDuck,
        restoreDuck,
        stop,
        isPlaying: () => isPlayingFlag,
        isDucked: () => isDuckedFlag,
        getOutputEnergy: () => ({ rms: lastOutputRms, level: smoothedLevel, playing: isPlayingFlag, lastEndedAt }),
        getState: () => ({
            playing: isPlayingFlag,
            ducked: isDuckedFlag,
            queued: queue.length,
            provider: lastProvider,
            cooldownUntil,
            available: isAvailable()
        }),
        resetCircuitBreaker: () => { cooldownUntil = 0; consecutiveErrors = 0; }
    };
}
