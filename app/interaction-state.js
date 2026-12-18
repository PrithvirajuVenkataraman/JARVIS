/**
 * Authoritative Interaction State Machine for JARVIS
 * Replaces scattered booleans with a single source of truth for the request & voice lifecycle.
 */

import { REMOTE_RESEARCH_WATCHDOG_MS } from './search/research-contract.mjs';

export const InteractionState = Object.freeze({
    OFF: 'OFF',
    IDLE: 'IDLE',
    INITIALIZING: 'INITIALIZING',
    LISTENING: 'LISTENING',
    TRANSCRIBING: 'TRANSCRIBING',
    SUBMITTING: 'SUBMITTING',
    ROUTING: 'ROUTING',
    ANALYZING: 'ANALYZING',
    THINKING: 'THINKING',
    SEARCHING: 'SEARCHING',
    GENERATING: 'GENERATING',
    SPEAKING: 'SPEAKING',
    MUTED: 'MUTED',
    RECOVERING: 'RECOVERING',
    INTERRUPTED: 'INTERRUPTED',
    CANCELLED: 'CANCELLED',
    ERROR: 'ERROR'
});

export function getInteractionStateLabel(state) {
    switch (state) {
        case InteractionState.INITIALIZING:
            return 'Starting voice...';
        case InteractionState.LISTENING:
            return 'Listening...';
        case InteractionState.TRANSCRIBING:
            return 'Transcribing...';
        case InteractionState.ROUTING:
        case InteractionState.ANALYZING:
        case InteractionState.THINKING:
            return 'Analyzing...';
        case InteractionState.SEARCHING:
            return 'Searching...';
        case InteractionState.GENERATING:
            return 'Generating...';
        case InteractionState.SPEAKING:
            return 'Speaking...';
        case InteractionState.MUTED:
            return 'Muted';
        case InteractionState.RECOVERING:
            return 'Tap to Resume';
        default:
            return '';
    }
}

const DEFAULT_STATE_WATCHDOG_MS = 35000;
const INITIALIZING_WATCHDOG_MS = 45000;
const SPEAKING_WATCHDOG_MS = 30000;
const ANALYZING_WATCHDOG_MS = 120000;

