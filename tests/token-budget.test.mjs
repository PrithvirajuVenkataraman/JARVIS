import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTokenBudgetManager, estimateGenerationInput, responseRequirements, resetTokenBudgetState, getTokenBudgetConfig, parseResetAt } from '../api/_lib/token-budget.js';
import { createMemoryQuotaStore, createRedisQuotaStore } from '../api/_lib/quota-store.js';
import { fetchWithTokenBudget, normalizeUsage } from '../api/_lib/provider-transport.js';
import { classifyProviderFailure } from '../api/_lib/provider-failure.js';
import { withRequestLifecycle, fetchWithLifecycle, setRequestTokenProfile, completionMetadata } from '../api/_lib/request-lifecycle.js';
import { partitionPromptSections, computePrefixCacheFingerprint, getOrCreateGeminiCachedContent, invalidateGeminiCachedContent, resetGeminiExplicitCacheState } from '../api/_lib/prompt-cache.js';
import { bindAnswerConversation } from '../api/_lib/answer-preferences.js';
import { routeWithLlm } from '../api/_lib/llm-router.js';
import { getModelCapabilities } from '../app/model-capabilities.js';
import { getModelTokenBudget } from '../app/document-rag.js';
import { validateRoutingDecision, minimalDeterministicFallbackRoute } from '../api/_lib/llm-router.js';
import handler, { __test as chat } from '../api/chat-groq.js';

let saved;
const envNames = ['JARVIS_TOKEN_BUDGET_CONFIG', 'JARVIS_ANSWER_INFERENCE_MODE', 'JARVIS_BUDGET_LOGS', 'GROQ_API_KEYS', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'JARVIS_QUOTA_COORDINATION'];
beforeEach(() => { saved = Object.fromEntries(envNames.map(name => [name, process.env[name]])); for (const name of envNames) delete process.env[name]; process.env.JARVIS_BUDGET_LOGS = 'false'; resetTokenBudgetState(); });
afterEach(() => { for (const name of envNames) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; } resetTokenBudgetState(); });
const configure = value => { process.env.JARVIS_TOKEN_BUDGET_CONFIG = JSON.stringify(value); };
const defaults = { provider: 'groq', model: 'openai/gpt-oss-120b', credential: 'fixture-secret', inputTokens: 200, requestedMaxTokens: 65536 };
const manager = options => createTokenBudgetManager({ store: createMemoryQuotaStore(), ...options });
const reserve = (m, options = {}) => m.reserve({ ...defaults, ...options });
const payload = (extra = {}) => ({ model: defaults.model, messages: [{ role: 'user', content: 'Private user content' }], max_tokens: 65536, ...extra });
const request = (body = payload()) => ({ method: 'POST', headers: { Authorization: 'Bearer fixture-secret' }, body: JSON.stringify(body) });
const url = 'https://api.groq.com/openai/v1/chat/completions';
const success = (reason = 'stop') => Response.json({ choices: [{ message: { content: 'An answer.' }, finish_reason: reason }], usage: { prompt_tokens: 100, completion_tokens: 150, completion_tokens_details: { reasoning_tokens: 50 }, total_tokens: 250 } });

test('model capacity is independent of configured account quotas', async () => {
    configure({ providers: { groq: { limits: { tpm: 1200, tpd: 10000, rpm: 3, rpd: 50 } } } });
    const receipt = await reserve(manager());
    assert.equal(getModelCapabilities(defaults.model).contextWindow, 131072);
    assert.equal(getModelCapabilities(defaults.model).maxCompletionTokens, 65536);
    assert.equal(receipt.plan.completionTokens, 1000);
    assert.deepEqual(receipt.plan.limits, { tpm: 1200, tpd: 10000, rpm: 3, rpd: 50 });
});

test('semantic router requirements allocate small conversation and substantial proof/code budgets', async () => {
    const m = manager();
    const simple = await reserve(m, { profile: { complexity: 'instant' } });
    const math = await reserve(m, { profile: { complexity: 'deep' } });
    const code = await reserve(m, { profile: { complexity: 'deep', responseRequirements: { targetOutputTokens: 16384, minOutputTokens: 4096 } } });
    assert.ok(simple.plan.completionTokens < 1024);
    assert.ok(math.plan.visibleTokens >= 8192);
    assert.ok(code.plan.visibleTokens >= 16384);
    assert.ok(math.plan.reasoningTokens < 4096);
    assert.equal(responseRequirements({ complexity: 'instant', responseLength: 'detailed' }).targetOutputTokens, 384);
});

test('router validates semantic response requirements without inspecting query keywords', () => {
    const raw = { ...minimalDeterministicFallbackRoute('an arbitrary query'), complexity: 'deep', responseRequirements: { targetOutputTokens: 12000, minOutputTokens: 3000, reasoningEffort: 'high' } };
    const route = validateRoutingDecision(raw, 'same request').decision;
    assert.deepEqual(route.responseRequirements, raw.responseRequirements);
    const invalid = validateRoutingDecision({ ...raw, responseRequirements: { targetOutputTokens: 'infinity', minOutputTokens: -50, reasoningEffort: 'unbounded' } }, 'same request').decision;
    assert.deepEqual(invalid.responseRequirements, {});
});

