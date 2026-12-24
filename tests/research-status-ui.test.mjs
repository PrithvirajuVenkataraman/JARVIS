import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    createResearchPhaseState,
    reduceResearchPhase,
    researchPhaseLabel,
    researchPhaseSteps
} from '../app/search/research-status.mjs';

const runtime = fs.readFileSync('app/legacy-runtime.js', 'utf8');
const styles = fs.readFileSync('styles.css', 'utf8');

function run(events) {
    return events.reduce(reduceResearchPhase, createResearchPhaseState());
}

test('phase sequence: Searching → Reading live sources → answer', () => {
    let state = createResearchPhaseState();
    state = reduceResearchPhase(state, { stage: 'searching', message: 'Finding relevant sources…' });
    assert.equal(state.phase, 'searching');
    assert.equal(researchPhaseLabel(state), 'Searching…');
    // Domains discovered during searching: still Searching, logos fill in.
    state = reduceResearchPhase(state, { stage: 'searching', message: 'Scanning discovered sources…' });
    assert.equal(state.phase, 'searching');
    state = reduceResearchPhase(state, { stage: 'reading', message: 'Reading relevant source pages…' });
    assert.equal(state.phase, 'reading');
    assert.equal(researchPhaseLabel(state), 'Reading live sources…');
    const steps = researchPhaseSteps(state);
    assert.equal(steps.filter(step => step.status === 'active').length, 1, 'exactly one active label');
    assert.deepEqual(steps.map(step => step.status), ['active'], 'previous label disappears');
    state = reduceResearchPhase(state, { stage: 'synthesizing', message: 'Checking the requested facts…' });
    assert.equal(researchPhaseLabel(state), 'Synthesizing…');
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
    assert.equal(researchPhaseLabel(state), 'Synthesizing…');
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

test('DOM wiring: one component, blinker suppressed, placeholders become favicons', () => {
    assert.match(runtime, /advanceResearchPhase/, 'phase reducer wired in legacy');
    assert.match(runtime, /__jarvisResearchStatusActive/, 'blinker suppression flag');
    assert.match(runtime, /phaseHeaderHtml\('Searching…'\)/, 'placeholder phase label');
    assert.match(runtime, /'Reading live sources…'/, 'reading phase label');
    assert.ok(!runtime.includes('✓ Searching'), 'completed step label gone');
    assert.match(runtime, /Synthesizing…/, 'synthesizing label');
    assert.match(runtime, /insertBefore\(bar, textEl\.nextSibling\)/, 'sources below answer');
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
    assert.match(runtime, /Same-phase detail update must not discard a held next phase/);
});
