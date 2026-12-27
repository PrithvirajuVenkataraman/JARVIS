/**
 * Converse Mode Audio DSP, WAV Encoding, Adaptive VAD, and MediaRecorder Fallback.
 */

export const CONVERSE_VAD_DEFAULTS = Object.freeze({
    targetSampleRate: 16000,
    frameDurationMs: 20,
    preSpeechBufferMs: 300,
    minSpeechDurationMs: 200,
    // Balanced pause sensitivity (fast 0.9s / balanced 1.8s / patient
    // 2.4s — reactor press sends; silence only ends a segment).
    endOfSpeechSilenceMs: 1800,
    maxUtteranceDurationMs: 60000,
    postTtsEchoSuppressionMs: 420,
    onsetThresholdMin: 0.0085,
    continueThresholdMin: 0.0055,
    noiseMultiplierOnset: 2.8,
    noiseMultiplierContinue: 1.9,
    minOnsetFrames: 3,
    interruptSpeechMs: 200,
    // While TTS audio is actually playing (interruptible monitoring), the
    // iPhone speaker feeds the mic; require longer sustained voice so echo
    // does not self-interrupt, while genuine barge-in still lands <0.5s.
    ttsInterruptSpeechMs: 450,
    // Near-field background-voices filter: TV / far-away people are real
    // speech, so spectral or transcript filters cannot reject them. The
    // only usable discriminators are level vs the user's learned voice,
    // sustained near frames, and never cancelling generation unconfirmed.
    nearFieldMode: 'balanced',
    userLevelRms: 0,
    nearFieldMarginBoostDb: 0
});

export const NEAR_FIELD_GATES = Object.freeze({
    balanced: Object.freeze({
        listening: Object.freeze({ absoluteFloor: 0.016, marginDb: 14 }),
        thinking: Object.freeze({ absoluteFloor: 0.024, marginDb: 11 }),
        tts: Object.freeze({ absoluteFloor: 0.028, marginDb: 10 })
    }),
    strict: Object.freeze({
        listening: Object.freeze({ absoluteFloor: 0.024, marginDb: 10 }),
        thinking: Object.freeze({ absoluteFloor: 0.034, marginDb: 8 }),
        tts: Object.freeze({ absoluteFloor: 0.040, marginDb: 7 })
    })
});

export function normalizeNearFieldMode(value) {
    return value === 'strict' || value === 'off' ? value : 'balanced';
}

export function dbToRatio(db) { return Math.pow(10, Number(db || 0) / 20); }

/**
 * Near-field promotion gate for a converse state. `existingThreshold` is
 * the legacy noise-floor onset threshold; `echoOffset` is added in TTS
 * monitoring so speaker echo must clear the gate too. Off mode returns
 * the legacy threshold exactly.
 */
export function nearFieldGateForState(state = 'listening', config = {}) {
    const mode = normalizeNearFieldMode(config.nearFieldMode);
    const existing = Math.max(0, Number(config.existingThreshold) || 0);
    if (mode === 'off') return existing;
    const table = NEAR_FIELD_GATES[mode][state] || NEAR_FIELD_GATES[mode].listening;
    const userLevel = Math.max(0, Number(config.userLevelRms) || 0);
    const marginDb = table.marginDb + Math.max(0, Number(config.nearFieldMarginBoostDb) || 0);
    const learnedTerm = userLevel > 0 ? userLevel / dbToRatio(marginDb) : 0;
    const echoOffset = state === 'tts' ? Math.max(0, Number(config.echoOffset) || 0) : 0;
    return Math.max(table.absoluteFloor, learnedTerm, existing) + echoOffset;
}

/** Log-bin histogram of voiced-frame RMS; percentiles resist silence dilution. */
export function createVoicedRmsHistogram() {
    const MIN = 0.002, MAX = 0.5, BINS = 48;
    const logMin = Math.log(MIN), logStep = (Math.log(MAX) - logMin) / BINS;
    const bins = new Uint32Array(BINS);
    let count = 0;
    return {
        add(rms) {
            const v = Number(rms);
            if (!Number.isFinite(v) || v <= 0) return;
            const idx = Math.max(0, Math.min(BINS - 1, Math.floor((Math.log(Math.max(MIN, v)) - logMin) / logStep)));
            bins[idx] += 1; count += 1;
        },
        percentile(p) {
            if (!count) return 0;
            const target = Math.max(1, Math.ceil((Number(p) || 0) * count));
            let seen = 0;
            for (let i = 0; i < BINS; i++) {
                seen += bins[i];
                if (seen >= target) return Math.exp(logMin + (i + 0.5) * logStep);
            }
            return MAX;
        },
        get count() { return count; },
        reset() { bins.fill(0); count = 0; }
    };
}

/**
 * Session-only learned user voice level. Learns only from a submitted
 * turn's voicedRmsP70 (>=800ms voiced), dB-domain EMA alpha 0.35, moves
 * at most -2dB / +4dB per turn, and rejects samples >12dB below the
 * current level so a far TV turn that slips through cannot poison it.
 */
export function updateLearnedUserLevel(currentLevel, sampleP70, { voicedMs = 0 } = {}) {
    const current = Math.max(0, Number(currentLevel) || 0);
    const sample = Number(sampleP70) || 0;
    if (!(sample > 0) || Number(voicedMs) < 800) {
        return { level: current, accepted: false, reason: 'insufficient_voiced' };
    }
    const clampedSample = Math.max(0.012, Math.min(0.35, sample));
    if (!current) return { level: clampedSample, accepted: true, reason: 'seed' };
    if (sample < current / dbToRatio(12)) {
        return { level: current, accepted: false, reason: 'poison_guard' };
    }
    const emaDb = 20 * Math.log10(current) + 0.35 * (20 * Math.log10(clampedSample) - 20 * Math.log10(current));
    let next = Math.pow(10, emaDb / 20);
    next = Math.max(current / dbToRatio(2), Math.min(current * dbToRatio(4), next));
    next = Math.max(0.012, Math.min(0.35, next));
    return { level: next, accepted: true, reason: 'ema' };
}

