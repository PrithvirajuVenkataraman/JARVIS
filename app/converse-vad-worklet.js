/* global AudioWorkletProcessor, sampleRate, registerProcessor */
/**
 * JARVIS Converse Mode AudioWorklet Processor.
 * Runs continuous 16 kHz mono PCM framing, adaptive noise-floor tracking,
 * rolling pre-speech ring buffering, hysteresis VAD, and software gating
 * off the main UI thread.
 */

const FRAME_MS = 20;
const TARGET_SAMPLE_RATE = 16000;
const SAMPLES_PER_FRAME = (TARGET_SAMPLE_RATE * FRAME_MS) / 1000; // 320

class ConverseVadProcessor extends AudioWorkletProcessor {
    constructor(options = {}) {
        super();
        const opts = options?.processorOptions || {};
        this.targetSampleRate = TARGET_SAMPLE_RATE;
        this.samplesPerFrame = SAMPLES_PER_FRAME;
        this.sourceSampleRate = Number(opts.sourceSampleRate || (typeof sampleRate === 'number' ? sampleRate : 48000)) || 48000;

        this.preSpeechFramesCount = Math.max(1, Math.round((Number(opts.preSpeechBufferMs ?? 300)) / FRAME_MS));
        this.minSpeechFrames = Math.max(1, Math.round((Number(opts.minSpeechDurationMs ?? 200)) / FRAME_MS));
        this.endSilenceFrames = Math.max(1, Math.round((Number(opts.endOfSpeechSilenceMs ?? 1800)) / FRAME_MS));
        this.maxUtteranceFrames = Math.max(25, Math.round((Number(opts.maxUtteranceDurationMs ?? 60000)) / FRAME_MS));
        this.defaultEchoSuppressionFrames = Math.max(0, Math.round((Number(opts.postTtsEchoSuppressionMs ?? 220)) / FRAME_MS));
        this.minOnsetFrames = Math.max(2, Number(opts.minOnsetFrames ?? 3));
        this.interruptSpeechFrames = Math.max(this.minOnsetFrames, Math.ceil(Number(opts.interruptSpeechMs ?? 200) / FRAME_MS));
        this.ttsInterruptSpeechFrames = Math.max(this.interruptSpeechFrames, Math.ceil(Number(opts.ttsInterruptSpeechMs ?? 450) / FRAME_MS));
        this.interruptible = opts.interruptible === true;
        this.bargeIn = opts.bargeIn === true || opts.bargeIn === 'thinking';
        // Near-field background-voices filter (TV / far people are real
        // speech; only level vs the learned user voice discriminates).
        this.nearFieldMode = opts.nearFieldMode === 'strict' || opts.nearFieldMode === 'off' ? opts.nearFieldMode : 'balanced';
        this.userLevelRms = Math.max(0, Number(opts.userLevelRms) || 0);
        this.nearFieldMarginBoostDb = Math.max(0, Number(opts.nearFieldMarginBoostDb) || 0);
        this.suppressionGateRms = 0;
        this.suppressionFramesRemaining = 0;

        this.onsetThresholdMin = Number(opts.onsetThresholdMin ?? 0.0085);
        this.continueThresholdMin = Number(opts.continueThresholdMin ?? 0.0055);
        this.noiseMultiplierOnset = Number(opts.noiseMultiplierOnset ?? 2.8);
        this.noiseMultiplierContinue = Number(opts.noiseMultiplierContinue ?? 1.9);

        // Pre-allocated resampling & framing state
        this.frameFloat = new Float32Array(this.samplesPerFrame);
        this.scratchInt16 = new Int16Array(this.samplesPerFrame);
        this.frameWriteIndex = 0;
        this.resamplePhase = 0;
        this.prevFiltered = 0;
        this.hpPrevX = 0;
        this.hpPrevY = 0;

        // Pre-allocated circular ring buffer for pre-speech context
        this.preSpeechRing = [];
        for (let i = 0; i < this.preSpeechFramesCount; i++) {
            this.preSpeechRing.push(new Int16Array(this.samplesPerFrame));
        }
        this.preSpeechWriteIdx = 0;
        this.preSpeechFilled = 0;

        // Active utterance state (stores reusable fixed-size Int16Array frames)
        this.tentativeFrames = [];
        this.utteranceFrames = [];
        this.vadState = 'idle'; // 'idle' | 'tentative' | 'speaking'
        this.tentativeVoicedFrames = 0;
        this.tentativeTotalFrames = 0;
        this.tentativeNotified = false;
        this.utteranceVoicedFrames = 0;
        this.silenceFrames = 0;
        this.utteranceEnergySum = 0;
        this.utterancePeak = 0;
        this.tentativeNearFrames = 0;
        this.tentativeLoudFrames = 0;
        this.tentativeGapFrames = 0;
        this.nearWindow = [];
        this.candidateNotified = false;
        this.candidateState = 'listening';
        // Log-bin histogram of voiced-frame RMS for p70/p90 level stats.
        this.histBins = new Uint32Array(48);
        this.histCount = 0;

        // Adaptive noise floor
        this.noiseFloorRms = 0.003;
        this.preInterruptNoiseFloor = 0.003;
        this.noiseWarmupFrames = 0;

        // Software gating & lifecycle
        this.gateOpen = opts.gateOpen === true;
        this.ttsRefActive = false;
        this.ttsRefRms = 0;
        // Decaying peak reference: the instantaneous level dips near
        // zero at semicolon/colon pauses; the peak keeps the longer
        // sustained-voice floor armed across the pause.
        this.ttsRefPeakRms = 0;
        this.echoSuppressRemaining = 0;
        this.disposed = false;
        this.telemetryFrameCounter = 0;
        this.totalFramesProcessed = 0;

        this.port.onmessage = event => {
            const msg = event?.data;
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'gate') {
                const nextOpen = msg.open === true;
                const wasOpen = this.gateOpen;
                const wasInterruptible = this.interruptible;
                const modeChanged = this.interruptible !== (msg.interruptible === true);
                const suppressMs = Number(msg.echoSuppressionMs ?? 0);
                this.gateOpen = nextOpen;
                this.interruptible = nextOpen && msg.interruptible === true;
                this.bargeIn = nextOpen && (msg.bargeIn === true || msg.bargeIn === 'thinking');
                if (!wasInterruptible && this.interruptible) {
                    this.preInterruptNoiseFloor = Math.min(0.025, this.noiseFloorRms);
                } else if (wasInterruptible && !this.interruptible) {
                    this.noiseFloorRms = Math.min(0.025, this.noiseFloorRms, this.preInterruptNoiseFloor || 0.012);
                }
                if (!nextOpen) {
                    this.resetUtteranceState(true);
                    this.echoSuppressRemaining = 0;
                } else {
                    if (!wasOpen || (modeChanged && !msg.preserveSpeech)) this.resetUtteranceState(false);
                    if (msg.echoSuppressionMs !== undefined || !wasOpen) {
                        this.echoSuppressRemaining = suppressMs > 0
                            ? Math.max(0, Math.round(suppressMs / FRAME_MS))
                            : 0;
                    }
                }
            } else if (msg.type === 'config' || msg.type === 'configure') {
                if (Number.isFinite(msg.preSpeechBufferMs)) {
                    this.preSpeechFramesCount = Math.max(1, Math.round(msg.preSpeechBufferMs / FRAME_MS));
                }
                if (Number.isFinite(msg.minSpeechDurationMs)) {
                    this.minSpeechFrames = Math.max(1, Math.round(msg.minSpeechDurationMs / FRAME_MS));
                }
                if (Number.isFinite(msg.endOfSpeechSilenceMs)) {
                    this.endSilenceFrames = Math.max(1, Math.round(msg.endOfSpeechSilenceMs / FRAME_MS));
                }
                if (Number.isFinite(msg.maxUtteranceDurationMs)) {
                    this.maxUtteranceFrames = Math.max(25, Math.round(msg.maxUtteranceDurationMs / FRAME_MS));
                }
                if (Number.isFinite(msg.postTtsEchoSuppressionMs)) {
                    this.defaultEchoSuppressionFrames = Math.max(0, Math.round(msg.postTtsEchoSuppressionMs / FRAME_MS));
                }
                if (Number.isFinite(msg.onsetThresholdMin)) {
                    this.onsetThresholdMin = msg.onsetThresholdMin;
                }
                if (msg.nearFieldMode === 'balanced' || msg.nearFieldMode === 'strict' || msg.nearFieldMode === 'off') {
                    this.nearFieldMode = msg.nearFieldMode;
                }
                if (Number.isFinite(msg.userLevelRms)) this.userLevelRms = Math.max(0, msg.userLevelRms);
                if (Number.isFinite(msg.nearFieldMarginBoostDb)) {
                    this.nearFieldMarginBoostDb = Math.max(0, msg.nearFieldMarginBoostDb);
                }
            } else if (msg.type === 'discard-utterance') {
                this.discardCandidate(msg);
            } else if (msg.type === 'confirm-candidate') {
                if (this.vadState === 'tentative') this.promoteToSpeaking();
            } else if (msg.type === 'snapshot') {
                this.postUtteranceSnapshot(msg.requestId);
            } else if (msg.type === 'flush') {
                if (this.vadState === 'speaking' && this.utteranceVoicedFrames >= this.minSpeechFrames) {
                    this.commitUtterance('manual_flush');
                } else {
                    this.resetUtteranceState(true);
                }
            } else if (msg.type === 'tts-reference') {
                this.ttsRefActive = msg.active === true;
                const nextRefRms = this.ttsRefActive && Number.isFinite(msg.rms)
                    ? Math.max(0, Math.min(1, Number(msg.rms)))
                    : 0;
                // Ducking must not lower the echo reference: that feedback
                // loop let speaker echo cross the lowered threshold and
                // promote itself into a barge-in that cancelled the reply.
                this.ttsRefRms = msg.ducked === true && this.ttsRefActive
                    ? Math.max(this.ttsRefRms, nextRefRms)
                    : nextRefRms;
                this.ttsRefPeakRms = this.ttsRefActive
                    ? Math.max(this.ttsRefPeakRms, this.ttsRefRms) : 0;
            } else if (msg.type === 'reset-noise') {
                this.noiseFloorRms = 0.003;
                this.noiseWarmupFrames = 0;
            } else if (msg.type === 'dispose') {
                this.disposed = true;
                this.resetUtteranceState(false);
            }
        };
    }

    resetUtteranceState(notifyCancelled = false) {
        const hadPendingSpeech = this.vadState === 'speaking';
        this.vadState = 'idle';
        this.tentativeFrames.length = 0;
        this.utteranceFrames.length = 0;
        this.tentativeVoicedFrames = 0;
        this.tentativeTotalFrames = 0;
        this.tentativeNotified = false;
        this.utteranceVoicedFrames = 0;
        this.silenceFrames = 0;
        this.utteranceEnergySum = 0;
        this.utterancePeak = 0;
        this.tentativeNearFrames = 0;
        this.tentativeLoudFrames = 0;
        this.tentativeGapFrames = 0;
        this.nearWindow = [];
        this.candidateNotified = false;
        this.candidateState = 'listening';
        // Log-bin histogram of voiced-frame RMS for p70/p90 level stats.
        this.histBins = new Uint32Array(48);
        this.histCount = 0;
        if (!this.gateOpen) {
            this.preSpeechFilled = 0;
            this.preSpeechWriteIdx = 0;
        }
        if (notifyCancelled && hadPendingSpeech) {
            this.port.postMessage({ type: 'speech-cancelled' });
        }
    }


    stateName() {
        return this.interruptible ? 'tts' : (this.bargeIn ? 'thinking' : 'listening');
    }

    nearGateFor(state, existingThreshold, echoOffset = 0) {
        if (this.nearFieldMode === 'off') return existingThreshold;
        const tables = {
            balanced: { listening: [0.016, 14], thinking: [0.024, 11], tts: [0.028, 10] },
            strict: { listening: [0.024, 10], thinking: [0.034, 8], tts: [0.040, 7] }
        };
        const [floor, margin] = tables[this.nearFieldMode][state] || tables[this.nearFieldMode].listening;
        const learned = this.userLevelRms > 0
            ? this.userLevelRms / Math.pow(10, (margin + this.nearFieldMarginBoostDb) / 20) : 0;
        return Math.max(floor, learned, existingThreshold) + (state === 'tts' ? echoOffset : 0);
    }

    histAdd(rms) {
        if (!(rms > 0)) return;
        const logMin = Math.log(0.002);
        const logStep = (Math.log(0.5) - logMin) / 48;
        const idx = Math.max(0, Math.min(47, Math.floor((Math.log(Math.max(0.002, rms)) - logMin) / logStep)));
        this.histBins[idx] += 1;
        this.histCount += 1;
    }

    histPercentile(p) {
        if (!this.histCount) return 0;
        const logMin = Math.log(0.002);
        const logStep = (Math.log(0.5) - logMin) / 48;
        const target = Math.max(1, Math.ceil(p * this.histCount));
        let seen = 0;
        for (let i = 0; i < 48; i++) {
            seen += this.histBins[i];
            if (seen >= target) return Math.exp(logMin + (i + 0.5) * logStep);
        }
        return 0.5;
    }

    levelStats() {
        return {
            voicedRmsP70: this.histPercentile(0.7),
            voicedRmsP90: this.histPercentile(0.9),
            nearFrames: this.tentativeNearFrames,
            loudFrames: this.tentativeLoudFrames,
            candidateState: this.candidateState,
            userLevelRms: this.userLevelRms,
            nearFieldMode: this.nearFieldMode
        };
    }

    discardCandidate(msg = {}) {
        const stats = this.levelStats();
        if (Number.isFinite(msg.suppressGateRms) && msg.suppressGateRms > 0) {
            this.suppressionGateRms = Math.max(this.suppressionGateRms, msg.suppressGateRms);
            this.suppressionFramesRemaining = Math.max(this.suppressionFramesRemaining,
                Math.round((Number(msg.suppressMs) || 15000) / FRAME_MS));
        }
        const wasNotified = this.tentativeNotified || this.candidateNotified;
        this.resetUtteranceState(false);
        if (wasNotified) this.port.postMessage({ type: 'speech-tentative-cancelled', ...stats });
    }

    rejectCandidate(reason) {
        const stats = this.levelStats();
        const wasNotified = this.tentativeNotified || this.candidateNotified;
        if (this.nearFieldMode !== 'off' && reason === 'far_voice') {
            // Far-voice suppression: same-level TV cannot re-duck/retry
            // for a few seconds; the near user (louder) still clears it.
            // A candidate_deadline reject is NOT suppressed: it is often
            // the user's own voice awaiting a partial verdict, and
            // suppressing that level blocked every retry.
            this.suppressionGateRms = Math.max(this.suppressionGateRms, stats.voicedRmsP90 * 1.5);
            this.suppressionFramesRemaining = Math.max(this.suppressionFramesRemaining, Math.round(6000 / FRAME_MS));
        }
        this.resetUtteranceState(false);
        this.port.postMessage({ type: 'speech-candidate-rejected', reason, ...stats });
        if (wasNotified) this.port.postMessage({ type: 'speech-tentative-cancelled', reason, ...stats });
    }

    pushPreSpeechFrame(int16Frame) {
        this.preSpeechRing[this.preSpeechWriteIdx].set(int16Frame);
        this.preSpeechWriteIdx = (this.preSpeechWriteIdx + 1) % this.preSpeechFramesCount;
        if (this.preSpeechFilled < this.preSpeechFramesCount) {
            this.preSpeechFilled++;
        }
    }

    promoteToSpeaking() {
        const ringCount = this.preSpeechFilled;
        const startIdx = (this.preSpeechWriteIdx - ringCount + this.preSpeechFramesCount) % this.preSpeechFramesCount;
        for (let i = 0; i < ringCount; i++) {
            const copy = new Int16Array(this.samplesPerFrame);
            copy.set(this.preSpeechRing[(startIdx + i) % this.preSpeechFramesCount]);
            this.utteranceFrames.push(copy);
        }
        for (let i = 0; i < this.tentativeFrames.length; i++) {
            this.utteranceFrames.push(this.tentativeFrames[i]);
        }
        this.utteranceVoicedFrames = this.tentativeVoicedFrames;
        this.silenceFrames = 0;
        const stats = this.levelStats();
        this.tentativeFrames.length = 0;
        this.tentativeVoicedFrames = 0;
        this.tentativeTotalFrames = 0;
        this.tentativeNotified = false;
        this.candidateNotified = false;
        this.vadState = 'speaking';
        this.preSpeechFilled = 0;
        this.port.postMessage({
            type: 'speech-start',
            noiseFloor: this.noiseFloorRms,
            ...stats
        });
    }

    // Copy current utterance frames for live transcript preview without
    // disturbing VAD state or the eventual commit: frames are copied into
    // a fresh buffer (transferred), utteranceFrames stay untouched.
    postUtteranceSnapshot(requestId = 0) {
        const frames = this.vadState === 'speaking' ? this.utteranceFrames
            : (this.vadState === 'tentative' ? this.tentativeFrames : []);
        if (!frames.length) {
            this.port.postMessage({ type: 'utterance-snapshot', requestId, pcm16: null, durationMs: 0, voicedMs: 0, ...this.levelStats() });
            return;
        }
        const frameCount = frames.length;
        const pcm16 = new Int16Array(frameCount * this.samplesPerFrame);
        for (let i = 0; i < frameCount; i++) {
            pcm16.set(frames[i], i * this.samplesPerFrame);
        }
        const voicedFrames = this.vadState === 'speaking' ? this.utteranceVoicedFrames : this.tentativeVoicedFrames;
        this.port.postMessage({
            type: 'utterance-snapshot',
            requestId,
            pcm16,
            sampleRate: this.targetSampleRate,
            durationMs: frameCount * FRAME_MS,
            voicedMs: voicedFrames * FRAME_MS,
            ...this.levelStats()
        }, [pcm16.buffer]);
    }

    commitUtterance(reason = 'silence') {
        const frameCount = this.utteranceFrames.length;
        const voicedFrames = this.utteranceVoicedFrames;
        const durationMs = frameCount * FRAME_MS;
        const voicedMs = voicedFrames * FRAME_MS;
        const meanRms = frameCount > 0 ? this.utteranceEnergySum / frameCount : 0;
        const peak = this.utterancePeak;
        const stats = this.levelStats();

        if (voicedFrames < this.minSpeechFrames || frameCount === 0 || peak < 0.008) {
            this.resetUtteranceState(false);
            this.port.postMessage({
                type: 'speech-rejected',
                reason: 'below_min_duration',
                durationMs,
                voicedMs
            });
            return;
        }

        const totalSamples = frameCount * this.samplesPerFrame;
        const pcm16 = new Int16Array(totalSamples);
        for (let i = 0; i < frameCount; i++) {
            pcm16.set(this.utteranceFrames[i], i * this.samplesPerFrame);
        }

        this.resetUtteranceState(false);
        this.port.postMessage({
            type: 'speech-segment',
            pcm16,
            sampleRate: this.targetSampleRate,
            durationMs,
            voicedMs,
            meanRms,
            peak,
            ...stats,
            noiseFloor: this.noiseFloorRms,
            reason
        }, [pcm16.buffer]);
    }

    processFrame20ms() {
        this.totalFramesProcessed++;

        let sumSq = 0;
        let peak = 0;
        let zeroCrossings = 0;
        let prevSign = 0;
        const frameInt16 = this.scratchInt16;

        for (let i = 0; i < this.samplesPerFrame; i++) {
            const rawSample = this.frameFloat[i];
            const raw = Number.isFinite(rawSample) ? rawSample : 0;
            // 1st-order DC & sub-bass hum high-pass filter
            const hp = raw - this.hpPrevX + 0.992 * this.hpPrevY;
            this.hpPrevX = raw;
            this.hpPrevY = hp;

            const clamped = Math.max(-1, Math.min(1, hp));
            sumSq += clamped * clamped;
            const abs = clamped < 0 ? -clamped : clamped;
            if (abs > peak) peak = abs;

            const sign = clamped >= 0 ? 1 : -1;
            if (i > 0 && sign !== prevSign) zeroCrossings++;
            prevSign = sign;

            frameInt16[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
        }

        const rms = Number.isFinite(sumSq) ? Math.sqrt(Math.max(0, sumSq) / this.samplesPerFrame) : 0;

        // Software gate closed: discard everything silently to enforce half-duplex isolation
        if (!this.gateOpen) {
            this.telemetryFrameCounter++;
            if (this.telemetryFrameCounter >= 2) {
                this.telemetryFrameCounter = 0;
                this.port.postMessage({
                    type: 'telemetry',
                    rms: 0,
                    noiseFloor: this.noiseFloorRms,
                    speaking: false,
                    gateOpen: false,
                    framesProcessed: this.totalFramesProcessed
                });
            }
            return;
        }

        // Post-TTS echo suppression window: adapt background floor but suppress speech onset
        if (this.echoSuppressRemaining > 0) {
            this.echoSuppressRemaining--;
            this.pushPreSpeechFrame(frameInt16);
            this.telemetryFrameCounter++;
            if (this.telemetryFrameCounter >= 2) {
                this.telemetryFrameCounter = 0;
                this.port.postMessage({
                    type: 'telemetry',
                    rms,
                    noiseFloor: this.noiseFloorRms,
                    speaking: false,
                    gateOpen: true,
                    framesProcessed: this.totalFramesProcessed
                });
            }
            return;
        }

        if (this.ttsRefActive) {
            this.ttsRefPeakRms = Math.max(this.ttsRefPeakRms * 0.98, this.ttsRefRms);
        } else this.ttsRefPeakRms = 0;
        let onsetThreshold;
        let continueThreshold;
        let echoOffset = 0;
        let nearExistingThreshold;
        if (this.interruptible && this.ttsRefActive) {
            const baseOnset = Math.max(this.onsetThresholdMin, this.noiseFloorRms * this.noiseMultiplierOnset + 0.0025);
            const baseContinue = Math.max(this.continueThresholdMin, this.noiseFloorRms * this.noiseMultiplierContinue + 0.0015);
            // The reference is the output signal level, not the mic echo
            // level (speaker-to-mic attenuation is large); 0.45x made
            // the onset unreachable for normal-volume interruptions.
            echoOffset = Math.min(0.08, this.ttsRefRms * 0.25);
            onsetThreshold = Math.max(baseOnset * 1.25, baseOnset + echoOffset);
            continueThreshold = Math.max(baseContinue * 1.25, baseContinue + echoOffset * 0.75);
            // nearGateFor adds echoOffset itself; passing the already
            // echo-raised onset double-counted it and near frames
            // became nearly impossible while TTS was loud.
            nearExistingThreshold = baseOnset;
        } else {
            const thresholdScale = this.interruptible ? 2.1 : (this.bargeIn ? 1.65 : 1);
            onsetThreshold = Math.max(this.onsetThresholdMin, this.noiseFloorRms * this.noiseMultiplierOnset + 0.0025) * thresholdScale;
            continueThreshold = Math.max(this.continueThresholdMin, this.noiseFloorRms * this.noiseMultiplierContinue + 0.0015) * thresholdScale;
            nearExistingThreshold = onsetThreshold;
        }
        const state = this.stateName();
        // Near frames use half the echo offset: mic RMS is the
        // combined user+echo level, so requiring user level plus
        // the full echo offset on top was unreachable.
        const nearGate = this.nearGateFor(state, nearExistingThreshold, echoOffset * 0.5);
        if (this.nearFieldMode !== 'off') {
            // Continue hysteresis at nearGate x 0.65: brief level dips in
            // near speech do not drop the utterance, far level cannot
            // sustain it either.
            continueThreshold = Math.max(continueThreshold, Math.min(onsetThreshold, nearGate * 0.65));
        }
        if (this.suppressionFramesRemaining > 0) this.suppressionFramesRemaining--;
        const suppressionGate = this.suppressionFramesRemaining > 0 ? this.suppressionGateRms : 0;
        // Listening onset is the near gate itself. In thinking/TTS the
        // legacy onset opens a *candidate* (duck/hold only); confirmation
        // requires sustained near frames, so far TV never cancels.
        const entryThreshold = this.nearFieldMode === 'off'
            ? onsetThreshold
            : Math.max(state === 'listening' ? nearGate : onsetThreshold, state === 'listening' ? 0 : suppressionGate);
        const requiredOnsetFrames = (this.interruptible && this.ttsRefActive && this.ttsRefPeakRms > 0.01)
            ? this.ttsInterruptSpeechFrames
            : (this.interruptible || this.bargeIn) ? this.interruptSpeechFrames : this.minOnsetFrames;
        const plausibleSpeechZcr = zeroCrossings >= 2 && zeroCrossings <= 155;
        const isOnsetVoiced = rms >= entryThreshold && plausibleSpeechZcr;
        const isContinueVoiced = rms >= continueThreshold && (zeroCrossings >= 2 || rms >= onsetThreshold);
        const isNearFrame = this.nearFieldMode === 'off'
            ? isContinueVoiced
            : (rms >= nearGate && plausibleSpeechZcr);
        const loudThreshold = this.userLevelRms > 0 ? this.userLevelRms * 0.7 : nearGate * 2.2;
        const isLoudFrame = rms >= loudThreshold && plausibleSpeechZcr;

        if (this.vadState === 'idle') {
            if (!isOnsetVoiced) {
                if (this.interruptible) {
                    if (rms < this.noiseFloorRms) {
                        this.noiseFloorRms += 0.05 * (rms - this.noiseFloorRms);
                    }
                } else if (rms >= onsetThreshold && rms > this.noiseFloorRms) {
                    // Speech-level audio blocked by the near/suppression
                    // gate must not be learned as the noise floor, or the
                    // next near utterance can never clear onset.
                    this.noiseWarmupFrames++;
                } else if (this.noiseWarmupFrames < 8) {
                    this.noiseWarmupFrames++;
                    this.noiseFloorRms = this.noiseFloorRms * 0.7 + rms * 0.3;
                } else {
                    const alpha = rms > this.noiseFloorRms ? 0.015 : 0.08;
                    this.noiseFloorRms += alpha * (rms - this.noiseFloorRms);
                }
                this.noiseFloorRms = Math.max(0.0012, Math.min(0.08, this.noiseFloorRms));
                this.pushPreSpeechFrame(frameInt16);
            } else {
                this.vadState = 'tentative';
                this.candidateState = state;
                this.tentativeFrames.length = 0;
                this.tentativeFrames.push(new Int16Array(frameInt16));
                this.tentativeVoicedFrames = 1;
                this.tentativeTotalFrames = 1;
                this.tentativeNearFrames = isNearFrame ? 1 : 0;
                this.tentativeLoudFrames = isLoudFrame ? 1 : 0;
                this.tentativeGapFrames = 0;
                this.nearWindow = [isNearFrame];
                this.histBins.fill(0); this.histCount = 0;
                this.histAdd(rms);
                this.utteranceEnergySum = rms;
                this.utterancePeak = peak;
            }
        } else if (this.vadState === 'tentative') {
            this.tentativeFrames.push(new Int16Array(frameInt16));
            this.tentativeTotalFrames++;
            this.utteranceEnergySum += rms;
            if (peak > this.utterancePeak) this.utterancePeak = peak;
            const voiced = isContinueVoiced || isOnsetVoiced;
            if (voiced) {
                this.tentativeVoicedFrames++;
                this.tentativeGapFrames = 0;
                this.histAdd(rms);
            } else {
                this.tentativeGapFrames++;
            }
            if (isNearFrame) this.tentativeNearFrames++;
            if (isLoudFrame) this.tentativeLoudFrames++;
            this.nearWindow.push(isNearFrame);
            if (this.nearWindow.length > 25) this.nearWindow.shift();
            const nearInWindow = this.nearWindow.filter(Boolean).length;
            const nearIn8 = this.nearWindow.slice(-8).filter(Boolean).length;
            const candState = this.candidateState;

            let confirmed;
            if (this.nearFieldMode === 'off') {
                confirmed = this.tentativeVoicedFrames >= requiredOnsetFrames;
            } else if (candState === 'listening') {
                confirmed = nearIn8 >= 4;
            } else if (candState === 'thinking') {
                confirmed = this.tentativeLoudFrames >= 8 || nearInWindow >= 15;
            } else {
                // 450ms sustained-voice floor always in TTS state:
                // browser speech has no reference signal and the neural
                // reference dips at semicolon/colon pauses, so loud
                // speaker echo alone must never promote itself.
                confirmed = (this.tentativeLoudFrames >= 8 || this.tentativeNearFrames >= 14)
                    && this.tentativeVoicedFrames >= this.ttsInterruptSpeechFrames;
            }

            const tentativeAt = candState === 'tts' ? 3 : (candState === 'thinking' ? 6 : Infinity);
            if (!confirmed && candState !== 'listening' && !this.candidateNotified
                && this.tentativeVoicedFrames >= tentativeAt) {
                this.candidateNotified = true;
                this.tentativeNotified = true;
                const info = { rms, noiseFloor: this.noiseFloorRms, nearGate, ...this.levelStats() };
                this.port.postMessage({ type: 'speech-tentative', ...info });
                this.port.postMessage({ type: 'speech-candidate', ...info });
            }

            if (confirmed) {
                this.promoteToSpeaking();
            } else if (this.nearFieldMode !== 'off' && candState !== 'listening'
                && this.tentativeTotalFrames >= 20 && this.tentativeNearFrames < 3) {
                this.rejectCandidate('far_voice');
            } else if (this.nearFieldMode !== 'off' && candState !== 'listening'
                && this.tentativeTotalFrames >= 125) {
                // 2.5s: long enough for the controller's partial-STT
                // verdict to confirm a genuine interruption.
                this.rejectCandidate('candidate_deadline');
            } else if (this.tentativeGapFrames >= 15 && this.tentativeVoicedFrames >= 2) {
                // 300ms inter-word pause tolerance: 120ms rejected
                // natural "wait... stop that" phrasing mid-candidate.
                // Burst ended unconfirmed (click/cough/short far phrase):
                // restore duck, generation was never cancelled.
                if (candState !== 'listening') this.rejectCandidate('candidate_ended');
                else {
                    for (let i = 0; i < this.tentativeFrames.length; i++) this.pushPreSpeechFrame(this.tentativeFrames[i]);
                    this.resetUtteranceState(false);
                }
            } else if (this.nearFieldMode === 'off'
                && this.tentativeTotalFrames >= Math.max(7, requiredOnsetFrames + 4)) {
                if (this.tentativeNotified) this.port.postMessage({ type: 'speech-tentative-cancelled' });
                for (let i = 0; i < this.tentativeFrames.length; i++) this.pushPreSpeechFrame(this.tentativeFrames[i]);
                this.resetUtteranceState(false);
            } else if (candState === 'listening' && this.tentativeTotalFrames >= 25) {
                for (let i = 0; i < this.tentativeFrames.length; i++) this.pushPreSpeechFrame(this.tentativeFrames[i]);
                this.resetUtteranceState(false);
            }
        } else if (this.vadState === 'speaking') {
            this.utteranceFrames.push(new Int16Array(frameInt16));
            this.utteranceEnergySum += rms;
            if (peak > this.utterancePeak) this.utterancePeak = peak;
            if (isContinueVoiced) {
                this.utteranceVoicedFrames++;
                this.silenceFrames = 0;
                this.histAdd(rms);
                if (isNearFrame) this.tentativeNearFrames++;
            } else {
                this.silenceFrames++;
            }
            if (this.utteranceFrames.length >= this.maxUtteranceFrames) {
                this.commitUtterance('max_duration');
            } else if (this.silenceFrames >= this.endSilenceFrames) {
                this.commitUtterance('silence');
            }
        }

        this.telemetryFrameCounter++;
        if (this.telemetryFrameCounter >= 2) {
            this.telemetryFrameCounter = 0;
            this.port.postMessage({
                type: 'telemetry',
                rms,
                noiseFloor: this.noiseFloorRms,
                speaking: this.vadState === 'speaking',
                gateOpen: true,
                framesProcessed: this.totalFramesProcessed
            });
        }
    }

    process(inputs) {
        if (this.disposed) return false;
        const input = inputs?.[0];
        if (!input || input.length === 0) return true;

        const ch0 = input[0];
        if (!ch0 || ch0.length === 0) return true;

        const channels = input.length;
        const step = this.sourceSampleRate / this.targetSampleRate;
        const sampleCount = ch0.length;

        while (this.resamplePhase < sampleCount) {
            const idx0 = Math.floor(this.resamplePhase);
            const idx1 = Math.min(idx0 + 1, sampleCount - 1);
            const frac = this.resamplePhase - idx0;

            let s0 = Number.isFinite(ch0[idx0]) ? ch0[idx0] : 0;
            let s1 = Number.isFinite(ch0[idx1]) ? ch0[idx1] : 0;
            if (channels > 1) {
                for (let c = 1; c < channels; c++) {
                    const c0 = input[c][idx0];
                    const c1 = input[c][idx1];
                    if (Number.isFinite(c0)) s0 += c0;
                    if (Number.isFinite(c1)) s1 += c1;
                }
                s0 /= channels;
                s1 /= channels;
            }

            const sample = s0 + (s1 - s0) * frac;
            this.frameFloat[this.frameWriteIndex++] = sample;

            if (this.frameWriteIndex >= this.samplesPerFrame) {
                this.frameWriteIndex = 0;
                this.processFrame20ms();
            }

            this.resamplePhase += step;
        }
        this.resamplePhase -= sampleCount;
        return true;
    }
}

registerProcessor('converse-vad-processor', ConverseVadProcessor);
