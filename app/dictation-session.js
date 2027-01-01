import { getSpeechRecognitionPreferences, shouldUseRecorderForDictation } from './tinyasr-client.js';
// A recording owns its recognizer, recorder, timers and transcript until it settles.
// Stopping capture and cancelling transcription are deliberately separate operations.

export const DICTATION_MAX_DURATION_MS = 15 * 60 * 1000;
export const DICTATION_CAP_WARN_BEFORE_MS = 60 * 1000;

function dictationLimitLabel(maxDurationMs) {
    return maxDurationMs >= 60000
        ? `${Math.max(1, Math.round(maxDurationMs / 60000))}-minute`
        : `${Math.max(1, Math.round(maxDurationMs / 1000))}-second`;
}

export function dictationCapWarningMessage(maxDurationMs = DICTATION_MAX_DURATION_MS) {
    return `Dictation will stop at the ${dictationLimitLabel(maxDurationMs)} limit soon. Your words so far are saved.`;
}

export function dictationCapReachedMessage(maxDurationMs = DICTATION_MAX_DURATION_MS) {
    return `Dictation stopped at the ${dictationLimitLabel(maxDurationMs)} limit. Your words are saved — tap the microphone to continue.`;
}

function normalizeRestartWord(word) {
    return String(word || '').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/**
 * Native-recognition restart handoff: a restarted recognizer often
 * re-emits the last few words (sometimes with one revised word) before
 * continuing. Drop only that overlap — never lose new words, never
 * duplicate the re-emitted tail.
 */
export function mergeRestartTranscript(base = '', incoming = '') {
    const b = String(base || '').trim();
    const inc = String(incoming || '').trim();
    if (!b) return inc;
    if (!inc) return b;
    const bWords = b.split(/\s+/);
    const incWords = inc.split(/\s+/);
    const bNorm = bWords.map(normalizeRestartWord);
    const incNorm = incWords.map(normalizeRestartWord);
    if (incNorm.length >= bNorm.length && bNorm.every((w, i) => w && w === incNorm[i])) {
        const tail = incWords.slice(bWords.length).join(' ');
        return tail ? `${b} ${tail}` : b;
    }
    if (bNorm.length >= incNorm.length && incNorm.every((w, i) => w && w === bNorm[i])) return b;
    const maxOverlap = Math.min(bNorm.length, incNorm.length);
    for (let k = maxOverlap; k >= 1; k--) {
        if (bNorm.slice(-k).every((w, j) => w && w === incNorm[j])) {
            const tail = incWords.slice(k).join(' ');
            return tail ? `${b} ${tail}` : b;
        }
    }
    // One revised word inside the overlap (e.g. "...to the store" ->
    // "to the shop tomorrow"): the restart transcript replaces the
    // overlapped span instead of duplicating "to the".
    for (let k = Math.min(12, maxOverlap); k >= 3; k--) {
        const suffix = bNorm.slice(-k);
        if (!suffix[0] || suffix[0] !== incNorm[0]) continue;
        const matches = suffix.filter((w, j) => w && w === incNorm[j]).length;
        if (matches >= k - 1) {
            return [...bWords.slice(0, -k), ...incWords].join(' ');
        }
    }
    return `${b} ${inc}`;
}

export function createDictationController(options) {
    const { Recognition, createRecorder, formatTranscript, normalizeLanguage, acquireMicrophone } = options;
    const mergeTranscript = typeof options.mergeTranscript === 'function'
        ? options.mergeTranscript
        : mergeRestartTranscript;
    const maxDurationMs = Math.max(100, Number(options.dictationMaxDurationMs) || DICTATION_MAX_DURATION_MS);
    const capWarnBeforeMs = Math.max(0, Math.min(
        Number(options.dictationCapWarnBeforeMs ?? DICTATION_CAP_WARN_BEFORE_MS),
        Math.floor(maxDurationMs / 2)
    ));
    const sessions = new Map();
    let nextId = 0, active = null, externallyProcessing = false;
    let pendingSubmission = null;
    let language = normalizeLanguage(options.language);
    const cleanupMs = Math.max(0, Number(options.postStopCleanupMs ?? 1200));
    const nativeStartTimeoutMs = Math.max(1, Number(options.nativeStartTimeoutMs) || 3000);

    function getState() {
        const pending = [...sessions.values()].filter(s => s.stopped && !s.done);
        const transcribing = pending.length > 0;
        return {
            supported: Boolean(Recognition) || Boolean(globalThis.navigator?.mediaDevices?.getUserMedia && globalThis.MediaRecorder),
            mode: active ? 'dictation' : 'idle', converseEnabled: false,
            listening: Boolean(active && active.phase === 'listening'),
            starting: Boolean(active && active.phase === 'starting'),
            processing: externallyProcessing || transcribing || Boolean(pendingSubmission),
            transcribing, finishing: pending.some(s => s.recognition),
            transcriptionPhase: pending.some(s => s.recorder) ? 'transcribing' : transcribing ? 'cleanup' : 'idle',
            interruptible: false, language, pendingCount: pending.length,
            sessionId: active?.id ?? pending[0]?.id ?? null, submissionPending: Boolean(pendingSubmission),
            // Overlapping clips: the bar displays the active clip, or the
            // oldest still-transcribing clip when none is recording. Event
            // sessionIds alone cannot tell those apart.
            activeSessionId: active?.id ?? null,
            pendingSessionIds: pending.map(s => s.id),
            // Recording-bar facts: total timer origin and whether interim
            // text can exist (native) or only a final transcript (recorder).
            startedAt: active?.startedAt ?? pending[0]?.startedAt ?? 0,
            captureMode: active?.captureMode ?? pending[0]?.captureMode ?? 'idle',
            segmentCount: active?.segmentCount ?? pending[0]?.segmentCount ?? 0,
            capWarning: active?.capWarning || '',
            maxDurationMs
        };
    }
    const emitState = () => options.onState?.(getState());
    const live = s => sessions.get(s.id) === s && !s.done;
    function clearTimers(s) {
        clearTimeout(s.finishTimer); clearTimeout(s.inactivityTimer); clearTimeout(s.restartTimer);
        clearTimeout(s.capWarnTimer); clearTimeout(s.capTimer);
    }
    function observeStream(s, stream) {
        s.unwatch?.();
        const track = stream?.getAudioTracks().find(item => item.readyState === 'live');
        const disconnected = () => {
            if (!live(s) || s.stopped) return;
            s.recorder?.cancel();
            fail(s, 'Microphone disconnected. Reconnect it and try again.');
        };
        track?.addEventListener?.('ended', disconnected);
        s.unwatch = () => track?.removeEventListener?.('ended', disconnected);
        if (active === s) options.onCaptureStream?.(stream);
    }
    function releaseMicrophone(s) {
        s.unwatch?.();
        s.unwatch = null;
        const hadStream = Boolean(s.stream);
        s.stream?.getTracks().forEach(track => track.stop());
        s.stream = null;
        if (hadStream && (active === s || !active)) options.onCaptureStream?.(null);
    }
    function detach(s, abort = false) {
        clearTimeout(s.nativeStartTimer);
        clearTimeout(s.nativeEndTimer);
        s.nativeEndTimer = null;
        const rec = s.recognition;
        s.recognition = null;
        if (!rec) return;
        rec.onresult = rec.onerror = rec.onend = rec.onstart = null;
        if (abort) { try { rec.abort?.(); } catch { /* The recognizer may have already ended. */ } }
    }
    function textFor(s) {
        const combined = [s.earlierText, s.nativeText, s.recordedText].reduce((acc, part) => mergeTranscript(acc, part), '');
        return formatTranscript(combined);
    }
    function publish(s, final = false, settled = false) {
        if (!live(s)) return;
        const text = textFor(s);
        const event = { sessionId: s.id, source: 'vtt', autoSubmit: false, transcriptFinal: final, settled, interrupt: false };
        if (final) {
            if (settled || text !== s.lastFinal) {
                s.lastFinal = text;
                options.onFinal?.(text, event);
            }
        } else {
            options.onInterim?.(text, { ...getState(), ...event });
        }
    }
    function settle(s) {
        if (!live(s)) return;
        clearTimers(s);
        detach(s, true);
        if (active === s) active = null;
        releaseMicrophone(s);
        publish(s, true, true);
        s.done = true;
        sessions.delete(s.id);
        s.resolve();
        emitState();
    }
    function fail(s, message) {
        if (!live(s)) return;
        pendingSubmission = null;
        // An older failed clip must never stop a newer recording.
        settle(s);
        options.onError?.(message, { sessionId: s.id });
    }
    function recorderError(error) {
        return error.code === 'mic_permission_error' ? 'Microphone permission was denied. Tap the site-settings (lock) icon in your browser address bar, allow Microphone, then tap the microphone again.'
            : error.code === 'transcription_empty' ? 'No speech could be transcribed. Please try again.'
            : error.code === 'audio_too_large' ? 'This recording is too large. Please record a shorter clip.'
            : error.code === 'local_stt_unavailable' ? (error.message || 'Prepare TinyASR in Settings or choose Groq Whisper.')
            : error.code === 'transcription_timeout' ? 'Voice transcription timed out. Please try again.'
            : error.code === 'microphone_unavailable' ? 'No working microphone was found.'
            : error.code === 'unsupported_format' ? 'This browser could not start an audio recording. Try voice typing in another browser.'
            : error.code === 'segment_failed' ? 'Part of that dictation could not be transcribed. Your earlier words are saved — tap the microphone to continue or retry the missing part.'
            : error.code === 'unsupported' ? 'Voice input is unavailable in this browser.'
            : 'Voice transcription is temporarily unavailable. Please try again or type your message.';
    }
    function watchRecorderCompletion(s, force = false) {
        if (s.finishTimer && !force) return;
        if (force) clearTimeout(s.finishTimer);
        // Cover the recorder's final chunk and FileReader as well as the upload.
        s.finishTimer = setTimeout(() => {
            if (!live(s) || !s.stopped) return;
            s.recorder.cancel();
            fail(s, recorderError({ code: 'transcription_timeout' }));
        }, Math.max(1, Number(options.transcriptionTimeoutMs) || 20000) + (s.speechPrefs?.mode === 'auto' && s.speechPrefs.prepared ? 5000 : 0));
    }
    async function startRecorder(s) {
        if (!live(s) || s.stopped) return false;
        detach(s, true);
        s.captureMode = 'recorder';
        s.phase = 'starting';
        // Each clip gets a recorder, so starting the next one cannot abort this one's upload.
        s.recorder = createRecorder({
            transcriptionTimeoutMs: options.transcriptionTimeoutMs,
            speechPrefs: s.speechPrefs,
            localTranscriber: options.localTranscriber,
            monitorConverse: false,
            fetch: options.fetch,
            segmentMs: options.dictationSegmentMs,
            segmentBytes: options.dictationSegmentBytes,
            maxTotalBytes: options.dictationMaxTotalBytes,
            segmentRetryDelayMs: options.dictationSegmentRetryDelayMs,
            // Duration cap is owned here so native + recorder share UX.
            maxDurationMs: null,
            onPartialTranscript(text, info = {}) {
                if (!live(s)) return;
                // Completed segments append in order while recording
                // continues: composer + recording bar keep updating and
                // the session timer (startedAt) never resets.
                s.recordedText = String(text || '');
                s.segmentCount = Number(info.segmentCount) || s.segmentCount || 0;
                publish(s);
                if (s.stopped) watchRecorderCompletion(s, true);
                emitState();
            },
            onCapWarning(message) {
                if (!live(s)) return;
                s.capWarning = String(message || '');
                options.onNotice?.(s.capWarning, { sessionId: s.id, kind: 'cap_warning' });
                emitState();
            },
            onCapReached(message) {
                if (!live(s)) return;
                s.capWarning = String(message || '');
                options.onNotice?.(s.capWarning, { sessionId: s.id, kind: 'cap_reached' });
                emitState();
            },
            onCaptureStream(stream) { observeStream(s, stream); },
            onState(state) {
                if (!live(s)) return;
                if (state.recording) s.phase = 'listening';
                if (state.processing) {
                    s.stopped = true;
                    watchRecorderCompletion(s);
                    if (active === s) active = null;
                    s.phase = 'transcribing';
                }
                if (!state.recording && !state.processing && s.stopped) {
                    // Recorder callbacks publish their result synchronously after this terminal state.
                    queueMicrotask(() => settle(s));
                }
                emitState();
            },
            onTranscribed(text) {
                if (!live(s)) return;
                s.recordedText = text;
                settle(s);
            },
            onError(error) {
                // Partial failure: completed segments are already in
                // recordedText/composer; settle preserves them, then the
                // error explains how to continue. Never lose the whole
                // dictation because one segment failed.
                if (error?.partialText && String(error.partialText).length > String(s.recordedText || '').length) {
                    s.recordedText = String(error.partialText);
                }
                fail(s, recorderError(error));
            }
        });
        const stream = s.stream;
        s.stream = null; // The recorder now owns and releases this stream.
        const started = await s.recorder.start(s.language, stream);
        if (!live(s)) return false;
        if (!started) { settle(s); return false; }
        if (s.stopped) s.recorder.stop();
        emitState();
        return !s.stopped;
    }
    function startNative(s) {
        if (!live(s) || s.stopped) return;
        s.captureMode = 'native';
        try {
            const rec = new Recognition();
            s.recognition = rec;
            s.nativeStartedAt = 0;
            const current = () => live(s) && s.recognition === rec;
            rec.lang = s.language; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 1;
            rec.onstart = () => {
                if (!current()) return;
                clearTimeout(s.nativeStartTimer);
                if (live(s) && !s.stopped) { s.phase = 'listening'; s.nativeStartedAt = Date.now(); emitState(); }
            };
            rec.onresult = event => {
                if (!current()) return;
                clearTimeout(s.nativeStartTimer);
                clearTimeout(s.nativeEndTimer);
                s.nativeEndTimer = null;
                if (!s.stopped && s.phase === 'starting') rec.onstart();
                // Some engines flush an empty snapshot before ending. It
                // carries no replacement for the user's visible interim text.
                if (!event.results?.length) return;
                clearTimeout(s.inactivityTimer);
                // Results are indexed snapshots. Revisions replace an interim result; they are not appended as new speech.
                for (let i = event.resultIndex ?? 0; i < event.results.length; i++) {
                    const result = event.results[i];
                    s.results[i] = { text: String(result[0]?.transcript || ''), final: Boolean(result.isFinal) };
                }
                s.results.length = event.results.length;
                let combinedNative = '';
                for (const entry of s.results) {
                    const piece = String(entry?.text || '').trim();
                    if (piece) combinedNative = mergeTranscript(combinedNative, piece);
                }
                if (!combinedNative) return;
                s.nativeText = combinedNative;
                publish(s);
                if (s.results.some(r => r?.final)) publish(s, true);
            };
            const endNative = (abort = false) => {
                if (!current()) return;
                if (s.stopped) { settle(s); return; }
                detach(s, abort);
                const shortFailure = !s.nativeText && (!s.nativeStartedAt || (Date.now() - s.nativeStartedAt) < 900);
                if (s.nativeText) {
                    s.earlierText = mergeTranscript(s.earlierText, s.nativeText);
                    s.nativeText = '';
                    s.results = [];
                    s.nativeRestarts = 0;
                }
                if (shortFailure && ++s.nativeRestarts > 2) {
                    if (globalThis.MediaRecorder && acquireMicrophone) void startRecorder(s);
                    else fail(s, 'Browser voice recognition stopped. Please try again.');
                } else {
                    if (!shortFailure) s.nativeRestarts = 0;
                    s.phase = 'starting';
                    emitState();
                    const delay = Math.min(1600, 200 * 2 ** Math.min(3, Math.max(0, s.nativeRestarts - 1)));
                    s.restartTimer = setTimeout(() => startNative(s), delay);
                }
            };
            rec.onend = () => endNative();
            rec.onerror = event => {
                if (!current()) return;
                if (event.error === 'no-speech' || event.error === 'aborted') {
                    // Allow the usual final result/end pair. If neither arrives,
                    // retire this recognizer before starting its replacement.
                    if (!s.stopped && !s.nativeEndTimer) {
                        s.nativeEndTimer = setTimeout(() => endNative(true), 500);
                    }
                    return;
                }
                if (s.stopped) { settle(s); return; }
                if (event.error === 'not-allowed' || event.error === 'audio-capture') {
                    detach(s, true);
                    fail(s, event.error === 'not-allowed'
                        ? 'Microphone permission was denied. Tap the site-settings (lock) icon in your browser address bar, allow Microphone, then tap the microphone again.'
                        : 'No working microphone was found.');
                } else {
                    // Release native recognizer before handing the track to MediaRecorder fallback.
                    detach(s, true);
                    // Preserve already recognized words; the fallback records only subsequent audio.
                    void startRecorder(s);
                }
            };
            const track = s.stream?.getAudioTracks().find(item => item.readyState === 'live');
            s.nativeStartTimer = setTimeout(() => {
                if (!live(s) || s.stopped || s.recognition !== rec) return;
                if (globalThis.MediaRecorder && acquireMicrophone) void startRecorder(s);
                else fail(s, 'Browser voice recognition did not start. Please try again.');
            }, nativeStartTimeoutMs);
            if (track) {
                try { rec.start(track); }
                catch { rec.start(); }
            } else {
                rec.start();
            }
        } catch {
            if (globalThis.MediaRecorder) void startRecorder(s);
            else fail(s, 'Voice input is unavailable in this browser.');
        }
    }
    async function beginNative(s) {
        if (options.shareRecognitionTrack && acquireMicrophone) {
            try {
                const stream = await acquireMicrophone();
                if (!live(s) || s.stopped) {
                    stream.getTracks().forEach(track => track.stop());
                    return false;
                }
                s.stream = stream;
                observeStream(s, stream);
            } catch (error) {
                if (!live(s)) return false;
                const denied = ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(error?.name);
                fail(s, denied ? 'Microphone permission was denied. Tap the site-settings (lock) icon in your browser address bar, allow Microphone, then tap the microphone again.' : 'No working microphone was found.');
                return false;
            }
        }
        startNative(s);
        return live(s);
    }
    async function start() {
        if (active) return true;
        // A new recording is a new edit, not permission to send the preceding draft.
        pendingSubmission = null;
        if (globalThis.window?.isSecureContext === false && !['localhost', '127.0.0.1'].includes(globalThis.window.location?.hostname)) {
            options.onError?.('Microphone access requires HTTPS or localhost.'); return false;
        }
        const s = { id: ++nextId, phase: 'starting', stopped: false, done: false, startedAt: Date.now(), captureMode: 'starting', language, results: [], nativeText: '', earlierText: '', recordedText: '', lastFinal: '', nativeRestarts: 0, segmentCount: 0, capWarning: '' };
        // Duration cap with warning before the hard stop, for both the
        // native recognizer and the segmented recorder path. Stopping
        // gracefully preserves every word recognized so far.
        if (capWarnBeforeMs > 0 && maxDurationMs > capWarnBeforeMs) {
            s.capWarnTimer = setTimeout(() => {
                if (!live(s) || s.stopped || active !== s) return;
                s.capWarning = dictationCapWarningMessage(maxDurationMs);
                options.onNotice?.(s.capWarning, { sessionId: s.id, kind: 'cap_warning' });
                emitState();
            }, maxDurationMs - capWarnBeforeMs);
            s.capWarnTimer?.unref?.();
        }
        s.capTimer = setTimeout(() => {
            if (!live(s) || s.stopped || active !== s) return;
            s.capWarning = dictationCapReachedMessage(maxDurationMs);
            options.onNotice?.(s.capWarning, { sessionId: s.id, kind: 'cap_reached' });
            stop();
        }, maxDurationMs);
        s.capTimer?.unref?.();
        s.finished = new Promise(resolve => { s.resolve = resolve; });
        const draining = [...sessions.values()].filter(previous => previous.recognition && previous.stopped);
        s.speechPrefs = options.speechPrefs || getSpeechRecognitionPreferences();
        if (s.speechPrefs.configured && s.speechPrefs.language !== 'auto') s.language = s.speechPrefs.language;
        sessions.set(s.id, s); active = s;
        options.onSessionStart?.({ sessionId: s.id });
        emitState();
        const begin = () => {
            if (!live(s) || s.stopped) return false;
            const inactivity = Number(options.dictationInactivityTimeoutMs);
            if (inactivity > 0) s.inactivityTimer = setTimeout(() => { if (active === s && !s.nativeText) stop(); }, inactivity);
            if (Recognition && !shouldUseRecorderForDictation(s.speechPrefs)) return beginNative(s);
            return startRecorder(s);
        };
        if (draining.length) {
            // Browsers may allow only one native recognizer. Drain its final events before starting the next.
            void Promise.all(draining.map(previous => previous.finished)).then(begin);
            return true;
        }
        return await begin();
    }
    function cancel(activeOnly = false, sessionId = null) {
        // Session-scoped when an id is given: deleting the clip the bar is
        // showing (live, or transcribing) must not kill an overlapping
        // clip that is still recording/transcribing alongside it. A null
        // id is the deliberate whole-dictation teardown (pagehide, reset).
        const targets = sessionId === null || sessionId === undefined
            ? [...sessions.values()]
            : [sessions.get(sessionId)].filter(Boolean);
        if (active && targets.includes(active)) active = null;
        // Deleting any clip while a send is waiting on transcripts means
        // "do not send"; the other clips' words stay in the composer.
        pendingSubmission = null;
        for (const s of targets) {
            s.done = true;
            sessions.delete(s.id);
            clearTimers(s); detach(s, true); releaseMicrophone(s); s.recorder?.cancel(); s.resolve();
        }
        if (!activeOnly) externallyProcessing = false;
        options.onCancel?.(targets.map(s => s.id));
        emitState();
    }
    function stop(settings = {}) {
        if (settings.cancelled || settings.disableConverse || settings.releaseStream) { cancel(); return; }
        const s = active;
        if (!s) return;
        active = null; s.stopped = true;
        clearTimeout(s.nativeStartTimer);
        clearTimeout(s.nativeEndTimer);
        clearTimeout(s.inactivityTimer); clearTimeout(s.restartTimer);
        if (s.recognition) {
            const timeout = settings.immediate ? 0 : Math.max(0, Number(settings.postStopCleanupMs ?? cleanupMs));
            // Keep the shared mic track alive until native recognition flushes final hypotheses (settle releases it).
            s.finishTimer = setTimeout(() => settle(s), timeout);
            try { s.recognition.stop(); } catch { settle(s); }
        } else if (s.recorder) {
            if (s.phase === 'starting') { s.recorder.cancel(); settle(s); }
            else {
                watchRecorderCompletion(s);
                s.recorder.stop({ keepStream: false });
            }
        } else settle(s);
        emitState();
    }
    return {
        getState, start, stop, cancelActive: (sessionId = null) => cancel(true, sessionId),
        async prepareSubmit() {
            if (pendingSubmission) return false;
            if (!sessions.size) return true;
            const ticket = {};
            pendingSubmission = ticket;
            stop();
            const finishing = [...sessions.values()].map(s => s.finished);
            emitState();
            await Promise.all(finishing);
            if (pendingSubmission !== ticket) return false;
            pendingSubmission = null;
            emitState();
            return true;
        },
        async toggleDictation(settings) { if (active) { stop(settings); return false; } return await start(); },
        setLanguage(value) { language = normalizeLanguage(value); return language; },
        setProcessing(value) { externallyProcessing = Boolean(value); emitState(); },
        _callbacks: options
    };
}

// The composer is a draft plus ordered recording slots. An old result updates only its own slot.
// Appending typed words while a clip transcribes is an external edit
// slot in the same order: the pending transcript lands alongside the
// typed words instead of the edit cancelling the transcription. A
// wholesale replace is different — the user has taken over the draft
// and replaced what dictation put there, so pending clips are
// cancelled and their late finals must never append obsolete words.
export function createDictationDraft(options = {}) {
    const onCancelled = typeof options.onCancelled === 'function' ? options.onCancelled : null;
    let prefix = '', rendered = '';
    const slots = new Map();
    let externalSeq = 0;
    function compose() {
        let out = prefix;
        for (const entry of slots.values()) {
            if (!entry.text) continue;
            const needsSpace = Boolean(out) && !/\s$/.test(out)
                && !entry.text.startsWith('\n') && !/^\s/.test(entry.text)
                && !/^[,.;:!?%)\]]/.test(entry.text);
            out += `${needsSpace ? ' ' : ''}${entry.text}`;
        }
        return out;
    }
    function reset(value = '') { prefix = rendered = String(value); slots.clear(); }
    function rebase(value) {
        // Wholesale external replace while clips are pending: the user
        // replaced the draft dictation was writing into, so every
        // pending clip is obsolete. Drop the slots and report their
        // ids so the caller cancels the sessions themselves (upload /
        // recognizer), not just their place in the draft.
        const cancelled = [...slots.entries()]
            .filter(([, entry]) => !entry.external)
            .map(([id]) => id);
        prefix = rendered = String(value);
        slots.clear();
        // Notify here, not only via noteExternalEdit's return value:
        // begin()/update() discover a programmatic replacement (history
        // browsing, slash-command select) that fired no 'input' event,
        // and they have no channel to report the cancelled ids. Without
        // this the slot vanished but the session kept uploading /
        // recognising and its transcript was silently dropped.
        if (cancelled.length) { try { onCancelled?.(cancelled); } catch { /* caller teardown */ } }
        return cancelled;
    }
    // Returns the ids of pending clips this edit cancelled (wholesale
    // replace only); appends and typed-text backspaces cancel nothing.
    function noteExternalEdit(value) {
        const next = String(value ?? '');
        if (!slots.size) { reset(next); return []; }
        if (next === rendered) return [];
        // Appending to a visible draft/interim preserves the pending
        // clip. Typing into an empty composer while a transcript is
        // pending is a new draft of the user's own, not an append:
        // it cancels the pending clip like any wholesale replace.
        if (rendered && next.startsWith(rendered)) {
            const suffix = next.slice(rendered.length);
            const last = [...slots.values()].at(-1);
            if (last?.external) last.text += suffix;
            else slots.set(`external:${++externalSeq}`, { text: suffix, settled: true, external: true });
            rendered = next;
            return [];
        }
        if (rendered.startsWith(next)) {
            // Backspacing into typed text shrinks the external slot;
            // deleting into the dictated text itself is a wholesale
            // edit and falls through to cancelling the pending clip.
            const removed = rendered.length - next.length;
            const lastEntry = [...slots.entries()].at(-1);
            if (lastEntry?.[1].external && removed <= lastEntry[1].text.length) {
                lastEntry[1].text = lastEntry[1].text.slice(0, lastEntry[1].text.length - removed);
                if (!lastEntry[1].text) slots.delete(lastEntry[0]);
                rendered = next;
                return [];
            }
        }
        return rebase(next);
    }
    function begin(id, value) {
        if (!slots.size) reset(value);
        else if (String(value) !== rendered) noteExternalEdit(value);
        slots.set(id, { text: '', settled: false });
    }
    function update(id, text, value, settled = false) {
        if (String(value) !== rendered) noteExternalEdit(value);
        const slot = slots.get(id);
        if (!slot) return null;
        slot.text = String(text || ''); slot.settled = settled;
        rendered = compose();
        const result = rendered;
        if ([...slots.values()].every(entry => entry.settled)) reset(rendered);
        return result;
    }
    function discard(ids, value) {
        let current = String(value ?? '');
        for (const id of ids) {
            if (slots.has(id)) current = update(id, '', current, true) ?? current;
        }
        return current;
    }
    return { reset, begin, update, discard, noteExternalEdit };
}
