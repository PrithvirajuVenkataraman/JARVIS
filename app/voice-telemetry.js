/**
 * Local-only voice turn telemetry.
 *
 * Privacy invariant: this module records timings, counts and short enum
 * labels only. Transcript/response text, coordinates and audio are dropped
 * by an allowlist sanitizer before anything reaches the ring buffer or
 * localStorage, so a caller accidentally passing them cannot persist them.
 * Every entry point is fail-soft: telemetry must never break the voice
 * flow, and nothing here is awaited in a hot path.
 */

export const VOICE_TELEMETRY_MAX_EVENTS = 100;
export const VOICE_TELEMETRY_MAX_TURNS = 100;
export const VOICE_TELEMETRY_STORAGE_KEY = 'jarvis_voice_telemetry_v1';
export const VOICE_DEBUG_STORAGE_KEY = 'jarvis_voice_debug';

// Keys whose values are short enum-like labels (state/reason/decision/...).
const LABEL_KEYS = new Set([
    'event', 'type', 'state', 'reason', 'decision', 'outcome', 'mode',
    'candidateState', 'nearFieldMode', 'provider', 'stage', 'source',
    'code', 'kind', 'via', 'pipelineMode'
]);
// Keys whose values are numbers (timings, levels, counts).
const NUMBER_KEYS = new Set([
    'at', 'ts', 'durationMs', 'voicedMs', 'latencyMs', 'endpointWaitMs',
    'sttMs', 'sttLatencyMs', 'ttfaMs', 'llmFirstTokenMs', 'ttsSynthMs',
    'totalMs', 'voicedRmsP70', 'voicedRmsP90', 'userLevelRms', 'sampleP70',
    'nearFrames', 'segments', 'chars', 'status', 'count', 'previewPartialCount',
    'preview429Count', 'bargeInConfirmCount', 'bargeInRejectCount',
    'nearFieldFarRejectCount', 'cooldownMs', 'retryAfterMs', 'rms',
    'noiseFloor', 'level', 'sessionId', 'turnToken', 'segmentIndex',
    'segmentCount', 'bytes', 'elapsedMs'
]);
const BOOLEAN_KEYS = new Set([
    'accepted', 'opened', 'monitoringInterruption', 'buffered', 'gateOpen',
    'speaking', 'retryable', 'partialFailure'
]);
// Anything that could carry content or location is refused outright, even
// if a future caller adds it to an event object.
const FORBIDDEN_KEY_RE = /text|transcript|prompt|response|answer|audio|pcm|base64|coord|lat|lng|lon|location|address|name|email|phone|query/i;

function safeLabel(value) {
    const label = String(value ?? '').trim();
    // Enum labels only: no sentences, no free text.
    return /^[A-Za-z0-9_.:-]{1,64}$/.test(label) ? label : '';
}

export function sanitizeVoiceTelemetryEvent(info = {}) {
    try {
        if (!info || typeof info !== 'object') return null;
        const event = safeLabel(info.event || info.type);
        if (!event) return null;
        const clean = { event };
        for (const [key, value] of Object.entries(info)) {
            if (key === 'event' || key === 'type') continue;
            const allowlisted = LABEL_KEYS.has(key) || NUMBER_KEYS.has(key) || BOOLEAN_KEYS.has(key);
            if (!allowlisted && FORBIDDEN_KEY_RE.test(key)) continue;
            if (LABEL_KEYS.has(key)) {
                const label = safeLabel(value);
                if (label) clean[key] = label;
            } else if (NUMBER_KEYS.has(key)) {
                const num = Number(value);
                if (Number.isFinite(num)) clean[key] = Math.round(num * 1000) / 1000;
            } else if (BOOLEAN_KEYS.has(key)) {
                clean[key] = value === true;
            }
            // Unknown keys are dropped: allowlist, not denylist.
        }
        return clean;
    } catch {
        return null;
    }
}

function defaultNow() {
    try {
        if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
            return performance.now();
        }
    } catch { /* fall through */ }
    return Date.now();
}

function safeStorage(storage) {
    if (storage !== undefined) return storage || null;
    try {
        return globalThis.localStorage || null;
    } catch {
        return null;
    }
}

