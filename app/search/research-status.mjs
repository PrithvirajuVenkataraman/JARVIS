/**
 * Sequential live-search status phases (Perplexity-style):
 *   Searching… → Reading live sources… → Synthesizing… → answer, sources below
 *
 * The research engine already emits stage searching|researching|reading|
 * synthesizing in order within a round, but rounds repeat
 * (searching → reading → synthesizing → researching → …), so the UI phase
 * is a monotonic reducer: it never regresses. A later round's searching
 * only updates the detail line.
 */

export const RESEARCH_PHASES = Object.freeze({
    SEARCHING: 'searching',
    READING: 'reading',
    SYNTHESIZING: 'synthesizing',
    ANSWERING: 'answering',
    DONE: 'done',
    NO_SOURCES: 'no_sources',
    ERROR: 'error'
});

const PHASE_RANK = Object.freeze({
    searching: 1,
    reading: 2,
    synthesizing: 3,
    answering: 4,
    done: 5
});

const ACTIVE_PHASES = new Set(['searching', 'reading', 'synthesizing']);
const TERMINAL_PHASES = new Set(['done', 'no_sources', 'error']);

export const RESEARCH_PHASE_LABELS = Object.freeze({
    searching: 'Searching…',
    reading: 'Reading live sources…',
    synthesizing: 'Synthesizing…',
    answering: '',
    done: '',
    no_sources: 'No live sources found',
    error: ''
});

export function createResearchPhaseState() {
    return { phase: null, rank: 0, detail: '', completed: [], terminal: null };
}

export function researchPhaseFromEvent(event = {}) {
    const state = String(event.state || '').trim().toUpperCase();
    const type = String(event.type || event.event || '').trim().toLowerCase();
    const stage = String(event.stage || event.status || '').trim().toLowerCase();
    // Terminal / answering signals win over any stage riding along on the
    // same event: a NO_SOURCES, ABORTED or COMPLETE transition must never
    // be masked by a stale stage:'searching' (or similar) field, and the
    // first token must retire the Synthesizing label immediately.
    if (state === 'NO_SOURCES' || type === 'no_sources' || type === 'no-sources' || stage === 'no_sources') return 'no_sources';
    if (state === 'ABORTED' || state === 'ERROR' || type === 'error' || type === 'abort' || type === 'aborted' || stage === 'error' || stage === 'aborted') return 'error';
    if (state === 'COMPLETE' || type === 'done' || type === 'complete' || stage === 'done' || stage === 'complete') return 'done';
    if (type === 'token' || type === 'delta' || stage === 'answering') return 'answering';
    if (stage === 'searching' || stage === 'researching') return 'searching';
    if (stage === 'reading') return 'reading';
    if (stage === 'synthesizing' || stage === 'synthesis') return 'synthesizing';
    if (state === 'SEARCHING' || state === 'SEARCH_DEADLINE') return 'searching';
    if (state === 'READING' || state === 'SOURCE_VALIDATION') return 'reading';
    if (state === 'SOURCE_GROUNDED_SYNTHESIS') return 'synthesizing';
    if (type === 'sources') return 'synthesizing';
    return null;
}

/**
 * Reduce one status event into the phase state. Pure: returns a new state
 * object (or the same object when nothing changed).
 */
export function reduceResearchPhase(state, event = {}) {
    const type = String(event.type || event.event || '').trim().toLowerCase();
    if (type === 'reset') return createResearchPhaseState();
    const current = state && typeof state === 'object' ? state : createResearchPhaseState();
    if (current.terminal) return current;
    const next = researchPhaseFromEvent(event);
    if (!next) return current;
    const detail = String(event.detail || event.message || event.label || '').trim();

    if (next === 'no_sources' || next === 'error') {
        // Terminal only if the answer has not already started.
        if (current.rank >= PHASE_RANK.answering) return current;
        return { ...current, phase: next, detail: detail || current.detail, terminal: next };
    }

    const nextRank = PHASE_RANK[next] || 0;
    if (nextRank < current.rank) {
        // Round 2+ searching after reading: keep the main label, update
        // only the detail line so the sequence never runs backwards.
        if (detail && detail !== current.detail) return { ...current, detail };
        return current;
    }
    if (nextRank === current.rank) {
        if (detail && detail !== current.detail) return { ...current, detail };
        return current;
    }
    const completed = [...current.completed];
    if (current.phase && PHASE_RANK[current.phase] && !completed.includes(current.phase)) {
        completed.push(current.phase);
    }
    return {
        phase: next,
        rank: nextRank,
        detail,
        completed,
        terminal: next === 'done' ? 'done' : null
    };
}

export function researchPhaseLabel(state) {
    if (!state?.phase) return '';
    return RESEARCH_PHASE_LABELS[state.phase] || '';
}

/** Exactly one label at a time: each phase replaces the previous. */
export function researchPhaseSteps(state) {
    const label = researchPhaseLabel(state);
    return label ? [{ key: state.phase, label, status: 'active' }] : [];
}

