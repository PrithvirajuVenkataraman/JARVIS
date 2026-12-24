import { serializeRequestPayload, isPayloadTooLarge } from './request-payload.js';
import { blobToBase64, encodePcm16ToWav, CONVERSE_VAD_DEFAULTS } from './converse-audio-pipeline.js?v=2.4.3';
import { createConverseAudioSession } from './converse-audio-session.js?v=2.4.3';

const DEFAULT_STT_TIMEOUT_MS = 18000;
const MAX_SEGMENTS_PER_TURN = 3;
const BACKCHANNEL_ONLY_RE = /^(?:yeah|yep|yup|yes|uh[\s-]?huh|mm[\s-]?hmm+|mhm+|hmm+|hm+|ok(?:ay)?|right|sure|got\s+it|aha|ah|oh|i\s+see|alright|cool|nice|great)[.!,\s]*$/i;

export function isBackchannelOnlyTranscript(text = '') {
    const trimmed = String(text || '').trim();
    if (!trimmed || trimmed.length > 24) return false;
    return BACKCHANNEL_ONLY_RE.test(trimmed);
}

export function parseRetryAfterMs(headerValue, fallbackMs = 2500) {
    const raw = String(headerValue ?? '').trim();
    if (!raw) return fallbackMs;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(15000, Math.max(1000, Math.round(seconds * 1000)));
    }
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) {
        return Math.min(15000, Math.max(1000, dateMs - Date.now()));
    }
    return fallbackMs;
}

/**
 * Single authoritative Converse Mode controller.
 * Replaces SpeechRecognition restart loops with a persistent Web Audio session,
 * adaptive VAD segmentation, validated /api/stt uploads, and state-machine ownership.
 */