export function isVoiceDebugEnabled(storage) {
    try {
        if (globalThis.__jarvisVoiceDebug === true) return true;
        const store = safeStorage(storage);
        return store?.getItem?.(VOICE_DEBUG_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
}

const MARK_ALIASES = {
    audiblePlayback: 'firstAudio',
    firstSpokenWord: 'firstAudio',
    firstTtsAudio: 'firstAudio',
    endpointDetected: 'endpoint',
    speechEnded: 'speechEnd',
    sttStart: 'sttStart',
    sttDone: 'sttDone',
    ttsSynthStart: 'ttsSynthStart',
    ttsStart: 'ttsStart'
};

export function createVoiceTelemetry(options = {}) {
    const maxEvents = Math.max(1, Math.min(1000, Number(options.maxEvents) || VOICE_TELEMETRY_MAX_EVENTS));
    const maxTurns = Math.max(1, Math.min(1000, Number(options.maxTurns) || VOICE_TELEMETRY_MAX_TURNS));
    const now = typeof options.now === 'function' ? options.now : defaultNow;
    const storage = safeStorage(options.storage);
    const storageKey = options.storageKey || VOICE_TELEMETRY_STORAGE_KEY;
    let debug = options.debug === true || isVoiceDebugEnabled(storage);

    const events = [];
    const turns = [];
    const counters = {
        bargeInConfirmCount: 0,
        bargeInRejectCount: 0,
        nearFieldFarRejectCount: 0,
        previewPartialCount: 0,
        preview429Count: 0
    };

    // Restore the capped, already-sanitized ring from a previous session.
    try {
        const raw = storage?.getItem?.(storageKey);
        const parsed = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed?.events)) {
            for (const entry of parsed.events.slice(-maxEvents)) {
                const clean = sanitizeVoiceTelemetryEvent(entry);
                if (clean) events.push({ ...clean, at: Number(entry.at) || 0 });
            }
        }
        if (Array.isArray(parsed?.turns)) {
            for (const turn of parsed.turns.slice(-maxTurns)) {
                if (turn && typeof turn === 'object') turns.push(sanitizeTurnRecord(turn));
            }
        }
    } catch { /* corrupted storage must not break voice */ }

    function sanitizeTurnRecord(turn) {
        const clean = { turnId: safeLabel(turn.turnId) || 'turn', outcome: safeLabel(turn.outcome) || 'unknown' };
        for (const key of [
            'ttfaMs', 'endpointWaitMs', 'sttMs', 'llmFirstTokenMs', 'ttsSynthMs',
            'totalMs', 'previewPartialCount', 'preview429Count',
            'bargeInConfirmCount', 'bargeInRejectCount', 'nearFieldFarRejectCount'
        ]) {
            const num = Number(turn[key]);
            if (Number.isFinite(num)) clean[key] = Math.round(num);
        }
        return clean;
    }

    function persist() {
        if (!storage) return;
        try {
            storage.setItem(storageKey, JSON.stringify({
                schemaVersion: 1,
                events: events.slice(-maxEvents),
                turns: turns.slice(-maxTurns)
            }));
        } catch { /* quota/private mode: in-memory ring still works */ }
    }

    function countForEvent(clean) {
        if (clean.event === 'barge_candidate_decision' && clean.decision === 'confirm') counters.bargeInConfirmCount += 1;
        else if (clean.event === 'barge_candidate_decision' && clean.decision === 'reject') counters.bargeInRejectCount += 1;
        else if (clean.event === 'far_segment_dropped' || clean.event === 'preview_far_gated'
            || clean.event === 'near_field_far_reject') counters.nearFieldFarRejectCount += 1;
        else if (clean.event === 'preview_partial') counters.previewPartialCount += 1;
        else if (clean.event === 'preview_429' || clean.event === 'preview_disabled') counters.preview429Count += 1;
    }

    function record(info) {
        try {
            // Audio-level frames are a firehose and carry no turn signal.
            if (info?.event === 'audio_level') return null;
            const clean = sanitizeVoiceTelemetryEvent(info);
            if (!clean) return null;
            clean.at = Math.round(now());
            countForEvent(clean);
            events.push(clean);
            if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
            if (debug) {
                try { console.debug('[JARVIS voice]', clean.event, clean); } catch { /* ignored */ }
            }
            persist();
            return clean;
        } catch {
            return null;
        }
    }

    function createTurnTelemetry(turnId = '') {
        const marks = new Map();
        const metrics = {};
        const turnCounters = {
            bargeInConfirmCount: 0, bargeInRejectCount: 0,
            nearFieldFarRejectCount: 0, previewPartialCount: 0, preview429Count: 0
        };
        let outcome = '';
        let finished = false;
        const startedAt = now();

        function mark(name, at) {
            try {
                const key = MARK_ALIASES[name] || safeLabel(name);
                if (!key || marks.has(key)) return; // first mark wins
                const when = Number.isFinite(Number(at)) && at !== undefined ? Number(at) : now();
                marks.set(key, when);
            } catch { /* never break the turn */ }
        }
        function setMetric(name, value) {
            try {
                if (!NUMBER_KEYS.has(name) && !/Ms$|Count$/.test(String(name))) return;
                const num = Number(value);
                if (Number.isFinite(num)) metrics[name] = Math.round(num);
            } catch { /* ignored */ }
        }
        function count(name, by = 1) {
            try {
                if (Object.hasOwn(turnCounters, name)) turnCounters[name] += Number(by) || 0;
            } catch { /* ignored */ }
        }
        function delta(from, to) {
            return marks.has(from) && marks.has(to)
                ? Math.max(0, Math.round(marks.get(to) - marks.get(from))) : null;
        }
        function getMetrics() {
            try {
                const firstAudioFrom = marks.has('speechEnd') ? 'speechEnd'
                    : marks.has('endpoint') ? 'endpoint' : null;
                const out = {
                    turnId: safeLabel(turnId) || 'turn',
                    outcome: outcome || 'in_progress',
                    // TTFA: user speech end -> first audible reply audio.
                    ttfaMs: firstAudioFrom ? delta(firstAudioFrom, 'firstAudio') : null,
                    endpointWaitMs: metrics.endpointWaitMs ?? delta('speechEnd', 'endpoint'),
                    sttMs: metrics.sttMs ?? metrics.sttLatencyMs ?? delta('sttStart', 'sttDone')
                        ?? delta('endpoint', 'sttDone'),
                    llmFirstTokenMs: metrics.llmFirstTokenMs
                        ?? delta('requestSent', 'firstToken') ?? delta('sttDone', 'firstToken'),
                    ttsSynthMs: metrics.ttsSynthMs
                        ?? delta('ttsSynthStart', 'firstAudio') ?? delta('ttsStart', 'firstAudio'),
                    totalMs: delta('speechEnd', 'turnCompleted')
                        ?? Math.max(0, Math.round(now() - startedAt)),
                    ...turnCounters
                };
                for (const key of Object.keys(out)) if (out[key] === null) delete out[key];
                return out;
            } catch {
                return { turnId: safeLabel(turnId) || 'turn', outcome: outcome || 'unknown' };
            }
        }
        function finish(result = 'completed') {
            try {
                if (finished) return getMetrics();
                finished = true;
                outcome = safeLabel(result) || 'completed';
                mark('turnCompleted');
                const record = sanitizeTurnRecord(getMetrics());
                turns.push(record);
                if (turns.length > maxTurns) turns.splice(0, turns.length - maxTurns);
                recordEvent({ event: 'voice_turn', outcome, ...record });
                persist();
                return record;
            } catch {
                return getMetrics();
            }
        }
        // Internal alias so finish() can record without recursing into itself.
        function recordEvent(info) { return record(info); }

        return {
            turnId: safeLabel(turnId) || 'turn',
            mark,
            recordMilestone: mark,
            setMetric,
            count,
            getMetrics,
            finish,
            get outcome() { return outcome; }
        };
    }

    function createConverseStateTracker(initialState = 'listening') {
        let state = safeLabel(initialState) || 'listening';
        let reason = '';
        let updatedAt = Date.now();
        return {
            setState(nextState, nextReason = '') {
                try {
                    state = safeLabel(nextState) || state;
                    reason = safeLabel(nextReason);
                    updatedAt = Date.now();
                } catch { /* ignored */ }
                return { state, reason, updatedAt };
            },
            getState() { return { state, reason, updatedAt }; }
        };
    }

    function exportDiagnostics() {
        try {
            return JSON.stringify({
                reportType: 'JARVIS voice diagnostics',
                schemaVersion: 1,
                generatedAt: new Date().toISOString(),
                privacy: 'Timings and counts only. No transcript text, audio, or location.',
                counters: { ...counters },
                eventCount: events.length,
                turnCount: turns.length,
                events: events.slice(-maxEvents),
                turns: turns.slice(-maxTurns)
            }, null, 2);
        } catch {
            return JSON.stringify({ reportType: 'JARVIS voice diagnostics', schemaVersion: 1, events: [], turns: [] });
        }
    }

    function clear() {
        try {
            events.length = 0;
            turns.length = 0;
            for (const key of Object.keys(counters)) counters[key] = 0;
            storage?.removeItem?.(storageKey);
        } catch { /* ignored */ }
    }

    return {
        record,
        createTurnTelemetry,
        createConverseStateTracker,
        exportDiagnostics,
        clear,
        getEvents: () => events.map(event => ({ ...event })),
        getTurns: () => turns.map(turn => ({ ...turn })),
        getCounters: () => ({ ...counters }),
        setDebug(value) {
            debug = value === true;
            try {
                if (debug) storage?.setItem?.(VOICE_DEBUG_STORAGE_KEY, '1');
                else storage?.removeItem?.(VOICE_DEBUG_STORAGE_KEY);
                globalThis.__jarvisVoiceDebug = debug;
            } catch { /* ignored */ }
            return debug;
        },
        isDebug: () => debug
    };
}

/** Shared singleton wired up by bootstrap as JarvisVoiceTelemetry / JarvisConverseState. */
export const voiceTelemetry = createVoiceTelemetry();
