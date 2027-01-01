import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeResearchSse } from '../api/_lib/research-model.js';
import { streamResearchRequest } from '../app/search/research-stream.mjs';
import { BoundedLiveResearchController } from '../app/bounded-live-research.js';
import { readFileSync } from 'node:fs';

async function within(work, ms = 1000) {
    let timer;
    try { return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Completion stayed pending')), ms); })]); }
    finally { clearTimeout(timer); }
}

function openStream(wire, onCancel) {
    return new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(wire)); },
        cancel() { onCancel?.(); return new Promise(() => {}); } });
}

test('client web-execution classification is removed; server router decides', () => {
    const source = readFileSync(new URL('../app/legacy-runtime.js', import.meta.url), 'utf8');
    assert.ok(!source.includes('function classifyClientWebExecutionMode'));
    assert.ok(!source.includes('function handleHybridWebAndLlmQuery'));
    assert.ok(!source.includes('hybridLiveGrounded'));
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

test('explicit incomplete research completion retains source evidence and settles once', async () => {
    const controller = new BoundedLiveResearchController();
    let completions = 0;
    const sources = [{ id: 1, title: 'Telescope research findings', url: 'https://science.example.org/research', snippet: 'Telescope research findings describe improved measurement techniques.' }];
    const final = await within(controller.execute({ query: 'Telescope research findings',
        researchStreamFn: async ({ onEvent }) => {
            onEvent('sources', { sources });
            onEvent('token', { token: 'A cited but incomplete finding. [1]' });
            onEvent('done', { content: 'A cited but incomplete finding. [1]', sources, answerStatus: 'partial', verified: false, provenance: 'synthesis_fallback', error: { code: 'timeout' } });
            return new Promise(() => {});
        }, uiCallbacks: { onComplete() { completions++; } } }));
    assert.equal(completions, 1);
    assert.equal(final.answerStatus, 'partial');
    assert.equal(final.verified, false);
    assert.equal(final.sources.length, 1);
    assert.match(final.content, /incomplete finding/);
});

test('remote research retries once after an unavailable done payload, then completes', async () => {
    const controller = new BoundedLiveResearchController();
    let calls = 0;
    let completions = 0;
    const sources = [{ id: 1, title: 'Telescope research findings', url: 'https://science.example.org/research', snippet: 'Telescope research findings describe improved measurement techniques.' }];
    const result = await within(controller.execute({ query: 'Telescope research findings', timeoutMs: 20000,
        researchStreamFn: async ({ onEvent }) => {
            calls += 1;
            if (calls === 1) {
                onEvent('sources', { sources });
                onEvent('done', { content: 'I found 1 source, but the answer service is temporarily unavailable. Please retry in a moment.',
                    sources, answerStatus: 'unavailable', retryable: true, provenance: 'synthesis_fallback' });
                return new Promise(() => {});
            }
            onEvent('sources', { sources });
            onEvent('done', { content: 'A recovered supported finding. [1]', sources, answerStatus: 'complete', verified: true, provenance: 'web_grounded' });
            return new Promise(() => {});
        }, uiCallbacks: { onComplete() { completions++; } } }), 5000);
    assert.equal(calls, 2);
    assert.equal(completions, 1);
    assert.equal(result.answerStatus, 'complete');
    assert.match(result.content, /recovered supported finding/);
    assert.equal(result.sources.length, 1);
});

test('remote research retries once after a stream error with no partial answer', async () => {
    const controller = new BoundedLiveResearchController();
    let calls = 0;
    const result = await within(controller.execute({ query: 'Telescope research findings', timeoutMs: 20000,
        researchStreamFn: async ({ onEvent }) => {
            calls += 1;
            if (calls === 1) {
                onEvent('error', { code: 'service_error', message: 'The AI service hit a recoverable server error. Please try again in a moment.' });
                return new Promise(() => {});
            }
            onEvent('done', { content: 'Recovered after the error.', sources: [], answerStatus: 'partial', provenance: 'web_grounded' });
            return new Promise(() => {});
        } }), 5000);
    assert.equal(calls, 2);
    assert.match(result.content, /Recovered after the error/);
});

test('remote research does not retry quota failures and preserves sources after a failed retry', async () => {
    const quotaController = new BoundedLiveResearchController();
    let quotaCalls = 0;
    const quota = await within(quotaController.execute({ query: 'Telescope research findings', timeoutMs: 20000,
        researchStreamFn: async ({ onEvent }) => {
            quotaCalls += 1;
            onEvent('done', { content: 'The available free-tier provider quota is exhausted. Please try again after it resets.',
                sources: [], answerStatus: 'unavailable', code: 'quota_exhausted' });
            return new Promise(() => {});
        } }), 5000);
    assert.equal(quotaCalls, 1);
    assert.equal(quota.answerStatus, 'unavailable');

    const controller = new BoundedLiveResearchController();
    let calls = 0;
    const sources = [{ id: 1, title: 'Telescope research findings', url: 'https://science.example.org/research', snippet: 'Telescope research findings describe improved measurement techniques.' }];
    const result = await within(controller.execute({ query: 'Telescope research findings', timeoutMs: 20000,
        researchStreamFn: async ({ onEvent }) => {
            calls += 1;
            if (calls === 1) {
                onEvent('sources', { sources });
                onEvent('done', { content: 'Please retry in a moment.', sources, answerStatus: 'unavailable', retryable: true });
            } else {
                onEvent('error', { code: 'service_error', message: 'Still unavailable. Please try again.' });
            }
            return new Promise(() => {});
        } }), 5000);
    assert.equal(calls, 2);
    assert.equal(result.answerStatus, 'unavailable');
    assert.equal(result.sources.length, 1, 'first-attempt sources survive a failed retry');
});