/**
 * Per-message phase tracker: owns the minimum-display queue and cleanup
 * that the pure reducer cannot.
 *
 * - Each committed label (Searching / Reading / Synthesizing) is shown for
 *   at least `minPhaseMs`; faster phases queue in order instead of being
 *   overwritten, so a local burst SEARCHING → SOURCE_VALIDATION(reading)
 *   → SYNTHESIS still renders Reading before Synthesizing.
 * - Answering and terminal phases (done / no_sources / error) commit
 *   immediately and drop any queued labels: the answer is never delayed
 *   for the status animation, and a stuck pulse cannot survive them.
 * - Detail-only updates never reset the display clock and never queue.
 * - Terminal commits delete the entry; `clear()` (completion, reset,
 *   discard, regeneration) deletes it too, so entries do not leak per
 *   message. `onActiveChange` always reflects the remaining entries, so
 *   cleaning up a superseded turn cannot clear a newer turn's flag.
 */
export function createResearchPhaseTracker({
    minPhaseMs = 350,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = timer => clearTimeout(timer),
    onActiveChange = null
} = {}) {
    const entries = new Map();
    const isActive = () => [...entries.values()].some(entry => ACTIVE_PHASES.has(entry.state.phase));
    const notify = () => { try { onActiveChange?.(isActive()); } catch { /* UI flag only */ } };

    function commit(key, entry, state, apply) {
        if (state.phase !== entry.state.phase) entry.shownAt = now();
        entry.state = state;
        if (!entry.queue.length) entry.latest = state;
        try { apply?.(state); } finally {
            if (TERMINAL_PHASES.has(state.phase) && entries.get(key) === entry) {
                if (entry.timer) { clearTimer(entry.timer); entry.timer = null; }
                entry.queue.length = 0;
                entries.delete(key);
            }
            notify();
        }
        return state;
    }

    function schedule(key, entry) {
        if (entry.timer || !entry.queue.length) return;
        const delay = Math.max(0, minPhaseMs - (now() - entry.shownAt));
        entry.timer = setTimer(() => {
            entry.timer = null;
            if (entries.get(key) !== entry) return;
            const next = entry.queue.shift();
            if (!next) return;
            commit(key, entry, next.state, next.apply);
            if (entries.get(key) === entry) schedule(key, entry);
        }, delay);
    }

    function advance(messageId, event, apply) {
        const key = String(messageId || '').trim();
        if (!key) { apply?.(null); return null; }
        if (String(event?.type || event?.event || '').trim().toLowerCase() === 'reset') {
            clear(key);
            apply?.(null);
            return null;
        }
        let entry = entries.get(key);
        if (!entry && !researchPhaseFromEvent(event || {})) {
            apply?.(null);
            return null;
        }
        if (!entry) {
            const initial = createResearchPhaseState();
            entry = { state: initial, latest: initial, shownAt: 0, timer: null, queue: [] };
            entries.set(key, entry);
        }
        const next = reduceResearchPhase(entry.latest, event || {});
        if (next === entry.latest) {
            // Nothing changed in the phase, but the caller may carry fresh
            // source logos: render them under the committed label. A late
            // error/abort after the answer started must not repaint or
            // clean up over the visible answer, though.
            const intended = researchPhaseFromEvent(event || {});
            const regressed = intended && (PHASE_RANK[intended] || 0) < (entry.latest.rank || 0);
            if (entry.latest.phase === 'answering' && (regressed || TERMINAL_PHASES.has(intended))) {
                return entry.state;
            }
            if (entry.queue.length && typeof apply === 'function') {
                // Newest sources win when the queued label commits; the
                // queued apply must not overwrite them with stale ones.
                entry.queue[entry.queue.length - 1].apply = apply;
            }
            apply?.(entry.state);
            return entry.state;
        }
        if (next.phase === entry.latest.phase) {
            // Detail-only update: invisible in the header, so it must not
            // restart the display clock or queue behind a held phase.
            entry.latest = next;
            if (entry.queue.length) {
                const tail = entry.queue[entry.queue.length - 1];
                tail.state = { ...tail.state, detail: next.detail };
                if (typeof apply === 'function') tail.apply = apply;
                apply?.(entry.state);
            } else {
                entry.state = next;
                apply?.(next);
            }
            return entry.state;
        }
        entry.latest = next;
        const immediate = !entry.state.phase
            || next.phase === 'answering'
            || TERMINAL_PHASES.has(next.phase);
        if (immediate) {
            // The answer may start while a phase commit is held for its
            // minimum display time. That commit is then stale: applying
            // it would repaint the pre-answer status over the
            // consulted-sources hold and expand the source cards
            // immediately, skipping the T-1s logo hold.
            entry.queue.length = 0;
            if (entry.timer) { clearTimer(entry.timer); entry.timer = null; }
            return commit(key, entry, next, apply);
        }
        if (!entry.queue.length && now() - entry.shownAt >= minPhaseMs) {
            return commit(key, entry, next, apply);
        }
        entry.queue.push({ state: next, apply });
        schedule(key, entry);
        return entry.state;
    }

    function clear(messageId) {
        const key = String(messageId || '').trim();
        const entry = entries.get(key);
        if (!entry) { notify(); return false; }
        if (entry.timer) { clearTimer(entry.timer); entry.timer = null; }
        entry.queue.length = 0;
        entries.delete(key);
        notify();
        return true;
    }

    return {
        advance,
        clear,
        isActive,
        has: messageId => entries.has(String(messageId || '').trim()),
        phase: messageId => entries.get(String(messageId || '').trim())?.state.phase || null,
        get size() { return entries.size; }
    };
}
