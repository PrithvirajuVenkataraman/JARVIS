/**
 * Converse Mode Audio DSP, WAV Encoding, Adaptive VAD, and MediaRecorder Fallback.
 */

export const CONVERSE_VAD_DEFAULTS = Object.freeze({
    targetSampleRate: 16000,
    frameDurationMs: 20,
    preSpeechBufferMs: 300,
    minSpeechDurationMs: 200,
    // Balanced pause sensitivity (settings labels: fast 0.4s / balanced
    // 0.5s / patient 1.0s — one mapping everywhere; 900ms dominated TTFA).
    endOfSpeechSilenceMs: 500,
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
    ttsInterruptSpeechMs: 450
});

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

        const onsetThresh = Math.max(cfg.onsetThresholdMin, noiseFloorRms * cfg.noiseMultiplierOnset + 0.0025);
        const contThresh = Math.max(cfg.continueThresholdMin, noiseFloorRms * cfg.noiseMultiplierContinue + 0.0015);
        const plausibleZcr = zc >= 2 && zc <= 155;
        const isOnset = rms >= onsetThresh && plausibleZcr;
        const isContinue = rms >= contThresh && (zc >= 2 || rms >= onsetThresh);

        if (vadState === 'idle') {
            if (!isOnset) {
                if (noiseWarmupFrames < 8) {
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
            if (isContinue || isOnset) tentativeVoiced++;
            if (tentativeVoiced >= cfg.minOnsetFrames) {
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
                return { type: 'speech-start', rms, noiseFloor: noiseFloorRms, speaking: true };
            }
            if (tentativeTotal >= 7) {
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
            discardNextStop = false;
            speaking = false;
            speechStartedAt = 0;
            voicedAccumulatedMs = 0;
            onsetVoicedMs = 0;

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

    function tickVad() {
        if (disposed) return;
        const liveCfg = readCfg();
        const rms = gateOpen ? measureRms() : 0;
        const now = Date.now(); const dt = lastTickAt > 0 ? Math.min(120, Math.max(20, now - lastTickAt)) : 25; lastTickAt = now;
        onTelemetry({ rms, noiseFloor: noiseFloorRms, speaking, gateOpen, sampleRate: audioContext?.sampleRate || 48000 });

        if (!gateOpen || now < echoSuppressUntil) return;

        const thresholdScale = interruptible ? 2.8 : (bargeIn ? 1.65 : 1);
        const onsetThresh = Math.max(liveCfg.onsetThresholdMin, noiseFloorRms * liveCfg.noiseMultiplierOnset + 0.0025) * thresholdScale;
        const contThresh = Math.max(liveCfg.continueThresholdMin, noiseFloorRms * liveCfg.noiseMultiplierContinue + 0.0015) * thresholdScale;

        if (!speaking) {
            if (rms >= onsetThresh) {
                lastTickVoicedAt = now;
                onsetVoicedMs += dt;
                // 450ms only while TTS reference is audibly loud (echo
                // rejection), like the worklet; quiet TTS pauses and plain
                // interruptible monitoring keep the fast 200ms breakthrough.
                const requiredVoicedMs = (interruptible && ttsRefActive && ttsRefRms > 0.01)
                    ? Math.max(liveCfg.interruptSpeechMs, liveCfg.ttsInterruptSpeechMs || 450)
                    : liveCfg.interruptSpeechMs;
                if ((interruptible || bargeIn) && onsetVoicedMs < requiredVoicedMs) return;
                speaking = true;
                speechStartedAt = now - onsetVoicedMs;
                lastVoicedAt = now;
                voicedAccumulatedMs = Math.max(40, onsetVoicedMs);
                if (rolloverTimer) { clearTimeout(rolloverTimer); rolloverTimer = null; }
                onSpeechStart({ rms, noiseFloor: noiseFloorRms });
            } else {
                onsetVoicedMs = 0;
                if (interruptible) {
                    if (rms < noiseFloorRms) {
                        noiseFloorRms += 0.05 * (rms - noiseFloorRms);
                    }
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
            onsetVoicedMs = 0;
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
        flush,
        dispose,
        isSpeaking: () => speaking
    };
}
