/**
 * Sequential live-search status phases (Perplexity-style):
 *   Searching… → Reading live sources… → answer (Sources Consulted)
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

export const RESEARCH_PHASE_LABELS = Object.freeze({
    searching: 'Searching…',
    reading: 'Reading live sources…',
    // Synthesis is part of the reading step from the user's point of view:
    // three visible steps only (Searching → Reading → answer).
    synthesizing: 'Reading live sources…',
    answering: '',
    done: '',
    no_sources: 'No live sources found',
    error: ''
});

export function createResearchPhaseState() {
    return { phase: null, rank: 0, detail: '', completed: [], terminal: null };
}

function phaseFromEvent(event = {}) {
    const stage = String(event.stage || event.status || '').trim().toLowerCase();
    if (stage === 'searching' || stage === 'researching') return 'searching';
    if (stage === 'reading') return 'reading';
    if (stage === 'synthesizing' || stage === 'synthesis') return 'synthesizing';
    const state = String(event.state || '').trim().toUpperCase();
    if (state === 'SEARCHING') return 'searching';
    if (state === 'READING' || state === 'SOURCE_VALIDATION') return 'reading';
    if (state === 'SOURCE_GROUNDED_SYNTHESIS') return 'synthesizing';
    if (state === 'NO_SOURCES') return 'no_sources';
    if (state === 'COMPLETE') return 'done';
    if (state === 'ABORTED' || state === 'ERROR') return 'error';
    const type = String(event.type || event.event || '').trim().toLowerCase();
    if (type === 'sources') return 'synthesizing';
    if (type === 'token' || type === 'delta') return 'answering';
    if (type === 'done') return 'done';
    if (type === 'error') return 'error';
    return null;
}

/**
 * Reduce one status event into the phase state. Pure: returns a new state
 * object (or the same object when nothing changed).
 */
export function reduceResearchPhase(state, event = {}) {
    const current = state && typeof state === 'object' ? state : createResearchPhaseState();
    if (current.terminal) return current;
    const next = phaseFromEvent(event);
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

/** Exactly one active label; completed phases render as muted checks. */
export function researchPhaseSteps(state) {
    if (!state?.phase) return [];
    const steps = [];
    if (state.rank >= PHASE_RANK.reading) {
        steps.push({ key: 'searching', label: 'Searching', status: 'complete' });
    }
    if (state.phase === 'searching') {
        steps.push({ key: 'searching', label: RESEARCH_PHASE_LABELS.searching, status: 'active' });
    } else if (state.phase === 'reading' || state.phase === 'synthesizing') {
        steps.push({ key: 'reading', label: RESEARCH_PHASE_LABELS.reading, status: 'active' });
    }
    return steps;
}
