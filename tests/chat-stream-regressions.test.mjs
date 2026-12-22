import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import handler, { __test as chat } from '../api/chat-groq.js';
import { createSseDecoder } from '../app/sse-decoder.js';
import { getModelCapabilities } from '../app/model-capabilities.js';
import { publicCompletion } from '../app/response-completion.js';
import { resetTokenBudgetState } from '../api/_lib/token-budget.js';

const groqModel = 'openai/gpt-oss-120b';
const geminiModel = 'gemini-2.5-flash';
const samples = [
    ['What did Emden do?', ['World', ' War I', '\n\n', 'A com', 'merce raider.']],
    ['Explain what is Emden ship and what was its role in the World War?', ['## Early', ' War\n\nSMS Emden shelled Madras on ', '22 September 1914.\n\n', '| Encounter | Date |\n| --- | --- |\n| HMAS Sydney, Cocos Islands | ', '9 November 1914 |']],
    ['Prove the identity', ['### Proof\n\n', '$\\int_0^1 x^2\\,dx', '=\\frac{1}{3}$\n\n', '- Substitute\n  - Evaluate']],
    ['Write and test an algorithm', ['## Code\n\n```js\n', 'const value = [', '1, 2];\n```\n\n', '| Key | Value |\n| --- | --- |\n| A | 2 |']],
    ['Translate the explanation', [' Français ', 'தமிழ்', ' 😀 ', '日本語\n\nالعربية ']]
];

function fragmented(payload, seed) {
    const bytes = new TextEncoder().encode(payload);
    let offset = 0;
    return new ReadableStream({ pull(controller) {
        if (offset === bytes.length) return controller.close();
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const chunk = bytes.slice(offset, offset + 1 + (seed % 13));
        controller.enqueue(chunk);
        offset += chunk.length;
    } });
}

function providerResponse(provider, pieces, { stream, seed = 1, reason = 'stop', eof = false, safety = false } = {}) {
    const payload = (texts, finish) => provider === 'groq'
        ? { choices: [{ [stream ? 'delta' : 'message']: { content: texts.join(''), reasoning: 'unused private text' }, ...(finish ? { finish_reason: finish } : {}) }] }
        : { candidates: [{ content: { parts: [{ thought: true, text: 'unused private text' }, ...texts.map(text => ({ text }))] },
            ...(finish ? { finishReason: finish === 'length' ? 'MAX_TOKENS' : finish.toUpperCase() } : {}) }] };
    if (!stream) return Response.json(payload(pieces, reason));
    const events = pieces.map(text => payload([text])).concat(eof ? [] : [payload([], safety ? 'safety' : reason)]);
    const body = events.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join('');
    return new Response(fragmented(body, seed), { headers: { 'Content-Type': 'text/event-stream' } });
}

const standard = prompt => ({ effectiveMessage: prompt, intent: 'casual_chat',
    routeDecision: { llmRoute: { source: 'llm_router', complexity: 'standard' } } });
const policy = { maxTokens: 1200, timeoutMs: 5000 };