export function echoTokenOverlap(transcript = '', spokenText = '') {
    const tokens = text => String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 1);
    const heard = tokens(transcript);
    if (!heard.length) return 0;
    const spoken = new Set(tokens(spokenText));
    if (!spoken.size) return 0;
    return heard.filter(w => spoken.has(w)).length / heard.length;
}

/**
 * Candidate decision. In thinking state near level confirms without a
 * transcript; far level rejects even if the TV transcript is perfectly
 * intelligible. In TTS state loudness alone NEVER confirms: the phone
 * speaker feeding the mic is loud too, so a TTS candidate must first
 * survive the transcript checks (intelligible, not backchannel, not
 * echo-similar) — otherwise the reply cancels itself at a punctuation
 * pause and the turn is falsely labelled Interrupted. A TTS candidate
 * with no transcript yet holds for the preview partial; the deadline
 * fail-safe rejects it and the reply resumes.
 */
export function decideBargeInCandidate(input = {}) {
    const mode = normalizeNearFieldMode(input.nearFieldMode);
    if (mode === 'off') return { decision: 'confirm', reason: 'filter_off' };
    const userLevel = Math.max(0, Number(input.userLevelRms) || 0);
    const p90 = Math.max(0, Number(input.candidateP90) || 0);
    const state = input.state || 'thinking';
    const gate = nearFieldGateForState(state, input);
    if (input.deadlineExceeded) return { decision: 'reject', reason: 'deadline' };
    const hasTranscript = input.transcript !== undefined && input.transcript !== null;
    if (hasTranscript) {
        const raw = String(input.transcript || '').trim();
        if (!raw || input.intelligible === false) return { decision: 'reject', reason: 'unintelligible' };
        if (input.backchannelOnly) return { decision: 'reject', reason: 'backchannel' };
        if (Number(input.echoOverlap) >= 0.7) return { decision: 'reject', reason: 'echo_similar' };
    }
    if (userLevel > 0 && p90 > 0) {
        if (p90 <= userLevel / dbToRatio(12)) return { decision: 'reject', reason: 'far_level' };
        if (p90 >= userLevel / dbToRatio(6)) {
            if (state === 'tts' && !hasTranscript) return { decision: 'hold', reason: 'tts_needs_transcript' };
            return { decision: 'confirm', reason: 'near_level' };
        }
    } else if (!userLevel && p90 > gate) {
        if (state === 'tts' && !hasTranscript) return { decision: 'hold', reason: 'tts_needs_transcript' };
        return { decision: 'confirm', reason: 'above_absolute_floor' };
    }
    if (!hasTranscript) {
        return { decision: 'hold', reason: 'ambiguous_level' };
    }
    if (p90 > 0 && p90 < gate / dbToRatio(6)) return { decision: 'reject', reason: 'far_transcript' };
    return { decision: 'confirm', reason: 'ambiguous_intelligible_near' };
}


export function uint8ArrayToBase64(bytes) {
    if (!bytes || !bytes.length) return '';
    const chunkSize = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, i + chunkSize);
        parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(''));
}

export function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
        if (!blob || blob.size === 0) {
            resolve('');
            return;
        }
        if (typeof blob.arrayBuffer === 'function' && typeof btoa === 'function') {
            blob.arrayBuffer().then(buf => {
                resolve(uint8ArrayToBase64(new Uint8Array(buf)));
            }, reject);
            return;
        }
        if (typeof FileReader !== 'undefined') {
            const reader = new FileReader();
            reader.onloadend = () => {
                const raw = String(reader.result || '');
                resolve(raw.includes(',') ? raw.split(',')[1] : raw);
            };
            reader.onerror = () => reject(reader.error || new Error('Failed to encode audio blob.'));
            reader.readAsDataURL(blob);
            return;
        }
        reject(new Error('No audio serializer available in this environment.'));
    });
}

/**
 * Encodes 16-bit signed mono PCM samples into a valid RIFF/WAVE payload.
 */
export function encodePcm16ToWav(pcm16, sampleRate = 16000) {
    const samples = pcm16 instanceof Int16Array ? pcm16 : new Int16Array(pcm16 || 0);
    const rate = Math.max(8000, Math.round(Number(sampleRate) || 16000));
    const numChannels = 1;
    const bitsPerSample = 16;
    const byteRate = rate * numChannels * (bitsPerSample / 8);
    const blockAlign = numChannels * (bitsPerSample / 8);
    const dataLength = samples.byteLength;
    const buffer = new ArrayBuffer(44 + dataLength);
    const view = new DataView(buffer);

    const writeAscii = (offset, str) => {
        for (let i = 0; i < str.length; i++) {
            view.setUint8(offset + i, str.charCodeAt(i));
        }
    };

    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM fmt chunk size
    view.setUint16(20, 1, true); // Linear PCM
    view.setUint16(22, numChannels, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataLength, true);

    const outBytes = new Uint8Array(buffer);
    outBytes.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 44);

    const durationMs = Math.round((samples.length / rate) * 1000);
    const blob = typeof Blob === 'function' ? new Blob([outBytes], { type: 'audio/wav' }) : null;
    return {
        bytes: outBytes,
        blob,
        mimeType: 'audio/wav',
        sampleRate: rate,
        channels: numChannels,
        durationMs
    };
}

/**
 * Resamples Float32 mono audio to 16 kHz Int16 PCM.
 */
export function resampleFloat32To16k(input, sourceSampleRate = 48000) {
    if (!input || !input.length) return new Int16Array(0);
    const srcRate = Math.max(8000, Number(sourceSampleRate) || 48000);
    const dstRate = 16000;
    if (srcRate === dstRate) {
        const out = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
            const s = Math.max(-1, Math.min(1, input[i]));
            out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        }
        return out;
    }
    const step = srcRate / dstRate;
    const outLen = Math.max(0, Math.floor(input.length / step));
    const out = new Int16Array(outLen);
    let phase = 0;
    for (let i = 0; i < outLen; i++) {
        const idx0 = Math.floor(phase);
        const idx1 = Math.min(idx0 + 1, input.length - 1);
        const frac = phase - idx0;
        const s = Math.max(-1, Math.min(1, input[idx0] + (input[idx1] - input[idx0]) * frac));
        out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
        phase += step;
    }
    return out;
}