export function createConverseController(options = {}) {
    const callbacks = {
        onInterim: options.onInterim || (() => {}),
        onFinal: options.onFinal || (() => {}),
        onState: options.onState || (() => {}),
        onError: options.onError || (() => {}),
        onCaptureStream: options.onCaptureStream || (() => {}),
        onTelemetry: options.onTelemetry || (() => {})
    };

    const getStateMachine = () => options.stateMachine || globalThis.JarvisInteractionState || null;
    const cleanTranscript = options.cleanTranscript || (text => String(text || '').trim());
    const hasSpeechContent = options.isGenuineSpeech || (text => Boolean(String(text || '').trim()));
    const fetchImpl = options.fetch || globalThis.fetch;

    let language = options.language || 'en-US';
    let converseEnabled = false;
    let muted = false;
    let recovering = false;
    let recoveryMessage = '';
    let sttTranscribing = false;
    let sttAbortController = null;
    let rateLimitCooldownUntil = 0;
    let cooldownTimer = null;
    let localSessionSeq = 0;
    let localTurnSeq = 0;
    let lastSpeechEndedAt = 0;
    let lastResumptionLatencyMs = null;
    let lastSttLatencyMs = null;
    let lastErrorMessage = '';
    let monitoringInterruption = false;
    let capturingInterruption = false;
    let tentativeSoftPaused = false;
    let ttsActive = false;
    let monitoringInterruptible = false;
    let pendingFragment = '';
    let pendingFragmentTimer = null;
    let continuationInProgress = false;
    let notifyContinuation = null;
    const bufferedSegments = [];
    const continuationGraceMs = Math.max(0, Math.min(1800, Number(options.continuationGraceMs ?? 950)));
    // Live transcript preview (chat-window bubble): chunked Whisper
    // partials from worklet snapshots while the user is speaking.
    const previewConfig = {
        enabled: options.previewEnabled !== false,
        firstMs: Math.max(100, Number(options.previewFirstMs ?? 800)),
        intervalMs: Math.max(200, Number(options.previewIntervalMs ?? 1200)),
        longIntervalMs: Math.max(200, Number(options.previewLongIntervalMs ?? 2000)),
        longAfterMs: Math.max(1000, Number(options.previewLongAfterMs ?? 10000)),
        maxMs: Math.max(2000, Number(options.previewMaxMs ?? 20000)),
        fetchTimeoutMs: Math.max(1000, Number(options.previewFetchTimeoutMs ?? 6000))
    };
    let previewDisabled = false;
    let previewUtteranceId = 0;
    let previewSeq = 0;
    let previewTimer = null;
    let previewAbort = null;
    let previewActive = false;
    let previewStartedAt = 0;
    let resumeRetryTimer = null;
    let resumeRetryAttempt = 0;
    const evaluateCompleteness = typeof options.evaluateTurnCompleteness === 'function' ? options.evaluateTurnCompleteness : null;

    function clearPendingFragment() {
        if (pendingFragmentTimer) {
            clearTimeout(pendingFragmentTimer);
            pendingFragmentTimer = null;
        }
        pendingFragment = '';
    }

    function shouldHoldHumanPause(text = '') {
        const trimmed = String(text || '').trim();
        if (/[?!]$/u.test(trimmed)) return false;
        const wordsOnly = trimmed.replace(/[.,…]+$/u, '').trimEnd();
        if (!wordsOnly) return false;
        const endsWithIncompleteConnector = /\s/.test(wordsOnly) && /\b(?:and|or|but|so|because|since|while|though|although|if|when|where|which|who|whom|whose|that|about|for|from|with|into|onto|to|of|in|on|at|between|versus|vs|like|actually|mean)$/i.test(wordsOnly);
        const endsWithOpenLeadIn = /(?:[,\u2026]|\.{3})$/u.test(trimmed) || /^(?:wait|sorry|actually|no)[,\s]+(?:i\s+mean|actually|wait)$/i.test(wordsOnly);
        if (!endsWithIncompleteConnector && !endsWithOpenLeadIn) return false;
        return evaluateCompleteness ? evaluateCompleteness(wordsOnly)?.isComplete !== true : true;
    }

    const postTtsEchoSuppressionMs = Number(
        options.vad?.postTtsEchoSuppressionMs ?? CONVERSE_VAD_DEFAULTS.postTtsEchoSuppressionMs
    );

    const audioSession = options.audioSession || createConverseAudioSession({
        workletUrl: options.workletUrl,
        acquireMicrophone: options.acquireMicrophone,
        AudioContext: options.AudioContext,
        AudioWorkletNode: options.AudioWorkletNode,
        MediaRecorder: options.MediaRecorder,
        navigatorRef: options.navigatorRef,
        forceRecorderFallback: options.forceRecorderFallback,
        frameStallMs: options.frameStallMs,
        vad: options.vad,
        onStreamChanged: stream => {
            callbacks.onCaptureStream(stream);
        },
        onSpeechTentative: info => {
            if (!converseEnabled || muted || recovering || !monitoringInterruption || sttTranscribing || tentativeSoftPaused) return;
            tentativeSoftPaused = true;
            if (typeof options.onTentativeInterrupt === 'function') options.onTentativeInterrupt(info);
            else globalThis.softPauseConverseSpeech?.(info);
            callbacks.onTelemetry({ event: 'speech_tentative', ...info });
        },
        onSpeechTentativeCancelled: info => {
            if (!tentativeSoftPaused) return;
            tentativeSoftPaused = false;
            if (typeof options.onTentativeInterruptCancelled === 'function') options.onTentativeInterruptCancelled(info);
            else globalThis.resumeSoftPausedConverseSpeech?.(info);
            callbacks.onTelemetry({ event: 'speech_tentative_cancelled', ...info });
        },
        onSpeechStart: info => {
            if (!converseEnabled || muted || recovering) return;
            continuationInProgress = true;
            if (monitoringInterruption && !sttTranscribing) {
                tentativeSoftPaused = false;
                ttsActive = false;
                monitoringInterruptible = false;
                capturingInterruption = true;
                monitoringInterruption = false;
                // Change detection mode without dropping the pre-buffer or current utterance.
                audioSession.setGate(true, { preserveSpeech: true });
                localTurnSeq += 1;
                if (typeof options.onInterrupt === 'function') options.onInterrupt(info);
                else {
                    globalThis.stopActiveGeneration?.('converse_interruption');
                    globalThis.stopConverseSpeech?.('converse_interruption');
                }
                transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'spoken_interruption' } });
                callbacks.onTelemetry({ event: 'spoken_interruption', ...info });
            }
            // Confirmed speech (normal turn or confirmed barge-in; never
            // tentative/TTS-monitoring echo): start live preview bubble.
            startPreviewUtterance();
            callbacks.onTelemetry({ event: 'speech_start', ...info });
            emitState();
        },
        onUtteranceSnapshot: snapshot => { void handleUtteranceSnapshot(snapshot); },
        onSpeechSegment: segment => {
            continuationInProgress = false;
            stopPreviewRequests();
            callbacks.onTelemetry({ event: 'endpoint', durationMs: segment?.durationMs || 0 });
            if (sttTranscribing) {
                if (segment?.blob?.size && bufferedSegments.length < MAX_SEGMENTS_PER_TURN - 1) bufferedSegments.push(segment);
                notifyContinuation?.();
            } else {
                void handleSpeechSegment(segment);
            }
        },
        onSpeechRejected: info => {
            continuationInProgress = false;
            stopPreviewRequests();
            callbacks.onInterim(pendingFragment || '', getState());
            notifyContinuation?.();
            if (capturingInterruption) {
                capturingInterruption = false;
                resumeListening({ reason: 'interruption_rejected' });
            }
            callbacks.onTelemetry({ event: 'speech_rejected', ...info });
        },
        onTelemetry: info => {
            callbacks.onTelemetry({ event: 'audio_level', ...info });
        },
        onRecoveryRequired: info => {
            if (!converseEnabled) return;
            recovering = true;
            stopPreviewRequests();
            callbacks.onInterim('', getState());
            tentativeSoftPaused = false;
            localTurnSeq += 1;
            clearPendingFragment();
            abortPendingStt('audio_recovery');
            recoveryMessage = info?.message || 'Tap to Resume voice session.';
            audioSession.setGate(false);
            transitionMachine('RECOVERING', {
                metadata: { mode: 'converse', reason: info?.reason || 'audio_recovery_required' }
            });
            emitState();
        },
        onRecovered: info => {
            if (!converseEnabled) return;
            const wasRecovering = recovering;
            recovering = false;
            recoveryMessage = '';
            if (wasRecovering && !muted && !sttTranscribing && !isAssistantBusyOrSpeaking()) {
                transitionMachine('LISTENING', {
                    metadata: { mode: 'converse', reason: info?.reason || 'recovered' }
                });
                openListeningGate();
            }
            emitState();
        },
        onOffline: () => {
            if (!converseEnabled) return;
            callbacks.onError('Network connection lost. Waiting to reconnect...');
            emitState();
        },
        onOnline: () => {
            if (!converseEnabled) return;
            void audioSession.verifyAndRepairHealth({ reason: 'network_online' });
        }
    });

    function isSpeechActive() {
        return Boolean(globalThis.isConverseSpeechActive?.());
    }

    function isAssistantBusyOrSpeaking() {
        if (isSpeechActive()) return true;
        const machine = getStateMachine();
        if (!machine?.getState) return false;
        const s = machine.getState();
        return ['TRANSCRIBING', 'SUBMITTING', 'ROUTING', 'ANALYZING', 'THINKING', 'SEARCHING', 'GENERATING', 'SPEAKING'].includes(s);
    }

    function transitionMachine(nextState, context = {}) {
        const machine = getStateMachine();
        if (!machine?.transition) return nextState;
        return machine.transition(nextState, context);
    }

    function isSupported() {
        if (typeof options.supported === 'boolean') return options.supported;
        const nav = options.navigatorRef || (typeof navigator !== 'undefined' ? navigator : null);
        const hasMic = Boolean(options.acquireMicrophone || nav?.mediaDevices?.getUserMedia);
        const hasAudioCtx = Boolean(
            options.AudioContext
            || (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext))
            || (typeof globalThis !== 'undefined' && (globalThis.AudioContext || globalThis.webkitAudioContext))
        );
        return hasMic && hasAudioCtx;
    }

    const machine = getStateMachine();
    if (machine && typeof machine.subscribe === 'function') {
        machine.subscribe((nextState, snapshot) => {
            if (nextState === 'IDLE'
                && snapshot?.metadata?.reason === 'watchdog_timeout'
                && converseEnabled
                && !muted
                && !recovering) {
                abortPendingStt('watchdog_timeout');
                resumeListening({ afterSpeech: false, reason: 'watchdog_recovery' });
            } else if (nextState === 'LISTENING'
                && converseEnabled
                && !muted
                && !recovering
                && !sttTranscribing
                && !isSpeechActive()
                && (!audioSession.isGateOpen() || monitoringInterruption)) {
                openListeningGate({ echoSuppressionMs: snapshot?.metadata?.reason === 'speech_finished' ? postTtsEchoSuppressionMs : 0 });
            }
        });
    }

    function getState() {
        const health = audioSession.getHealthSnapshot();
        const machineState = getStateMachine()?.getState?.() || 'IDLE';
        const processing = sttTranscribing || isAssistantBusyOrSpeaking();
        const listening = Boolean(
            converseEnabled
            && !muted
            && !recovering
            && !processing
            && audioSession.isActive()
            && audioSession.isGateOpen()
        );
        return {
            supported: isSupported(),
            mode: converseEnabled ? 'converse' : 'idle',
            converseEnabled,
            muted,
            recovering,
            recoveryMessage,
            listening,
            processing,
            transcribing: sttTranscribing,
            transcriptionPhase: sttTranscribing ? 'transcribing' : 'idle',
            finishing: false,
            interruptible: Boolean(converseEnabled && processing),
            monitoringInterruption,
            capturingInterruption,
            sessionId: localSessionSeq,
            turnToken: localTurnSeq,
            language,
            state: converseEnabled ? (recovering ? 'RECOVERING' : (muted ? 'MUTED' : (sttTranscribing ? 'TRANSCRIBING' : machineState))) : 'OFF',
            pipelineMode: health.pipelineMode,
            audioHealth: health,
            lastResumptionLatencyMs,
            lastSttLatencyMs,
            lastErrorMessage
        };
    }

    function emitState() {
        callbacks.onState(getState());
    }

    function clearCooldownTimer() {
        if (cooldownTimer) {
            clearTimeout(cooldownTimer);
            cooldownTimer = null;
        }
    }

    function openListeningGate({ echoSuppressionMs = 0 } = {}) {
        if (!converseEnabled || muted || recovering) return false;
        if (capturingInterruption) return true;
        if (sttTranscribing || isAssistantBusyOrSpeaking()) return false;
        const now = Date.now();
        if (rateLimitCooldownUntil > now) {
            clearCooldownTimer();
            const delay = rateLimitCooldownUntil - now;
            cooldownTimer = setTimeout(() => {
                cooldownTimer = null;
                if (converseEnabled && !muted && !recovering && !sttTranscribing && !isAssistantBusyOrSpeaking()) {
                    openListeningGate({ echoSuppressionMs });
                }
            }, delay);
            return false;
        }
        monitoringInterruption = false;
        monitoringInterruptible = false;
        tentativeSoftPaused = false;
        ttsActive = false;
        audioSession.setGate(true, { echoSuppressionMs, preserveSpeech: true });
        if (lastSpeechEndedAt > 0) {
            lastResumptionLatencyMs = Math.max(0, Math.round(performance.now() - lastSpeechEndedAt));
            lastSpeechEndedAt = 0;
        }
        emitState();
        return true;
    }


    function clearPreviewTimer() {
        if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
    }

    function stopPreviewRequests() {
        previewActive = false;
        previewSeq += 1;
        clearPreviewTimer();
        if (previewAbort) {
            try { previewAbort.abort('preview_stopped'); } catch { /* ignored */ }
            previewAbort = null;
        }
    }

    function schedulePreviewSnapshot(delayMs) {
        clearPreviewTimer();
        if (!previewActive || previewDisabled) return;
        previewTimer = setTimeout(() => {
            previewTimer = null;
            if (!previewActive || previewDisabled || !converseEnabled || muted || recovering) return;
            if (performance.now() - previewStartedAt > previewConfig.maxMs) {
                stopPreviewRequests();
                return;
            }
            previewSeq += 1;
            const requested = audioSession.requestUtteranceSnapshot?.(previewSeq);
            if (!requested) {
                // No PCM snapshot source (MediaRecorder fallback): the
                // Listening bubble stays, final transcript replaces it.
                stopPreviewRequests();
                return;
            }
            const elapsed = performance.now() - previewStartedAt;
            schedulePreviewSnapshot(elapsed > previewConfig.longAfterMs
                ? previewConfig.longIntervalMs : previewConfig.intervalMs);
        }, delayMs);
    }

    function startPreviewUtterance() {
        stopPreviewRequests();
        if (!previewConfig.enabled || previewDisabled || !converseEnabled || muted || recovering) return;
        previewUtteranceId += 1;
        previewActive = true;
        previewStartedAt = performance.now();
        if (audioSession.getPipelineMode?.() === 'mediarecorder') {
            callbacks.onInterim(pendingFragment ? `${pendingFragment} Listening…` : 'Listening…', getState());
            previewActive = false;
            return;
        }
        schedulePreviewSnapshot(previewConfig.firstMs);
    }

    async function handleUtteranceSnapshot(snapshot) {
        if (!previewActive || previewDisabled || !converseEnabled || muted || recovering) return;
        if (!snapshot?.pcm16 || snapshot.requestId !== previewSeq) return;
        if (Number(snapshot.durationMs) > previewConfig.maxMs) {
            stopPreviewRequests();
            return;
        }
        const myUtterance = previewUtteranceId;
        const mySeq = snapshot.requestId;
        const mySession = localSessionSeq;
        // Supersede any in-flight partial: only the newest snapshot counts.
        if (previewAbort) {
            try { previewAbort.abort('preview_superseded'); } catch { /* ignored */ }
        }
        const reqController = new AbortController();
        previewAbort = reqController;
        const timer = setTimeout(() => reqController.abort('preview_timeout'), previewConfig.fetchTimeoutMs);
        const startedAt = performance.now();
        try {
            const encoded = encodePcm16ToWav(snapshot.pcm16, snapshot.sampleRate || 16000);
            const base64Audio = await blobToBase64(encoded.blob);
            if (!base64Audio || reqController.signal.aborted) return;
            const res = await fetchImpl('/api/stt', {
                method: 'POST',
                signal: reqController.signal,
                headers: { 'Content-Type': 'application/json' },
                body: serializeRequestPayload({
                    audioBase64: base64Audio,
                    mimeType: 'audio/wav',
                    language,
                    filterHallucinations: true,
                    model: options.model || 'whisper-large-v3-turbo'
                })
            });
            if (res.status === 429) {
                // Preview must never starve real turns: disable it for the
                // session, silently. Final transcription is unaffected.
                previewDisabled = true;
                stopPreviewRequests();
                callbacks.onTelemetry({ event: 'preview_disabled', reason: 'rate_limited' });
                return;
            }
            const data = await res.json().catch(() => ({}));
            const stale = myUtterance !== previewUtteranceId || mySeq !== previewSeq
                || mySession !== localSessionSeq || !previewActive || sttTranscribing
                || !converseEnabled || muted || recovering;
            if (stale || !res.ok || !data?.success) return;
            const cleaned = cleanTranscript(String(data.text || ''));
            if (!cleaned || !hasSpeechContent(cleaned)) return;
            const display = pendingFragment
                ? `${pendingFragment.replace(/[,\u2026]+$/u, '').trimEnd()} ${cleaned}`
                : cleaned;
            callbacks.onInterim(display, getState());
            callbacks.onTelemetry({
                event: 'preview_partial',
                latencyMs: Math.round(performance.now() - startedAt),
                durationMs: Number(snapshot.durationMs) || 0
            });
        } catch {
            // Partial failures are silent by design.
        } finally {
            clearTimeout(timer);
            if (previewAbort === reqController) previewAbort = null;
        }
    }

    function abortPendingStt(reason = 'cancelled') {
        stopPreviewRequests();
        if (sttAbortController) {
            try { sttAbortController.abort(reason); } catch { /* ignored */ }
            sttAbortController = null;
        }
        clearBufferedSegments();
        sttTranscribing = false;
    }

    function clearBufferedSegments() {
        bufferedSegments.length = 0;
        continuationInProgress = false;
        notifyContinuation?.();
    }

    async function nextBufferedSegment() {
        if (!bufferedSegments.length && continuationInProgress) {
            await new Promise(resolve => {
                const maxWait = Number(options.vad?.maxUtteranceDurationMs) || CONVERSE_VAD_DEFAULTS.maxUtteranceDurationMs;
                const timer = setTimeout(() => notifyContinuation?.(), maxWait + 250);
                notifyContinuation = () => {
                    clearTimeout(timer);
                    notifyContinuation = null;
                    resolve();
                };
            });
        }
        return bufferedSegments.shift();
    }

    async function transcribeSegment(wavBlob, mimeType, mySession, myTurn) {
        const base64Audio = await blobToBase64(wavBlob);
        if (!base64Audio || !converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq) {
            return { aborted: true };
        }

        const payload = serializeRequestPayload({
            audioBase64: base64Audio,
            mimeType,
            language,
            filterHallucinations: true,
            model: options.model || 'whisper-large-v3-turbo'
        });

        const sttTimeoutMs = Math.max(1000, Number(options.transcriptionTimeoutMs) || DEFAULT_STT_TIMEOUT_MS);
        const maxRetries = Math.max(0, Number(options.maxSttRetries ?? 1));

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (!converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq) {
                return { aborted: true };
            }

            const reqController = new AbortController();
            sttAbortController = reqController;
            const unregister = getStateMachine()?.registerTurnController?.(reqController);
            const hasAny = typeof AbortSignal?.any === 'function' && typeof AbortSignal?.timeout === 'function';
            const fallbackTimer = hasAny ? null : setTimeout(() => reqController.abort('timeout'), sttTimeoutMs);
            const signal = hasAny
                ? AbortSignal.any([reqController.signal, AbortSignal.timeout(sttTimeoutMs)])
                : reqController.signal;

            const startedAt = performance.now();
            try {
                const res = await fetchImpl('/api/stt', {
                    method: 'POST',
                    signal,
                    headers: { 'Content-Type': 'application/json' },
                    body: payload
                });
                const latencyMs = Math.round(performance.now() - startedAt);
                lastSttLatencyMs = latencyMs;
                const data = await res.json().catch(() => ({}));

                if (!converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq || reqController.signal.aborted) {
                    return { aborted: true };
                }

                if (res.ok && data?.success) {
                    return { ok: true, text: String(data.text || ''), latencyMs };
                }
                // A gateway can fail before /api/stt receives the upload. The STT
                // handler labels its own terminal responses after trying eligible keys.
                if (attempt < maxRetries && [500, 502, 503, 504].includes(res.status) && !data?.error?.code) {
                    await new Promise(resolve => setTimeout(resolve, 150));
                    continue;
                }

                const retryAfterMs = res.status === 429
                    ? parseRetryAfterMs(res.headers?.get?.('retry-after'))
                    : undefined;
                return {
                    ok: false,
                    status: res.status,
                    retryAfterMs,
                    code: data?.error?.code || 'transcription_failed',
                    message: data?.error?.message || 'Voice transcription could not complete.'
                };
            } catch (err) {
                if (reqController.signal.aborted && reasonIsCancel(err, reqController.signal.reason)) {
                    return { aborted: true };
                }
                if (isPayloadTooLarge(err)) {
                    return {
                        ok: false,
                        status: 413,
                        code: 'audio_too_large',
                        message: 'That voice utterance was too large to transcribe. Please try a shorter phrase.'
                    };
                }
                if (attempt < maxRetries && err?.name !== 'TimeoutError' && reqController.signal.reason !== 'timeout') {
                    await new Promise(resolve => setTimeout(resolve, 150));
                    continue;
                }
                return {
                    ok: false,
                    status: err?.name === 'TimeoutError' ? 504 : 0,
                    code: err?.name === 'TimeoutError' ? 'timeout' : 'network_error',
                    message: err?.name === 'TimeoutError'
                        ? 'Voice transcription timed out.'
                        : 'Network issue during voice transcription.'
                };
            } finally {
                if (fallbackTimer) clearTimeout(fallbackTimer);
                unregister?.();
                if (sttAbortController === reqController) sttAbortController = null;
            }
        }
        return { ok: false, code: 'transcription_failed', message: 'Voice transcription failed.' };
    }

    function reasonIsCancel(err, reason) {
        if (reason === 'timeout' || err?.name === 'TimeoutError') return false;
        return err?.name === 'AbortError' || Boolean(reason);
    }

    function canResumeAfterTranscription() {
        return !isAssistantBusyOrSpeaking() || (!isSpeechActive() && getStateMachine()?.getState?.() === 'TRANSCRIBING');
    }

    async function handleSpeechSegment(segment) {
        if (!converseEnabled || muted || recovering) return;
        if (sttTranscribing || (!capturingInterruption && isAssistantBusyOrSpeaking())) return;
        if (!segment?.blob || segment.blob.size === 0) return;

        const mySession = localSessionSeq;
        const myTurn = ++localTurnSeq;
        const wasInterruptionTurn = capturingInterruption;
        tentativeSoftPaused = false;
        capturingInterruption = false;
        monitoringInterruption = false;
        getStateMachine()?.beginTurn?.();

        sttTranscribing = true;
        transitionMachine('TRANSCRIBING', {
            turnId: `converse_${mySession}_${myTurn}`,
            metadata: { mode: 'converse', durationMs: segment.durationMs }
        });
        emitState();

        try {
            let result = await transcribeSegment(segment.blob, segment.mimeType || 'audio/wav', mySession, myTurn);
            const transcripts = result.ok ? [cleanTranscript(result.text)] : [];
            for (let index = 1; index < MAX_SEGMENTS_PER_TURN && result.ok && mySession === localSessionSeq && myTurn === localTurnSeq; index++) {
                const next = await nextBufferedSegment();
                if (!next || mySession !== localSessionSeq || myTurn !== localTurnSeq) break;
                result = await transcribeSegment(next.blob, next.mimeType || 'audio/wav', mySession, myTurn);
                if (result.ok) transcripts.push(cleanTranscript(result.text));
            }
            if (!converseEnabled || muted || recovering || mySession !== localSessionSeq || myTurn !== localTurnSeq || result.aborted) {
                return;
            }

            clearBufferedSegments();
            sttTranscribing = false;

            const hasValidTranscript = transcripts.some(text => text && hasSpeechContent(text));
            if (!result.ok && !hasValidTranscript) {
                audioSession.setGate(false);
                lastErrorMessage = result.message || 'Transcription failed.';
                if (result.status === 429) {
                    rateLimitCooldownUntil = Date.now() + (Number(result.retryAfterMs) || 2500);
                    callbacks.onError(lastErrorMessage);
                } else if (result.status === 401 || result.status === 403 || result.code === 'api_key_missing') {
                    muted = true;
                    callbacks.onError(lastErrorMessage);
                    transitionMachine('MUTED', { metadata: { mode: 'converse', reason: result.code } });
                    emitState();
                    return;
                } else {
                    callbacks.onError(lastErrorMessage);
                }

                if (converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
                    transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'stt_recovery' } });
                    openListeningGate({ echoSuppressionMs: 150 });
                } else {
                    emitState();
                }
                return;
            }

            const submitFinalTranscript = async finalText => {
                callbacks.onTelemetry({ event: 'stt_done', latencyMs: result.latencyMs || lastSttLatencyMs || 0 });
                audioSession.setGate(false);
                lastErrorMessage = '';
                transitionMachine('SUBMITTING', {
                    turnId: `converse_${mySession}_${myTurn}`,
                    metadata: { mode: 'converse', sttLatencyMs: result.latencyMs }
                });
                emitState();

                await callbacks.onFinal(finalText, {
                    sessionId: mySession,
                    turnToken: myTurn,
                    source: 'converse',
                    autoSubmit: true,
                    converseEnabled: true,
                    settled: true,
                    sttLatencyMs: result.latencyMs
                });
                if (converseEnabled && mySession === localSessionSeq && myTurn === localTurnSeq
                    && !muted && !recovering && !sttTranscribing && !isAssistantBusyOrSpeaking()
                    && !audioSession.isGateOpen()) {
                    resumeListening({ afterSpeech: false, reason: 'post_turn_ensure' });
                }
            };

            const hadPendingFragment = Boolean(pendingFragment);
            const cleaned = transcripts.filter(text => text && hasSpeechContent(text)).reduce((merged, text) =>
                merged ? `${merged.replace(/[,\u2026]+$/u, '').trimEnd()} ${text}` : text, '');
            if (!cleaned || !hasSpeechContent(cleaned)) {
                if (hadPendingFragment) {
                    const flushed = pendingFragment;
                    clearPendingFragment();
                    await submitFinalTranscript(flushed);
                    return;
                }
                callbacks.onInterim('', getState());
                if (converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
                    transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'empty_transcript' } });
                    openListeningGate();
                } else {
                    emitState();
                }
                return;
            }

            const combined = hadPendingFragment ? `${pendingFragment.replace(/[.,…]+$/u, '').trimEnd()} ${cleaned}` : cleaned;
            clearPendingFragment();

            if (!hadPendingFragment && continuationGraceMs > 0 && shouldHoldHumanPause(combined)
                && converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
                pendingFragment = combined;
                callbacks.onInterim(combined, getState());
                lastErrorMessage = '';
                transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'awaiting_continuation' } });
                openListeningGate();
                const flushFragment = () => {
                    pendingFragmentTimer = null;
                    if (!pendingFragment || !converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq || muted || recovering || sttTranscribing) return;
                    if (continuationInProgress) {
                        pendingFragmentTimer = setTimeout(flushFragment, 150);
                        return;
                    }
                    const toFlush = pendingFragment;
                    pendingFragment = '';
                    void submitFinalTranscript(toFlush);
                };
                pendingFragmentTimer = setTimeout(flushFragment, continuationGraceMs);
                return;
            }

            if (wasInterruptionTurn && !hadPendingFragment && isBackchannelOnlyTranscript(combined)) {
                const resumed = typeof options.onBackchannelResume === 'function'
                    ? Boolean(options.onBackchannelResume(combined))
                    : Boolean(globalThis.resumeInterruptedConverseSpeech?.());
                if (resumed) {
                    callbacks.onInterim('', getState());
                    lastErrorMessage = '';
                    callbacks.onTelemetry({ event: 'backchannel_resumed', text: combined });
                    emitState();
                    return;
                }
            }

            await submitFinalTranscript(combined);
        } catch (err) {
            if (!converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq) return;
            clearBufferedSegments();
            sttTranscribing = false;
            lastErrorMessage = err?.message || 'Voice turn failed.';
            callbacks.onError(lastErrorMessage);
            if (!muted && !recovering && canResumeAfterTranscription()) {
                transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'stt_exception' } });
                openListeningGate();
            } else {
                emitState();
            }
        }
    }

    function isMicPermissionBlockedSync() {
        const choices = globalThis.JarvisPermissions?.getPermissionChoices?.();
        return Boolean(choices && choices.microphone === false);
    }

    function start(_startOpts = {}) {
        if (typeof window !== 'undefined' && window.isSecureContext === false
            && window.location?.hostname !== 'localhost'
            && window.location?.hostname !== '127.0.0.1') {
            callbacks.onError('Microphone access requires HTTPS or localhost.');
            return Promise.resolve(false);
        }

        if (isMicPermissionBlockedSync()) {
            converseEnabled = false;
            muted = false;
            emitState();
            callbacks.onError('Microphone access is off. Enable Microphone in Settings > Permissions or your browser settings.');
            return Promise.resolve(false);
        }

        if (!isSupported()) {
            converseEnabled = false;
            muted = false;
            emitState();
            callbacks.onError('Voice mode is unavailable in this browser.');
            return Promise.resolve(false);
        }

        // If already active, unmute / resume synchronously rather than tearing down stream
        if (converseEnabled && audioSession.isActive()) {
            return resumeFromGesture().then(ok => ok);
        }

        const mySession = ++localSessionSeq;
        converseEnabled = true;
        muted = false;
        recovering = false;
        recoveryMessage = '';
        lastErrorMessage = '';
        rateLimitCooldownUntil = 0;

        getStateMachine()?.startSession?.({ mode: 'converse', sessionToken: mySession });
        const activationPromise = audioSession.activateFromGesture({ startOpen: true });
        emitState();

        return activationPromise.then(result => {
            if (!converseEnabled || mySession !== localSessionSeq) {
                return false;
            }
            if (!result?.ok) {
                converseEnabled = false;
                muted = false;
                recovering = false;
                getStateMachine()?.endSession?.('activation_failed');
                const errName = result?.error?.name || '';
                const msg = (errName === 'NotAllowedError' || errName === 'PermissionDeniedError')
                    ? 'Microphone permission was denied. Allow microphone access in your browser settings.'
                    : (errName === 'NotFoundError' || errName === 'DevicesNotFoundError' || errName === 'NotReadableError')
                        ? 'No working microphone was found.'
                        : (result?.error?.message || 'Could not start voice mode.');
                lastErrorMessage = msg;
                callbacks.onError(msg);
                emitState();
                return false;
            }

            if (!recovering && !muted && !sttTranscribing && !isAssistantBusyOrSpeaking()) {
                transitionMachine('LISTENING', {
                    metadata: { mode: 'converse', pipelineMode: result.mode }
                });
                openListeningGate();
            }
            emitState();
            return true;
        });
    }

    function toggleConverse(opts = {}) {
        if (converseEnabled) {
            stop({ disableConverse: true, cancelled: true, reason: 'manual_toggle' });
            return Promise.resolve(false);
        }
        return start({ ...opts, converse: true });
    }

    function pauseForSpeech() {
        if (!converseEnabled) return;
        clearResumeRetry();
        ttsActive = true;
        clearPendingFragment();
        lastSpeechEndedAt = performance.now();
        // Open interruptible monitoring now, but do NOT start the echo
        // suppression window yet: synthesis can take seconds, so a window
        // started at enqueue expires before any audio plays and the iPhone
        // speaker echo then self-interrupts the reply. Suppression is
        // anchored to actual playback via noteSpeechPlaybackStarted().
        monitorForInterruption({ interruptible: true, echoSuppressionMs: 0 });
        emitState();
    }

    function noteSpeechPlaybackStarted() {
        if (!converseEnabled || muted || recovering) return false;
        ttsActive = true;
        monitorForInterruption({ interruptible: true, refreshEcho: true });
        emitState();
        return true;
    }

    function noteSpeechPlaybackEnded() {
        if (!converseEnabled || muted || recovering) return false;
        lastSpeechEndedAt = performance.now();
        // Cover the echo tail / inter-segment gap; resumeListening applies
        // the same window again when the whole reply finishes.
        monitorForInterruption({ interruptible: true, refreshEcho: true });
        emitState();
        return true;
    }

    function monitorForInterruption({ interruptible = ttsActive, refreshEcho = false, echoSuppressionMs = null } = {}) {
        if (!converseEnabled || muted || recovering || sttTranscribing || capturingInterruption) return;
        const nextInterruptible = Boolean(interruptible);
        if (!refreshEcho && monitoringInterruption && monitoringInterruptible === nextInterruptible && audioSession.isGateOpen()) return;
        monitoringInterruption = true;
        monitoringInterruptible = nextInterruptible;
        audioSession.setGate(true, {
            interruptible: nextInterruptible,
            bargeIn: nextInterruptible ? false : 'thinking',
            echoSuppressionMs: echoSuppressionMs !== null
                ? echoSuppressionMs
                : (nextInterruptible ? postTtsEchoSuppressionMs : 120)
        });
    }

    function clearResumeRetry() {
        if (resumeRetryTimer) { clearTimeout(resumeRetryTimer); resumeRetryTimer = null; }
        resumeRetryAttempt = 0;
    }

    function scheduleResumeRetry(opts) {
        // Bounded retry for a rejected resume (e.g. player still flagged
        // playing for a tick): without it the gate stayed in interruptible
        // monitoring forever and later turns were never heard/spoken.
        if (resumeRetryTimer || resumeRetryAttempt >= 4) return;
        const delays = [120, 240, 480, 960];
        const delay = delays[Math.min(resumeRetryAttempt, delays.length - 1)];
        resumeRetryAttempt += 1;
        resumeRetryTimer = setTimeout(() => {
            resumeRetryTimer = null;
            if (!converseEnabled || muted || recovering) { resumeRetryAttempt = 0; return; }
            resumeListening({ ...opts, __retry: true });
        }, delay);
    }

    function resumeListening(opts = {}) {
        if (!converseEnabled) return false;
        if (capturingInterruption) return true;
        if (opts.unmute) {
            muted = false;
        }
        if (muted || recovering) {
            emitState();
            return false;
        }
        if (!opts.ignoreProcessing && (sttTranscribing || isAssistantBusyOrSpeaking())) {
            callbacks.onTelemetry({
                event: 'gate_resume_rejected',
                reason: opts.reason || 'resume_listening',
                monitoringInterruption
            });
            scheduleResumeRetry(opts);
            emitState();
            return false;
        }
        clearResumeRetry();

        const machine = getStateMachine();
        const curState = machine?.getState?.();
        if (curState !== 'LISTENING') {
            transitionMachine('LISTENING', {
                metadata: { mode: 'converse', reason: opts.reason || 'resume_listening' }
            });
        }

        const suppressMs = opts.afterSpeech ? postTtsEchoSuppressionMs : Number(opts.echoSuppressionMs || 0);
        const opened = openListeningGate({ echoSuppressionMs: suppressMs });
        callbacks.onTelemetry({
            event: 'gate_resume',
            reason: opts.reason || 'resume_listening',
            opened,
            monitoringInterruption
        });
        if (!opened) scheduleResumeRetry(opts);
        void audioSession.verifyAndRepairHealth({ reason: opts.reason || 'post_turn_health' });
        return opened;
    }

    async function resumeFromGesture() {
        if (!converseEnabled) return false;
        muted = false;
        recovering = false;
        recoveryMessage = '';
        const healthy = await audioSession.resumeFromGesture();
        if (!converseEnabled) return false;
        if (healthy && !sttTranscribing && !isAssistantBusyOrSpeaking()) {
            transitionMachine('LISTENING', {
                metadata: { mode: 'converse', reason: 'gesture_resume' }
            });
            openListeningGate({ echoSuppressionMs: 150 });
        }
        emitState();
        return healthy;
    }

    function setProcessing(flag) {
        if (!converseEnabled) return;
        if (capturingInterruption) { emitState(); return; }
        if (flag) {
            monitorForInterruption({ interruptible: ttsActive });
            emitState();
            return;
        }
        ttsActive = false;
        monitoringInterruptible = false;
        // Only unlock listening if neither STT nor assistant response nor TTS is active
        if (!muted && !recovering && !sttTranscribing && !isAssistantBusyOrSpeaking()) {
            resumeListening({ reason: 'processing_cleared', afterSpeech: lastSpeechEndedAt > 0 });
        } else {
            emitState();
        }
    }

    function stop(stopOpts = {}) {
        const shouldDisable = Boolean(
            stopOpts.disableConverse
            || stopOpts.cancelled
            || stopOpts.releaseStream
        );

        clearPendingFragment();
        clearResumeRetry();
        stopPreviewRequests();
        callbacks.onInterim('', getState());
        if (tentativeSoftPaused) {
            tentativeSoftPaused = false;
            if (typeof options.onTentativeInterruptCancelled === 'function') options.onTentativeInterruptCancelled({ reason: 'stop' });
            else globalThis.resumeSoftPausedConverseSpeech?.({ reason: 'stop' });
        }
        ttsActive = false;
        monitoringInterruptible = false;
        if (!shouldDisable && stopOpts.mute && converseEnabled) {
            muted = true;
            localTurnSeq += 1;
            monitoringInterruption = false;
            capturingInterruption = false;
            abortPendingStt('muted');
            audioSession.setGate(false);
            transitionMachine('MUTED', { metadata: { mode: 'converse', reason: 'muted' } });
            emitState();
            return;
        }

        if (!converseEnabled && !audioSession.isActive()) {
            return;
        }

        localSessionSeq += 1;
        localTurnSeq += 1;
        monitoringInterruption = false;
        capturingInterruption = false;
        clearCooldownTimer();
        abortPendingStt(stopOpts.reason || 'converse_disabled');
        converseEnabled = false;
        muted = false;
        recovering = false;
        recoveryMessage = '';
        lastSpeechEndedAt = 0;
        audioSession.teardown(stopOpts.reason || 'converse_disabled');
        getStateMachine()?.endSession?.(stopOpts.reason || 'converse_disabled');
        emitState();
    }

    function setLanguage(lang) {
        language = String(lang || 'en-US').trim() || 'en-US';
        emitState();
        return language;
    }

    function setVadConfig(partial = {}) {
        return audioSession.updateVadConfig?.(partial) || null;
    }

    function setTtsReference(info = {}) {
        return audioSession.setTtsReference?.(info) || false;
    }

    return {
        getState,
        isSupported,
        start,
        toggleConverse,
        pauseForSpeech,
        noteSpeechPlaybackStarted,
        noteSpeechPlaybackEnded,
        resumeListening,
        resumeFromGesture,
        setProcessing,
        stop,
        cancel: () => stop({ disableConverse: true, cancelled: true, reason: 'cancelled' }),
        setLanguage,
        setVadConfig,
        setTtsReference,
        prepareSubmit: () => Promise.resolve(true),
        getAudioSession: () => audioSession
    };
}