test('Groq and Gemini finish without waiting for an open socket or stalled cancellation', async t => {
    for (const [provider, model] of [['groq', groqModel], ['gemini', geminiModel]]) {
        resetTokenBudgetState();
        let cancelled = 0, calls = 0;
        t.mock.method(globalThis, 'fetch', async () => {
            calls++;
            const data = provider === 'groq'
                ? { choices: [{ delta: { content: 'A completed explanation.' }, finish_reason: 'stop' }] }
                : { candidates: [{ content: { parts: [{ text: 'A completed explanation.' }] }, finishReason: 'STOP' }] };
            return new Response(new ReadableStream({ start(controller) {
                controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
            }, cancel() { cancelled++; return new Promise(() => {}); } }), { headers: { 'content-type': 'text/event-stream' } });
        });
        let timer;
        try {
            const result = await Promise.race([
                chat.streamModelWithFallback('Explain calibration.', policy, () => {}, model, undefined,
                    { ...standard('Explain calibration.'), customGroqKey: 'fixture-key-groq', customGeminiKey: 'fixture-key-gemini' }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Completion waited for socket cleanup')), 1000); })
            ]);
            assert.equal(result.completionStatus, 'complete');
            assert.equal(result.text, 'A completed explanation.');
            assert.equal(calls, 1);
            assert.equal(cancelled, 1);
        } finally { clearTimeout(timer); t.mock.restoreAll(); }
    }
});

test('SSE framing keeps whitespace, multiline data, Unicode and final byte flush', async () => {
    const input = ': keepalive\r\nevent: delta\r\ndata:  first  \r\ndata: தமிழ்😀\r\n\r\ndata:   ';
    for (let seed = 1; seed <= 30; seed++) {
        const actual = [];
        const decoder = createSseDecoder(event => actual.push(event));
        for await (const chunk of fragmented(input, seed)) decoder.push(chunk);
        decoder.finish();
        assert.deepEqual(actual, [{ event: 'delta', data: ' first  \nதமிழ்😀' }, { event: 'message', data: '  ' }]);
    }
});

test('Groq and Gemini preserve exact visible text in streaming and JSON answers', async t => {
    process.env.GROQ_API_KEY = 'integrity-fixture-groq';
    process.env.GEMINI_API_KEY = 'integrity-fixture-gemini';
    for (const [provider, model] of [['groq', groqModel], ['gemini', geminiModel]]) {
        for (const [prompt, parts] of samples) {
            for (let seed = 1; seed <= 4; seed++) {
                t.mock.method(globalThis, 'fetch', async (url, init) => {
                    const stream = String(url).includes('streamGenerateContent') || JSON.parse(init.body).stream === true;
                    return providerResponse(provider, parts, { stream, seed });
                });
                const deltas = [];
                const result = await chat.streamModelWithFallback(prompt, policy, delta => deltas.push(delta), model, undefined, standard(prompt));
                assert.equal(result.provider, provider);
                assert.equal(result.completionStatus, 'complete');
                assert.equal(deltas.join(''), parts.join(''));
                assert.equal(result.text, parts.join(''));
                const json = await chat.runModelWithFallback(prompt, policy, model, undefined, standard(prompt));
                assert.equal(json.provider, provider);
                assert.equal(json.parsedResponse.response, result.text);
                t.mock.restoreAll();
            }
        }
    }
});

test('automatic standard turns rotate actual providers and partial streams never invoke another provider', async t => {
    delete process.env.JARVIS_CHAT_PROVIDER_ORDER;
    process.env.GROQ_API_KEY = 'integrity-fixture-rotation-groq';
    process.env.GEMINI_API_KEY = 'integrity-fixture-rotation-gemini';
    const calls = [];
    let settings = {};
    t.mock.method(globalThis, 'fetch', async url => {
        const provider = String(url).includes('api.groq.com') ? 'groq' : 'gemini';
        calls.push(provider);
        return providerResponse(provider, ['A verified fixture', ' sentence.'], { stream: true, ...settings });
    });
    const counts = {};
    const models = {};
    for (const [prompt] of [...samples, ...samples]) {
        const result = await chat.streamModelWithFallback(prompt, policy, () => {}, 'auto', undefined, standard(prompt));
        counts[result.provider] = (counts[result.provider] || 0) + 1;
        models[result.modelUsed] = (models[result.modelUsed] || 0) + 1;
        assert.equal(result.completionStatus, 'complete');
    }
    assert.deepEqual(counts, { groq: 5, gemini: 5 });
    t.diagnostic(`Controlled standard turns: ${JSON.stringify(counts)}`);
    t.diagnostic(`Responding models: ${JSON.stringify(models)}`);
    for (const [config, expected] of [[{ eof: true }, 'interrupted'], [{ reason: 'length' }, 'output_limit'], [{ safety: true }, 'safety']]) {
        settings = config;
        const before = calls.length;
        const result = await chat.streamModelWithFallback(samples[0][0], policy, () => {}, groqModel, undefined, standard(samples[0][0]));
        assert.equal(result.completionStatus, expected);
        assert.equal(result.provider, 'groq');
        assert.equal(calls.length, before + 1);
    }
    assert.equal(publicCompletion({ finishReason: 'MAX_TOKENS' }), 'output_limit');
});

test('malformed provider SSE cannot turn a missing answer fragment into a complete response', async t => {
    resetTokenBudgetState();
    const previous = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = 'integrity-fixture-malformed-event';
    t.after(() => {
        resetTokenBudgetState();
        if (previous === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = previous;
    });
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        const body = 'data: {"choices":[{"delta":{"content":"First fragment "}}]}\n\ndata: {invalid}\n\n' +
            'data: {"choices":[{"delta":{"content":"last fragment."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const prompt = 'Explain orbital motion in a complete paragraph.';
    const deltas = [];
    const result = await chat.streamModelWithFallback(prompt, policy, delta => deltas.push(delta), groqModel, undefined, standard(prompt));
    assert.equal(result.completionStatus, 'interrupted');
    assert.equal(result.truncated, true);
    assert.equal(result.text, 'First fragment last fragment.');
    assert.equal(deltas.join(''), result.text);
    assert.equal(calls, 1);
});

test('streaming and JSON recover two token cutoffs on the original model without replaying the answer', async t => {
    const saved = { ...process.env };
    delete process.env.JARVIS_ANSWER_INFERENCE_MODE;
    for (const [provider, stream] of [['groq', true], ['gemini', true], ['groq', false], ['gemini', false]]) {
        resetTokenBudgetState();
        if (provider === 'groq') {
            process.env.GROQ_API_KEY = 'completion-recovery-groq';
            delete process.env.GEMINI_API_KEY;
            delete process.env.GOOGLE_API_KEY;
        } else {
            process.env.GEMINI_API_KEY = 'completion-recovery-gemini';
            delete process.env.GROQ_API_KEY;
            delete process.env.GROQ_KEY;
        }
        const prior = 'Using conservation of momentum, the speed is ';
        const middle = '$0.5c$. The final result follows from ';
        const suffix = 'the conservation equations.';
        let calls = 0;
        t.mock.method(globalThis, 'fetch', async (url, init) => {
            const body = JSON.parse(init.body);
            if (String(body.model || '').includes('safety')) return Response.json({ choices: [{ message: { content: 'SAFE' } }] });
            const model = body.model || /\/models\/([^:]+):/.exec(String(url))?.[1];
            const cap = body.max_completion_tokens ?? body.generationConfig?.maxOutputTokens;
            assert.equal(cap, getModelCapabilities(model, provider).maxCompletionTokens);
            calls++;
            if (calls === 1) return providerResponse(provider, ['Using conservation of ', 'momentum, the speed is '], { stream, reason: 'length' });
            const wire = JSON.stringify(body);
            assert.ok(wire.includes(prior));
            assert.ok(wire.includes('Resume the answer exactly'));
            if (calls === 2) return providerResponse(provider, [prior, middle], { stream: true, reason: 'length' });
            assert.ok(wire.includes(prior + middle));
            return providerResponse(provider, [prior, middle, suffix], { stream: true });
        });
        const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' },
            socket: { remoteAddress: '127.0.0.1' }, body: { message: 'Derive the speed of a relativistic composite in a collision.',
                intent: 'chat', stream, webMode: 'off', useLlmRouter: false, preferences: { selectedModel: 'auto' } } });
        const events = [];
        const decoder = createSseDecoder(({ event, data }) => events.push([event, JSON.parse(data)]));
        const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, write(value) { decoder.push(new TextEncoder().encode(value)); },
            status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; this.end(); }, end() { decoder.finish(); this.writableEnded = true; } });
        await handler(req, res);
        assert.equal(calls, 3);
        const final = stream ? events.find(([event]) => event === 'done')?.[1] : res.body;
        assert.equal(final.completionStatus, 'complete');
        assert.equal(final.continuation.provider, provider);
        assert.equal(final.response, prior + middle + suffix);
        if (stream) {
            assert.equal(events.filter(([event]) => event === 'delta').map(([, data]) => data.text).join(''), final.response);
            assert.equal(events.filter(([event, data]) => event === 'status' && data.label.includes('Continuing')).length, 2);
        }
        t.mock.restoreAll();
    }
    t.after(() => {
        for (const name of ['GROQ_API_KEY', 'GROQ_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'JARVIS_ANSWER_INFERENCE_MODE']) {
            if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
        }
        resetTokenBudgetState();
    });
});

