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
        this.endSilenceFrames = Math.max(1, Math.round((Number(opts.endOfSpeechSilenceMs ?? 500)) / FRAME_MS));
        this.maxUtteranceFrames = Math.max(25, Math.round((Number(opts.maxUtteranceDurationMs ?? 60000)) / FRAME_MS));
        this.defaultEchoSuppressionFrames = Math.max(0, Math.round((Number(opts.postTtsEchoSuppressionMs ?? 220)) / FRAME_MS));
        this.minOnsetFrames = Math.max(2, Number(opts.minOnsetFrames ?? 3));
        this.interruptSpeechFrames = Math.max(this.minOnsetFrames, Math.ceil(Number(opts.interruptSpeechMs ?? 200) / FRAME_MS));
        this.ttsInterruptSpeechFrames = Math.max(this.interruptSpeechFrames, Math.ceil(Number(opts.ttsInterruptSpeechMs ?? 450) / FRAME_MS));
        this.interruptible = opts.interruptible === true;
        this.bargeIn = opts.bargeIn === true || opts.bargeIn === 'thinking';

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

        // Adaptive noise floor
        this.noiseFloorRms = 0.003;
        this.preInterruptNoiseFloor = 0.003;
        this.noiseWarmupFrames = 0;

        // Software gating & lifecycle
        this.gateOpen = opts.gateOpen === true;
        this.ttsRefActive = false;
        this.ttsRefRms = 0;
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
        if (!this.gateOpen) {
            this.preSpeechFilled = 0;
            this.preSpeechWriteIdx = 0;
        }
        if (notifyCancelled && hadPendingSpeech) {
            this.port.postMessage({ type: 'speech-cancelled' });
        }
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
        this.tentativeFrames.length = 0;
        this.tentativeVoicedFrames = 0;
        this.tentativeTotalFrames = 0;
        this.tentativeNotified = false;
        this.vadState = 'speaking';
        this.preSpeechFilled = 0;
        this.port.postMessage({
            type: 'speech-start',
            noiseFloor: this.noiseFloorRms
        });
    }

    // Copy current utterance frames for live transcript preview without
    // disturbing VAD state or the eventual commit: frames are copied into
    // a fresh buffer (transferred), utteranceFrames stay untouched.
    postUtteranceSnapshot(requestId = 0) {
        if (this.vadState !== 'speaking' || this.utteranceFrames.length === 0) {
            this.port.postMessage({ type: 'utterance-snapshot', requestId, pcm16: null, durationMs: 0, voicedMs: 0 });
            return;
        }
        const frameCount = this.utteranceFrames.length;
        const pcm16 = new Int16Array(frameCount * this.samplesPerFrame);
        for (let i = 0; i < frameCount; i++) {
            pcm16.set(this.utteranceFrames[i], i * this.samplesPerFrame);
        }
        this.port.postMessage({
            type: 'utterance-snapshot',
            requestId,
            pcm16,
            sampleRate: this.targetSampleRate,
            durationMs: frameCount * FRAME_MS,
            voicedMs: this.utteranceVoicedFrames * FRAME_MS
        }, [pcm16.buffer]);
    }

    commitUtterance(reason = 'silence') {
        const frameCount = this.utteranceFrames.length;
        const voicedFrames = this.utteranceVoicedFrames;
        const durationMs = frameCount * FRAME_MS;
        const voicedMs = voicedFrames * FRAME_MS;
        const meanRms = frameCount > 0 ? this.utteranceEnergySum / frameCount : 0;
        const peak = this.utterancePeak;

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

        let onsetThreshold;
        let continueThreshold;
        if (this.interruptible && this.ttsRefActive) {
            const baseOnset = Math.max(this.onsetThresholdMin, this.noiseFloorRms * this.noiseMultiplierOnset + 0.0025);
            const baseContinue = Math.max(this.continueThresholdMin, this.noiseFloorRms * this.noiseMultiplierContinue + 0.0015);
            const refOffset = Math.min(0.14, this.ttsRefRms * 0.45);
            onsetThreshold = Math.max(baseOnset * 1.25, baseOnset + refOffset);
            continueThreshold = Math.max(baseContinue * 1.25, baseContinue + refOffset * 0.75);
        } else {
            const thresholdScale = this.interruptible ? 2.1 : (this.bargeIn ? 1.65 : 1);
            onsetThreshold = Math.max(this.onsetThresholdMin, this.noiseFloorRms * this.noiseMultiplierOnset + 0.0025) * thresholdScale;
            continueThreshold = Math.max(this.continueThresholdMin, this.noiseFloorRms * this.noiseMultiplierContinue + 0.0015) * thresholdScale;
        }
        // While TTS reference audio is audibly active, require ~450ms
        // sustained voice (vs 200ms) so iPhone speaker echo cannot
        // self-interrupt. During a quiet TTS pause there is little echo to
        // reject, so genuine interjection keeps the faster threshold.
        const requiredOnsetFrames = (this.interruptible && this.ttsRefActive && this.ttsRefRms > 0.01)
            ? this.ttsInterruptSpeechFrames
            : (this.interruptible || this.bargeIn) ? this.interruptSpeechFrames : this.minOnsetFrames;
        // Reject ultra-high static clicks/hiss bursts or flat DC (<3 or >150 ZC per 20ms @ 16kHz -> <75Hz or >3750Hz pure hiss)
        const plausibleSpeechZcr = zeroCrossings >= 2 && zeroCrossings <= 155;

        const isOnsetVoiced = rms >= onsetThreshold && plausibleSpeechZcr;
        const isContinueVoiced = rms >= continueThreshold && (zeroCrossings >= 2 || rms >= onsetThreshold);

        if (this.vadState === 'idle') {
            // Track adaptive noise floor smoothly while listening; prevent TTS bleed from raising noiseFloorRms
            if (!isOnsetVoiced) {
                if (this.interruptible) {
                    if (rms < this.noiseFloorRms) {
                        this.noiseFloorRms += 0.05 * (rms - this.noiseFloorRms);
                    }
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
                this.tentativeFrames.length = 0;
                this.tentativeFrames.push(new Int16Array(frameInt16));
                this.tentativeVoicedFrames = 1;
                this.tentativeTotalFrames = 1;
                this.utteranceEnergySum = rms;
                this.utterancePeak = peak;
            }
        } else if (this.vadState === 'tentative') {
            this.tentativeFrames.push(new Int16Array(frameInt16));
            this.tentativeTotalFrames++;
            this.utteranceEnergySum += rms;
            if (peak > this.utterancePeak) this.utterancePeak = peak;

            if (isContinueVoiced || isOnsetVoiced) {
                this.tentativeVoicedFrames++;
            }

            if (this.tentativeVoicedFrames >= requiredOnsetFrames) {
                this.promoteToSpeaking();
            } else if (this.interruptible && !this.tentativeNotified && this.tentativeVoicedFrames >= this.minOnsetFrames) {
                this.tentativeNotified = true;
                this.port.postMessage({
                    type: 'speech-tentative',
                    rms,
                    noiseFloor: this.noiseFloorRms
                });
            } else if (this.tentativeTotalFrames >= Math.max(7, requiredOnsetFrames + 4)) {
                // Transient click / keyboard tap / cough <60ms rejected cleanly
                if (this.tentativeNotified) {
                    this.port.postMessage({ type: 'speech-tentative-cancelled' });
                }
                for (let i = 0; i < this.tentativeFrames.length; i++) {
                    this.pushPreSpeechFrame(this.tentativeFrames[i]);
                }
                this.resetUtteranceState(false);
            }
        } else if (this.vadState === 'speaking') {
            this.utteranceFrames.push(new Int16Array(frameInt16));
            this.utteranceEnergySum += rms;
            if (peak > this.utterancePeak) this.utterancePeak = peak;

            if (isContinueVoiced) {
                this.utteranceVoicedFrames++;
                this.silenceFrames = 0;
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