test('input estimation includes instructions, tools, Unicode and complete history', () => {
    const small = estimateGenerationInput('groq', payload()).tokens;
    const long = estimateGenerationInput('groq', payload({ messages: [{ role: 'system', content: 'Instructions '.repeat(100) }, ...Array.from({ length: 10 }, () => ({ role: 'assistant', content: 'A previous turn '.repeat(100) })), { role: 'user', content: 'தமிழ்'.repeat(500) }], tools: [{ description: 'Tool instructions '.repeat(100) }] })).tokens;
    assert.ok(long > small + 5000);
});

test('vision charges media tokens without treating base64 bytes as text tokens', () => {
    const image = data => estimateGenerationInput('gemini', { contents: [{ parts: [{ text: 'Inspect the diagram' }, { inlineData: { mimeType: 'image/png', data } }] }] });
    assert.deepEqual(image('a'.repeat(100000)), image('x'));
    assert.equal(image('x').mediaTokens, 1024);
    assert.ok(estimateGenerationInput('gemini', { contents: [{ parts: [{ fileData: { mimeType: 'application/pdf', fileUri: 'https://provider/file' } }] }] }).mediaTokens >= 8192);
});

test('long histories reduce completion capacity; context overflow rejects before dispatch', async () => {
    configure({ models: { [defaults.model]: { capabilities: { contextWindow: 4096, maxCompletionTokens: 4096 } } } });
    const m = manager(); const plan = (await reserve(m, { inputTokens: 3500 })).plan;
    assert.ok(plan.inputTokens + plan.completionTokens <= 4096);
    await assert.rejects(reserve(m, { inputTokens: 4096 }), { code: 'context_exceeded' });
});

test('deadlines constrain output and reject tasks with insufficient useful capacity', async () => {
    const now = 1800000000000, m = manager({ now: () => now });
    const plan = (await reserve(m, { deadlineAt: now + 3000 })).plan;
    assert.ok(plan.completionTokens <= 1350);
    await assert.rejects(reserve(m, { profile: { complexity: 'deep' }, deadlineAt: now + 100 }), { code: 'deadline_exceeded' });
});

test('deep math, scientific derivations and complete programs retain useful capacity through the real chat path', async () => {
    const original = globalThis.fetch; const calls = [];
    globalThis.fetch = async (endpoint, init) => { assert.equal(String(endpoint), url); calls.push(JSON.parse(init.body)); return success(); };
    try {
        for (const query of ['Derive the integral using a substitution and justify convergence.', 'Explain the derivation of the thermodynamic partition function.', 'Implement a complete Rust parser with error recovery.']) {
            const result = await chat.runModelWithFallback(query, {}, defaults.model, [], { customGroqKey: 'fixture-secret', routeDecision: { llmRoute: { source: 'llm_router', complexity: 'deep' } } });
            assert.equal(result.ok, true); assert.equal(result.provider, 'groq');
            assert.ok(calls.at(-1).max_completion_tokens >= 8192, 'A short fast-path timeout must not deny deep reasoning');
        }
        assert.equal(calls.length, 3);
    } finally { globalThis.fetch = original; }
});

test('media usage calibration does not inflate a later text-only budget', async () => {
    const m = manager(); const media = await reserve(m, { inputTokens: 1000, inputClass: 'media' });
    await m.settle(media, { usage: { inputTokens: 16000, outputTokens: 100, reasoningTokens: 20 } });
    assert.equal((await reserve(m)).plan.inputTokens, defaults.inputTokens);
    assert.ok((await reserve(m, { inputTokens: 1000, inputClass: 'media' })).plan.inputTokens > 1000);
});

test('concurrent reservations atomically enforce RPM and shared model quota groups', async () => {
    process.env.GROQ_API_KEYS = 'key-a,key-b';
    configure({ providers: { groq: { quotaGroup: 'shared-models', limits: { rpm: 2 } } } });
    const m = manager();
    const calls = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => reserve(m, { credential: i % 2 ? 'key-a' : 'key-b', model: i % 2 ? 'gpt-oss-120b' : 'openai/gpt-oss-20b' })));
    assert.equal(calls.filter(row => row.status === 'fulfilled').length, 2);
    assert.ok(calls.filter(row => row.status === 'rejected').every(row => row.reason.code === 'rate_limited'));
});

test('TPM and TPD reserve input and completion separately from request counts', async () => {
    configure({ providers: { groq: { limits: { tpm: 1000, tpd: 1100, rpm: 100, rpd: 100 } } } });
    const m = manager(), first = await reserve(m, { profile: { complexity: 'instant' } });
    assert.equal(first.plan.completionTokens, 512);
    await assert.rejects(reserve(m, { profile: { complexity: 'instant' } }), { code: 'insufficient_completion_capacity' });
    await m.settle(first, { usage: { inputTokens: 100, outputTokens: 100, reasoningTokens: 20 } });
    assert.ok((await reserve(m, { profile: { complexity: 'instant' } })).plan.completionTokens >= 512);
});