test('an undersized router hint cannot quietly assign a tiny budget to an analytical answer', () => {
    const shortRouterPlan = { targetOutputTokens: 512, minOutputTokens: 128, reasoningEffort: 'low' };
    const standardPlan = chat.buildLengthPolicy('Derive the charge balance and calculate the pH.', '', { complexity: 'standard', responseRequirements: shortRouterPlan });
    assert.ok(standardPlan.budgetProfile.responseRequirements.targetOutputTokens >= 2400);
    assert.ok(standardPlan.budgetProfile.responseRequirements.minOutputTokens >= 900);
    const greeting = chat.buildLengthPolicy('Hello', '', { complexity: 'instant', responseRequirements: shortRouterPlan });
    assert.equal(greeting.budgetProfile.responseRequirements.targetOutputTokens, 512);
});

test('chat reports quota exhaustion separately from a provider outage in JSON and SSE', async t => {
    const names = ['GROQ_API_KEY', 'GROQ_API_KEYS', 'GROQ_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];
    const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
    t.after(() => {
        for (const name of names) {
            if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
        }
        resetTokenBudgetState();
    });
    for (const name of names) delete process.env[name];
    process.env.GROQ_API_KEY = 'failure-contract-fixture';
    for (const [status, stream, code] of [[429, false, 'quota_exhausted'], [429, true, 'quota_exhausted'],
        [503, false, 'service_unavailable'], [503, true, 'service_unavailable']]) {
        resetTokenBudgetState();
        t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: status === 429
            ? 'TokensPerDay quota exceeded; private provider detail' : 'private provider detail' } }, { status }));
        const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' },
            socket: { remoteAddress: '127.0.0.1' }, body: { message: 'Explain the role of merchant convoys in the First World War.',
                intent: 'chat', stream, webMode: 'off', useLlmRouter: false } });
        const events = [];
        const decoder = createSseDecoder(({ event, data }) => events.push([event, JSON.parse(data)]));
        const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, write(value) { decoder.push(new TextEncoder().encode(value)); },
            status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; this.end(); }, end() { decoder.finish(); this.writableEnded = true; } });
        await handler(req, res);
        const error = stream ? events.find(([event]) => event === 'error')?.[1] : res.body?.error;
        assert.equal(error?.code, code);
        assert.equal(stream ? error.status : res.statusCode, status);
        assert.doesNotMatch(error.message, /private provider detail/);
        t.mock.restoreAll();
    }
});

