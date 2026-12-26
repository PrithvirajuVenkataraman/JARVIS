// Shared Muse-style voice recording bar for dictation and Converse.
//
// One bar, two modes (root[data-mode="dictation|converse"]): dictation
// keeps transcript + trash | timer | waveform | stop | send; Converse is
// one compact trash | status | stop | Mute row (no timer/wave/send).
// The bar owns presentation only — phase, labels, disabled states, the
// mm:ss clock and focus in/out. Recording semantics stay with the
// dictation / Converse controllers behind the onDelete/onStop/onSend
// callbacks wired by speech-input.js.

export function formatRecordingTime(ms = 0) {
    const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

// Tap-centre endpoint ("cheating" accuracy): while Converse is listening,
// a short stationary tap in the central screen region means "I'm done,
// reply now" — an explicit endpoint instead of silence guessing. Edges,
// scrolls (movement), long presses and interactive targets never count.
export function isConverseCenterTap({ x, y, width, height, movedPx = 0, durationMs = 0 } = {}) {
    if (!(width > 0) || !(height > 0)) return false;
    if (movedPx > 12 || durationMs > 600) return false;
    return x >= width * 0.25 && x <= width * 0.75
        && y >= height * 0.3 && y <= height * 0.7;
}

const PHASE_LABELS = {
    starting: 'Starting…',
    recording: '',
    transcribing: 'Transcribing…',
    thinking: 'Thinking…',
    speaking: 'Speaking…',
    muted: 'Muted',
    recovering: 'Audio paused',
    error: 'Voice input error'
};

function buttonLabels(mode, phase) {
    if (mode === 'converse') {
        return {
            delete: 'Discard this utterance',
            stop: phase === 'thinking' || phase === 'speaking' ? 'Stop and end voice mode' : 'End voice mode',
            send: 'Send now',
            group: 'Voice mode recording'
        };
    }
    return {
        delete: phase === 'error' ? 'Dismiss voice input error' : 'Delete recording',
        stop: 'Stop recording and keep text',
        send: 'Send dictation',
        group: 'Voice typing'
    };
}

// Which controls each phase leaves live. Delete stays available while a
// clip can still be thrown away (starting, recording, transcribing);
// thinking/speaking keep only stop/interrupt.
function controlStates(mode, phase, canSend, hasUtterance) {
    switch (phase) {
        case 'starting':
            return { delete: true, stop: false, send: false };
        case 'recording':
            return {
                delete: mode === 'dictation' || hasUtterance,
                stop: true,
                send: Boolean(canSend)
            };
        case 'transcribing':
            return { delete: true, stop: false, send: false };
        case 'error':
            return { delete: true, stop: false, send: false };
        case 'thinking':
        case 'speaking':
        case 'muted':
        case 'recovering':
            return { delete: false, stop: true, send: false };
        default:
            return { delete: false, stop: false, send: false };
    }
}

export function createVoiceRecordingBar(options = {}) {
    const {
        root, transcript, settled, interim, placeholder, stateLabel, timer,
        deleteButton, stopButton, sendButton
    } = options;
    if (!root || !deleteButton || !stopButton || !sendButton) return null;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const setTimer = options.setInterval || ((fn, ms) => setInterval(fn, ms));
    const clearTimer = options.clearInterval || (id => clearInterval(id));

    let visible = false;
    let mode = 'dictation';
    let phase = 'recording';
    let startedAt = 0;
    let frozenMs = null;
    let tickId = null;
    let lastTimerText = '';
    let returnFocusTo = null;

    const motion = typeof options.reducedMotion === 'boolean'
        ? { matches: options.reducedMotion }
        : globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    const syncReducedMotion = () => { if (root.dataset) root.dataset.reducedMotion = motion?.matches ? 'true' : 'false'; };
    syncReducedMotion();
    motion?.addEventListener?.('change', syncReducedMotion);

    function renderTimer() {
        if (!timer) return;
        const elapsed = frozenMs !== null
            ? frozenMs
            : (startedAt > 0 ? Math.max(0, now() - startedAt) : 0);
        const text = formatRecordingTime(elapsed);
        if (text !== lastTimerText) {
            lastTimerText = text;
            timer.textContent = text;
            timer.setAttribute?.('aria-label', `Recording time ${text}`);
        }
    }

    function syncTicker() {
        const shouldTick = visible && frozenMs === null && startedAt > 0;
        if (shouldTick && tickId === null) {
            tickId = setTimer(renderTimer, 250);
            // Node test timers must never hold the process open.
            tickId?.unref?.();
        } else if (!shouldTick && tickId !== null) {
            clearTimer(tickId);
            tickId = null;
        }
    }

    function setButton(button, enabled, label) {
        button.disabled = !enabled;
        button.setAttribute?.('aria-label', label);
        button.setAttribute?.('title', label);
        button.setAttribute?.('aria-disabled', enabled ? 'false' : 'true');
    }

    // Focus is only claimed/restored when it is not already owned by
    // somewhere else (Settings modal, sidebar, another field, or the
    // composer the user clicked into while a clip transcribes). Claiming
    // on appear is for the composer/mic/send controls that started voice;
    // restoring on hide is for focus still inside the bar (or lost to
    // body when a focused bar button was disabled/hidden).
    function activeElement() {
        return globalThis.document?.activeElement || null;
    }
    function isInside(element, ancestor) {
        return Boolean(element && ancestor
            && (element === ancestor || ancestor.contains?.(element)));
    }
    function focusIsUnowned() {
        const active = activeElement();
        return !active || active === globalThis.document?.body;
    }
    function shouldClaimFocus() {
        const active = activeElement();
        return focusIsUnowned() || isInside(active, root)
            || isInside(active, options.claimFocusFrom);
    }
    function shouldRestoreFocus() {
        const active = activeElement();
        return focusIsUnowned() || isInside(active, root);
    }

    function update(view = {}) {
        mode = view.mode === 'converse' ? 'converse' : 'dictation';
        phase = view.phase || 'recording';
        startedAt = Number(view.startedAt) || 0;
        frozenMs = view.frozenMs === null || view.frozenMs === undefined
            ? null : Math.max(0, Number(view.frozenMs) || 0);
        if (view.returnFocusTo !== undefined) returnFocusTo = view.returnFocusTo;

        const wasVisible = visible;
        visible = true;
        root.hidden = false;
        root.classList?.remove?.('hidden');
        if (root.dataset) {
            root.dataset.mode = mode;
            root.dataset.phase = phase;
        }
        const labels = buttonLabels(mode, phase);
        root.setAttribute?.('aria-label', labels.group);
        const controls = controlStates(mode, phase, view.canSend, view.hasUtterance);
        setButton(deleteButton, controls.delete, labels.delete);
        setButton(stopButton, controls.stop, labels.stop);
        setButton(sendButton, controls.send, labels.send);

        if (stateLabel) {
            stateLabel.textContent = view.stateLabel ?? PHASE_LABELS[phase] ?? '';
            stateLabel.hidden = !stateLabel.textContent;
        }
        // Transcript preview is dictation-only. Converse transcript lives
        // directly in the chat window, never duplicated in this bar.
        const showTranscript = mode !== 'converse';
        if (transcript) transcript.hidden = !showTranscript;
        const settledText = showTranscript ? String(view.settled || '') : '';
        const interimText = showTranscript ? String(view.interim || '') : '';
        if (settled) settled.textContent = settledText;
        if (interim) {
            interim.textContent = interimText
                ? `${settledText && !/\s$/.test(settledText) ? ' ' : ''}${interimText}`
                : '';
        }
        if (placeholder) {
            placeholder.textContent = showTranscript && !settledText && !interimText
                ? String(view.placeholder || '') : '';
            placeholder.hidden = !placeholder.textContent;
        }
        if (transcript && typeof transcript.scrollHeight === 'number') {
            transcript.scrollTop = transcript.scrollHeight;
        }
        renderTimer();
        syncTicker();
        // Focus lands on the bar itself (not a destructive button) when it
        // appears, so keyboard users start inside the recording controls
        // without the composer keyboard popping open on touch devices —
        // unless focus already lives in a modal/sidebar/other field.
        if (!wasVisible && shouldClaimFocus()) root.focus?.({ preventScroll: true });
        else if (wasVisible) {
            // A phase change disabling the focused bar button would drop
            // focus to body; park it on the bar instead of losing it.
            const active = activeElement();
            if (isInside(active, root) && active.disabled) root.focus?.({ preventScroll: true });
        }
        return controls;
    }

    function hide({ restoreFocus = true } = {}) {
        if (!visible) {
            root.hidden = true;
            return;
        }
        const restore = restoreFocus && shouldRestoreFocus();
        visible = false;
        root.hidden = true;
        if (root.dataset) delete root.dataset.phase;
        syncTicker();
        if (restore && returnFocusTo?.focus) {
            returnFocusTo.focus({ preventScroll: true });
        }
        returnFocusTo = null;
    }

    deleteButton.addEventListener?.('click', () => options.onDelete?.());
    stopButton.addEventListener?.('click', () => options.onStop?.());
    sendButton.addEventListener?.('click', () => options.onSend?.());

    return {
        update,
        hide,
        isVisible: () => visible,
        getMode: () => mode,
        getPhase: () => phase,
        getElapsedMs: () => frozenMs !== null
            ? frozenMs
            : (startedAt > 0 ? Math.max(0, now() - startedAt) : 0),
        renderTimer
    };
}
