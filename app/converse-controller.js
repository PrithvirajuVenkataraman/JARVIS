import { serializeRequestPayload, isPayloadTooLarge } from './request-payload.js';
import {
    blobToBase64, encodePcm16ToWav, CONVERSE_VAD_DEFAULTS,
    normalizeNearFieldMode, nearFieldGateForState, updateLearnedUserLevel,
    decideBargeInCandidate, echoTokenOverlap
} from './converse-audio-pipeline.js?v=2.4.7';
import { createConverseAudioSession } from './converse-audio-session.js?v=2.4.7';

const DEFAULT_STT_TIMEOUT_MS = 18000;
// Queue, don't drop: a user who keeps speaking in bursts while STT runs
// can produce many segments. 12 covers long turns; anything beyond is
// counted and disclosed to the user instead of silently vanishing.
const MAX_SEGMENTS_PER_TURN = 12;
const BACKCHANNEL_ONLY_RE = /^(?:yeah|yep|yup|yes|uh[\s-]?huh|mm[\s-]?hmm+|mhm+|hmm+|hm+|ok(?:ay)?|right|sure|got\s+it|aha|ah|oh|i\s+see|alright|cool|nice|great)[.!,\s]*$/i;

export function isBackchannelOnlyTranscript(text = '') {
    const trimmed = String(text || '').trim();
    if (!trimmed || trimmed.length > 24) return false;
    return BACKCHANNEL_ONLY_RE.test(trimmed);
}

/**
 * Adaptive preview spacing: first partial at ~0.8s, then ~1.2s growing
 * smoothly to ~2.5s for long utterances, so a 10s utterance costs about
 * 7 partial STT calls instead of one every second (or worse, overlapping).
 */