test('the chat HTTP endpoint preserves provider deltas and reports final attribution and completion', async t => {
    process.env.GROQ_API_KEY = 'integrity-fixture-http-groq';
    process.env.GEMINI_API_KEY = 'integrity-fixture-http-gemini';
    const parts = ['## Early', ' War\n\nWorld', ' War I and a com', 'merce raider.\n\n', 'And then a  '];
    const before = 'do not expose the mock prompt or credential';
    for (const [provider, selectedModel] of [['groq', groqModel], ['gemini', geminiModel]]) {
        for (const stream of [true, false]) {
            t.mock.method(globalThis, 'fetch', async (url, init) => {
                if (!/api\.groq\.com|generativelanguage\.googleapis\.com/.test(String(url))) return Response.json({});
                const request = JSON.parse(init.body);
                if (String(request.model || '').includes('safety')) return Response.json({ choices: [{ message: { content: 'SAFE' } }] });
                return providerResponse(provider, parts, { stream, reason: 'length', seed: 19 });
            });
            const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' },
                socket: { remoteAddress: '127.0.0.1' }, body: { message: 'Explain the story of Emden ship. ' + before,
                    intent: 'chat', stream, webMode: 'off', useLlmRouter: false, preferences: { selectedModel } } });
            const wire = [];
            const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, write(piece) { wire.push(piece); },
                status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; this.end(); }, end() { this.writableEnded = true; } });
            await handler(req, res);
            assert.equal(res.statusCode, 200);
            let actual = res.body;
            if (stream) {
                const events = [];
                const decoder = createSseDecoder(({ event, data }) => events.push([event, JSON.parse(data)]));
                decoder.push(new TextEncoder().encode(wire.join('')));
                decoder.finish();
                assert.equal(events.filter(([event]) => event === 'delta').map(([, { text }]) => text).join(''), parts.join(''));
                assert.equal(events.some(([event]) => ['correction', 'reset'].includes(event)), false);
                assert.match(events.filter(([event]) => event === 'thinking').map(([, { text }]) => text).join(''), /unused private text/);
                actual = events.find(([event]) => event === 'done')[1];
            }
            assert.equal(actual.response, parts.join(''));
            assert.equal(actual.completionStatus, 'output_limit');
            assert.equal(actual.modelUsed, selectedModel);
            assert.equal(actual.modelRouting.respondingProvider, provider);
            assert.equal(actual.modelRouting.respondingModel, selectedModel);
            assert.equal(actual.modelRouting.truncated, true);
            assert.doesNotMatch(JSON.stringify(actual.modelRouting), /private text|mock prompt|fixture-http/);
            t.mock.restoreAll();
        }
    }
});