test('Gemini TPM uses input tokens; reasoning counts toward its completion and total usage', async () => {
    configure({ providers: { gemini: { limits: { tpm: 1000 } } } });
    const plan = (await reserve(manager(), { provider: 'gemini', model: 'gemini-2.5-flash', inputTokens: 800, profile: { complexity: 'deep' } })).plan;
    assert.ok(plan.completionTokens > 8000);
    assert.equal(plan.visibleTokens + plan.reasoningTokens, plan.completionTokens);
    assert.deepEqual(normalizeUsage('gemini', { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 200, thoughtsTokenCount: 300, totalTokenCount: 600 } }), { inputTokens: 100, outputTokens: 500, reasoningTokens: 300, totalTokens: 600 });
    assert.equal(normalizeUsage('groq', { usage: { prompt_tokens: 100, completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 150 } } }).outputTokens, 200);
});

test('cached Groq input does not consume quota; Gemini tool prompts are included in input usage', async () => {
    const cached = normalizeUsage('groq', { usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 900 }, completion_tokens: 100 } });
    assert.equal(cached.inputTokens, 1000); assert.equal(cached.quotaInputTokens, 100);
    configure({ providers: { groq: { limits: { tpm: 2000 } } } });
    const m = manager(), receipt = await reserve(m, { inputTokens: 1000, profile: { complexity: 'instant' } }); await m.settle(receipt, { usage: cached });
    assert.ok((await reserve(m)).plan.completionTokens >= 1500, 'Cached input is not charged twice');
    assert.deepEqual(normalizeUsage('gemini', { usageMetadata: { promptTokenCount: 100, toolUsePromptTokenCount: 100, candidatesTokenCount: 400, thoughtsTokenCount: 400, totalTokenCount: 1000 } }), { inputTokens: 200, outputTokens: 800, reasoningTokens: 400, totalTokens: 1000 });
    assert.equal(normalizeUsage('groq', { usage: { total_tokens: 500 } }), null, 'Incomplete accounting cannot refund a reservation as zero usage');
});

test('Groq headers learn RPD and TPM, never mistake daily requests for RPM', async () => {
    configure({ providers: { groq: { limits: { rpm: 2 } } } });
    const m = manager(), receipt = await reserve(m);
    await m.observe(receipt, new Headers({ 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-remaining-requests': '900', 'x-ratelimit-limit-tokens': '6000', 'x-ratelimit-remaining-tokens': '5000', 'x-ratelimit-reset-tokens': '2m3s' }));
    await m.settle(receipt, { usage: { inputTokens: 100, outputTokens: 200, reasoningTokens: 50 } });
    const second = await reserve(m);
    assert.equal(second.plan.limits.rpm, 2); assert.equal(second.plan.limits.rpd, 1000); assert.equal(second.plan.limits.tpm, 6000);
    await assert.rejects(reserve(m), { code: 'rate_limited' });
    assert.equal(parseResetAt('2m3s', 100), 123100);
});

test('actual usage is reconciled once, including out-of-order concurrent header observations', async () => {
    configure({ providers: { groq: { limits: { tpm: 4000 } } } });
    const m = manager(), a = await reserve(m, { profile: { complexity: 'instant' } }), b = await reserve(m, { profile: { complexity: 'instant' } });
    await m.observe(b, new Headers({ 'x-ratelimit-remaining-tokens': '500' }));
    await m.observe(a, new Headers({ 'x-ratelimit-remaining-tokens': '1000' }));
    await m.settle(a, { usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 0 } });
    await m.settle(a, { usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 0 } });
    assert.equal(m.status().completed, 1);
    await assert.rejects(reserve(m), { code: 'insufficient_completion_capacity' });
});

test('daily quota resets at the configured provider day boundary', async () => {
    let time = Date.parse('2026-11-28T07:59:59Z'); // 23:59:59 Pacific time.
    configure({ providers: { gemini: { limits: { rpd: 1 } } } });
    const m = manager({ now: () => time });
    const first = await reserve(m, { provider: 'gemini', model: 'gemini-2.5-flash' });
    await m.settle(first, { usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 0 } });
    await assert.rejects(reserve(m, { provider: 'gemini', model: 'gemini-2.5-flash' }), { code: 'quota_exhausted' });
    time += 2000;
    assert.ok(await reserve(m, { provider: 'gemini', model: 'gemini-2.5-flash' }));
});

test('lost settlement leases expire without permanently reserving RPM/TPM', async () => {
    let time = 1800000000000; configure({ providers: { groq: { limits: { rpm: 1 } } } });
    const m = manager({ now: () => time }); await reserve(m, { deadlineAt: time + 5000 });
    time += 61000; assert.ok(await reserve(m));
});