export function previewIntervalForElapsedMs(elapsedMs = 0, config = {}) {
    const base = Math.max(20, Number(config.intervalMs ?? 1200));
    const long = Math.max(base, Number(config.longIntervalMs ?? 2500));
    const longAfter = Math.max(1000, Number(config.longAfterMs ?? 10000));
    const elapsed = Math.max(0, Number(elapsedMs) || 0);
    const growthStart = Math.min(3000, longAfter / 2);
    const progress = Math.max(0, Math.min(1, (elapsed - growthStart) / Math.max(1, longAfter - growthStart)));
    return Math.round(base + (long - base) * progress);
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

    const normalizeLanguage = typeof options.normalizeLanguage === 'function' ? options.normalizeLanguage : (lang => String(lang || 'en-US').trim() || 'en-US');
    let language = normalizeLanguage(options.language || 'en-US');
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
    let pendingFragmentSubmit = null;
    // Recording-bar utterance clock: starts at confirmed speech_start,
    // freezes at endpoint, resets for the next turn.
    let utteranceStartedAt = 0;
    let utteranceFrozenMs = 0;
    let utteranceActive = false;
    let forceSubmitNext = false;
    let continuationInProgress = false;
    let notifyContinuation = null;
    const bufferedSegments = [];
    let overflowSegmentCount = 0;
    const continuationGraceMs = Math.max(0, Math.min(3000, Number(options.continuationGraceMs ?? 1800)));
    // Live transcript preview (chat-window bubble): chunked Whisper
    // partials from worklet snapshots while the user is speaking.
    const previewConfig = {
        enabled: options.previewEnabled !== false,
        firstMs: Math.max(10, Number(options.previewFirstMs ?? 800)),
        intervalMs: Math.max(20, Number(options.previewIntervalMs ?? 1200)),
        longIntervalMs: Math.max(20, Number(options.previewLongIntervalMs ?? 2500)),
        longAfterMs: Math.max(200, Number(options.previewLongAfterMs ?? 10000)),
        // Align with the 60s utterance cap; spacing growth bounds the cost.
        maxMs: Math.max(500, Number(options.previewMaxMs ?? 60000)),
        fetchTimeoutMs: Math.max(50, Number(options.previewFetchTimeoutMs ?? 6000)),
        // 429 cooldown with automatic recovery (never until reload).
        cooldownMs: Math.max(10, Number(options.previewCooldownMs ?? 60000))
    };
    let previewCooldownUntil = 0;
    let previewUtteranceId = 0;
    let previewSeq = 0;
    let previewTimer = null;
    let previewSnapshotWaitTimer = null;
    let previewActive = false;
    let previewStartedAt = 0;
    let previewLastRequestAt = 0;
    let previewSnapshotDue = false;
    let previewQueuedSnapshot = null;
    // Single in-flight gate shared by preview + barge-candidate partials:
    // { kind, controller, promise } — partials never overlap.
    let partialInFlight = null;
    let previewPartialCount = 0;
    let preview429Count = 0;
    let pendingVoiceTiming = null;
    let resumeRetryTimer = null;
    let resumeRetryAttempt = 0;
    // Near-field background-voices filter state (session-only learning).
    let nearFieldMode = normalizeNearFieldMode(options.vad?.nearFieldMode);
    let learnedUserLevelRms = 0;
    let lastUserTurnAt = 0;
    let lastStreamKey = null;
    let pendingLearnSample = null;
    let candidate = null;
    let candidateSnapshotSeq = 1000000;
    const evaluateCompleteness = typeof options.evaluateTurnCompleteness === 'function' ? options.evaluateTurnCompleteness : null;

    function clearPendingFragment() {
        if (pendingFragmentTimer) {
            clearTimeout(pendingFragmentTimer);
            pendingFragmentTimer = null;
        }
        pendingFragment = '';
        pendingFragmentSubmit = null;
    }

    function resetUtteranceClock() {
        utteranceStartedAt = 0;
        utteranceFrozenMs = 0;
        utteranceActive = false;
    }

    function freezeUtteranceClock() {
        if (utteranceStartedAt > 0) {
            utteranceFrozenMs = Math.max(0, Date.now() - utteranceStartedAt);
        }
        utteranceActive = false;
    }

    function shouldHoldHumanPause(text = '', rawText = '') {
        // Check the RAW transcript too: filler stripping removes a
        // trailing "um"/"uh"/"you know" from the cleaned text, so a
        // cleaned-only check submitted "I was thinking um" as a complete
        // utterance instead of holding for the continuation the filler
        // was signalling.
        const holds = value => {
            const trimmed = String(value || '').trim();
            if (/[?!]$/u.test(trimmed)) return false;
            const wordsOnly = trimmed.replace(/[.,…]+$/u, '').trimEnd();
            if (!wordsOnly) return false;
            const endsWithIncompleteConnector = /\s/.test(wordsOnly) && /\b(?:and|or|but|so|because|since|while|though|although|if|when|where|which|who|whom|whose|that|about|for|from|with|into|onto|to|of|in|on|at|between|versus|vs|like|actually|mean)$/i.test(wordsOnly);
            const endsWithOpenLeadIn = /(?:[,\u2026]|\.{3})$/u.test(trimmed) || /^(?:wait|sorry|actually|no|well)[,\s]+(?:i\s+mean|actually|wait)$/i.test(wordsOnly)
                || /^(?:well|so|wait|sorry)$/i.test(wordsOnly)
                || /\b(?:um+|uh+|er+|hmm+|like|you know|i mean|sort of|kind of|basically|literally)$/i.test(wordsOnly);
            if (!endsWithIncompleteConnector && !endsWithOpenLeadIn) return false;
            return evaluateCompleteness ? evaluateCompleteness(wordsOnly)?.isComplete !== true : true;
        };
        return holds(text) || (rawText && rawText !== text && holds(rawText));
    }


    function nearFieldMarginBoostDb() {
        // Stale calibration (no user turn for 10+ min: phone may have
        // moved) widens the margin by 3dB until the next submitted turn.
        return lastUserTurnAt > 0 && Date.now() - lastUserTurnAt > 10 * 60 * 1000 ? 3 : 0;
    }

    function pushNearFieldConfig() {
        audioSession.updateVadConfig?.({
            nearFieldMode,
            userLevelRms: learnedUserLevelRms,
            nearFieldMarginBoostDb: nearFieldMarginBoostDb()
        });
    }

    function listeningNearGate() {
        return nearFieldGateForState('listening', {
            nearFieldMode,
            userLevelRms: learnedUserLevelRms,
            nearFieldMarginBoostDb: nearFieldMarginBoostDb()
        });
    }

    function clearCandidate() {
        if (!candidate) return;
        if (candidate.partialTimer) clearTimeout(candidate.partialTimer);
        if (candidate.deadlineTimer) clearTimeout(candidate.deadlineTimer);
        if (candidate.abort) { try { candidate.abort.abort('candidate_cleared'); } catch { /* ignored */ } }
        candidate = null;
    }

    function restoreDuck(info = {}) {
        if (!tentativeSoftPaused) return;
        tentativeSoftPaused = false;
        if (typeof options.onTentativeInterruptCancelled === 'function') options.onTentativeInterruptCancelled(info);
        else globalThis.resumeSoftPausedConverseSpeech?.(info);
    }

    function rejectCandidateHold(reason, stats = {}) {
        const held = candidate;
        clearCandidate();
        callbacks.onTelemetry({
            event: 'barge_candidate_decision', decision: 'reject', reason,
            candidateState: held?.state || stats.candidateState || '',
            voicedRmsP70: stats.voicedRmsP70 || held?.stats?.voicedRmsP70 || 0,
            voicedRmsP90: stats.voicedRmsP90 || held?.stats?.voicedRmsP90 || 0,
            nearFrames: stats.nearFrames ?? held?.stats?.nearFrames ?? 0,
            userLevelRms: learnedUserLevelRms, nearFieldMode
        });
        // Discard the candidate audio + suppress same-level far voices;
        // generation/TTS were only ducked, never cancelled.
        audioSession.discardCandidate?.({
            suppressGateRms: (stats.voicedRmsP90 || held?.stats?.voicedRmsP90 || 0) * 1.9,
            suppressMs: 15000
        });
        restoreDuck({ reason });
    }

    function confirmCandidateHold(reason, stats = {}) {
        if (!candidate) return false;
        candidate.confirmedPending = true;
        if (candidate.deadlineTimer) { clearTimeout(candidate.deadlineTimer); candidate.deadlineTimer = null; }
        if (candidate.partialTimer) { clearTimeout(candidate.partialTimer); candidate.partialTimer = null; }
        callbacks.onTelemetry({
            event: 'barge_candidate_decision', decision: 'confirm', reason,
            candidateState: candidate.state,
            voicedRmsP70: stats.voicedRmsP70 || candidate.stats?.voicedRmsP70 || 0,
            voicedRmsP90: stats.voicedRmsP90 || candidate.stats?.voicedRmsP90 || 0,
            nearFrames: stats.nearFrames ?? candidate.stats?.nearFrames ?? 0,
            userLevelRms: learnedUserLevelRms, nearFieldMode
        });
        // Worklet/fallback promotes the held utterance; its speech-start
        // performs the actual interruption cancel, as before.
        return Boolean(audioSession.confirmCandidate?.());
    }

    function beginCandidateHold(info = {}) {
        if (nearFieldMode === 'off' || candidate || capturingInterruption || sttTranscribing) return;
        if (!monitoringInterruption) return;
        candidate = {
            state: info.candidateState || (monitoringInterruptible ? 'tts' : 'thinking'),
            stats: info,
            startedAt: performance.now(),
            confirmedPending: false,
            partialTimer: null,
            deadlineTimer: null,
            abort: null,
            snapshotSeq: 0
        };
        callbacks.onTelemetry({
            event: 'barge_candidate_hold',
            candidateState: candidate.state,
            voicedRmsP70: info.voicedRmsP70 || 0,
            voicedRmsP90: info.voicedRmsP90 || 0,
            nearFrames: info.nearFrames || 0,
            userLevelRms: learnedUserLevelRms, nearFieldMode
        });
        // Ambiguous level gets one preview partial; deadline is fail-safe
        // reject/resume so generation is never held hostage.
        candidate.partialTimer = setTimeout(() => {
            if (!candidate || candidate.confirmedPending) return;
            candidate.snapshotSeq = ++candidateSnapshotSeq;
            // Candidate partials respect preview-disable / 429 cooldown:
            // fall back to level/deadline decision only.
            const requested = isPreviewBlocked()
                ? false
                : audioSession.requestUtteranceSnapshot?.(candidate.snapshotSeq);
            if (!requested) {
                // MediaRecorder fallback has no snapshot: level/deadline only.
                const verdict = decideBargeInCandidate({
                    nearFieldMode, state: candidate.state,
                    userLevelRms: learnedUserLevelRms,
                    candidateP90: candidate.stats?.voicedRmsP90 || 0
                });
                if (verdict.decision === 'confirm') confirmCandidateHold(verdict.reason);
                else if (verdict.decision === 'reject') rejectCandidateHold(verdict.reason);
            }
        }, Math.max(10, Number(options.candidatePartialMs ?? 700)));
        candidate.deadlineTimer = setTimeout(() => {
            if (candidate && !candidate.confirmedPending) rejectCandidateHold('deadline');
        }, Math.max(50, Number(options.candidateDeadlineMs ?? 1600)));
    }

    async function handleCandidateSnapshot(snapshot) {
        if (!candidate || candidate.confirmedPending) return;
        const held = candidate;
        const stats = { ...held.stats, ...snapshot };
        held.stats = stats;
        const levelVerdict = decideBargeInCandidate({
            nearFieldMode, state: held.state,
            userLevelRms: learnedUserLevelRms,
            candidateP90: snapshot.voicedRmsP90 || 0
        });
        if (levelVerdict.decision === 'confirm') { confirmCandidateHold(levelVerdict.reason, stats); return; }
        if (levelVerdict.decision === 'reject') { rejectCandidateHold(levelVerdict.reason, stats); return; }
        if (!snapshot?.pcm16) return; // hold to deadline
        if (isPreviewBlocked()) return; // hold to deadline, no partial spend
        // Supersede an in-flight preview partial (candidate decision is
        // urgent) and wait for it to settle so partials never overlap.
        if (partialInFlight?.kind === 'preview') {
            try { partialInFlight.controller.abort('preview_superseded_by_candidate'); } catch { /* ignored */ }
            await Promise.race([
                partialInFlight.promise?.catch(() => {}) || Promise.resolve(),
                new Promise(resolve => setTimeout(resolve, 900))
            ]);
            if (!candidate || candidate !== held || held.confirmedPending) return;
        } else if (partialInFlight) {
            return; // another candidate partial already owns the gate
        }
        const reqController = new AbortController();
        held.abort = reqController;
        const gateEntry = { kind: 'candidate', controller: reqController, promise: null };
        partialInFlight = gateEntry;
        const timer = setTimeout(() => reqController.abort('candidate_partial_timeout'), previewConfig.fetchTimeoutMs);
        try {
            const encoded = encodePcm16ToWav(snapshot.pcm16, snapshot.sampleRate || 16000);
            const base64Audio = await blobToBase64(encoded.blob);
            if (!base64Audio || reqController.signal.aborted || candidate !== held) return;
            const res = await fetchImpl('/api/stt', {
                method: 'POST',
                signal: reqController.signal,
                headers: { 'Content-Type': 'application/json' },
                body: serializeRequestPayload({
                    audioBase64: base64Audio, mimeType: 'audio/wav', language,
                    filterHallucinations: true, partial: 'candidate',
                    model: options.model || 'whisper-large-v3-turbo'
                })
            });
            if (res.status === 429) { notePreview429(res); return; }
            if (candidate !== held || held.confirmedPending) return;
            const data = await res.json().catch(() => ({}));
            if (candidate !== held || held.confirmedPending || !res.ok || !data?.success) return;
            const rawText = String(data.text || '');
            // Backchannel check on the RAW transcript, before filler
            // stripping removes mhm/hmm and hides it.
            const cleaned = cleanTranscript(rawText);
            const spokenText = typeof options.getActiveSpokenText === 'function'
                ? options.getActiveSpokenText()
                : (globalThis.getActiveSpokenText?.() || '');
            const verdict = decideBargeInCandidate({
                nearFieldMode, state: held.state,
                userLevelRms: learnedUserLevelRms,
                candidateP90: snapshot.voicedRmsP90 || 0,
                transcript: rawText,
                intelligible: Boolean(cleaned && hasSpeechContent(cleaned)),
                backchannelOnly: isBackchannelOnlyTranscript(rawText),
                echoOverlap: echoTokenOverlap(rawText, spokenText)
            });
            if (verdict.decision === 'confirm') confirmCandidateHold(verdict.reason, stats);
            else if (verdict.decision === 'reject') rejectCandidateHold(verdict.reason, stats);
        } catch {
            // Partial failure holds to the deadline fail-safe.
        } finally {
            clearTimeout(timer);
            if (held.abort === reqController) held.abort = null;
            if (partialInFlight === gateEntry) partialInFlight = null;
            drainQueuedPreview();
        }
    }

    function learnFromSubmittedTurn(sample) {
        lastUserTurnAt = Date.now();
        if (!sample || nearFieldMode === 'off') { pushNearFieldConfig(); return; }
        const result = updateLearnedUserLevel(learnedUserLevelRms, sample.voicedRmsP70, { voicedMs: sample.voicedMs });
        if (result.accepted) learnedUserLevelRms = result.level;
        callbacks.onTelemetry({
            event: 'user_level_learn', accepted: result.accepted, reason: result.reason,
            userLevelRms: learnedUserLevelRms, sampleP70: sample.voicedRmsP70 || 0
        });
        pushNearFieldConfig();
    }

    const postTtsEchoSuppressionMs = Number(
        options.vad?.postTtsEchoSuppressionMs ?? CONVERSE_VAD_DEFAULTS.postTtsEchoSuppressionMs
    );

    const audioSessionOptions = {
        workletUrl: options.workletUrl,
        acquireMicrophone: options.acquireMicrophone,
        AudioContext: options.AudioContext,
        AudioWorkletNode: options.AudioWorkletNode,
        MediaRecorder: options.MediaRecorder,
        navigatorRef: options.navigatorRef,
        forceRecorderFallback: options.forceRecorderFallback,
        frameStallMs: options.frameStallMs,
        vad: { ...(options.vad || {}), nearFieldMode, userLevelRms: 0 },
        onStreamChanged: stream => {
            const key = stream ? (stream.id || stream.getAudioTracks?.()[0]?.id || 'stream') : null;
            if (lastStreamKey && key && key !== lastStreamKey) {
                // New mic/device: learned level no longer applies.
                learnedUserLevelRms = 0;
                lastUserTurnAt = 0;
                pushNearFieldConfig();
            }
            if (key) lastStreamKey = key;
            callbacks.onCaptureStream(stream);
        },
        onSpeechTentative: info => {
            if (!converseEnabled || muted || recovering || !monitoringInterruption || sttTranscribing || tentativeSoftPaused) return;
            tentativeSoftPaused = true;
            if (typeof options.onTentativeInterrupt === 'function') options.onTentativeInterrupt(info);
            else globalThis.softPauseConverseSpeech?.(info);
            beginCandidateHold(info);
            callbacks.onTelemetry({ event: 'speech_tentative', ...info });
        },
        onSpeechTentativeCancelled: info => {
            restoreDuck(info);
            callbacks.onTelemetry({ event: 'speech_tentative_cancelled', ...info });
        },
        onSpeechCandidate: info => {
            if (!converseEnabled || muted || recovering) return;
            beginCandidateHold(info);
        },
        onSpeechCandidateRejected: info => {
            const held = candidate;
            clearCandidate();
            callbacks.onTelemetry({
                event: 'barge_candidate_decision', decision: 'reject',
                reason: info?.reason || 'candidate_rejected',
                candidateState: info?.candidateState || held?.state || '',
                voicedRmsP70: info?.voicedRmsP70 || 0,
                voicedRmsP90: info?.voicedRmsP90 || 0,
                nearFrames: info?.nearFrames || 0,
                userLevelRms: learnedUserLevelRms, nearFieldMode
            });
            restoreDuck(info);
        },
        onSpeechStart: info => {
            if (!converseEnabled || muted || recovering) return;
            clearCandidate();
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
            utteranceStartedAt = Date.now();
            utteranceFrozenMs = 0;
            utteranceActive = true;
            // Confirmed speech (normal turn or confirmed barge-in; never
            // tentative/TTS-monitoring echo): start live preview bubble.
            startPreviewUtterance();
            callbacks.onTelemetry({ event: 'speech_start', ...info });
            emitState();
        },
        onUtteranceSnapshot: snapshot => { void handleUtteranceSnapshot(snapshot); },
        onSpeechSegment: segment => {
            freezeUtteranceClock();
            continuationInProgress = false;
            const endpointAtPerf = performance.now();
            const endpointWaitMs = Math.max(0, Number(options.vad?.endOfSpeechSilenceMs)
                || CONVERSE_VAD_DEFAULTS.endOfSpeechSilenceMs || 0);
            pendingVoiceTiming = {
                endpointAtPerf,
                // Speech end precedes the endpoint by the silence wait.
                speechEndedAtPerf: endpointAtPerf - endpointWaitMs,
                endpointWaitMs,
                previewPartialCount,
                preview429Count
            };
            stopPreviewRequests();
            callbacks.onTelemetry({
                event: 'endpoint', durationMs: segment?.durationMs || 0,
                voicedMs: segment?.voicedMs || 0, endpointWaitMs
            });
            if (sttTranscribing) {
                if (segment?.blob?.size && bufferedSegments.length < MAX_SEGMENTS_PER_TURN - 1) bufferedSegments.push(segment);
                else if (segment?.blob?.size) {
                    overflowSegmentCount += 1;
                    callbacks.onTelemetry({ event: 'segment_overflow', buffered: bufferedSegments.length, overflow: overflowSegmentCount });
                }
                notifyContinuation?.();
            } else {
                void handleSpeechSegment(segment);
            }
        },
        onSpeechRejected: info => {
            clearCandidate();
            forceSubmitNext = false;
            if (pendingFragment) freezeUtteranceClock(); else resetUtteranceClock();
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
            clearCandidate();
            recovering = true;
            forceSubmitNext = false;
            resetUtteranceClock();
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
    };
    const audioSession = options.audioSession
        || options.createAudioSession?.(audioSessionOptions)
        || createConverseAudioSession(audioSessionOptions);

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
            nearFieldMode,
            userLevelRms: learnedUserLevelRms,
            candidateHold: Boolean(candidate),
            utteranceActive,
            utteranceStartedAt,
            utteranceDurationMs: utteranceActive && utteranceStartedAt > 0
                ? Math.max(0, Date.now() - utteranceStartedAt) : utteranceFrozenMs,
            hasPendingFragment: Boolean(pendingFragment),
            pendingFragmentText: pendingFragment,
            endpointPending: forceSubmitNext,
            sessionId: localSessionSeq,
            turnToken: localTurnSeq,
            language,
            state: converseEnabled ? (recovering ? 'RECOVERING' : (muted ? 'MUTED' : (sttTranscribing ? 'TRANSCRIBING' : machineState))) : 'OFF',
            pipelineMode: health.pipelineMode,
            audioHealth: health,
            lastResumptionLatencyMs,
            lastSttLatencyMs,
            previewPartialCount,
            preview429Count,
            previewInFlight: Boolean(partialInFlight),
            previewCooldownUntil,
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
        pushNearFieldConfig();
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
        // A fresh listening gate is a fresh utterance clock, unless a held
        // fragment is awaiting its continuation (keep its frozen time).
        if (!pendingFragment && !utteranceActive) resetUtteranceClock();
        audioSession.setGate(true, { echoSuppressionMs, preserveSpeech: true });
        if (lastSpeechEndedAt > 0) {
            lastResumptionLatencyMs = Math.max(0, Math.round(performance.now() - lastSpeechEndedAt));
            lastSpeechEndedAt = 0;
        }
        emitState();
        return true;
    }


    function isPreviewBlocked() {
        return !previewConfig.enabled || Date.now() < previewCooldownUntil;
    }

    function notePreview429(res) {
        preview429Count += 1;
        let retryAfterMs = 0;
        try {
            const raw = res?.headers?.get?.('retry-after');
            const seconds = Number(raw);
            if (Number.isFinite(seconds) && seconds > 0) retryAfterMs = seconds * 1000;
        } catch { /* ignored */ }
        const cooldownMs = Math.min(300000, Math.max(previewConfig.cooldownMs, retryAfterMs));
        previewCooldownUntil = Date.now() + cooldownMs;
        previewQueuedSnapshot = null;
        previewSnapshotDue = false;
        clearPreviewTimer();
        callbacks.onTelemetry({ event: 'preview_429', cooldownMs, preview429Count });
        // Automatic recovery: if this utterance is somehow still active
        // when the cooldown lapses, scheduling resumes on its own. The
        // next utterance also recovers because the check is time-based.
        if (previewActive) schedulePreviewSnapshot(cooldownMs + 10);
    }

    function clearPreviewTimer() {
        if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
        if (previewSnapshotWaitTimer) { clearTimeout(previewSnapshotWaitTimer); previewSnapshotWaitTimer = null; }
    }

    function stopPreviewRequests() {
        previewActive = false;
        previewSeq += 1;
        previewQueuedSnapshot = null;
        previewSnapshotDue = false;
        clearPreviewTimer();
        if (partialInFlight?.kind === 'preview') {
            try { partialInFlight.controller.abort('preview_stopped'); } catch { /* ignored */ }
        }
    }

    function schedulePreviewSnapshot(delayMs) {
        clearPreviewTimer();
        if (!previewActive) return;
        const blockedForMs = previewCooldownUntil - Date.now();
        const waitMs = Math.max(0, delayMs, blockedForMs > 0 ? blockedForMs + 10 : 0);
        previewTimer = setTimeout(() => {
            previewTimer = null;
            if (!previewActive || !converseEnabled || muted || recovering) return;
            if (isPreviewBlocked()) { schedulePreviewSnapshot(previewCooldownUntil - Date.now() + 10); return; }
            if (performance.now() - previewStartedAt > previewConfig.maxMs) {
                stopPreviewRequests();
                return;
            }
            if (partialInFlight) {
                // Latest-snapshot-only queue: remember that a fresh
                // snapshot is due; it is taken when the gate frees, so
                // no stale PCM and no overlapping request.
                previewSnapshotDue = true;
                return;
            }
            requestPreviewSnapshot();
        }, waitMs);
    }

    function requestPreviewSnapshot() {
        if (!previewActive || isPreviewBlocked() || partialInFlight) return false;
        previewSeq += 1;
        const requested = audioSession.requestUtteranceSnapshot?.(previewSeq);
        if (!requested) {
            // No PCM snapshot source (MediaRecorder fallback): the
            // Listening bubble stays, final transcript replaces it.
            stopPreviewRequests();
            return false;
        }
        // If the snapshot never arrives, keep the cadence instead of
        // stalling preview for the rest of the utterance.
        if (previewSnapshotWaitTimer) clearTimeout(previewSnapshotWaitTimer);
        previewSnapshotWaitTimer = setTimeout(() => {
            previewSnapshotWaitTimer = null;
            if (previewActive && !partialInFlight) {
                schedulePreviewSnapshot(previewIntervalForElapsedMs(
                    performance.now() - previewStartedAt, previewConfig));
            }
        }, Math.max(500, previewConfig.fetchTimeoutMs));
        return true;
    }

    function startPreviewUtterance() {
        stopPreviewRequests();
        previewPartialCount = 0;
        preview429Count = 0;
        if (isPreviewBlocked() || !converseEnabled || muted || recovering) {
            // Still mark active during cooldown so recovery can resume
            // mid-utterance; no requests are made while blocked.
            if (previewConfig.enabled && converseEnabled && !muted && !recovering) {
                previewUtteranceId += 1;
                previewActive = true;
                previewStartedAt = performance.now();
                schedulePreviewSnapshot(previewConfig.firstMs);
            }
            return;
        }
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

    function drainQueuedPreview() {
        if (!previewActive || partialInFlight || isPreviewBlocked()
            || !converseEnabled || muted || recovering) return;
        if (previewQueuedSnapshot) {
            const snapshot = previewQueuedSnapshot;
            previewQueuedSnapshot = null;
            // Respect minimum spacing between partial request starts.
            const elapsed = performance.now() - previewStartedAt;
            const spacing = previewIntervalForElapsedMs(elapsed, previewConfig);
            const sinceLast = performance.now() - previewLastRequestAt;
            if (previewLastRequestAt && sinceLast < spacing) {
                previewQueuedSnapshot = snapshot;
                schedulePreviewSnapshot(spacing - sinceLast);
                // Timer path requests a fresh snapshot instead; drop the
                // queued PCM so only the latest snapshot is ever sent.
                previewQueuedSnapshot = null;
                previewSnapshotDue = true;
                return;
            }
            void runPreviewSnapshot(snapshot);
            return;
        }
        if (previewSnapshotDue) {
            previewSnapshotDue = false;
            requestPreviewSnapshot();
        }
    }

    async function handleUtteranceSnapshot(snapshot) {
        if (candidate && snapshot?.requestId === candidate.snapshotSeq) {
            await handleCandidateSnapshot(snapshot);
            return;
        }
        if (previewSnapshotWaitTimer) { clearTimeout(previewSnapshotWaitTimer); previewSnapshotWaitTimer = null; }
        if (!previewActive || !converseEnabled || muted || recovering) return;
        if (isPreviewBlocked()) return;
        if (nearFieldMode !== 'off' && Number(snapshot?.voicedRmsP70) > 0
            && Number(snapshot.voicedRmsP70) < listeningNearGate() / 2) {
            // Far voice never renders as the user's live bubble and never
            // spends a partial STT call.
            callbacks.onTelemetry({ event: 'preview_far_gated', voicedRmsP70: snapshot.voicedRmsP70 });
            schedulePreviewSnapshot(previewIntervalForElapsedMs(
                performance.now() - previewStartedAt, previewConfig));
            return;
        }
        if (!snapshot?.pcm16 || snapshot.requestId !== previewSeq) {
            if (previewActive) {
                schedulePreviewSnapshot(previewIntervalForElapsedMs(
                    performance.now() - previewStartedAt, previewConfig));
            }
            return;
        }
        if (Number(snapshot.durationMs) > previewConfig.maxMs) {
            stopPreviewRequests();
            return;
        }
        if (partialInFlight) {
            // Latest snapshot only: replace any older queued snapshot.
            previewQueuedSnapshot = snapshot;
            return;
        }
        await runPreviewSnapshot(snapshot);
    }

    async function runPreviewSnapshot(snapshot) {
        const myUtterance = previewUtteranceId;
        const mySeq = snapshot.requestId;
        const mySession = localSessionSeq;
        const reqController = new AbortController();
        const gateEntry = { kind: 'preview', controller: reqController, promise: null };
        partialInFlight = gateEntry;
        previewLastRequestAt = performance.now();
        const timer = setTimeout(() => reqController.abort('preview_timeout'), previewConfig.fetchTimeoutMs);
        const startedAt = performance.now();
        const run = (async () => {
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
                        filterHallucinations: true, partial: 'preview',
                        model: options.model || 'whisper-large-v3-turbo'
                    })
                });
                if (res.status === 429) {
                    // Preview must never starve real turns: cool down and
                    // recover automatically. Final transcription unaffected.
                    notePreview429(res);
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
                    ? `${pendingFragment.replace(/[,…]+$/u, '').trimEnd()} ${cleaned}`
                    : cleaned;
                previewPartialCount += 1;
                callbacks.onInterim(display, getState());
                callbacks.onTelemetry({
                    event: 'preview_partial',
                    latencyMs: Math.round(performance.now() - startedAt),
                    durationMs: Number(snapshot.durationMs) || 0,
                    previewPartialCount
                });
            } catch {
                // Partial failures are silent by design.
            } finally {
                clearTimeout(timer);
                if (partialInFlight === gateEntry) partialInFlight = null;
                if (previewActive && !isPreviewBlocked()) {
                    if (previewQueuedSnapshot || previewSnapshotDue) {
                        drainQueuedPreview();
                    } else {
                        schedulePreviewSnapshot(previewIntervalForElapsedMs(
                            performance.now() - previewStartedAt, previewConfig));
                    }
                }
            }
        })();
        gateEntry.promise = run;
        await run;
    }

    function abortPendingStt(reason = 'cancelled') {
        forceSubmitNext = false;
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

    async function nextBufferedSegment(forceSubmit = false) {
        // Send-now must not wait for a continuation segment that may never
        // come; already-buffered audio is still included.
        if (!forceSubmit && !bufferedSegments.length && continuationInProgress) {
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
        const forceSubmit = forceSubmitNext;
        forceSubmitNext = false;
        if (!converseEnabled || muted || recovering) return;
        if (sttTranscribing || (!capturingInterruption && isAssistantBusyOrSpeaking())) return;
        if (!segment?.blob || segment.blob.size === 0) return;
        const segmentP70 = Number(segment.voicedRmsP70) || 0;
        if (nearFieldMode !== 'off' && !capturingInterruption && segmentP70 > 0
            && segmentP70 < listeningNearGate() / 2) {
            // Far-voice segment: drop before STT/submit, resume silently.
            // A held pending fragment is NOT merged with TV audio.
            callbacks.onTelemetry({
                event: 'far_segment_dropped', voicedRmsP70: segmentP70,
                voicedRmsP90: segment.voicedRmsP90 || 0, userLevelRms: learnedUserLevelRms
            });
            callbacks.onInterim(pendingFragment || '', getState());
            if (!pendingFragment && converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
                transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'far_segment_dropped' } });
                openListeningGate();
            }
            return;
        }

        const mySession = localSessionSeq;
        const myTurn = ++localTurnSeq;
        overflowSegmentCount = 0;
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
            const rawTranscripts = result.ok ? [String(result.text || '')] : [];
            let learnSample = segmentP70 > 0
                ? { voicedRmsP70: segmentP70, voicedMs: Number(segment.voicedMs) || 0 } : null;
            // Drain every queued segment (up to the cap), not just the
            // first two: the 4th+ burst used to be cleared silently.
            // One segment failing must not discard the rest either;
            // keep draining already-buffered audio and remember the
            // failure for the error path below.
            let segmentFailure = result.ok ? null : result;
            for (let index = 1; index < MAX_SEGMENTS_PER_TURN && mySession === localSessionSeq && myTurn === localTurnSeq; index++) {
                if (segmentFailure && !bufferedSegments.length) break;
                const next = await nextBufferedSegment(forceSubmit || Boolean(segmentFailure));
                if (!next || mySession !== localSessionSeq || myTurn !== localTurnSeq) break;
                const nextP70 = Number(next.voicedRmsP70) || 0;
                if (nearFieldMode !== 'off' && nextP70 > 0 && nextP70 < listeningNearGate() / 2) {
                    callbacks.onTelemetry({ event: 'far_segment_dropped', voicedRmsP70: nextP70, buffered: true });
                    continue;
                }
                result = await transcribeSegment(next.blob, next.mimeType || 'audio/wav', mySession, myTurn);
                if (result.ok) {
                    transcripts.push(cleanTranscript(result.text));
                    rawTranscripts.push(String(result.text || ''));
                    if (nextP70 > 0 && Number(next.voicedMs) > (learnSample?.voicedMs || 0)) {
                        learnSample = { voicedRmsP70: nextP70, voicedMs: Number(next.voicedMs) || 0 };
                    }
                } else if (!result.aborted) {
                    segmentFailure = result;
                }
            }
            if (segmentFailure && !transcripts.some(text => text && hasSpeechContent(text))) result = segmentFailure;
            else if (transcripts.length) result = { ...result, ok: true };
            if (!converseEnabled || muted || recovering || mySession !== localSessionSeq || myTurn !== localTurnSeq || result.aborted) {
                return;
            }

            const droppedSegments = overflowSegmentCount + bufferedSegments.length;
            overflowSegmentCount = 0;
            clearBufferedSegments();
            sttTranscribing = false;
            if (droppedSegments > 0) {
                callbacks.onTelemetry({ event: 'segments_dropped_disclosed', count: droppedSegments });
                callbacks.onError('That was a very long turn and the last part could not be included. Please repeat the last part.');
            }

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
                pendingFragmentSubmit = null;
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
                    sttLatencyMs: result.latencyMs,
                    voiceTelemetry: {
                        ...(pendingVoiceTiming || {}),
                        sttMs: result.latencyMs || lastSttLatencyMs || 0
                    }
                });
                learnFromSubmittedTurn(learnSample || pendingLearnSample);
                pendingLearnSample = null;
                if (converseEnabled && mySession === localSessionSeq && myTurn === localTurnSeq
                    && !muted && !recovering && !sttTranscribing && !isAssistantBusyOrSpeaking()
                    && !audioSession.isGateOpen()) {
                    resumeListening({ afterSpeech: false, reason: 'post_turn_ensure' });
                }
            };

            const hadPendingFragment = Boolean(pendingFragment);
            const cleaned = transcripts.filter(text => text && hasSpeechContent(text)).reduce((merged, text) =>
                merged ? `${merged.replace(/[,\u2026]+$/u, '').trimEnd()} ${text}` : text, '');
            const rawCombined = rawTranscripts.join(' ').trim();
            if (wasInterruptionTurn && !hadPendingFragment && isBackchannelOnlyTranscript(rawCombined)) {
                // Raw check before filler stripping hid mhm/hmm: resume the
                // interrupted reply, never learn from a backchannel.
                const resumed = typeof options.onBackchannelResume === 'function'
                    ? Boolean(options.onBackchannelResume(rawCombined))
                    : Boolean(globalThis.resumeInterruptedConverseSpeech?.());
                if (resumed) {
                    callbacks.onInterim('', getState());
                    lastErrorMessage = '';
                    callbacks.onTelemetry({ event: 'backchannel_resumed' });
                    emitState();
                    return;
                }
            }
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

            if (!forceSubmit && !hadPendingFragment && continuationGraceMs > 0 && shouldHoldHumanPause(combined, rawCombined)
                && converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
                pendingFragment = combined;
                pendingLearnSample = learnSample;
                callbacks.onInterim(combined, getState());
                lastErrorMessage = '';
                transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'awaiting_continuation' } });
                openListeningGate();
                const flushFragment = (force = false) => {
                    if (pendingFragmentTimer) {
                        clearTimeout(pendingFragmentTimer);
                        pendingFragmentTimer = null;
                    }
                    if (!pendingFragment || !converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq || muted || recovering || sttTranscribing) return;
                    if (continuationInProgress && !force) {
                        pendingFragmentTimer = setTimeout(() => flushFragment(false), 150);
                        return;
                    }
                    const toFlush = pendingFragment;
                    pendingFragment = '';
                    pendingFragmentSubmit = null;
                    void submitFinalTranscript(toFlush);
                };
                pendingFragmentSubmit = () => flushFragment(true);
                pendingFragmentTimer = setTimeout(() => flushFragment(false), continuationGraceMs);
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
        clearPendingFragment();
        forceSubmitNext = false;
        resetUtteranceClock();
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
        pushNearFieldConfig();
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
        forceSubmitNext = false;
        resetUtteranceClock();
        clearResumeRetry();
        clearCandidate();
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
        learnedUserLevelRms = 0;
        lastUserTurnAt = 0;
        lastStreamKey = null;
        pendingLearnSample = null;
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
        language = normalizeLanguage(lang || 'en-US');
        emitState();
        return language;
    }

    function setVadConfig(partial = {}) {
        if (partial?.nearFieldMode !== undefined) {
            nearFieldMode = normalizeNearFieldMode(partial.nearFieldMode);
        }
        const result = audioSession.updateVadConfig?.({
            ...partial,
            nearFieldMode,
            userLevelRms: learnedUserLevelRms,
            nearFieldMarginBoostDb: nearFieldMarginBoostDb()
        }) || null;
        callbacks.onTelemetry({ event: 'near_field_config', nearFieldMode, userLevelRms: learnedUserLevelRms });
        emitState();
        return result;
    }

    function setTtsReference(info = {}) {
        return audioSession.setTtsReference?.(info) || false;
    }

    // Recording-bar trash: throw away only the current utterance (live
    // audio, preview partials, held fragment) and keep listening. Unlike
    // the near-field candidate reject, the user's own discard applies no
    // far-voice suppression: speaking again at the same level must work.
    function discardUtterance() {
        if (!converseEnabled || muted || recovering || sttTranscribing) return false;
        if (!audioSession.isActive() && !utteranceActive && !pendingFragment) return false;
        const busy = isAssistantBusyOrSpeaking();
        if (busy && !utteranceActive && !candidate && !pendingFragment) return false;
        const wasCapturingInterruption = capturingInterruption;
        if (candidate) {
            clearCandidate();
            restoreDuck({ reason: 'utterance_discarded' });
        }
        stopPreviewRequests();
        previewUtteranceId += 1;
        clearPendingFragment();
        clearBufferedSegments();
        continuationInProgress = false;
        forceSubmitNext = false;
        resetUtteranceClock();
        audioSession.discardCandidate?.({ suppressGateRms: 0, suppressMs: 0 });
        callbacks.onInterim('', getState());
        callbacks.onTelemetry({ event: 'utterance_discarded' });
        if (wasCapturingInterruption) {
            capturingInterruption = false;
            monitoringInterruption = false;
            resumeListening({ reason: 'utterance_discarded' });
        } else if (!busy && !audioSession.isGateOpen()) {
            openListeningGate();
        }
        emitState();
        return true;
    }

    // Recording-bar send: endpoint the utterance now instead of waiting
    // for endpoint silence, and force-submit past the continuation /
    // held-fragment grace. A held fragment with no live speech submits
    // immediately; live speech flushes through the normal segment path.
    function endpointNow() {
        if (!converseEnabled || muted || recovering || sttTranscribing) return false;
        if (utteranceActive) {
            forceSubmitNext = true;
            audioSession.flushSpeech?.();
            callbacks.onTelemetry({ event: 'endpoint_now', via: 'flush' });
            emitState();
            return true;
        }
        if (pendingFragment && pendingFragmentSubmit) {
            const submit = pendingFragmentSubmit;
            pendingFragmentSubmit = null;
            callbacks.onTelemetry({ event: 'endpoint_now', via: 'fragment' });
            submit();
            return true;
        }
        return false;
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
        discardUtterance,
        endpointNow,
        prepareSubmit: () => Promise.resolve(true),
        getAudioSession: () => audioSession
    };
}