test('credential availability and quota admission constrain both ordinary and personalized routing', async t => {
    const original = { ...process.env };
    const envNames = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'JARVIS_TOKEN_BUDGET_CONFIG', 'JARVIS_CHAT_PROVIDER_ORDER'];
    t.after(() => {
        resetTokenBudgetState();
        for (const name of envNames) {
            if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name];
        }
    });
    const calls = [];
    let rateLimited = false;
    t.mock.method(globalThis, 'fetch', async url => {
        const provider = String(url).includes('api.groq.com') ? 'groq' : 'gemini';
        calls.push(provider);
        if (provider === 'groq' && rateLimited) return Response.json({ error: { message: 'RPM exceeded' } }, { status: 429 });
        return providerResponse(provider, ['A complete answer.'], { stream: true });
    });
    const prompt = 'Explain an orbital resonance.';
    const run = (selected = 'auto', options = standard(prompt)) => chat.streamModelWithFallback(prompt, policy, () => {}, selected, undefined, options);
    delete process.env.GROQ_API_KEY;
    process.env.GEMINI_API_KEY = 'availability-fixture-gemini';
    assert.equal((await run()).provider, 'gemini');
    delete process.env.GEMINI_API_KEY;
    process.env.GROQ_API_KEY = 'availability-fixture-groq';
    assert.equal((await run()).provider, 'groq');
    process.env.GEMINI_API_KEY = 'availability-fixture-gemini';
    rateLimited = true;
    calls.length = 0;
    const limited = await run(groqModel);
    assert.deepEqual(calls, ['groq', 'gemini']);
    assert.equal(limited.provider, 'gemini');
    assert.equal(limited.upstreamAttempts[0].reasonCode, 'rate_limited');

    resetTokenBudgetState();
    rateLimited = false;
    calls.length = 0;
    process.env.JARVIS_TOKEN_BUDGET_CONFIG = JSON.stringify({ providers: { groq: { limits: { rpd: 0 } } } });
    process.env.JARVIS_CHAT_PROVIDER_ORDER = 'groq';
    const context = 'text.overview.standard';
    const options = standard(prompt);
    Object.assign(options.routeDecision, { qualityContext: context, qualityHint: { mode: 'active', contexts: { [context]: [
        { model: groqModel, pulls: 15, alpha: 19, beta: 1 }, { model: 'openai/gpt-oss-20b', pulls: 9, alpha: 2, beta: 8 }
    ] } } });
    const exhausted = await run('auto', options);
    assert.deepEqual(calls, ['gemini']);
    assert.equal(exhausted.provider, 'gemini');
    assert.ok(exhausted.upstreamAttempts.some(attempt => attempt.reasonCode === 'quota_exhausted'));
});
