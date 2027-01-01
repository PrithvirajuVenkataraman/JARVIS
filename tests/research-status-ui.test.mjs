import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    createResearchPhaseState,
    createResearchPhaseTracker,
    reduceResearchPhase,
    researchPhaseFromEvent,
    researchPhaseLabel,
    researchPhaseSteps
} from '../app/search/research-status.mjs';
import { executeRemoteResearch } from '../app/search/research-stream.mjs';

const runtime = fs.readFileSync('app/legacy-runtime.js', 'utf8');
const styles = fs.readFileSync('styles.css', 'utf8');

function run(events) {
    return events.reduce(reduceResearchPhase, createResearchPhaseState());
}

test('phase sequence: Searching → Reading live sources → answer', () => {
    let state = createResearchPhaseState();
    state = reduceResearchPhase(state, { stage: 'searching', message: 'Finding relevant sources…' });
    assert.equal(state.phase, 'searching');
    assert.equal(researchPhaseLabel(state), 'Searching');
    // Domains discovered during searching: still Searching, logos fill in.
    state = reduceResearchPhase(state, { stage: 'searching', message: 'Scanning discovered sources…' });
    assert.equal(state.phase, 'searching');
    state = reduceResearchPhase(state, { stage: 'reading', message: 'Reading relevant source pages…' });
    assert.equal(state.phase, 'reading');
    assert.equal(researchPhaseLabel(state), 'Reading live sources');
    const steps = researchPhaseSteps(state);
    assert.equal(steps.filter(step => step.status === 'active').length, 1, 'exactly one active label');
    assert.deepEqual(steps.map(step => step.status), ['active'], 'previous label disappears');
    state = reduceResearchPhase(state, { stage: 'synthesizing', message: 'Checking the requested facts…' });
    assert.equal(researchPhaseLabel(state), 'Synthesizing');
    assert.equal(state.detail, 'Checking the requested facts…');
    state = reduceResearchPhase(state, { type: 'token' });
    assert.equal(state.phase, 'answering');
    state = reduceResearchPhase(state, { type: 'done' });
    assert.equal(state.phase, 'done');
});

test('round-2 researching never regresses the main label', () => {
    const state = run([
        { stage: 'searching' },
        { stage: 'reading' },
        { stage: 'synthesizing' },
        { stage: 'researching', message: 'Searching for the missing details…' },
        { stage: 'reading' }
    ]);
    assert.equal(state.phase, 'synthesizing');
    assert.equal(researchPhaseLabel(state), 'Synthesizing');
    assert.equal(state.detail, 'Searching for the missing details…', 'detail line only');
});

test('out-of-order cached burst lands on the furthest phase', () => {
    const state = run([
        { stage: 'reading' },
        { stage: 'searching' },
        { type: 'sources' },
        { stage: 'searching' }
    ]);
    assert.equal(state.phase, 'synthesizing');
});

test('hybrid no-stage and bounded states map onto phases', () => {
    assert.equal(run([{ state: 'SEARCHING' }]).phase, 'searching');
    assert.equal(run([{ state: 'SEARCHING' }, { state: 'READING' }]).phase, 'reading');
    assert.equal(
        run([{ state: 'SEARCHING' }, { state: 'SOURCE_GROUNDED_SYNTHESIS' }]).phase,
        'synthesizing'
    );
    assert.equal(run([{ state: 'SEARCHING' }, { type: 'sources' }]).phase, 'synthesizing');
});

test('no-sources and error terminate cleanly, never after answer starts', () => {
    assert.equal(run([{ stage: 'searching' }, { state: 'NO_SOURCES' }]).phase, 'no_sources');
    assert.equal(run([{ stage: 'searching' }, { type: 'error' }]).phase, 'error');
    const answering = run([{ stage: 'reading' }, { type: 'token' }, { type: 'error' }]);
    assert.equal(answering.phase, 'answering', 'late error cannot regress a visible answer');
});