export function createInteractionStateMachine(options = {}) {
    const customWatchdogMs = Number(options.watchdogMs) || null;
    const watchdogMs = customWatchdogMs || DEFAULT_STATE_WATCHDOG_MS;
    const analyzingWatchdogMs = customWatchdogMs ? customWatchdogMs : (Number(options.analyzingWatchdogMs) || ANALYZING_WATCHDOG_MS);
    const listeners = new Set();
    let watchdogTimer = null;
    let requestSequence = 0;
    let sessionToken = 0;
    let turnSequence = 0;
    const activeTurnControllers = new Set();

    const stateRecord = {
        state: InteractionState.IDLE,
        previousState: null,
        requestId: null,
        turnId: null,
        sessionToken: 0,
        turnToken: 0,
        startedAt: null,
        updatedAt: Date.now(),
        metadata: {},
        error: null
    };

    const PASSIVE_STATES = new Set([
        InteractionState.OFF,
        InteractionState.IDLE,
        InteractionState.LISTENING,
        InteractionState.MUTED,
        InteractionState.RECOVERING,
        InteractionState.CANCELLED,
        InteractionState.INTERRUPTED,
        InteractionState.ERROR
    ]);

    function clearWatchdog() {
        if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
        }
    }

    function scheduleWatchdog(currentState, reqId, overrideMs = null) {
        clearWatchdog();
        // Passive / waiting states must never auto-timeout into IDLE during user pauses
        if (PASSIVE_STATES.has(currentState)) {
            return;
        }

        let timeout = watchdogMs;
        if (typeof overrideMs === 'number' && overrideMs > 0) {
            timeout = overrideMs;
        } else if (currentState === InteractionState.INITIALIZING) {
            timeout = customWatchdogMs || INITIALIZING_WATCHDOG_MS;
        } else if (currentState === InteractionState.SPEAKING) {
            timeout = customWatchdogMs || SPEAKING_WATCHDOG_MS;
        } else if (currentState === InteractionState.ANALYZING) {
            timeout = analyzingWatchdogMs;
        } else if (currentState === InteractionState.SEARCHING) {
            timeout = customWatchdogMs || REMOTE_RESEARCH_WATCHDOG_MS;
        }

        watchdogTimer = setTimeout(() => {
            if (stateRecord.state === currentState && stateRecord.requestId === reqId) {
                console.warn(`[InteractionState] Watchdog timeout in state "${currentState}" for request "${reqId}". Forcing reset to IDLE.`);
                resetToIdle('watchdog_timeout');
            }
        }, timeout);
        if (typeof watchdogTimer?.unref === 'function') {
            watchdogTimer.unref();
        }
    }

    function touch(reqId = null, extendMs = null) {
        if (reqId && stateRecord.requestId && reqId !== stateRecord.requestId) {
            return;
        }
        if (PASSIVE_STATES.has(stateRecord.state)) {
            return;
        }
        scheduleWatchdog(stateRecord.state, stateRecord.requestId, extendMs);
    }

    function isBusy() {
        return [
            InteractionState.INITIALIZING,
            InteractionState.TRANSCRIBING,
            InteractionState.SUBMITTING,
            InteractionState.ROUTING,
            InteractionState.ANALYZING,
            InteractionState.THINKING,
            InteractionState.SEARCHING,
            InteractionState.GENERATING,
            InteractionState.SPEAKING,
            InteractionState.RECOVERING
        ].includes(stateRecord.state);
    }

    function isProcessing() {
        return [
            InteractionState.TRANSCRIBING,
            InteractionState.SUBMITTING,
            InteractionState.ROUTING,
            InteractionState.ANALYZING,
            InteractionState.THINKING,
            InteractionState.SEARCHING,
            InteractionState.GENERATING,
            InteractionState.SPEAKING
        ].includes(stateRecord.state);
    }

    function isListening() {
        return stateRecord.state === InteractionState.LISTENING;
    }

    function isSpeaking() {
        return stateRecord.state === InteractionState.SPEAKING;
    }

    function isMuted() {
        return stateRecord.state === InteractionState.MUTED;
    }

    function isRecovering() {
        return stateRecord.state === InteractionState.RECOVERING;
    }

    function isConverseActive() {
        return sessionToken > 0 && stateRecord.state !== InteractionState.OFF && stateRecord.state !== InteractionState.IDLE;
    }

    function abortActiveTurns(reason = 'cancelled') {
        for (const ctrl of [...activeTurnControllers]) {
            try { ctrl.abort(reason); } catch { /* ignored */ }
            activeTurnControllers.delete(ctrl);
        }
    }

    function startSession(metadata = {}) {
        abortActiveTurns('new_session');
        sessionToken += 1;
        stateRecord.sessionToken = sessionToken;
        stateRecord.turnToken = 0;
        transition(InteractionState.INITIALIZING, { metadata: { ...metadata, sessionToken } });
        return sessionToken;
    }

    function endSession(reason = 'session_ended') {
        sessionToken += 1;
        stateRecord.sessionToken = sessionToken;
        stateRecord.turnToken = 0;
        abortActiveTurns(reason);
        clearWatchdog();
        return transition(InteractionState.OFF, { metadata: { reason } });
    }

    function beginTurn() {
        abortActiveTurns('superseded_turn');
        turnSequence += 1;
        stateRecord.turnToken = turnSequence;
        return turnSequence;
    }

    function registerTurnController(controller) {
        if (controller) activeTurnControllers.add(controller);
        return () => activeTurnControllers.delete(controller);
    }

    function isCurrentRequest(reqId) {
        if (!reqId || !stateRecord.requestId) return true;
        return stateRecord.requestId === reqId;
    }

    function createRequestId(prefix = 'req') {
        requestSequence += 1;
        return `${prefix}_${Date.now().toString(36)}_${requestSequence}_${Math.random().toString(36).slice(2, 6)}`;
    }

    function transition(nextState, context = {}) {
        if (!InteractionState[nextState]) {
            console.warn(`[InteractionState] Unknown interaction state: ${nextState}`);
            return stateRecord.state;
        }

        const prev = stateRecord.state;
        const now = Date.now();

        // Assign or inherit requestId / turnId
        if (context.requestId) {
            stateRecord.requestId = context.requestId;
        } else if (nextState === InteractionState.IDLE || nextState === InteractionState.OFF) {
            stateRecord.requestId = null;
        }

        if (context.turnId !== undefined) {
            stateRecord.turnId = context.turnId;
        } else if (nextState === InteractionState.IDLE || nextState === InteractionState.OFF) {
            stateRecord.turnId = null;
        }

        stateRecord.previousState = prev;
        stateRecord.state = nextState;
        stateRecord.updatedAt = now;
        stateRecord.error = context.error || null;
        stateRecord.metadata = { ...(context.metadata || {}) };

        if (!stateRecord.startedAt || prev === InteractionState.IDLE || prev === InteractionState.OFF) {
            stateRecord.startedAt = now;
        }
        if (nextState === InteractionState.IDLE || nextState === InteractionState.OFF) {
            stateRecord.startedAt = null;
        }

        scheduleWatchdog(nextState, stateRecord.requestId, context.watchdogMs);

        const snapshot = getSnapshot();

        // Notify subscribers
        for (const listener of listeners) {
            try {
                listener(nextState, snapshot);
            } catch (err) {
                console.error('[InteractionState] Listener error:', err);
            }
        }

        // Emit standard DOM CustomEvents
        const target = options.windowRef || (typeof globalThis !== 'undefined' ? globalThis : null);
        if (target && typeof target.dispatchEvent === 'function') {
            try {
                const EventConstructor = typeof CustomEvent === 'function'
                    ? CustomEvent
                    : class {
                        constructor(type, params = {}) {
                            this.type = type;
                            this.detail = params.detail;
                        }
                    };

                target.dispatchEvent(new EventConstructor('jarvis:interaction-state', {
                    detail: snapshot
                }));

                // Maintain backward compatibility with existing listeners
                target.dispatchEvent(new EventConstructor('jarvis:assistant-processing', {
                    detail: {
                        active: isProcessing(),
                        depth: isProcessing() ? 1 : 0
                    }
                }));
            } catch { /* ignored */ }
        }

        return nextState;
    }

    // Automatically touch/extend watchdog whenever attachment progress or processing progress is signaled
    const eventTarget = options.windowRef || (typeof globalThis !== 'undefined' ? globalThis : null);
    if (eventTarget && typeof eventTarget.addEventListener === 'function') {
        try {
            eventTarget.addEventListener('jarvis-attachment-progress', () => {
                touch();
            });
            eventTarget.addEventListener('jarvis:progress', () => {
                touch();
            });
        } catch { /* ignored */ }
    }

    function resetToIdle(reason = 'manual_reset') {
        if (stateRecord.state === InteractionState.SPEAKING && reason === 'send_complete') {
            return stateRecord.state;
        }
        clearWatchdog();
        return transition(InteractionState.IDLE, {
            metadata: { reason }
        });
    }

    function addStateListener(listener) {
        if (typeof listener === 'function') {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
        return () => {};
    }

    function getSnapshot() {
        return {
            state: stateRecord.state,
            previousState: stateRecord.previousState,
            requestId: stateRecord.requestId,
            turnId: stateRecord.turnId,
            sessionToken: stateRecord.sessionToken,
            turnToken: stateRecord.turnToken,
            startedAt: stateRecord.startedAt,
            updatedAt: stateRecord.updatedAt,
            metadata: { ...stateRecord.metadata },
            error: stateRecord.error,
            isBusy: isBusy(),
            isProcessing: isProcessing(),
            isListening: isListening(),
            isSpeaking: isSpeaking(),
            isMuted: isMuted(),
            isRecovering: isRecovering()
        };
    }

    return {
        get state() {
            return stateRecord.state;
        },
        getState() {
            return stateRecord.state;
        },
        getSnapshot,
        getRequestId() {
            return stateRecord.requestId;
        },
        getSessionToken: () => sessionToken,
        isCurrentSession: token => token === sessionToken,
        getTurnToken: () => stateRecord.turnToken,
        isCurrentTurn: token => token === stateRecord.turnToken,
        startSession,
        endSession,
        beginTurn,
        registerTurnController,
        abortActiveTurns,
        isBusy,
        isProcessing,
        isListening,
        isSpeaking,
        isMuted,
        isRecovering,
        isConverseActive,
        isCurrentRequest,
        createRequestId,
        transition,
        touch,
        heartbeat: touch,
        resetToIdle,
        addStateListener,
        subscribe: addStateListener
    };
}
