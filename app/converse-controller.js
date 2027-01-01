import { serializeRequestPayload, isPayloadTooLarge } from './request-payload.js';
import { getSpeechRecognitionPreferences, tryLocalSpeech, cloudSpeechLanguage } from './tinyasr-client.js';
import {
    blobToBase64, encodePcm16ToWav, CONVERSE_VAD_DEFAULTS,
    normalizeNearFieldMode, nearFieldGateForState, updateLearnedUserLevel,
    decideBargeInCandidate, echoTokenOverlap
} from './converse-audio-pipeline.js?v=2.4.8';
import { createConverseAudioSession } from './converse-audio-session.js?v=2.4.8';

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
    let speechPrefs = options.speechPrefs || getSpeechRecognitionPreferences();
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
    // Held transcript: every transcribed Converse segment accumulates
    // here and is NOT sent to chat (and never rendered there) until the
    // user presses the arc reactor button (endpointNow). Silence only
    // ends a segment; it never submits the turn by itself.
    let pendingFragment = '';
    let heldSttLatencyMs = null;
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
    // Partial-STT config now serves only the near-field barge-in
    // candidate check. There is no live transcript preview: the held
    // transcript stays out of chat until the arc reactor is pressed, so
    // preview partials would only spend quota to render nothing.
    const previewConfig = {
        enabled: options.previewEnabled !== false,
        fetchTimeoutMs: Math.max(50, Number(options.previewFetchTimeoutMs ?? 6000)),
        // 429 cooldown with automatic recovery (never until reload).
        cooldownMs: Math.max(10, Number(options.previewCooldownMs ?? 60000))
    };
    let previewCooldownUntil = 0;
    // Single in-flight gate for barge-candidate partials:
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

    function clearPendingFragment() {
        pendingFragment = '';
        heldSttLatencyMs = null;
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
        if (candidate.confirmTimer) clearTimeout(candidate.confirmTimer);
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
        // Discard the candidate audio. Suppress only proven far/echo
        // levels, briefly: a deadline/backchannel reject is often the
        // user's own voice, and suppressing that level for 15s made
        // every retry inaudible — interruptions simply stopped working.
        const suppressible = ['far_level', 'far_transcript', 'echo_similar'].includes(reason);
        audioSession.discardCandidate?.({
            suppressGateRms: suppressible
                ? (stats.voicedRmsP90 || held?.stats?.voicedRmsP90 || 0) * 1.35 : 0,
            suppressMs: suppressible ? 6000 : 0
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
        const confirmed = Boolean(audioSession.confirmCandidate?.());
        if (!confirmed) {
            rejectCandidateHold('confirm_unavailable', stats);
            return false;
        }
        // If promotion never lands (candidate already ended in the
        // worklet), do not sit ducked with a stuck candidate forever.
        const held = candidate;
        held.confirmTimer = setTimeout(() => {
            if (candidate === held && held.confirmedPending && !capturingInterruption) {
                rejectCandidateHold('confirm_timeout', stats);
            }
        }, 900);
        return true;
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
            confirmTimer: null,
            partialPending: false,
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
            if (requested) candidate.partialPending = true;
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
        }, Math.max(10, Number(options.candidatePartialMs ?? 450)));
        // The deadline must outlive a real partial-STT round trip:
        // snapshot at ~450ms + network transcription routinely took
        // longer than the old 1600ms cap, so genuine interruptions
        // were rejected (and then suppressed) before the verdict
        // arrived. While a partial is in flight, extend in steps up
        // to a hard cap so generation is never held hostage forever.
        const deadlineMs = Math.max(50, Number(options.candidateDeadlineMs ?? 3200));
        const scheduleDeadline = delay => {
            candidate.deadlineTimer = setTimeout(() => {
                if (!candidate || candidate.confirmedPending) return;
                if (candidate.partialPending
                    && performance.now() - candidate.startedAt < deadlineMs + 3000) {
                    scheduleDeadline(700);
                    return;
                }
                rejectCandidateHold('deadline');
            }, delay);
        };
        scheduleDeadline(deadlineMs);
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
        if (!snapshot?.pcm16) { held.partialPending = false; return; } // hold to deadline
        if (isPreviewBlocked()) { held.partialPending = false; return; } // hold to deadline, no partial spend
        if (partialInFlight) { held.partialPending = false; return; } // another candidate partial owns the gate
        const reqController = new AbortController();
        held.abort = reqController;
        const gateEntry = { kind: 'candidate', controller: reqController, promise: null };
        partialInFlight = gateEntry;
        const timer = setTimeout(() => reqController.abort('candidate_partial_timeout'), previewConfig.fetchTimeoutMs);
        try {
            const encoded = encodePcm16ToWav(snapshot.pcm16, snapshot.sampleRate || 16000);
            // Keep the interruption deadline bounded, but leave most of it for
            // Whisper if an Automatic-mode local attempt is too slow.
            const localBudgetMs = speechPrefs.mode === 'local'
                ? Math.max(1, previewConfig.fetchTimeoutMs - 10)
                : Math.min(2000, Math.max(1, Math.floor(previewConfig.fetchTimeoutMs * 0.4)));
            const local = await tryLocalSpeech(encoded.blob, {prefs:speechPrefs, signal:reqController.signal,
                timeoutMs:localBudgetMs, transcribe:options.localTranscriber});
            if (reqController.signal.aborted || candidate !== held || held.confirmedPending) return;
            let rawText = '';
            if (local) {
                if(!local.ok)return;
                rawText=local.text;
            } else {
                const base64Audio = await blobToBase64(encoded.blob);
                if (!base64Audio || reqController.signal.aborted || candidate !== held) return;
                const res = await fetchImpl('/api/stt', {
                    method: 'POST',
                    signal: reqController.signal,
                    headers: { 'Content-Type': 'application/json' },
                    body: serializeRequestPayload({
                        audioBase64: base64Audio, mimeType: 'audio/wav', language: cloudSpeechLanguage(speechPrefs,language),
                        filterHallucinations: true, partial: 'candidate',
                        model: options.model || 'whisper-large-v3-turbo'
                    })
                });
                if (res.status === 429) { notePreview429(res); return; }
                if (candidate !== held || held.confirmedPending) return;
                const data = await res.json().catch(() => ({}));
                if (candidate !== held || held.confirmedPending || !res.ok || !data?.success) return;
                rawText = String(data.text || '');
            }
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
            held.partialPending = false;
            if (held.abort === reqController) held.abort = null;
            if (partialInFlight === gateEntry) partialInFlight = null;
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
            // Confirmed speech: no live transcript anywhere; words are
            // held after transcription until the reactor press.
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
            callbacks.onInterim('', getState());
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
            callbacks.onInterim('', getState());
            tentativeSoftPaused = false;
            localTurnSeq += 1;
            // Held transcript survives audio recovery: it is already
            // text, and the reactor press can still send it.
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
            hasHeldTranscript: Boolean(pendingFragment),
            heldTranscriptText: pendingFragment,
            heldWordCount: pendingFragment ? pendingFragment.split(/\s+/).filter(Boolean).length : 0,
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
        callbacks.onTelemetry({ event: 'preview_429', cooldownMs, preview429Count });
        // Time-based cooldown: candidate partials recover on their own
        // once it lapses; final transcription is never blocked by it.
    }

    async function handleUtteranceSnapshot(snapshot) {
        // Snapshots serve only the near-field barge-in candidate check.
        // There is no live transcript preview to feed.
        if (candidate && snapshot?.requestId === candidate.snapshotSeq) {
            await handleCandidateSnapshot(snapshot);
        }
    }

    function abortPendingStt(reason = 'cancelled') {
        forceSubmitNext = false;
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
        if (speechPrefs.mode === 'local' || (speechPrefs.mode === 'auto' && speechPrefs.prepared)) {
            const localController = new AbortController();
            sttAbortController = localController;
            const unregister = getStateMachine()?.registerTurnController?.(localController);
            let local;
            try {
                local = await tryLocalSpeech(wavBlob, {prefs:speechPrefs,signal:localController.signal,
                    timeoutMs:Math.min(speechPrefs.mode === 'local' ? 16000 : 5000, Math.max(1, Number(options.transcriptionTimeoutMs) || DEFAULT_STT_TIMEOUT_MS) - 1),
                    transcribe:options.localTranscriber});
            } finally {
                unregister?.();
                if(sttAbortController === localController)sttAbortController=null;
            }
            if (!converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq || localController.signal.aborted) return {aborted:true};
            if(local) {
                lastSttLatencyMs = local.latencyMs || 0;
                callbacks.onTelemetry({event:'stt_engine',engine:'tinyasr',success:local.ok});
                return local;
            }
        }
        const base64Audio = await blobToBase64(wavBlob);
        if (!base64Audio || !converseEnabled || mySession !== localSessionSeq || myTurn !== localTurnSeq) {
            return { aborted: true };
        }

        const payload = serializeRequestPayload({
            audioBase64: base64Audio,
            mimeType,
            language: cloudSpeechLanguage(speechPrefs,language),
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

    // Arc reactor press: the only path that sends the held transcript
    // to chat (onFinal) and starts the reply. Clears the hold first so
    // a double press can never send the same words twice.
    async function submitHeldTranscript() {
        const finalText = pendingFragment.trim();
        if (!finalText || !converseEnabled) return false;
        const mySession = localSessionSeq;
        const myTurn = localTurnSeq;
        const sttLatencyMs = heldSttLatencyMs || lastSttLatencyMs || 0;
        clearPendingFragment();
        callbacks.onTelemetry({ event: 'held_transcript_submitted', latencyMs: sttLatencyMs });
        audioSession.setGate(false);
        lastErrorMessage = '';
        transitionMachine('SUBMITTING', {
            turnId: `converse_${mySession}_${myTurn}`,
            metadata: { mode: 'converse', sttLatencyMs }
        });
        emitState();
        await callbacks.onFinal(finalText, {
            sessionId: mySession,
            turnToken: myTurn,
            source: 'converse',
            autoSubmit: true,
            converseEnabled: true,
            settled: true,
            sttLatencyMs,
            voiceTelemetry: {
                ...(pendingVoiceTiming || {}),
                sttMs: sttLatencyMs
            }
        });
        learnFromSubmittedTurn(pendingLearnSample);
        pendingLearnSample = null;
        if (converseEnabled && mySession === localSessionSeq && myTurn === localTurnSeq
            && !muted && !recovering && !sttTranscribing && !isAssistantBusyOrSpeaking()
            && !audioSession.isGateOpen()) {
            resumeListening({ afterSpeech: false, reason: 'post_turn_ensure' });
        }
        return true;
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
            callbacks.onInterim('', getState());
            if (converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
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
            if (segmentFailure && hasValidTranscript) {
                // One segment failed while others transcribed: the held
                // transcript is missing a part. Disclose it (held words
                // are kept) instead of silently sending an incomplete
                // turn when the reactor is pressed.
                callbacks.onTelemetry({ event: 'segment_failed_disclosed', code: segmentFailure.code || '' });
                callbacks.onError('Part of that could not be transcribed. Your other words are kept — please repeat the missing part before sending.');
            }
            if (!result.ok && !hasValidTranscript) {
                forceSubmitNext = false;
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

            const hadPendingFragment = Boolean(pendingFragment);
            const cleaned = transcripts.filter(text => text && hasSpeechContent(text)).reduce((merged, text) =>
                merged ? `${merged.replace(/[,\u2026]+$/u, '').trimEnd()} ${text}` : text, '');
            const rawCombined = rawTranscripts.join(' ').trim();
            // A reactor press during transcription lands here too.
            const shouldSubmit = forceSubmit || forceSubmitNext;
            forceSubmitNext = false;
            if (wasInterruptionTurn && !hadPendingFragment && isBackchannelOnlyTranscript(rawCombined)) {
                // Raw check before filler stripping hid mhm/hmm: resume the
                // interrupted reply, never learn from a backchannel, and
                // never hold a backchannel as a turn to send.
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
                // Noise/empty segment: any held transcript stays held
                // unless this segment was the reactor press itself.
                callbacks.onInterim('', getState());
                if (shouldSubmit && hadPendingFragment) {
                    await submitHeldTranscript();
                    return;
                }
                if (converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
                    transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'empty_transcript' } });
                    openListeningGate();
                } else {
                    emitState();
                }
                return;
            }

            // Accumulate into the held transcript. Nothing reaches chat
            // here: no bubble, no generation, no auto-send on silence.
            pendingFragment = hadPendingFragment
                ? `${pendingFragment.replace(/[.,…]+$/u, '').trimEnd()} ${cleaned}`
                : cleaned;
            pendingLearnSample = learnSample || pendingLearnSample;
            heldSttLatencyMs = result.latencyMs || lastSttLatencyMs || 0;
            lastErrorMessage = '';
            callbacks.onTelemetry({
                event: 'held_transcript_updated',
                heldWordCount: pendingFragment.split(/\s+/).filter(Boolean).length
            });

            if (wasInterruptionTurn && !hadPendingFragment && isBackchannelOnlyTranscript(cleaned)) {
                const resumed = typeof options.onBackchannelResume === 'function'
                    ? Boolean(options.onBackchannelResume(cleaned))
                    : Boolean(globalThis.resumeInterruptedConverseSpeech?.());
                if (resumed) {
                    clearPendingFragment();
                    callbacks.onInterim('', getState());
                    callbacks.onTelemetry({ event: 'backchannel_resumed' });
                    emitState();
                    return;
                }
            }

            if (shouldSubmit) {
                await submitHeldTranscript();
                return;
            }
            // Keep listening so the user can add more before pressing
            // the reactor; the held words survive pauses of any length.
            callbacks.onInterim('', getState());
            if (converseEnabled && !muted && !recovering && canResumeAfterTranscription()) {
                transitionMachine('LISTENING', { metadata: { mode: 'converse', reason: 'awaiting_reactor_press' } });
                openListeningGate();
            } else {
                emitState();
            }
            return;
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
        speechPrefs = options.speechPrefs || getSpeechRecognitionPreferences();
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
        // Held transcript is preserved: TTS for another turn must not
        // silently drop words the user has not sent yet.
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
        // No blind window at sentence start: a 420ms suppression here
        // swallowed short interruptions ("wait", "stop") whole. The
        // TTS reference level + sustained-voice floor + ducking are
        // the echo guard during playback; suppression is for the
        // echo tail after playback ends.
        monitorForInterruption({ interruptible: true, refreshEcho: true, echoSuppressionMs: 0 });
        emitState();
        return true;
    }

    function noteSpeechPlaybackEnded() {
        if (!converseEnabled || muted || recovering) return false;
        lastSpeechEndedAt = performance.now();
        // Cover only the short echo tail; the 1s full-stop gap is
        // prime interruption time and must stay audible.
        monitorForInterruption({ interruptible: true, refreshEcho: true, echoSuppressionMs: 120 });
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
            echoSuppressionMs: echoSuppressionMs !== null ? echoSuppressionMs : 0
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

        // Muting preserves the held transcript (reactor can still send
        // it); ending Converse discards it.
        if (shouldDisable || !stopOpts.mute) clearPendingFragment();
        forceSubmitNext = false;
        resetUtteranceClock();
        clearResumeRetry();
        clearCandidate();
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
    // audio, held transcript) and keep listening. Unlike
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

    // Arc reactor press: send the held
    // transcript to chat and start the reply. Live speech flushes
    // first and submits combined with anything already held; a press
    // during transcription submits as soon as that segment lands; a
    // held transcript alone submits immediately, even while muted or
    // recovering (it needs no microphone). Nothing held and nothing
    // spoken is a no-op, never an empty send.
    function endpointNow() {
        if (!converseEnabled) return false;
        if (utteranceActive && !muted && !recovering) {
            forceSubmitNext = true;
            audioSession.flushSpeech?.();
            callbacks.onTelemetry({ event: 'endpoint_now', via: 'flush' });
            emitState();
            return true;
        }
        if (sttTranscribing && !muted && !recovering) {
            forceSubmitNext = true;
            // Wake a drain waiting for a continuation segment that the
            // press just declared finished.
            notifyContinuation?.();
            callbacks.onTelemetry({ event: 'endpoint_now', via: 'transcribing' });
            emitState();
            return true;
        }
        if (pendingFragment) {
            if (isAssistantBusyOrSpeaking() && !capturingInterruption
                && getStateMachine()?.getState?.() !== 'TRANSCRIBING') return false;
            callbacks.onTelemetry({ event: 'endpoint_now', via: 'held' });
            void submitHeldTranscript();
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
