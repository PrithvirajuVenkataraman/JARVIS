// Regression tests for the stream watchdog / stuck-Stop fixes.
//
// app/legacy-runtime.js is a DOM-coupled classic script with no exports, so
// exercising it directly would need a full browser harness; DOM testing is
// impractical here. Instead:
//   * the interaction-state watchdog itself is tested behaviorally by
//     importing app/interaction-state.js with a short watchdogMs, and
//   * the legacy-runtime / chat-groq wiring is asserted at source level,
//     following the repo's existing source-contract test pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInteractionStateMachine, InteractionState } from '../app/interaction-state.js';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const legacy = read('app/legacy-runtime.js');
const chatGroq = read('api/chat-groq.js');

function sliceBetween(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
    return source.slice(start, end);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fakeWindow = () => ({ addEventListener() {}, dispatchEvent() { return true; } });

test('watchdog: GENERATING survives past watchdogMs while touch() progress arrives', async () => {
    const machine = createInteractionStateMachine({ watchdogMs: 200, windowRef: fakeWindow() });
    machine.transition(InteractionState.GENERATING, { requestId: 'req-touch' });
    // Simulate stream deltas/pings touching the watchdog for ~300ms,
    // well past the 200ms watchdog that used to abort long answers.
    for (let i = 0; i < 6; i++) {
        await sleep(50);
        machine.touch();
        assert.equal(machine.getState(), InteractionState.GENERATING);
    }
    // Silence after progress still recovers to IDLE.
    await sleep(350);
    assert.equal(machine.getState(), InteractionState.IDLE);
});

test('watchdog: silent GENERATING recovers to IDLE without touch()', async () => {
    const machine = createInteractionStateMachine({ watchdogMs: 200, windowRef: fakeWindow() });
    machine.transition(InteractionState.GENERATING, { requestId: 'req-silent' });
    await sleep(350);
    assert.equal(machine.getState(), InteractionState.IDLE);
});

test('watchdog: SEARCHING survives on touch() and recovers on silence', async () => {
    const machine = createInteractionStateMachine({ watchdogMs: 200, windowRef: fakeWindow() });
    machine.transition(InteractionState.SEARCHING, { requestId: 'req-search' });
    for (let i = 0; i < 5; i++) {
        await sleep(50);
        machine.touch();
        assert.equal(machine.getState(), InteractionState.SEARCHING);
    }
    await sleep(350);
    assert.equal(machine.getState(), InteractionState.IDLE);
});

test('watchdog: touch() in passive states does not arm a watchdog', async () => {
    const machine = createInteractionStateMachine({ watchdogMs: 200, windowRef: fakeWindow() });
    machine.transition(InteractionState.LISTENING);
    machine.touch();
    await sleep(350);
    assert.equal(machine.getState(), InteractionState.LISTENING);
    machine.resetToIdle('test');
    machine.touch();
    await sleep(350);
    assert.equal(machine.getState(), InteractionState.IDLE);
});

test('legacy: stream progress events touch the watchdog via resetIdleTimer', () => {
    const resetIdleTimer = sliceBetween(legacy, 'const resetIdleTimer = () => {', 'resetIdleTimer();');
    assert.match(resetIdleTimer, /noteComposerProgress\(\)/);
    // ping/meta/entity/status/sources/thinking/delta all funnel through it.
    for (const event of ['ping', 'meta', 'entity', 'status', 'sources', 'thinking', 'delta']) {
        const handler = sliceBetween(legacy, `if (event.event === '${event}') {`, 'return;');
        assert.match(handler, /resetIdleTimer\(\)/, `${event} handler must reset idle timer`);
    }
    for (const event of ['reset', 'correction']) {
        const handler = sliceBetween(legacy, `if (event.event === '${event}') {`, 'return;');
        assert.match(handler, /noteComposerProgress\(\)/, `${event} handler must stamp progress`);
    }
    const note = sliceBetween(legacy, 'function noteComposerProgress(', 'function getActiveRequestSignal(');
    assert.match(note, /isProcessing\(\)/);
    assert.match(note, /interactionState\.touch\?\.\(\)/);
    assert.match(note, /lastProgressAt = now/);
    assert.match(note, /graceUntil/);
});

test('legacy: bounded research callbacks stamp progress', () => {
    const callbacks = sliceBetween(legacy, 'uiCallbacks: {', 'onComplete:');
    for (const name of ['onStateTransition', 'onSourcesValidated', 'onToken', 'onEntityResolved']) {
        const body = sliceBetween(callbacks, `${name}:`, '__jarvisNoteComposerProgress?.();');
        assert.ok(body.length > 0, `${name} must stamp progress`);
    }
    assert.ok((callbacks.match(/__jarvisNoteComposerProgress\?\.\(\)/g) || []).length >= 4);
});

test('legacy: fallback fetches are bounded and combined with the active request signal', () => {
    const helper = sliceBetween(legacy, 'function createBoundedFallbackSignal(', 'async function buildSearchFallbackAnswer');
    assert.match(helper, /noteComposerProgress\(timeoutMs \+ 6000\)/);
    assert.match(helper, /createSafeTimeoutSignal\(timeoutMs, getActiveRequestSignal\(\)\)/);

    const searchFallback = sliceBetween(legacy, 'async function buildSearchFallbackAnswer', 'async function buildStrictApiKnowledgeFallback');
    assert.match(searchFallback, /createBoundedFallbackSignal\(12000\)/);
    assert.match(searchFallback, /signal: boundedSearch\.signal/);
    assert.match(searchFallback, /boundedSearch\.cleanup\(\)/);
    // Inner synthesis fetch keeps its existing 3s controller.
    assert.match(searchFallback, /setTimeout\(\(\) => synthController\.abort\(\), 3000\)/);

    const strictFallback = sliceBetween(legacy, 'async function buildStrictApiKnowledgeFallback', 'async function buildLocalAssistantFallback');
    assert.match(strictFallback, /createBoundedFallbackSignal\(20000\)/);
    assert.match(strictFallback, /signal: boundedStrict\.signal/);
    assert.match(strictFallback, /boundedStrict\.cleanup\(\)/);

    const compose = sliceBetween(legacy, 'async function composeApiReply', 'async function deliverApiReply');
    assert.match(compose, /createBoundedFallbackSignal\(/);
    assert.match(compose, /signal: boundedCompose\.signal/);
    assert.match(compose, /boundedCompose\.cleanup\(\)/);
});

test('legacy: pre-header stream deadline starts before fetch', () => {
    const streamFn = sliceBetween(legacy, 'async function streamChatCompletion', 'const contentType =');
    const boundedAt = streamFn.indexOf('createSafeTimeoutSignal(overallDeadlineMs, signal)');
    const fetchAt = streamFn.indexOf('response = await fetch(');
    assert.ok(boundedAt !== -1 && fetchAt !== -1 && boundedAt < fetchAt,
        'deadline signal must be created before fetch');
    assert.match(streamFn, /signal: boundedStream\.signal/);
    assert.match(streamFn, /let deadlineTimer = setTimeout/);
});

test('legacy: sendTextInput always ends processing on superseded converse turn', () => {
    const branch = sliceBetween(legacy, 'if (!ownsConverseTurn()) {', 'if (!preserveRejectedDraft) {');
    assert.match(branch, /endAssistantProcessing\(\);\s*\n\s*return;/);
});

test('legacy: stopActiveGeneration cleanup runs in finally', () => {
    const stop = sliceBetween(legacy, 'function stopActiveGeneration(', 'window.stopActiveGeneration = stopActiveGeneration;');
    assert.match(stop, /try \{/);
    const finallyBlock = sliceBetween(stop, '} finally {', '}\n        }');
    assert.match(finallyBlock, /resetAssistantProcessingState\(\)/);
    assert.match(finallyBlock, /toggleSendButton\(\)/);
});

test('legacy: stale-composer recovery force-resets passive state with leaked depth/controller', () => {
    const recovery = sliceBetween(legacy, 'function scheduleComposerStaleRecoveryCheck()', 'function setManagedTimeout');
    assert.match(recovery, /!activeRequestController && !isAssistantProcessing\(\)/);
    assert.match(recovery, /isBusy\?\.\(\)/);
    assert.match(recovery, /lastProgressAt \+ 5000/);
    assert.match(recovery, /graceUntil/);
    assert.match(recovery, /resetComposerToIdle\(\)/);
    // Armed from toggleSendButton and progress stamped on transitions/begin.
    const toggle = sliceBetween(legacy, 'function toggleSendButton() {', 'const input =');
    assert.match(toggle, /scheduleComposerStaleRecoveryCheck\(\)/);
    const listener = sliceBetween(legacy, "window.addEventListener('jarvis:interaction-state'", 'const isProc =');
    assert.match(listener, /noteComposerProgress\(\)/);
    const begin = sliceBetween(legacy, 'function beginAssistantProcessing() {', 'assistantProcessingDepth += 1;');
    assert.match(begin, /noteComposerProgress\(\)/);
});

test('legacy: deep research stream payload sends deepResearch with forceReasoning', () => {
    const researchStream = sliceBetween(legacy, 'researchStreamFn:', 'fetchSearchFn:');
    assert.match(researchStream, /forceReasoning: isDeepReasoning, deepResearch: isDeep/);
});

test('chat-groq: streaming heartbeat pings every 10s and is cleared', () => {
    const streaming = sliceBetween(chatGroq, 'async function handleStreamingChatRequest', 'async function handleVerifyAnswerRequest');
    assert.match(streaming, /setInterval\(\(\) => \{/);
    assert.match(streaming, /writeSse\(res, 'ping', \{ ts: Date\.now\(\) \}\)/);
    assert.match(streaming, /\}, 10_000\);/);
    assert.match(streaming, /heartbeatTimer\.unref\?\.\(\)/);
    assert.match(streaming, /res\.once\?\.\('close', stopHeartbeat\)/);
    assert.match(streaming, /\} finally \{\s*\n\s*stopHeartbeat\(\);/);
    // Heartbeat starts right after meta, before silent retrieval/model phases.
    assert.ok(streaming.indexOf("writeSse(res, 'meta'") < streaming.indexOf('heartbeatTimer = setInterval'));
    assert.ok(streaming.indexOf('heartbeatTimer = setInterval') < streaming.indexOf('requiresLiveRetrievalBeforeStream'));
});

test('chat-groq: abort paths emit a terminal event and end the response', () => {
    // Factual delivery deadline/abort after headers.
    const factual = sliceBetween(chatGroq, 'const deliverFactualResponse = async', 'const verifySong =');
    assert.match(factual, /writeSse\(res, 'error', \{ code: 'timeout'/);
    assert.match(factual, /return res\.end\(\);/);
    // Escalation abort after deltas already streamed.
    const escalation = sliceBetween(chatGroq, 'canAutoEscalateStream && finalText !== unverifiedSongCredit', 'let streamCritiqueMetadata');
    assert.match(escalation, /writeSse\(res, 'error', \{ code: 'timeout'/);
    assert.match(escalation, /return res\.end\(\);/);
    // Work-attribution abort (callers treat true as already-responded).
    const work = sliceBetween(chatGroq, 'async function handleWorkAttribution', 'function writeSse');
    assert.match(work, /currentRequestSignal\(\)\?\.aborted/);
    assert.match(work, /writeSse\(res, 'error', \{ code: 'timeout'/);
    // Profile early return ends the socket.
    const profile = sliceBetween(chatGroq, 'if (profileReply) {', 'const prefersStreamGeneration');
    assert.match(profile, /res\.end\(\)/);
});

test('chat-groq: hybrid live search forwards skipCache/forceLive/signal', () => {
    const liveRag = sliceBetween(chatGroq, 'async function buildLiveRagContext', 'const searchSettled');
    assert.match(liveRag, /skipCache: req\?\.body\?\.skipCache === true \|\| req\?\.body\?\.forceLive === true/);
    assert.match(liveRag, /forceLive: req\?\.body\?\.forceLive === true/);
    assert.match(liveRag, /signal: currentRequestSignal\(\)/);
});