test('explicit zero quota blocks calls and malformed configuration fails closed', async () => {
    configure({ providers: { groq: { limits: { rpd: 0 } } } });
    await assert.rejects(reserve(manager()), { code: 'quota_exhausted' });
    process.env.JARVIS_TOKEN_BUDGET_CONFIG = '{bad';
    assert.throws(getTokenBudgetConfig, { code: 'invalid_budget_configuration' });
    assert.equal(manager().status().configurationValid, false);
});

test('two independent Redis coordinators atomically reserve the same project quota', async () => {
    const records = new Map();
    const fetch = async (_url, init) => {
        const command = JSON.parse(init.body); let result;
        if (command[0] === 'GET') result = records.get(command[1]) || null;
        else { const [, , , key, old, value] = command; result = (records.get(key) || '') === old ? 1 : 0; if (result) records.set(key, value); }
        return Response.json({ result });
    };
    configure({ providers: { groq: { limits: { rpm: 1 } } } });
    const make = () => manager({ store: createRedisQuotaStore({ url: 'https://fixture.test', token: 'store-secret', fetch }) });
    const results = await Promise.allSettled([reserve(make()), reserve(make())]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'rate_limited');
    assert.doesNotMatch(JSON.stringify([...records]), /fixture-secret|Private user content|store-secret/);
});

for (const [status, body, category] of [[401, {}, 'authentication_failed'], [404, {}, 'model_unavailable'], [429, { error: { message: 'TokensPerDay quota exceeded' } }, 'quota_exhausted'], [429, {}, 'rate_limited'], [503, {}, 'model_failure'], [400, {}, 'invalid_request'], [413, {}, 'request_too_large']]) {
    test(`provider failure classification distinguishes ${category}`, () => assert.equal(classifyProviderFailure({ status, body }).category, category));
}

test('authentication cooldown is per credential; rate cooldown is per shared quota bucket', async () => {
    let time = 1800000000000; const m = manager({ now: () => time });
    const a = await reserve(m); await m.settle(a, { failure: { category: 'authentication_failed' } });
    await assert.rejects(reserve(m), { code: 'authentication_failed' });
    const b = await reserve(m, { credential: 'different-key' });
    await m.settle(b, { failure: { category: 'rate_limited', retryAt: time + 1000 } });
    await assert.rejects(reserve(m, { credential: 'different-key' }), { code: 'rate_limited' });
    time += 1001; assert.ok(await reserve(m, { credential: 'different-key' }));
});

test('transport replaces maximum requests with a dynamic cap and reconciles actual usage', async () => {
    let wire; const m = manager();
    const response = await fetchWithTokenBudget(url, request(), { profile: { complexity: 'instant' } }, async (_url, init) => { wire = JSON.parse(init.body); assert.equal(init.jarvisBudget, undefined); return success(); }, m);
    assert.equal(response.status, 200); assert.equal(wire.max_tokens, undefined); assert.equal(wire.max_completion_tokens, 512); assert.equal(wire.reasoning_effort, 'low');
    assert.equal(m.status().outputTokens, 150); assert.equal(m.status().reasoningTokens, 50);
});