test('DOM wiring: one static label component, blinker suppressed, no favicons before final answer', () => {
    assert.match(runtime, /advanceResearchPhase/, 'phase reducer wired in legacy');
    assert.match(runtime, /__jarvisResearchStatusActive/, 'blinker suppression flag');
    assert.match(runtime, /research-phase-active/, 'one static phase label');
    assert.match(runtime, /phaseName === 'reading'[\s\S]{0,120}'Reading live sources'/, 'placeholder reading label');
    assert.ok(!runtime.includes('phaseDetail'), 'invisible detail cannot bust the render signature');
    assert.match(runtime, /phase-only:/, 'status render signature is label-only');
    assert.ok(!/setTimeout\(\(\) => showConsultedSources/.test(runtime), 'no unbounded consulted-sources retry');
    assert.match(runtime, /finishResearchStatus\(assistantMessageId, 'no_sources'/, 'NO_SOURCES rendered');
    assert.match(runtime, /finishResearchStatus\(assistantMessageId, 'aborted'/, 'abort cleaned up');
    assert.match(runtime, /state === 'SOURCE_VALIDATION'/, 'local bounded reading step handled');
    assert.match(runtime, /'Reading live sources'/, 'reading phase label');
    assert.ok(!runtime.includes('✓ Searching'), 'completed step label gone');
    assert.match(runtime, /Synthesizing/, 'synthesizing label');
    assert.match(runtime, /insertBefore\(bar, (?:textEl|answerTextEl)\.nextSibling\)/, 'sources below answer');
    assert.match(runtime, /aria-live="polite"/, 'aria-live header');
    assert.ok(!runtime.includes('Searching live sources...'), 'old stacked label gone');
    assert.ok(!runtime.includes('Reading ${sources.length} source'), 'old dossier label gone');
    assert.match(styles, /\.research-phase-complete/, 'completed step style');
    assert.match(styles, /prefers-reduced-motion: reduce[\s\S]{0,400}research-status-pulse/,
        'reduced-motion guard covers research pulse');
    const stream = fs.readFileSync('app/search/research-stream.mjs', 'utf8');
    assert.match(stream, /data\.status === 'reading'/, 'reading stage preserved in stream');
    const bounded = fs.readFileSync('app/bounded-live-research.js', 'utf8');
    assert.match(bounded, /READING: 'READING'/, 'READING research state exists');
    assert.match(bounded, /research-status\.mjs\?v=2\.4\.2/, 'status module versioned');
    assert.match(bounded, /research-stream\.mjs\?v=2\.4\.2/, 'stream module versioned');
});

test('label lifecycle guards wired', () => {
    assert.match(runtime, /late status never repaints over answer/);
    assert.match(runtime, /Synthesizing label disappears the moment answer starts/);
    const status = fs.readFileSync('app/search/research-status.mjs', 'utf8');
    assert.match(status, /Detail-only update: invisible in the header/, 'detail cannot discard a held phase or reset its clock');
    assert.ok(!runtime.includes('research-source-logo-orb'), 'no orbiting source favicons in runtime');
    assert.ok(!runtime.includes('Sources Consulted'), 'no Sources row before the answer is generated');
    assert.match(runtime, /Sources are final-answer furniture only/, 'Sources gated to completed answers');
    assert.match(runtime, /finishResearchStatus\(recoveryMessageId, 'clear'/, 'reconnect clears stale Sources');
    const stylesText = fs.readFileSync('styles.css', 'utf8');
    assert.ok(!stylesText.includes('researchLogoOrbit'), 'orbit keyframes removed');
    assert.match(runtime, /stream reset|Regeneration reuses this message id/, 'reset clears the old phase');
});

test('terminal state is never masked by a stale stage field', () => {
    assert.equal(researchPhaseFromEvent({ state: 'NO_SOURCES', stage: 'searching' }), 'no_sources');
    assert.equal(researchPhaseFromEvent({ state: 'ABORTED', stage: 'reading' }), 'error');
    assert.equal(researchPhaseFromEvent({ state: 'COMPLETE', stage: 'synthesizing' }), 'done');
    assert.equal(researchPhaseFromEvent({ type: 'error', stage: 'searching' }), 'error');
    assert.equal(researchPhaseFromEvent({ type: 'token', stage: 'synthesizing' }), 'answering');
    assert.equal(researchPhaseFromEvent({ state: 'SEARCHING', stage: 'reading' }), 'reading',
        'non-terminal stage still wins over the coarse state');
    assert.equal(run([{ stage: 'searching' }, { state: 'NO_SOURCES', stage: 'searching' }]).phase, 'no_sources');
    assert.equal(run([{ stage: 'reading' }, { type: 'reset' }, { stage: 'searching' }]).phase, 'searching',
        'reset starts a fresh sequence for a regenerated answer');
});

function fakeTracker() {
    let now = 0;
    const timers = [];
    const activeLog = [];
    const tracker = createResearchPhaseTracker({
        minPhaseMs: 350,
        now: () => now,
        setTimer: (fn, ms) => { const t = { fn, at: now + ms, cleared: false }; timers.push(t); return t; },
        clearTimer: t => { t.cleared = true; },
        onActiveChange: active => activeLog.push(active)
    });
    const tick = ms => {
        now += ms;
        for (const t of timers.splice(0)) if (!t.cleared && t.at <= now) t.fn();
    };
    return { tracker, tick, activeLog, advanceNow: ms => { now += ms; } };
}

test('tracker queues a fast local burst so Reading renders before Synthesizing', () => {
    const { tracker, tick, activeLog } = fakeTracker();
    const shown = [];
    const apply = state => shown.push(state.phase);
    tracker.advance('m1', { state: 'SEARCHING' }, apply);
    // Local bounded burst in one tick: validation (reading) then synthesis.
    tracker.advance('m1', { state: 'SOURCE_VALIDATION' }, apply);
    tracker.advance('m1', { state: 'SOURCE_GROUNDED_SYNTHESIS' }, apply);
    assert.deepEqual(shown, ['searching'], 'later labels queue instead of overwriting');
    tick(350);
    assert.deepEqual(shown, ['searching', 'reading'], 'Reading live sources is reachable');
    tick(350);
    assert.deepEqual(shown, ['searching', 'reading', 'synthesizing']);
    assert.equal(tracker.isActive(), true);
    tracker.advance('m1', { type: 'token' }, apply);
    assert.deepEqual(shown.at(-1), 'answering', 'Synthesizing disappears at the answer');
    assert.equal(tracker.isActive(), false, 'active flag clears at the answer');
    tracker.advance('m1', { type: 'done' }, apply);
    assert.equal(tracker.size, 0, 'phase entry does not leak per message');
    assert.equal(activeLog.at(-1), false);
});

test('tracker: detail updates, answering and terminal cleanup', () => {
    const { tracker, tick, advanceNow } = fakeTracker();
    const shown = [];
    const apply = state => shown.push(state.phase);
    tracker.advance('m1', { stage: 'searching' }, apply);
    advanceNow(300);
    tracker.advance('m1', { stage: 'searching', message: 'Scanning discovered sources…' }, apply);
    tracker.advance('m1', { stage: 'reading' }, apply);
    tick(50);
    assert.equal(shown.at(-1), 'reading', 'detail update did not reset the display clock');
    // Answer starts while synthesizing is queued: queue drops, no repaint.
    tracker.advance('m1', { type: 'sources' }, apply);
    tracker.advance('m1', { type: 'token' }, apply);
    assert.equal(shown.at(-1), 'answering');
    tick(1000);
    assert.equal(shown.at(-1), 'answering', 'queued synthesizing never repaints over the answer');
    let errorApplied = false;
    tracker.advance('m1', { type: 'error' }, () => { errorApplied = true; });
    assert.equal(errorApplied, false, 'late error cannot clean up over a visible answer');
    tracker.clear('m1');
    assert.equal(tracker.size, 0);
    tracker.advance('unknown', { state: 'THINKING' }, () => {});
    assert.equal(tracker.size, 0, 'unknown events do not leak a phase entry');
    assert.equal(tracker.isActive(), false);

    for (const [event, phase] of [[{ state: 'NO_SOURCES', stage: 'searching' }, 'no_sources'],
        [{ state: 'ABORTED', stage: 'reading' }, 'error']]) {
        const seen = [];
        tracker.advance('m2', { stage: 'searching' }, s => seen.push(s.phase));
        tracker.advance('m2', event, s => seen.push(s.phase));
        assert.equal(seen.at(-1), phase, 'terminal phase renders immediately');
        assert.equal(tracker.size, 0, 'terminal entry deleted');
        assert.equal(tracker.isActive(), false, 'flag cannot suppress the next turn');
    }
});

test('remote research: token alias, error and NO_SOURCES terminal order', async () => {
    const makeController = () => ({
        telemetry: {}, sources: [], streamedText: '', entity: null, notableWorks: [],
        turnId: 't1', isTerminal: false, timers: [],
        searchAbortController: new AbortController(),
        transitions: [],
        transition(state) { this.transitions.push(state); if (state === 'COMPLETE' || state === 'ABORTED') this.isTerminal = true; }
    });
    const helpers = {
        states: { SEARCHING: 'SEARCHING', READING: 'READING', SOURCE_GROUNDED_SYNTHESIS: 'SOURCE_GROUNDED_SYNTHESIS', NO_SOURCES: 'NO_SOURCES', COMPLETE: 'COMPLETE' },
        provenanceModes: { NO_SOURCES: 'no_sources', WEB_GROUNDED: 'web_grounded' },
        normalizeSources: records => records
    };
    // { delta } fixture shape must not swallow the first token.
    let controller = makeController();
    const tokens = [];
    let result = await executeRemoteResearch(controller, {
        query: 'q', assistantMessageId: 'm1',
        researchStreamFn: async ({ onEvent }) => {
            onEvent('sources', { sources: [{ id: 1, domain: 'example.com', url: 'https://example.com' }] });
            onEvent('token', { delta: 'Bounded answer ' });
            onEvent('done', { content: 'Bounded answer.', sources: [{ id: 1, domain: 'example.com', url: 'https://example.com' }], provenance: 'web_grounded', answerStatus: 'complete', verified: true });
        },
        uiCallbacks: { onToken: ({ token }) => tokens.push(token) }
    }, helpers);
    assert.deepEqual(tokens, ['Bounded answer ']);
    assert.equal(result.content, 'Bounded answer.');

    controller = makeController();
    result = await executeRemoteResearch(controller, {
        query: 'q', assistantMessageId: 'm2',
        researchStreamFn: async ({ onEvent }) => {
            onEvent('sources', { sources: [] });
            onEvent('done', { content: 'No evidence.', sources: [], provenance: 'no_sources', answerStatus: 'unavailable' });
        },
        uiCallbacks: {}
    }, helpers);
    assert.deepEqual(controller.transitions, ['SEARCHING', 'NO_SOURCES', 'COMPLETE'],
        'honest no-sources unavailable is terminal: no automatic second generation');
    assert.equal(result.provenance, 'no_sources');

    controller = makeController();
    result = await executeRemoteResearch(controller, {
        query: 'q', assistantMessageId: 'm2b',
        researchStreamFn: async ({ onEvent }) => {
            onEvent('sources', { sources: [] });
            onEvent('done', { content: 'Service unavailable.', sources: [], provenance: 'synthesis_fallback',
                answerStatus: 'unavailable', retryable: true, failureCode: 'research_unavailable' });
        },
        uiCallbacks: {}
    }, helpers);
    assert.deepEqual(controller.transitions, ['SEARCHING', 'SEARCHING', 'COMPLETE'],
        'structured retryable transient retries once, then terminates');
    assert.equal(result.answerStatus, 'unavailable');

    controller = makeController();
    result = await executeRemoteResearch(controller, {
        query: 'q', assistantMessageId: 'm3',
        researchStreamFn: async ({ onEvent }) => { onEvent('error', { message: 'boom' }); },
        uiCallbacks: {}
    }, helpers);
    assert.deepEqual(controller.transitions, ['SEARCHING', 'SEARCHING', 'NO_SOURCES', 'COMPLETE'],
        'stream error retries once, then terminates cleanly instead of leaving the pulse');
    assert.equal(result.answerStatus, 'unavailable');
});

test('research status is the single label: no Thinking above Synthesizing', () => {
    // Generic blinker suppressed for every label while research is
    // active, not only search/source labels.
    assert.match(runtime, /function showSynthesizingBlinker\(\) \{[\s\S]{0,600}if \(window\.__jarvisResearchStatusActive\) \{\s*\n\s*hideSynthesizingBlinker\(true\);/);
    assert.match(runtime, /function updateSynthesizingBlinker\(newLabel\) \{[\s\S]{0,300}if \(window\.__jarvisResearchStatusActive\)/);
    // Generic Thinking card suppressed/retired during research phases.
    assert.match(runtime, /\['thinking', 'searching', 'reading', 'synthesizing', 'generating', 'verifying'\]\.includes\(phaseInfo\.key\)/);
    assert.match(runtime, /onActiveChange: active => \{[\s\S]{0,700}chat-thinking-indicator/);
});


test('the research progress bar cannot expose an inline Thinking placeholder or active thinking card', () => {
    assert.doesNotMatch(runtime, /<span class="streaming-placeholder">Thinking<\/span>/);
    assert.match(runtime, /bubble\.querySelectorAll\('\.streaming-placeholder'\)\.forEach\(node => node\.remove\(\)\)/);
    assert.match(runtime, /bubble\.querySelector\('\.thinking-process-card\.is-active'\)\?\.remove\(\)/);
    assert.match(runtime, /if \(!researchOwnsProgress && \(isThinkingStream \|\| thinkingCard\)\)/);
});

test('status labels have no ellipsis and keep the white shimmer', () => {
    for (const stage of ['searching', 'reading', 'synthesizing']) {
        const label = researchPhaseLabel(run([{ stage }]));
        assert.doesNotMatch(label, /(?:…|\.\.\.)$/, label);
    }
    assert.match(runtime, /label: 'Reconnecting'/);
    assert.doesNotMatch(runtime, /(?:Searching|Reading live sources|Synthesizing|Reconnecting)(?:…|\.\.\.)/);
    const coreUx = fs.readFileSync('app/core-ux.css', 'utf8');
    assert.match(coreUx, /@keyframes jarvis-status-shimmer/);
    assert.match(coreUx, /animation: jarvis-status-shimmer/);
});
