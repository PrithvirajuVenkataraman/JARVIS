import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeResearchSse } from '../api/_lib/research-model.js';
import { streamResearchRequest } from '../app/search/research-stream.mjs';
import { BoundedLiveResearchController } from '../app/bounded-live-research.js';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

async function within(work, ms = 1000) {
    let timer;
    try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Completion stayed pending')), ms); })]); }
    finally { clearTimeout(timer); }
}

function openStream(wire, onCancel) {
    return new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(wire)); },
        cancel() { onCancel?.(); return new Promise(() => {}); } });
}

test('explanations select model knowledge or hybrid synthesis while current facts stay source-based', () => {
    const source = readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    const start = source.indexOf('function classifyClientWebExecutionMode(');
    const end = source.indexOf('\nasync function handleHybridWebAndLlmQuery(', start);
    const classify = vm.runInNewContext(`(${source.slice(start, end).trim()})`);
    for (const question of ['How does the COVID-19 vaccine works?', 'How does an electric motor work?', 'Explain orbital telescope calibration']) {
        assert.equal(classify(question), 'pure_llm', question);
        assert.equal(classify(question, { isWebForced: true }), 'hybrid_live_and_llm', question);
    }
    for (const question of ['Latest telescope research findings', 'Who is the current CEO of Harbor Robotics?', 'Explain calibration using sources only']) {
        assert.equal(classify(question, { isWebForced: true }), 'pure_factual_research', question);
    }
    assert.equal(classify('Latest weather forecast and explain how it affects travel', { isWebForced: true }), 'hybrid_live_and_llm');
    assert.equal(classify('Combine web results with your own knowledge', { isWebForced: true }), 'hybrid_live_and_llm');
    assert.equal(classify('Explain the latest research using only the retrieved web sources', { isWebForced: true }), 'pure_factual_research');
});

test('research provider completion ignores late text and never awaits stalled stream cleanup', async () => {
    const events = [];
    let cancelled = false;
    const body = openStream('data: {"choices":[{"delta":{"content":"Finished."},"finish_reason":"stop"}]}\r\n\r\n' +
        'data: {"choices":[{"delta":{"content":"late"}}]}\r\n\r\n', () => { cancelled = true; });
    await within(consumeResearchSse(body, data => events.push(data)));
    assert.equal(events.length, 1);
    assert.equal(cancelled, true);
});

test('browser research transport returns done with CR framing and an open connection', async t => {
    let cancelled = false;
    const events = [];
    const final = { content: 'A completed answer.', answerStatus: 'complete', verified: true };
    t.mock.method(globalThis, 'fetch', async () => new Response(openStream(`event: done\rdata: ${JSON.stringify(final)}\r\revent: token\rdata: {"token":"late"}\r\r`, () => { cancelled = true; }), {
        headers: { 'content-type': 'text/event-stream' }
    }));
    const result = await within(streamResearchRequest('/api/search', {}, { onEvent: event => events.push(event) }));
    assert.deepEqual(result, final);
    assert.deepEqual(events, ['done']);
    assert.equal(cancelled, true);
});

test('remote research settles at its deadline even if the transport ignores abort', async () => {
    const controller = new BoundedLiveResearchController();
    let completions = 0;
    const result = await within(controller.execute({ query: 'Telescope research findings', timeoutMs: 20,
        researchStreamFn: () => new Promise(() => {}), uiCallbacks: { onComplete() { completions++; } } }));
    assert.equal(result.answerStatus, 'unavailable');
    assert.equal(controller.isTerminal, true);
    assert.equal(controller.searchAbortController.signal.aborted, true);
    assert.equal(completions, 1);
});

test('remote completion tolerates malformed source records and late source-reading status', async () => {
    const controller = new BoundedLiveResearchController();
    const phases = [];
    let emit;
    const result = await within(controller.execute({ query: 'Telescope research findings', researchStreamFn: async ({ onEvent }) => {
        emit = onEvent;
        onEvent('token', { token: 'A supported finding.' });
        onEvent('status', { status: 'reading', message: 'late reading' });
        onEvent('done', { content: 'A supported finding.', sources: [null, { id: 1 }], answerStatus: 'partial' });
        return new Promise(() => {});
    }, uiCallbacks: { onStateTransition({ state }) { phases.push(state); }, onComplete() { throw new Error('Unrelated rendering failure'); } } }));
    assert.equal(result.content, 'A supported finding.');
    assert.equal(controller.isTerminal, true);
    assert.equal(phases.filter(phase => phase === 'SEARCHING').length, 1);
    emit('status', { status: 'reading' });
    assert.equal(phases.at(-1), 'COMPLETE');
});
