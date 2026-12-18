import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import handler from '../api/chat-groq.js';
import { buildClarification, interpretClarification, reconstructClarification } from '../api/_lib/conversational-resolution.js';
import { clearLlmRouterState } from '../api/_lib/llm-router.js';
import { fetchWithTokenBudget } from '../api/_lib/provider-transport.js';
import { createTokenBudgetManager, resetTokenBudgetState } from '../api/_lib/token-budget.js';
import { getModelCapabilities } from '../app/model-capabilities.js';
import { clarificationFromHistory, clarificationMetadata } from '../app/conversational-clarification.js';
import { createSseDecoder } from '../app/sse-decoder.js';

const knownModel = 'openai/gpt-oss-120b';
const url = 'https://api.groq.com/openai/v1/chat/completions';
const native = { inferenceMode: 'native' };
const original = 'Explain the Emden in Sri Lanka and compare it with the other encounter. Give three points.';
const ceylon = 'SMS Emden off Ceylon';

function env(t, overrides) {
    for (const [key, value] of Object.entries(overrides)) {
        const previous = process.env[key];
        t.after(() => previous === undefined ? delete process.env[key] : (process.env[key] = previous));
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetTokenBudgetState();
    clearLlmRouterState();
}

test('managed and provider-native use different wire limits with the same fixture and report completion', async t => {
    env(t, { JARVIS_TOKEN_BUDGET_CONFIG: undefined });
    const request = { method: 'POST', body: JSON.stringify({ model: knownModel, max_tokens: 700, messages: [{ role: 'user', content: 'Give a rigorous proof of this identity.' }] }) };
    for (const [profile, expectedReason] of [[{}, 'length'], [native, 'stop'], [{ ...native, manualThink: true }, 'stop']]) {
        let sent;
        const outputs = [];
        const response = await fetchWithTokenBudget(url, request, { profile, onOutcome: outcome => outputs.push(outcome) }, async (_url, init) => {
            sent = JSON.parse(init.body);
            const finish_reason = sent.max_completion_tokens >= 1500 ? 'stop' : 'length';
            return Response.json({ choices: [{ message: { content: 'One\n\nTwo' }, finish_reason }], usage: { prompt_tokens: 24, completion_tokens: 36 } });
        }, createTokenBudgetManager());
        assert.equal((await response.json()).choices[0].finish_reason, expectedReason);
        assert.equal(outputs[0].completionStatus, expectedReason === 'stop' ? 'complete' : 'output_limit');
        assert.equal(outputs[0].usage.totalTokens, 60);
        if (profile.inferenceMode) {
            assert.equal(sent.max_completion_tokens, getModelCapabilities(knownModel).maxCompletionTokens);
            assert.equal(sent.reasoning_effort, profile.manualThink ? 'high' : undefined);
        } else assert.ok(sent.max_completion_tokens <= 700);
    }
});

test('native applies a single correction from a provider rejection and retains hard quota and context gates', async t => {
    env(t, { JARVIS_TOKEN_BUDGET_CONFIG: undefined });
    const manager = createTokenBudgetManager();
    const requests = [];
    const attempts = [];
    const request = { method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: JSON.stringify({ model: knownModel, max_tokens: 700, messages: [{ role: 'user', content: 'Give a rigorous proof.' }] }) };
    const response = await fetchWithTokenBudget(url, request, { profile: native, onAttempt: entry => attempts.push(entry) }, async (_url, init) => {
        const tokens = JSON.parse(init.body).max_completion_tokens;
        requests.push(tokens);
        if (requests.length === 1) return Response.json({ error: { message: 'TPM limit 6000, used 1000, requested 65536' } }, { status: 429 });
        return Response.json({ choices: [{ message: { content: 'Proof.' }, finish_reason: 'stop' }] });
    }, manager);
    assert.equal(response.status, 200);
    assert.equal(requests.length, 2);
    assert.equal(requests[1], 5000 - attempts[0].inputTokens);
    await fetchWithTokenBudget(url, request, { profile: native }, async (_url, init) => {
        requests.push(JSON.parse(init.body).max_completion_tokens);
        return Response.json({ choices: [{ message: { content: 'Another proof.' }, finish_reason: 'stop' }] });
    }, manager);
    assert.equal(requests[2], requests[1], 'The next request uses the already observed provider limit');
    await assert.rejects(manager.reserve({ provider: 'groq', model: knownModel, inputTokens: 150000, profile: native }), /context_exceeded/);
    process.env.JARVIS_TOKEN_BUDGET_CONFIG = JSON.stringify({ providers: { groq: { limits: { rpd: 0 } } } });
    await assert.rejects(manager.reserve({ provider: 'groq', model: knownModel, inputTokens: 100, profile: native }), /quota_exhausted/);
});

test('clarification only presents supported candidates and never looks up private or fabricated suggestions', async () => {
    const lookups = [];
    const pending = await buildClarification({
        original, route: { intent: 'historical comparison', clarification: 'Which encounter do you mean?',
            clarificationOptions: [ceylon, 'Nautilus of Atlantis', 'person@example.com'] },
        webAllowed: true
    }, async label => {
        lookups.push(label);
        return label === ceylon
            ? [{ title: ceylon, url: 'https://www.awm.gov.au/collection/RELAWM12275' }]
            : [{ title: 'The Nautilus was a fictional submarine, independent of accounts of Atlantis', url: 'https://www.navy.gov.au/history' }];
    });
    assert.deepEqual(pending.candidates.map(item => item.label), [ceylon]);
    assert.deepEqual(lookups, [ceylon, 'Nautilus of Atlantis']);
    const route = { source: 'llm_router', interpretation: { action: 'select', candidateId: pending.candidates[0].id } };
    const result = interpretClarification(pending, route);
    assert.equal(result.candidate.label, ceylon);
    assert.equal(interpretClarification(pending, null, 'none').action, 'reject');
    assert.equal(interpretClarification(pending, null, 'fake-id').action, 'refine');
    assert.equal(interpretClarification(pending, { ...route, interpretation: { action: 'topic_change' } }).action, 'topic_change');
    assert.ok(reconstructClarification(pending, result, 'Yes', '').startsWith(original));
    const stored = structuredClone([{ role: 'assistant', ...clarificationMetadata({ clarification: pending }) }]);
    assert.equal(clarificationFromHistory(stored).id, pending.id);
    assert.equal(clarificationFromHistory([...stored, { role: 'assistant', text: 'Resolved.' }]), null);
});

test('clarification rejects echoed questions and internal retry instructions', async () => {
    const question = 'Which event was discussed yesterday?';
    for (const clarification of [question, `${question} I do not understand.`, 'Intent: clarify_or_retry\nPayload JSON: {}?', 'Could you clarify your question?']) {
        const result = await buildClarification({ original: question, route: { clarification }, webAllowed: false });
        assert.equal(result.question, 'What detail would identify the subject you mean?');
    }
    const specific = 'Which event do you mean?';
    const result = await buildClarification({ original: question, route: { clarification: specific }, webAllowed: false });
    assert.equal(result.question, specific);
});

test('clarification requires the supported entity phrase from a public source or the user', async () => {
    const input = {
        original: 'Which museum displays the Ceylon maps near the Emden exhibit?',
        route: { clarification: 'Do you mean the Emden Ceylon Museum or SMS Emden (1908)?', clarificationOptions: ['Emden Ceylon Museum', 'SMS Emden (1908)', 'Moon Archive'] },
        history: [{ role: 'assistant', text: 'The Moon Archive is fictional.' }],
        webAllowed: true
    };
    const results = {
        'Emden Ceylon Museum': [{ title: 'The Emden exhibit at a museum in Ceylon', url: 'https://www.navy.gov.au/history' }],
        'SMS Emden (1908)': [{ title: 'SMS Emden — 1908 records', url: 'https://www.navy.gov.au/history' }],
        'Moon Archive': [{ title: 'Moon Archive', url: 'http://127.0.0.1/archive' }]
    };
    const pending = await buildClarification(input, async label => results[label]);
    assert.deepEqual(pending.candidates.map(item => [item.label, item.detail]), [['SMS Emden (1908)', 'SMS Emden — 1908 records']]);
    assert.equal(pending.question, 'Which option matches what you mean?');
    const unsupported = await buildClarification({ ...input, webAllowed: false });
    assert.deepEqual(unsupported.candidates, []);
    assert.equal(unsupported.question, 'What detail would identify the subject you mean?');

    const narrowed = await buildClarification({
        ...input, original: 'The World War I cruiser.', pending: { ...pending, original: 'Explain SMS Emden (1908).' }, webAllowed: false,
        route: { ...input.route, clarificationOptions: ['SMS Emden (1908)'] }
    });
    assert.equal(narrowed.original, 'Explain SMS Emden (1908).');
    assert.equal(narrowed.candidates[0].label, 'SMS Emden (1908)');
});

test('a name grounded in the user’s conversation ranks ahead of a web proposal', async () => {
    const pending = await buildClarification({
        original: 'Compare the two ships.',
        history: [{ role: 'user', text: 'One is Emden (1925).' }],
        route: { clarificationOptions: ['SMS Emden (1908)', 'Emden (1925)'] },
        webAllowed: true
    }, async () => [{ title: 'SMS Emden 1908', url: 'https://www.navy.gov.au/history' }]);
    assert.deepEqual(pending.candidates.map(item => item.label), ['Emden (1925)', 'SMS Emden (1908)']);
});

test('chat handler streams a clarification, accepts a typed confirmation and binds the original task', async t => {
    env(t, { GROQ_API_KEY: 'fixture-clarification-key', GEMINI_API_KEY: undefined, JARVIS_CHAT_PROVIDER_ORDER: 'groq',
        JARVIS_ANSWER_INFERENCE_MODE: 'native', LIVE_RETRIEVAL_ENABLED: 'false', JARVIS_TOKEN_BUDGET_CONFIG: undefined });
    let answerWire;
    const routes = [];
    t.mock.method(globalThis, 'fetch', async (requestUrl, init) => {
        assert.equal(new URL(String(requestUrl)).hostname, 'api.groq.com');
        const body = JSON.parse(init.body);
        const messages = JSON.stringify(body.messages);
        if (messages.includes('centralized semantic router')) {
            const routeInput = JSON.parse(body.messages[1].content);
            routes.push(routeInput);
            const pending = routeInput.pendingClarification;
            const content = pending ? { intent: 'finish historical comparison', strategy: 'direct_chat', standaloneQuery: ceylon,
                interpretation: { action: 'select', candidateId: pending.candidates[0].id } }
                : { intent: 'historical comparison', strategy: 'clarify', clarification: 'Do you mean the encounter off Ceylon?',
                    clarificationOptions: [{ label: ceylon }, { label: 'Unverified proposal' }] };
            return Response.json({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }] });
        }
        if (String(body.model).includes('safety')) return Response.json({ choices: [{ message: { content: 'SAFE' }, finish_reason: 'stop' }] });
        answerWire = body;
        const bodyText = 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Here are three points.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n';
        return new Response(bodyText, { headers: { 'content-type': 'text/event-stream' } });
    });
    async function post(body) {
        const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' },
            socket: { remoteAddress: '127.0.0.1' }, body: { intent: 'chat', stream: true, webMode: 'off', ...body } });
        const wire = [];
        const res = Object.assign(new EventEmitter(), { statusCode: 200, setHeader() {}, write(value) { wire.push(value); },
            status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; this.end(); }, end() { this.writableEnded = true; } });
        await handler(req, res);
        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        const events = [];
        const decoder = createSseDecoder(({ event, data }) => events.push([event, JSON.parse(data)]));
        decoder.push(new TextEncoder().encode(wire.join('')));
        decoder.finish();
        return events.find(([event]) => event === 'done')?.[1] || res.body;
    }
    const first = await post({ message: original, context: [{ role: 'user', text: 'I have been reading about the SMS Emden off Ceylon.' }] });
    assert.equal(first.clarification.original, original);
    assert.deepEqual(first.clarification.candidates.map(item => item.label), [ceylon]);
    assert.equal(answerWire, undefined);
    const final = await post({ message: 'Yes, the one off Ceylon.', clarification: first.clarification });
    assert.equal(final.response, 'Here are three points.');
    assert.equal(final.clarificationResolution.status, 'resolved');
    assert.equal(routes[1].pendingClarification.original, original);
    assert.ok(answerWire.messages.some(item => item.content.includes(original) && item.content.includes(ceylon)));
    assert.ok(answerWire.max_completion_tokens > 4000);
});