export function validateSpeechSegment(segment, config = {}) {
    const minSpeechMs = Number(config.minSpeechDurationMs ?? CONVERSE_VAD_DEFAULTS.minSpeechDurationMs);
    const minPeak = Number(config.minPeak ?? 0.008);
    if (!segment) return { valid: false, reason: 'missing_segment' };

    if (segment.pcm16) {
        const pcm = segment.pcm16;
        const sampleRate = Number(segment.sampleRate || CONVERSE_VAD_DEFAULTS.targetSampleRate);
        const durationMs = Number(segment.durationMs ?? Math.round((pcm.length / sampleRate) * 1000));
        const voicedMs = Number(segment.voicedMs ?? durationMs);
        if (pcm.length < Math.round((sampleRate * minSpeechMs) / 1000) || voicedMs < minSpeechMs) {
            return { valid: false, reason: 'below_min_duration', durationMs, voicedMs };
        }
        let maxAbs = 0;
        let sumSq = 0;
        const step = Math.max(1, Math.floor(pcm.length / 4000));
        let sampled = 0;
        for (let i = 0; i < pcm.length; i += step) {
            const v = pcm[i] / 32768;
            const abs = v < 0 ? -v : v;
            if (abs > maxAbs) maxAbs = abs;
            sumSq += v * v;
            sampled++;
        }
        const peak = Math.max(Number(segment.peak || 0), maxAbs);
        const rms = sampled > 0 ? Math.sqrt(sumSq / sampled) : 0;
        if (peak < minPeak || rms < 0.0015) {
            return { valid: false, reason: 'silence_rejected', durationMs, voicedMs, peak, rms };
        }
        return { valid: true, durationMs, voicedMs, peak, rms };
    }

    if (segment.blob) {
        const durationMs = Number(segment.durationMs || 0);
        const voicedMs = Number(segment.voicedMs ?? durationMs);
        if (segment.blob.size < 256 || voicedMs < minSpeechMs) {
            return { valid: false, reason: 'below_min_duration', durationMs, voicedMs };
        }
        return { valid: true, durationMs, voicedMs };
    }

    return { valid: false, reason: 'empty_payload' };
}

/**
 * Pure main-thread/testable mirror of the AudioWorklet Adaptive VAD engine.
 */