test('answer requests send each model ceiling while auxiliary requests and managed mode retain their budgets', async () => {
    const fixtures = [
        ['groq', 'openai/gpt-oss-120b', 65536], ['groq', 'openai/gpt-oss-20b', 65536],
        ['groq', 'qwen-3.8-27b', 16384], ['groq', 'openai/safety-gpt-oss-20b', 65536],
        ['gemini', 'gemini-4-hydrogen', 65536], ['gemini', 'gemini-3.8-flash', 65536],
        ['gemini', 'gemini-2.5-flash', 65536], ['gemini', 'gemini-flash-latest', 65536],
        ['gemini', 'gemini-2.0-flash', 8192]
    ];
    const send = async (provider, model, purpose, scope = {}) => {
        const groq = provider === 'groq';
        const endpoint = groq ? url : `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
        const body = groq ? payload({ model, max_tokens: 700 }) : { contents: [{ parts: [{ text: 'Geometry problem' }] }], generationConfig: { maxOutputTokens: 700 } };
        let sent;
        const response = await fetchWithTokenBudget(endpoint, { ...request(body), jarvisBudget: { purpose } }, { profile: { complexity: 'instant', ...scope } }, async (_url, init) => {
            sent = JSON.parse(init.body);
            return groq ? success() : Response.json({ candidates: [{ content: { parts: [{ text: 'Answer' }] }, finishReason: 'STOP' }] });
        }, manager());
        assert.equal(response.status, 200);
        return sent;
    };
    for (const [provider, model, ceiling] of fixtures) {
        const sent = await send(provider, model, 'answer');
        assert.equal(sent.max_completion_tokens ?? sent.generationConfig.maxOutputTokens, ceiling, model);
    }
    const extraction = await send('gemini', 'gemini-2.5-flash', 'extraction', { inferenceMode: 'maximum' });
    assert.equal(extraction.generationConfig.maxOutputTokens, 384);
    process.env.JARVIS_ANSWER_INFERENCE_MODE = 'managed';
    const managed = await send('gemini', 'gemini-2.5-flash', 'answer');
    assert.deepEqual(managed.generationConfig, extraction.generationConfig);
});

test('maximum uses shared context and quota headroom, and accepts explicit custom model ceilings', async () => {
    const profile = { inferenceMode: 'maximum' };
    const m = manager();
    assert.equal((await reserve(m, { profile, inputTokens: 130000 })).plan.completionTokens, 1072);
    assert.equal((await reserve(m, { profile, provider: 'gemini', model: 'gemini-4-hydrogen', inputTokens: 1048000 })).plan.completionTokens, 576);
    assert.equal((await reserve(m, { profile, provider: 'gemini', model: 'gemini-3.8-flash', inputTokens: 1048000 })).plan.completionTokens, 65536);
    configure({ providers: { groq: { limits: { tpm: 6000 } } }, models: { 'custom-answer': { capabilities: { contextWindow: 32768, maxCompletionTokens: 12345 } } } });
    const custom = { profile, model: 'custom-answer', inputTokens: 200 };
    const first = await reserve(m, custom);
    assert.equal(first.plan.completionTokens, 5800);
    const second = await reserve(m, custom);
    assert.equal(second.plan.completionTokens, 5600);
    await m.settle(first, { usage: { inputTokens: 200, outputTokens: 1000, reasoningTokens: 0, totalTokens: 1200 } });
    assert.equal((await reserve(m, custom)).plan.completionTokens, 4400);
    configure({ models: { 'custom-answer': { capabilities: { contextWindow: 32768, maxCompletionTokens: 12345 } } } });
    assert.equal((await reserve(manager(), custom)).plan.completionTokens, 12345);
});

test('an oversized Groq reservation is corrected once from provider quota evidence', async () => {
    for (const profile of [{}, { purpose: 'answer' }]) {
        const caps = [];
        const response = await fetchWithTokenBudget(url, request(), { profile }, async (_url, init) => {
            caps.push(JSON.parse(init.body).max_completion_tokens);
            return caps.length === 1 ? Response.json({ error: { message: 'Request too large. TPM Limit 1200 Requested 65536' } }, { status: 413 }) : success();
        }, manager());
        assert.equal(response.status, 200); assert.equal(caps.length, 2); assert.ok(caps[1] < caps[0]);
        if (profile.purpose) assert.equal(caps[0], 65536);
    }
});

test('unused minute/day tokens can fund a smaller completion without an unnecessary Gemini fallback', async () => {
    for (const dimension of ['TPM', 'TPD']) {
        let calls = 0; const caps = [];
        const response = await fetchWithTokenBudget(url, request(), {}, async (_url, init) => {
            calls++; caps.push(JSON.parse(init.body).max_completion_tokens);
            return calls === 1 ? Response.json({ error: { message: `${dimension} Limit 3000 Used 2000 Requested 2400` } }, { status: 429 }) : success();
        }, manager());
        assert.equal(response.status, 200); assert.equal(calls, 2);
        assert.ok(caps[1] < 1000); assert.ok(caps[1] < caps[0]);
    }
});

test('rate/quota/auth/model failures never create transport retry loops or expose provider content', async () => {
    for (const status of [401, 404, 429, 503]) {
        let calls = 0; const response = await fetchWithTokenBudget(url, request(), {}, async () => { calls++; return Response.json({ error: { message: 'fixture-secret Private user content' } }, { status }); }, manager());
        assert.equal(calls, 1); assert.equal(response.status, status); assert.doesNotMatch(await response.text(), /fixture-secret|Private user content/);
    }
});

test('Google daily request quota evidence is not confused with token-minute evidence', () => {
    const failure = classifyProviderFailure({ status: 429, body: { error: { message: 'Input tokens and requests exceeded', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '0', quotaMetric: 'generate_content_free_tier_requests' }] }] } } });
    assert.equal(failure.category, 'quota_exhausted'); assert.equal(failure.dimension, 'rpd'); assert.equal(failure.limit, 0);
});

test('timeouts and cancellation abort both upstream fetch and body consumption without retries', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
        const controller = new AbortController(), m = manager(); let calls = 0, observedSignal;
        const pending = fetchWithTokenBudget(url, { ...request(), signal: controller.signal }, {}, async (_url, init) => {
            calls++; observedSignal = init.signal;
            return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: () => new Promise(() => {}) };
        }, m);
        await new Promise(resolve => setTimeout(resolve, 5)); controller.abort(new DOMException('Stop', name));
        const response = await pending;
        assert.equal(observedSignal.aborted, true); assert.equal(calls, 1);
        assert.equal(response.headers.get('x-jarvis-error-category'), name === 'TimeoutError' ? 'timeout' : 'cancelled');
    }
});

test('local quota rejection performs no upstream request or generation-attempt debit', async () => {
    configure({ providers: { groq: { limits: { rpm: 0 } } } });
    let dispatches = 0;
    const result = await fetchWithTokenBudget(url, request(), { beforeDispatch: () => dispatches++ }, async () => assert.fail('No network call'), manager());
    assert.equal(result.status, 429); assert.equal(result.headers.get('x-jarvis-local-rejection'), 'true'); assert.equal(dispatches, 0);
});

test('structured response truncation is rejected, and answer truncation is explicitly reported', async () => {
    const outcomes = [];
    const response = await fetchWithTokenBudget(url, request(), { onOutcome: outcome => outcomes.push(outcome) }, async () => success('length'), manager());
    assert.equal(response.status, 200); assert.equal(outcomes[0].truncated, true);
    const structured = await fetchWithTokenBudget(url, request(payload({ response_format: { type: 'json_object' } })), {}, async () => success('length'), manager());
    assert.equal(structured.status, 502); assert.equal((await structured.json()).error.code, 'incomplete_response');
});

test('stream usage is read from the final usage-only event and interrupted streams are marked incomplete', async () => {
    for (const interrupted of [false, true]) {
        const m = manager(), outcomes = [];
        const events = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' + (interrupted ? '' : 'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":200}}\n\ndata: [DONE]\n\n');
        const response = await fetchWithTokenBudget(url, request(payload({ stream: true })), { onOutcome: value => outcomes.push(value) }, async (_url, init) => { assert.equal(JSON.parse(init.body).stream_options.include_usage, true); return new Response(events, { headers: { 'content-type': 'text/event-stream' } }); }, m);
        assert.equal(await response.text(), events); assert.equal(outcomes[0].truncated, interrupted);
        if (!interrupted) assert.equal(m.status().outputTokens, 200);
    }
});

test('terminal provider output closes promptly while retaining a separate usage trailer', async () => {
    const outcomes = [];
    let cancelled = 0, deadline;
    const source = new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Finished."},"finish_reason":"stop"}]}\n\n'));
        setTimeout(() => controller.enqueue(new TextEncoder().encode('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":200}}\n\n')), 5);
    }, cancel() { cancelled++; return new Promise(() => {}); } });
    try {
        const response = await fetchWithTokenBudget(url, request(payload({ stream: true })), { onOutcome: value => outcomes.push(value) },
            async () => new Response(source, { headers: { 'content-type': 'text/event-stream' } }), manager());
        const text = await Promise.race([response.text(), new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Terminal provider stream stayed open')), 1000); })]);
        assert.match(text, /Finished/);
        assert.equal(outcomes[0].completionStatus, 'complete');
        assert.equal(outcomes[0].usage.outputTokens, 200);
        assert.equal(cancelled, 1);
    } finally { clearTimeout(deadline); }
});

test('request lifecycle decorates partial answers and cancellation reaches upstream', async () => {
    const original = globalThis.fetch;
    try {
        globalThis.fetch = async () => success('length');
        const req = new EventEmitter(), res = new EventEmitter(); res.writableEnded = false;
        await withRequestLifecycle(async () => { setRequestTokenProfile({ complexity: 'deep' }); await fetchWithLifecycle(url, request()); const result = completionMetadata({ response: 'Partial proof.' }); assert.equal(result.truncated, true); assert.equal(result.completionStatus, 'output_limit'); assert.equal(result.response, 'Partial proof.'); })(req, res);
        let signal; globalThis.fetch = async (_url, init) => { signal = init.signal; return success(); };
        await withRequestLifecycle(async () => { await fetchWithLifecycle(url, request()); req.emit('aborted'); assert.equal(signal.aborted, true); })(req, res);
    } finally { globalThis.fetch = original; }
});

test('diagnostic records contain budgets/categories but no prompts, credentials, or provider bodies', async () => {
    const logs = [], m = manager({ log: value => logs.push(value) });
    const a = await reserve(m); await m.settle(a, { usage: { inputTokens: 100, outputTokens: 200, reasoningTokens: 20 } });
    assert.equal(logs[0].event, 'reserved'); assert.equal(logs[1].event, 'completed');
    assert.doesNotMatch(JSON.stringify([...logs, m.status()]), /fixture-secret|Private user content|Authorization|Bearer/);
});

test('document context planning never confuses model capacity with a free-plan quota', () => {
    const budget = getModelTokenBudget(defaults.model, 'groq'); assert.ok(budget.safeInputTokens > 100000);
    assert.equal(getModelTokenBudget(defaults.model, 'groq', { historyTokens: 131072 }).availableDocTokens, 0);
});

test('KV prompt caching: normalizeUsage parses Gemini cachedContentTokenCount & Groq cached_tokens cleanly', async () => {
    const groqUsage = normalizeUsage('groq', {
        usage: { prompt_tokens: 1500, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 1024 } }
    });
    assert.equal(groqUsage.cachedInputTokens, 1024);
    assert.equal(groqUsage.quotaInputTokens, 476);

    const geminiUsage = normalizeUsage('gemini', {
        usageMetadata: { promptTokenCount: 2400, cachedContentTokenCount: 1800, candidatesTokenCount: 150, thoughtsTokenCount: 30, totalTokenCount: 2580 }
    });
    assert.equal(geminiUsage.cachedInputTokens, 1800);
    assert.equal(geminiUsage.quotaInputTokens, 600);

    const logs = [];
    const m = manager({ log: entry => logs.push(entry) });
    const receipt = await m.reserve({ provider: 'gemini', model: 'gemini-3.5-flash-lite', credential: 'fixture-gemini', inputTokens: 2400, requestedMaxTokens: 1024 });
    await m.settle(receipt, { usage: geminiUsage, finishReason: 'STOP' });
    assert.equal(m.status().cachedInputTokens, 1800);
    assert.equal(logs.at(-1).cachedInputTokens, 1800);
});

test('KV prompt caching: immutable system core precedes volatile user/RAG data and router system stays date-invariant', async () => {
    const turn1 = bindAnswerConversation({
        systemPrompt: 'Static core instruction block',
        message: 'First question',
        ragText: 'Fresh snippet A (Today is 2026-12-01)',
        summary: 'Short history v1',
        lengthGuidance: 'Keep brief'
    });
    const turn2 = bindAnswerConversation({
        systemPrompt: 'Static core instruction block',
        message: 'Second question',
        ragText: 'Different snippet B (Today is 2026-12-03)',
        summary: 'Expanded history v2',
        lengthGuidance: 'Keep detailed'
    });
    const sys1 = turn1[0].content;
    const sys2 = turn2[0].content;
    const prefixLen = 'Static core instruction block\n\nEVIDENCE BOUNDARY:'.length;
    assert.equal(sys1.slice(0, prefixLen), sys2.slice(0, prefixLen));
    assert.ok(sys1.indexOf('EVIDENCE BOUNDARY:') < sys1.indexOf('Keep brief'));
    assert.ok(sys1.indexOf('EVIDENCE BOUNDARY:') < sys1.indexOf('Fresh snippet A'));

    const partitioned = partitionPromptSections({
        staticCore: ['Line A  ', 'Line B\r\n'],
        sessionDirectives: ['User: Test'],
        turnVolatile: ['Date: 2026-12-03']
    });
    assert.match(partitioned, /^Line A\n\nLine B\n\nUser: Test\n\nDate: 2026-12-03$/);
    const fp1 = computePrefixCacheFingerprint({ provider: 'groq', model: 'openai/gpt-oss-120b', systemText: 'word '.repeat(1100) });
    assert.equal(fp1.cacheEligible, true);
    assert.equal(fp1.fingerprint.length, 16);

    let routerSystem = '';
    let routerPrompt = '';
    await routeWithLlm('Summarize React 19 release notes', {
        bypassCache: true,
        adapter: async ({ system, prompt }) => {
            routerSystem = system;
            routerPrompt = prompt;
            return {
                intent: 'technical summary', intents: ['summary'], strategy: 'hybrid_live_llm', answerScope: 'overview',
                entities: [{ name: 'React 19', type: 'product', roleOrContext: 'release' }], requiredTools: ['web_search'],
                retrievalRequired: true, freshness: 'recent', temporalWindow: 'month', verticalHint: 'technology',
                slots: {}, documentScope: 'none', visionLane: 'none', complexity: 'standard',
                responseRequirements: { targetOutputTokens: 2048, minOutputTokens: 256, reasoningEffort: 'low' },
                standaloneQuery: 'Summarize React 19 release notes', searchQueries: ['React 19 release notes'], clarification: ''
            };
        }
    });
    assert.doesNotMatch(routerSystem, /Current UTC date:/);
    assert.match(routerPrompt, /"currentUtcDate":"\d{4}-\d{2}-\d{2}"/);
});

test('KV prompt caching: explicit Gemini cachedContents reuses cache handle when opted-in and invalidates cleanly', async () => {
    const prevFlag = process.env.JARVIS_GEMINI_EXPLICIT_CACHE;
    resetGeminiExplicitCacheState();
    try {
        const longSystem = 'Immutable enterprise system prompt instructions for grounded reasoning. '.repeat(350);
        // Disabled by default: returns null with zero network calls
        delete process.env.JARVIS_GEMINI_EXPLICIT_CACHE;
        const skipped = await getOrCreateGeminiCachedContent({
            apiKey: 'gem-key',
            apiModel: 'gemini-3.5-flash-lite',
            systemInstructionText: longSystem,
            fetchFn: async () => assert.fail('Must not call cachedContents when opt-in flag is off')
        });
        assert.equal(skipped, null);

        // Opt-in enabled: creates once, reuses on second call
        process.env.JARVIS_GEMINI_EXPLICIT_CACHE = 'true';
        let postCalls = 0;
        const mockFetch = async () => {
            postCalls++;
            return Response.json({ name: 'cachedContents/abc123' });
        };
        const first = await getOrCreateGeminiCachedContent({ apiKey: 'gem-key', apiModel: 'gemini-3.5-flash-lite', systemInstructionText: longSystem, fetchFn: mockFetch });
        const second = await getOrCreateGeminiCachedContent({ apiKey: 'gem-key', apiModel: 'gemini-3.5-flash-lite', systemInstructionText: longSystem, fetchFn: mockFetch });
        assert.equal(first, 'cachedContents/abc123');
        assert.equal(second, 'cachedContents/abc123');
        assert.equal(postCalls, 1);

        invalidateGeminiCachedContent('gem-key', 'gemini-3.5-flash-lite', longSystem);
        const third = await getOrCreateGeminiCachedContent({ apiKey: 'gem-key', apiModel: 'gemini-3.5-flash-lite', systemInstructionText: longSystem, fetchFn: mockFetch });
        assert.equal(third, 'cachedContents/abc123');
        assert.equal(postCalls, 2);
    } finally {
        resetGeminiExplicitCacheState();
        if (prevFlag === undefined) delete process.env.JARVIS_GEMINI_EXPLICIT_CACHE;
        else process.env.JARVIS_GEMINI_EXPLICIT_CACHE = prevFlag;
    }
});

test('KV prompt caching end-to-end: chat handler emits promptCache + cacheHitRate and falls back if explicit cache expires', async () => {
    const origFetch = globalThis.fetch;
    const prevExplicit = process.env.JARVIS_GEMINI_EXPLICIT_CACHE;
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevOrder = process.env.JARVIS_CHAT_PROVIDER_ORDER;
    resetGeminiExplicitCacheState();
    chat.resetModelAvailabilityCache();
    process.env.GEMINI_API_KEY = 'gem-e2e-key';
    process.env.JARVIS_CHAT_PROVIDER_ORDER = 'gemini';
    process.env.JARVIS_GEMINI_EXPLICIT_CACHE = 'true';

    const makeRes = () => Object.assign(new EventEmitter(), {
        headers: {}, statusCode: 200, chunks: [],
        setHeader(k, v) { this.headers[k] = v; },
        status(code) { this.statusCode = code; return this; },
        json(data) { this.data = data; this.writableEnded = true; return this; },
        write(c) { this.chunks.push(c); },
        end() { this.writableEnded = true; }
    });

    try {
        let cacheCreateCount = 0;
        const bodies = [];
        globalThis.fetch = async (input, init = {}) => {
            const target = String(input);
            if (target.includes('/v1beta/cachedContents')) {
                cacheCreateCount++;
                return Response.json({ name: `cachedContents/session-${cacheCreateCount}` });
            }
            const parsed = JSON.parse(init.body || '{}');
            bodies.push(parsed);
            // Simulate expired cachedContent handle on turn 2 first attempt -> 404 triggers transparent inline fallback
            if (bodies.length === 2 && parsed.cachedContent) {
                return Response.json({ error: { message: 'CachedContent not found' } }, { status: 404 });
            }
            return Response.json({
                candidates: [{ content: { parts: [{ text: 'Verified KV answer.' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 3000, cachedContentTokenCount: 2400, candidatesTokenCount: 40, totalTokenCount: 3040 }
            });
        };

        const bigSavedContext = 'User architectural guideline block for workspace memory. '.repeat(250);
        const makeReq = (msg) => Object.assign(new EventEmitter(), {
            method: 'POST',
            headers: { host: 'localhost', 'content-type': 'application/json' },
            socket: { remoteAddress: '127.0.0.1' },
            body: {
                useLlmRouter: false,
                webMode: 'off',
                stream: false,
                message: msg,
                preferences: { selectedModel: 'gemini-3.5-flash-lite', savedMemoryContext: bigSavedContext }
            }
        });

        const res1 = makeRes();
        await handler(makeReq('First cacheable turn'), res1);
        assert.equal(res1.statusCode, 200);
        assert.equal(cacheCreateCount, 1);
        assert.equal(bodies[0].cachedContent, 'cachedContents/session-1');
        assert.equal(bodies[0].system_instruction, undefined);
        assert.equal(res1.data.usage.cachedInputTokens, 2400);
        assert.equal(res1.data.usage.quotaInputTokens, 600);
        assert.equal(res1.data.modelRouting.cacheHitRate, 0.8);
        assert.equal(res1.data.modelRouting.promptCache.cacheEligible, true);
        assert.equal(res1.data.modelRouting.promptCache.explicitCache, true);

        const res2 = makeRes();
        await handler(makeReq('Second turn after cache expiry'), res2);
        assert.equal(res2.statusCode, 200);
        assert.equal(bodies[1].cachedContent, 'cachedContents/session-1');
        assert.ok(bodies[2].system_instruction?.parts?.[0]?.text, 'Expired cache 404 must transparently retry inline with system_instruction');
    } finally {
        resetGeminiExplicitCacheState();
        chat.resetModelAvailabilityCache();
        globalThis.fetch = origFetch;
        if (prevExplicit === undefined) delete process.env.JARVIS_GEMINI_EXPLICIT_CACHE; else process.env.JARVIS_GEMINI_EXPLICIT_CACHE = prevExplicit;
        if (prevGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevGemini;
        if (prevOrder === undefined) delete process.env.JARVIS_CHAT_PROVIDER_ORDER; else process.env.JARVIS_CHAT_PROVIDER_ORDER = prevOrder;
    }
});