export function createAdaptiveVadEngine(options = {}) {
    const cfg = { ...CONVERSE_VAD_DEFAULTS, ...options };
    const frameSamples = Math.round((cfg.targetSampleRate * cfg.frameDurationMs) / 1000);
    const preFramesCount = Math.max(1, Math.round(cfg.preSpeechBufferMs / cfg.frameDurationMs));
    const minSpeechFrames = Math.max(1, Math.round(cfg.minSpeechDurationMs / cfg.frameDurationMs));
    const endSilenceFrames = Math.max(1, Math.round(cfg.endOfSpeechSilenceMs / cfg.frameDurationMs));
    const maxUtteranceFrames = Math.max(25, Math.round(cfg.maxUtteranceDurationMs / cfg.frameDurationMs));

    const preRing = [];
    for (let i = 0; i < preFramesCount; i++) preRing.push(new Int16Array(frameSamples));
    let preWriteIdx = 0;
    let preFilled = 0;

    let hpPrevX = 0;
    let hpPrevY = 0;
    let noiseFloorRms = 0.003;
    let noiseWarmupFrames = 0;
    let gateOpen = options.gateOpen !== false;
    let echoSuppressRemaining = 0;

    let vadState = 'idle';
    let tentativeFrames = [];
    let utteranceFrames = [];
    let tentativeVoiced = 0;
    let tentativeTotal = 0;
    let utteranceVoiced = 0;
    let silenceFrames = 0;
    let energySum = 0;
    let peakMax = 0;
    let tentativeNear = 0;
    let tentativeLoud = 0;
    let tentativeGap = 0;
    let nearWindow = [];
    let candidateNotified = false;
    const hist = createVoicedRmsHistogram();
    let suppressionGateRms = 0;
    let suppressionFrames = 0;

    function resetState(discardPre = false) {
        vadState = 'idle';
        tentativeFrames = [];
        utteranceFrames = [];
        tentativeVoiced = 0;
        tentativeTotal = 0;
        utteranceVoiced = 0;
        silenceFrames = 0;
        energySum = 0;
        peakMax = 0;
        tentativeNear = 0;
        tentativeLoud = 0;
        tentativeGap = 0;
        nearWindow = [];
        candidateNotified = false;
        hist.reset();
        if (discardPre) {
            preWriteIdx = 0;
            preFilled = 0;
        }
    }

    function pushPre(frameInt16) {
        preRing[preWriteIdx].set(frameInt16);
        preWriteIdx = (preWriteIdx + 1) % preFramesCount;
        if (preFilled < preFramesCount) preFilled++;
    }

    function setGate(open, { echoSuppressionMs = 0 } = {}) {
        gateOpen = Boolean(open);
        if (!gateOpen) {
            resetState(true);
            echoSuppressRemaining = 0;
        } else {
            resetState(false);
            echoSuppressRemaining = echoSuppressionMs > 0
                ? Math.round(echoSuppressionMs / cfg.frameDurationMs)
                : 0;
        }
    }

    function commit(reason) {
        const frameCount = utteranceFrames.length;
        const voicedFrames = utteranceVoiced;
        const durationMs = frameCount * cfg.frameDurationMs;
        const voicedMs = voicedFrames * cfg.frameDurationMs;
        const meanRms = frameCount > 0 ? energySum / frameCount : 0;
        const peak = peakMax;
        const voicedRmsP70 = hist.percentile(0.7);
        const voicedRmsP90 = hist.percentile(0.9);
        if (voicedFrames < minSpeechFrames || frameCount === 0 || peak < 0.008) {
            resetState(false);
            return { type: 'speech-rejected', reason: 'below_min_duration', durationMs, voicedMs };
        }
        const pcm16 = new Int16Array(frameCount * frameSamples);
        for (let i = 0; i < frameCount; i++) {
            pcm16.set(utteranceFrames[i], i * frameSamples);
        }
        resetState(false);
        return {
            type: 'speech-segment',
            pcm16,
            sampleRate: cfg.targetSampleRate,
            durationMs,
            voicedMs,
            meanRms,
            peak,
            voicedRmsP70,
            voicedRmsP90,
            nearFrames: tentativeNear,
            noiseFloor: noiseFloorRms,
            reason
        };
    }

    function processFrame(floatFrame) {
        let sumSq = 0;
        let peak = 0;
        let zc = 0;
        let prevSign = 0;
        const frameInt16 = new Int16Array(frameSamples);
        for (let i = 0; i < frameSamples; i++) {
            const raw = floatFrame[i] || 0;
            const hp = raw - hpPrevX + 0.992 * hpPrevY;
            hpPrevX = raw;
            hpPrevY = hp;
            const clamped = Math.max(-1, Math.min(1, hp));
            sumSq += clamped * clamped;
            const abs = clamped < 0 ? -clamped : clamped;
            if (abs > peak) peak = abs;
            const sign = clamped >= 0 ? 1 : -1;
            if (i > 0 && sign !== prevSign) zc++;
            prevSign = sign;
            frameInt16[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
        }
        const rms = Math.sqrt(sumSq / frameSamples);

        if (!gateOpen) {
            return { type: 'gated', rms, noiseFloor: noiseFloorRms, speaking: false };
        }
        if (echoSuppressRemaining > 0) {
            echoSuppressRemaining--;
            pushPre(frameInt16);
            return { type: 'suppressed', rms, noiseFloor: noiseFloorRms, speaking: false };
        }

        const state = cfg.interruptible ? 'tts' : (cfg.bargeIn ? 'thinking' : 'listening');
        const scale = cfg.interruptible ? 2.1 : (cfg.bargeIn ? 1.65 : 1);
        const onsetThresh = Math.max(cfg.onsetThresholdMin, noiseFloorRms * cfg.noiseMultiplierOnset + 0.0025) * scale;
        let contThresh = Math.max(cfg.continueThresholdMin, noiseFloorRms * cfg.noiseMultiplierContinue + 0.0015) * scale;
        const nearGate = nearFieldGateForState(state, { ...cfg, existingThreshold: onsetThresh });
        if (normalizeNearFieldMode(cfg.nearFieldMode) !== 'off') {
            contThresh = Math.max(contThresh, Math.min(onsetThresh, nearGate * 0.65));
        }
        if (suppressionFrames > 0) suppressionFrames--;
        const entryThresh = normalizeNearFieldMode(cfg.nearFieldMode) === 'off'
            ? onsetThresh
            : Math.max(state === 'listening' ? nearGate : onsetThresh, state !== 'listening' && suppressionFrames > 0 ? suppressionGateRms : 0);
        const plausibleZcr = zc >= 2 && zc <= 155;
        const isOnset = rms >= entryThresh && plausibleZcr;
        const isContinue = rms >= contThresh && (zc >= 2 || rms >= onsetThresh);
        const isNear = normalizeNearFieldMode(cfg.nearFieldMode) === 'off' ? isContinue : (rms >= nearGate && plausibleZcr);
        const loudThresh = cfg.userLevelRms > 0 ? cfg.userLevelRms * 0.7 : nearGate * 2.2;
        const isLoud = rms >= loudThresh && plausibleZcr;

        if (vadState === 'idle') {
            if (!isOnset) {
                if (rms >= onsetThresh && rms > noiseFloorRms) {
                    noiseWarmupFrames++;
                } else if (noiseWarmupFrames < 8) {
                    noiseWarmupFrames++;
                    noiseFloorRms = noiseFloorRms * 0.7 + rms * 0.3;
                } else {
                    const alpha = rms > noiseFloorRms ? 0.015 : 0.08;
                    noiseFloorRms += alpha * (rms - noiseFloorRms);
                }
                noiseFloorRms = Math.max(0.0012, Math.min(0.08, noiseFloorRms));
                pushPre(frameInt16);
            } else {
                vadState = 'tentative';
                tentativeFrames = [frameInt16];
                tentativeVoiced = 1;
                tentativeTotal = 1;
                tentativeNear = isNear ? 1 : 0;
                tentativeLoud = isLoud ? 1 : 0;
                tentativeGap = 0;
                nearWindow = [isNear];
                hist.reset(); hist.add(rms);
                energySum = rms;
                peakMax = peak;
            }
            return { type: 'telemetry', rms, noiseFloor: noiseFloorRms, speaking: false };
        }

        if (vadState === 'tentative') {
            tentativeFrames.push(frameInt16);
            tentativeTotal++;
            energySum += rms;
            if (peak > peakMax) peakMax = peak;
            if (isContinue || isOnset) { tentativeVoiced++; tentativeGap = 0; hist.add(rms); } else tentativeGap++;
            if (isNear) tentativeNear++;
            if (isLoud) tentativeLoud++;
            nearWindow.push(isNear);
            if (nearWindow.length > 25) nearWindow.shift();
            const nearInWindow = nearWindow.filter(Boolean).length;
            const nearIn8 = nearWindow.slice(-8).filter(Boolean).length;
            const mode = normalizeNearFieldMode(cfg.nearFieldMode);
            let confirmed;
            if (mode === 'off') confirmed = tentativeVoiced >= (state === 'listening' ? cfg.minOnsetFrames : Math.ceil(cfg.interruptSpeechMs / cfg.frameDurationMs));
            else if (state === 'listening') confirmed = nearIn8 >= 4;
            else if (state === 'thinking') confirmed = tentativeLoud >= 8 || nearInWindow >= 15;
            // TTS: sustained-voice floor always applies. Browser speech
            // has no reference signal and the neural reference dips at
            // punctuation pauses, so loud echo alone must not promote.
            else confirmed = (tentativeLoud >= 8 || tentativeNear >= 14)
                && tentativeVoiced >= Math.ceil((cfg.ttsInterruptSpeechMs || 450) / cfg.frameDurationMs);
            const tentativeAt = state === 'tts' ? 3 : (state === 'thinking' ? 6 : Infinity);
            if (!confirmed && state !== 'listening' && !candidateNotified && tentativeVoiced >= tentativeAt) {
                candidateNotified = true;
                return { type: 'speech-candidate', rms, noiseFloor: noiseFloorRms, nearGate, voicedRmsP70: hist.percentile(0.7), voicedRmsP90: hist.percentile(0.9), nearFrames: tentativeNear, candidateState: state, speaking: false };
            }
            if (!confirmed && mode !== 'off' && state !== 'listening' && tentativeTotal >= 20 && tentativeNear < 3) {
                const stats = { voicedRmsP70: hist.percentile(0.7), voicedRmsP90: hist.percentile(0.9), nearFrames: tentativeNear, candidateState: state };
                suppressionGateRms = Math.max(suppressionGateRms, stats.voicedRmsP90 * 1.5);
                suppressionFrames = Math.round(6000 / cfg.frameDurationMs);
                resetState(false);
                return { type: 'speech-candidate-rejected', reason: 'far_voice', ...stats, rms, noiseFloor: noiseFloorRms, speaking: false };
            }
            if (!confirmed && mode !== 'off' && state !== 'listening' && tentativeTotal >= 125) {
                const stats = { voicedRmsP70: hist.percentile(0.7), voicedRmsP90: hist.percentile(0.9), nearFrames: tentativeNear, candidateState: state };
                resetState(false);
                return { type: 'speech-candidate-rejected', reason: 'candidate_deadline', ...stats, rms, noiseFloor: noiseFloorRms, speaking: false };
            }
            if (!confirmed && tentativeGap >= 15 && tentativeVoiced >= 2) {
                const stats = { voicedRmsP70: hist.percentile(0.7), voicedRmsP90: hist.percentile(0.9), nearFrames: tentativeNear, candidateState: state };
                for (const fr of tentativeFrames) pushPre(fr);
                resetState(false);
                return state === 'listening'
                    ? { type: 'telemetry', rms, noiseFloor: noiseFloorRms, speaking: false }
                    : { type: 'speech-candidate-rejected', reason: 'candidate_ended', ...stats, rms, noiseFloor: noiseFloorRms, speaking: false };
            }
            if (confirmed) {
                const startIdx = (preWriteIdx - preFilled + preFramesCount) % preFramesCount;
                for (let i = 0; i < preFilled; i++) {
                    utteranceFrames.push(new Int16Array(preRing[(startIdx + i) % preFramesCount]));
                }
                for (const fr of tentativeFrames) utteranceFrames.push(fr);
                utteranceVoiced = tentativeVoiced;
                silenceFrames = 0;
                tentativeFrames = [];
                preFilled = 0;
                vadState = 'speaking';
                return { type: 'speech-start', rms, noiseFloor: noiseFloorRms, voicedRmsP70: hist.percentile(0.7), voicedRmsP90: hist.percentile(0.9), nearFrames: tentativeNear, candidateState: state, speaking: true };
            }
            if (tentativeTotal >= 25) {
                for (const fr of tentativeFrames) pushPre(fr);
                resetState(false);
            }
            return { type: 'telemetry', rms, noiseFloor: noiseFloorRms, speaking: false };
        }

        utteranceFrames.push(frameInt16);
        energySum += rms;
        if (peak > peakMax) peakMax = peak;
        if (isContinue) {
            utteranceVoiced++;
            silenceFrames = 0;
            hist.add(rms);
            if (isNear) tentativeNear++;
        } else {
            silenceFrames++;
        }
        if (utteranceFrames.length >= maxUtteranceFrames) {
            return commit('max_duration');
        }
        if (silenceFrames >= endSilenceFrames) {
            return commit('silence');
        }
        return { type: 'telemetry', rms, noiseFloor: noiseFloorRms, speaking: true };
    }

    function flush() {
        if (vadState === 'speaking' && utteranceVoiced >= minSpeechFrames) {
            return commit('manual_flush');
        }
        resetState(false);
        return null;
    }

    return {
        processFrame,
        setGate,
        flush,
        reset: () => resetState(true),
        getNoiseFloor: () => noiseFloorRms,
        isSpeaking: () => vadState === 'speaking'
    };
}

/**
 * Feature-detected MediaRecorder fallback when AudioWorklet is unavailable.
 * Keeps the persistent MediaStream and AudioContext alive across turns and produces
 * whole, independently decodable audio segments (never assumes partial timeslice chunks are standalone).
 */
export function createMediaRecorderFallback(options = {}) {
    const { stream, audioContext, analyserNode } = options;
    const cfg = { ...CONVERSE_VAD_DEFAULTS, ...options };
    const onSegment = options.onSegment || (() => {});
    const onSpeechStart = options.onSpeechStart || (() => {});
    const onSpeechTentative = options.onSpeechTentative || (() => {});
    const onSpeechTentativeCancelled = options.onSpeechTentativeCancelled || (() => {});
    const onSpeechCandidate = options.onSpeechCandidate || (() => {});
    const onSpeechCandidateRejected = options.onSpeechCandidateRejected || (() => {});
    const onSpeechRejected = options.onSpeechRejected || (() => {});
    const onTelemetry = options.onTelemetry || (() => {});
    const onError = options.onError || (() => {});

    let recorder = null;
    let chunks = [];
    let pollTimer = null;
    let rolloverTimer = null;
    let gateOpen = false;
    let interruptible = false;
    let bargeIn = false;
    let onsetVoicedMs = 0;
    let echoSuppressUntil = 0;
    let speaking = false;
    let speechStartedAt = 0;
    let lastVoicedAt = 0; let lastTickAt = 0; let lastTickVoicedAt = 0;
    let voicedAccumulatedMs = 0;
    let noiseFloorRms = 0.004;
    let preInterruptNoiseFloor = 0.004;
    let warmupTicks = 0;
    let discardNextStop = false;
    let disposed = false;
    let ttsRefActive = false;
    let ttsRefRms = 0;
    // Near-field candidate tracking (parity with the worklet).
    let candidateMs = 0;
    let nearMs = 0;
    let loudMs = 0;
    let gapMs = 0;
    let nearWindowMs = [];
    let candidateNotified = false;
    let candidateState = 'listening';
    const hist = createVoicedRmsHistogram();
    let suppressionGateRms = 0;
    let suppressionUntil = 0;

    const readCfg = () => (typeof options.getVadConfig === 'function'
        ? { ...cfg, ...(options.getVadConfig() || {}) }
        : cfg);
    const RecorderCtor = options.MediaRecorder || (typeof MediaRecorder !== 'undefined' ? MediaRecorder : null);
    const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/wav'];
    const chosenMime = RecorderCtor
        ? (mimeCandidates.find(m => typeof RecorderCtor.isTypeSupported !== 'function' || RecorderCtor.isTypeSupported(m)) || '')
        : '';

    const timeDomainSize = analyserNode && typeof analyserNode.fftSize === 'number' ? analyserNode.fftSize : 2048;
    const timeDomainBuf = new Float32Array(timeDomainSize);
    let byteDomainBuf = null;

    function startIdleCapture() {
        if (disposed || !RecorderCtor || !stream || !stream.active) return;
        if (recorder && recorder.state !== 'inactive') return;
        chunks = [];
        try {
            recorder = chosenMime ? new RecorderCtor(stream, { mimeType: chosenMime }) : new RecorderCtor(stream);
        } catch (err) {
            onError({ code: 'recorder_init_failed', error: err });
            return;
        }
        const activeRecorder = recorder;
        activeRecorder.ondataavailable = event => {
            if (disposed || recorder !== activeRecorder) return;
            if (event?.data && event.data.size > 0) chunks.push(event.data);
        };
        activeRecorder.onerror = event => {
            if (disposed || recorder !== activeRecorder) return;
            speaking = false;
            onsetVoicedMs = 0;
            chunks = [];
            onError({ code: 'recorder_error', error: event?.error || event });
        };
        activeRecorder.onstop = () => {
            if (recorder === activeRecorder) recorder = null;
            const recordedChunks = chunks;
            chunks = [];
            const shouldDiscard = discardNextStop || disposed;
            const durationMs = speechStartedAt ? Math.max(0, Date.now() - speechStartedAt) : 0;
            const voicedMs = voicedAccumulatedMs;
            const segStats = {
                voicedRmsP70: hist.percentile(0.7),
                voicedRmsP90: hist.percentile(0.9),
                nearFrames: Math.round(nearMs / 20),
                candidateState,
                userLevelRms: Math.max(0, Number(readCfg().userLevelRms) || 0),
                nearFieldMode: normalizeNearFieldMode(readCfg().nearFieldMode)
            };
            discardNextStop = false;
            speaking = false;
            speechStartedAt = 0;
            voicedAccumulatedMs = 0;
            onsetVoicedMs = 0;
            candidateMs = 0; nearMs = 0; loudMs = 0; gapMs = 0; nearWindowMs = []; candidateNotified = false;
            hist.reset();

            const liveCfg = readCfg();
            if (!disposed && gateOpen && voicedMs > 0 && voicedMs < liveCfg.minSpeechDurationMs) {
                onSpeechRejected({ reason: 'below_min_duration', durationMs, voicedMs });
            }
            if (!shouldDiscard && recordedChunks.length > 0 && voicedMs >= liveCfg.minSpeechDurationMs) {
                const mime = activeRecorder.mimeType || chosenMime || recordedChunks[0]?.type || 'audio/webm';
                const blob = new Blob(recordedChunks, { type: mime });
                if (blob.size >= 128) {
                    onSegment({
                        blob,
                        mimeType: mime,
                        durationMs,
                        voicedMs,
                        ...segStats,
                        reason: 'silence'
                    });
                }
            }
            if (!disposed && gateOpen && stream?.active) {
                // Defer slightly so Safari/WebKit audio muxer finishes closing before next MediaRecorder starts
                setTimeout(() => {
                    if (!disposed && gateOpen && stream?.active && (!recorder || recorder.state === 'inactive')) {
                        startIdleCapture();
                    }
                }, 15);
            }
        };

        try {
            activeRecorder.start();
        } catch (err) {
            if (recorder === activeRecorder) recorder = null;
            onError({ code: 'recorder_start_failed', error: err });
            return;
        }

        const scheduleRollover = (delayMs = 6000) => {
            if (rolloverTimer) clearTimeout(rolloverTimer);
            rolloverTimer = setTimeout(() => {
                if (disposed || recorder !== activeRecorder || activeRecorder.state !== 'recording' || speaking) return;
                if (lastTickVoicedAt > 0 && Date.now() - lastTickVoicedAt < 600) {
                    scheduleRollover(1000);
                    return;
                }
                discardNextStop = true;
                try { activeRecorder.stop(); } catch { /* ignored */ }
            }, delayMs);
        };
        scheduleRollover(6000);
    }

    function measureRms() {
        if (!analyserNode) return 0;
        if (typeof analyserNode.getFloatTimeDomainData === 'function') {
            analyserNode.getFloatTimeDomainData(timeDomainBuf);
            let sum = 0;
            for (let i = 0; i < timeDomainBuf.length; i++) {
                const v = Number.isFinite(timeDomainBuf[i]) ? timeDomainBuf[i] : 0;
                sum += v * v;
            }
            return Math.sqrt(sum / timeDomainBuf.length);
        }
        if (typeof analyserNode.getByteTimeDomainData === 'function') {
            byteDomainBuf ||= new Uint8Array(timeDomainSize);
            analyserNode.getByteTimeDomainData(byteDomainBuf);
            let sum = 0;
            for (let i = 0; i < byteDomainBuf.length; i++) {
                const norm = (byteDomainBuf[i] - 128) / 128;
                sum += norm * norm;
            }
            return Math.sqrt(sum / byteDomainBuf.length);
        }
        return 0;
    }


    function levelStats() {
        return {
            voicedRmsP70: hist.percentile(0.7),
            voicedRmsP90: hist.percentile(0.9),
            nearFrames: Math.round(nearMs / 20),
            loudFrames: Math.round(loudMs / 20),
            candidateState,
            userLevelRms: Math.max(0, Number(readCfg().userLevelRms) || 0),
            nearFieldMode: normalizeNearFieldMode(readCfg().nearFieldMode)
        };
    }

    function resetCandidate() {
        onsetVoicedMs = 0; candidateMs = 0; nearMs = 0; loudMs = 0; gapMs = 0;
        nearWindowMs = []; candidateNotified = false; hist.reset();
    }

    function discardCandidateAudio() {
        if (recorder && recorder.state === 'recording') {
            discardNextStop = true;
            try { recorder.stop(); } catch { /* ignored */ }
        }
    }

    function rejectCandidate(reason) {
        const stats = levelStats();
        const wasNotified = candidateNotified;
        if (normalizeNearFieldMode(readCfg().nearFieldMode) !== 'off'
            && reason === 'far_voice') {
            // Deadline rejects are not suppressed (often the user's
            // own voice); far TV suppression is brief.
            suppressionGateRms = Math.max(suppressionGateRms, stats.voicedRmsP90 * 1.5);
            suppressionUntil = Math.max(suppressionUntil, Date.now() + 6000);
        }
        resetCandidate();
        discardCandidateAudio();
        onSpeechCandidateRejected({ reason, ...stats });
        if (wasNotified) onSpeechTentativeCancelled({ reason, ...stats });
    }

    function discardCandidate(msg = {}) {
        if (Number.isFinite(msg.suppressGateRms) && msg.suppressGateRms > 0) {
            suppressionGateRms = Math.max(suppressionGateRms, msg.suppressGateRms);
            suppressionUntil = Math.max(suppressionUntil, Date.now() + (Number(msg.suppressMs) || 15000));
        }
        const stats = levelStats();
        const wasNotified = candidateNotified;
        resetCandidate();
        discardCandidateAudio();
        if (wasNotified) onSpeechTentativeCancelled({ ...stats });
        return true;
    }

    function confirmCandidate() {
        if (speaking || candidateMs <= 0) return false;
        speaking = true;
        speechStartedAt = Date.now() - onsetVoicedMs;
        lastVoicedAt = Date.now();
        voicedAccumulatedMs = Math.max(40, onsetVoicedMs);
        if (rolloverTimer) { clearTimeout(rolloverTimer); rolloverTimer = null; }
        onSpeechStart({ noiseFloor: noiseFloorRms, ...levelStats() });
        return true;
    }

    function tickVad() {
        if (disposed) return;
        const liveCfg = readCfg();
        const rms = gateOpen ? measureRms() : 0;
        const now = Date.now(); const dt = lastTickAt > 0 ? Math.min(120, Math.max(20, now - lastTickAt)) : 25; lastTickAt = now;
        onTelemetry({ rms, noiseFloor: noiseFloorRms, speaking, gateOpen, sampleRate: audioContext?.sampleRate || 48000 });

        if (!gateOpen || now < echoSuppressUntil) return;

        const state = interruptible ? 'tts' : (bargeIn ? 'thinking' : 'listening');
        const thresholdScale = interruptible ? 2.1 : (bargeIn ? 1.65 : 1);
        const onsetThresh = Math.max(liveCfg.onsetThresholdMin, noiseFloorRms * liveCfg.noiseMultiplierOnset + 0.0025) * thresholdScale;
        let contThresh = Math.max(liveCfg.continueThresholdMin, noiseFloorRms * liveCfg.noiseMultiplierContinue + 0.0015) * thresholdScale;
        const echoOffset = (interruptible && ttsRefActive) ? Math.min(0.08, ttsRefRms * 0.25) : 0;
        const nearGate = nearFieldGateForState(state, { ...liveCfg, existingThreshold: onsetThresh, echoOffset: echoOffset * 0.5 });
        const mode = normalizeNearFieldMode(liveCfg.nearFieldMode);
        if (mode !== 'off') contThresh = Math.max(contThresh, Math.min(onsetThresh, nearGate * 0.65));
        const entryThresh = mode === 'off' ? onsetThresh
            : Math.max(state === 'listening' ? nearGate : onsetThresh, state !== 'listening' && now < suppressionUntil ? suppressionGateRms : 0);
        const isNear = mode === 'off' ? rms >= contThresh : rms >= nearGate;
        const loudThresh = liveCfg.userLevelRms > 0 ? liveCfg.userLevelRms * 0.7 : nearGate * 2.2;
        const isLoud = rms >= loudThresh;

        if (!speaking) {
            if (rms >= entryThresh || candidateMs > 0) {
                if (candidateMs === 0) { candidateState = state; hist.reset(); }
                candidateMs += dt;
                if (rms >= contThresh) {
                    lastTickVoicedAt = now;
                    onsetVoicedMs += dt;
                    gapMs = 0;
                    hist.add(rms);
                } else {
                    gapMs += dt;
                }
                if (isNear) nearMs += dt;
                if (isLoud) loudMs += dt;
                nearWindowMs.push(isNear ? dt : 0);
                while (nearWindowMs.length > 25) nearWindowMs.shift();
                const nearWindowTotal = nearWindowMs.reduce((a, b) => a + b, 0);
                const near8Total = nearWindowMs.slice(-8).reduce((a, b) => a + b, 0);

                let confirmed;
                if (mode === 'off') {
                    const requiredVoicedMs = (interruptible && ttsRefActive && ttsRefRms > 0.01)
                        ? Math.max(liveCfg.interruptSpeechMs, liveCfg.ttsInterruptSpeechMs || 450)
                        : ((interruptible || bargeIn) ? liveCfg.interruptSpeechMs : liveCfg.minOnsetFrames * 20);
                    confirmed = onsetVoicedMs >= requiredVoicedMs;
                } else if (candidateState === 'listening') confirmed = near8Total >= 80;
                else if (candidateState === 'thinking') confirmed = loudMs >= 160 || nearWindowTotal >= 300;
                else {
                    // Sustained-voice floor always in TTS state: browser
                    // speech has no reference and the neural reference
                    // dips at punctuation pauses.
                    confirmed = (loudMs >= 160 || nearMs >= 280)
                        && onsetVoicedMs >= Math.max(liveCfg.interruptSpeechMs, liveCfg.ttsInterruptSpeechMs || 450);
                }

                const tentativeAtMs = candidateState === 'tts' ? 60 : (candidateState === 'thinking' ? 120 : Infinity);
                if (!confirmed && candidateState !== 'listening' && !candidateNotified && onsetVoicedMs >= tentativeAtMs) {
                    candidateNotified = true;
                    const info = { rms, noiseFloor: noiseFloorRms, nearGate, ...levelStats() };
                    onSpeechTentative(info);
                    onSpeechCandidate(info);
                }
                if (confirmed) {
                    confirmCandidate();
                } else if (mode !== 'off' && candidateState !== 'listening' && candidateMs >= 400 && nearMs < 60) {
                    rejectCandidate('far_voice');
                } else if (mode !== 'off' && candidateState !== 'listening' && candidateMs >= 2500) {
                    rejectCandidate('candidate_deadline');
                } else if (gapMs >= 300 && onsetVoicedMs >= 40) {
                    if (candidateState !== 'listening') rejectCandidate('candidate_ended');
                    else resetCandidate();
                } else if (candidateState === 'listening' && candidateMs >= 500) {
                    resetCandidate();
                }
            } else {
                resetCandidate();
                if (interruptible) {
                    if (rms < noiseFloorRms) noiseFloorRms += 0.05 * (rms - noiseFloorRms);
                } else if (rms >= onsetThresh && rms > noiseFloorRms) {
                    warmupTicks++;
                } else if (warmupTicks < 8) {
                    warmupTicks++;
                    noiseFloorRms = noiseFloorRms * 0.7 + rms * 0.3;
                } else {
                    const alpha = rms > noiseFloorRms ? 0.02 : 0.08;
                    noiseFloorRms += alpha * (rms - noiseFloorRms);
                }
                noiseFloorRms = Math.max(0.0012, Math.min(0.08, noiseFloorRms));
            }
            return;
        }

        if (rms >= contThresh) {
            lastVoicedAt = now;
            voicedAccumulatedMs += dt;
            hist.add(rms);
            if (isNear) nearMs += dt;
        }
        const elapsedMs = now - speechStartedAt;
        const silenceElapsed = now - lastVoicedAt;
        if (silenceElapsed >= liveCfg.endOfSpeechSilenceMs || elapsedMs >= liveCfg.maxUtteranceDurationMs) {
            discardNextStop = voicedAccumulatedMs < liveCfg.minSpeechDurationMs;
            if (recorder && recorder.state === 'recording') {
                try { recorder.stop(); } catch { /* ignored */ }
            }
        }
    }

    function setGate(open, { echoSuppressionMs = 0, interruptible: monitor = false, bargeIn: monitorBargeIn = false } = {}) {
        const nextOpen = Boolean(open);
        const wasInterruptible = interruptible;
        if (gateOpen === nextOpen && !nextOpen) return;
        gateOpen = nextOpen;
        interruptible = Boolean(monitor);
        bargeIn = nextOpen && (monitorBargeIn === true || monitorBargeIn === 'thinking');
        if (!wasInterruptible && interruptible) {
            preInterruptNoiseFloor = noiseFloorRms;
        } else if (wasInterruptible && !interruptible) {
            noiseFloorRms = Math.min(noiseFloorRms, preInterruptNoiseFloor || 0.012);
        }
        if (!nextOpen) {
            resetCandidate();
            speaking = false;
            speechStartedAt = 0;
            voicedAccumulatedMs = 0;
            if (rolloverTimer) { clearTimeout(rolloverTimer); rolloverTimer = null; }
            if (recorder && recorder.state === 'recording') {
                discardNextStop = true;
                try { recorder.stop(); } catch { /* ignored */ }
            }
        } else {
            echoSuppressUntil = echoSuppressionMs > 0 ? Date.now() + echoSuppressionMs : 0;
            startIdleCapture();
        }
    }

    function start() {
        if (disposed) return false;
        if (!RecorderCtor || !stream) return false;
        if (!pollTimer) {
            lastTickAt = Date.now(); pollTimer = setInterval(tickVad, 25);
        }
        if (gateOpen) startIdleCapture();
        return true;
    }

    function flush() {
        if (speaking && recorder && recorder.state === 'recording') {
            discardNextStop = voicedAccumulatedMs < readCfg().minSpeechDurationMs;
            try { recorder.stop(); } catch { /* ignored */ }
        }
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        gateOpen = false;
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (rolloverTimer) { clearTimeout(rolloverTimer); rolloverTimer = null; }
        if (recorder && recorder.state !== 'inactive') {
            discardNextStop = true;
            try { recorder.stop(); } catch { /* ignored */ }
        }
        recorder = null;
        chunks = [];
    }

    function setTtsReference(info = {}) {
        ttsRefActive = info.active === true;
        const nextRms = ttsRefActive && Number.isFinite(info.rms)
            ? Math.max(0, Math.min(1, Number(info.rms))) : 0;
        ttsRefRms = info.ducked === true && ttsRefActive ? Math.max(ttsRefRms, nextRms) : nextRms;
        return true;
    }

    return {
        start,
        setGate,
        setTtsReference,
        discardCandidate,
        confirmCandidate,
        flush,
        dispose,
        isSpeaking: () => speaking
    };
}
