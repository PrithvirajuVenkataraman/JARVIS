import { resetTokenBudgetState } from '../api/_lib/token-budget.js';
import { beforeEach } from 'node:test';
beforeEach(() => resetTokenBudgetState());
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import handler, { __test as chatApi } from '../api/chat-groq.js';
import { upstreamAttemptSummary } from '../api/_lib/model-failure.js';

function response() {
    return Object.assign(new EventEmitter(), { headers: {}, chunks: [], statusCode: 200, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; this.writableEnded = true; return this; }, write(chunk) { this.chunks.push(chunk); }, end() { this.writableEnded = true; } });
}

test('chat reserves both model attempts for the answer instead of consuming them on search planning', async () => {
    chatApi.resetModelAvailabilityCache();
    const names = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'LIVE_RETRIEVAL_ENABLED', 'CHAT_ROUTER_MODE', 'SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE', 'JARVIS_CHAT_PROVIDER_ORDER'];
    const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
    const original = globalThis.fetch;
    Object.assign(process.env, { GROQ_API_KEY: 'test-groq', GEMINI_API_KEY: 'test-gemini', LIVE_RETRIEVAL_ENABLED: 'true', CHAT_ROUTER_MODE: 'adaptive', SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE: 'true', JARVIS_CHAT_PROVIDER_ORDER: 'gemini' });
    try {
        for (const [stream, webMode] of [[false, 'off'], [true, 'off'], [false, 'auto'], [false, 'force']]) {
            resetTokenBudgetState(); chatApi.resetModelAvailabilityCache();
            const generations = [], lookups = [], routerCalls = [];
            globalThis.fetch = async (input, init = {}) => {
                const url = new URL(input);
                if (/generativelanguage\.googleapis\.com|api\.groq\.com/.test(url.hostname)) {
                    const body = JSON.parse(init.body);
                    const systemText = String(body?.messages?.[0]?.content || body?.system_instruction?.parts?.[0]?.text || '');
                    if (systemText.includes("JARVIS's centralized semantic router")) {
                        routerCalls.push({ host: url.hostname, path: url.pathname });
                        const isHaiku = /autumn rain/i.test(JSON.stringify(body));
                        const routeJson = JSON.stringify({
                            intent: isHaiku ? 'creative haiku writing' : 'forced web retrieval check',
                            intents: [isHaiku ? 'creative writing' : 'web lookup'],
                            strategy: isHaiku ? 'direct_chat' : 'live_web',
                            answerScope: isHaiku ? 'creative' : 'narrow_fact',
                            entities: [],
                            requiredTools: isHaiku ? [] : ['web_search'],
                            retrievalRequired: !isHaiku,
                            freshness: 'none',
                            temporalWindow: 'none',
                            verticalHint: 'general',
                            slots: { location: '', assetOrTicker: '', league: '', make: '', model: '' },
                            documentScope: 'none',
                            visionLane: 'none',
                            complexity: 'standard',
                            standaloneQuery: isHaiku ? 'Write a short haiku about autumn rain.' : 'Reply with the single word ready.',
                            searchQueries: isHaiku ? [] : ['Reply with the single word ready'],
                            clarification: ''
                        });
                        return url.hostname === 'generativelanguage.googleapis.com'
                            ? Response.json({ candidates: [{ content: { parts: [{ text: routeJson }] } }] })
                            : Response.json({ choices: [{ message: { content: routeJson } }] });
                    }
                    generations.push({ host: url.hostname, body, path: url.pathname });
                    if (url.hostname === 'generativelanguage.googleapis.com') return Response.json({ error: { message: 'temporarily unavailable' } }, { status: 503 });
                    return body.stream
                        ? new Response('data: {"choices":[{"delta":{"content":"ready"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
                        : Response.json({ choices: [{ message: { content: 'ready' } }] });
                }
                lookups.push(url.hostname);
                return Response.json({});
            };
            const req = Object.assign(new EventEmitter(), { method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' }, body: { message: webMode === 'force' ? 'Reply with the single word ready.' : 'Write a short haiku about autumn rain.', intent: 'chat', stream, webMode, preferences: { selectedModel: 'auto' } } });
            const res = response(); await handler(req, res);
            assert.equal(res.statusCode, 200);
            if (webMode === 'force') {
                // B1: Gemini grounding is now a bounded retrieval provider in
                // research (allowance explicitly enabled above), so empty
                // retrieval may spend at most the grounding budget — but no
                // answer-generation quota and no unsupported model fallback.
                assert.ok(generations.length <= 2, `Grounding attempts stay within the per-run budget (${generations.length})`);
                assert.ok(generations.every(generation => Array.isArray(generation.body.tools) && generation.body.tools.length > 0),
                    'Empty retrieval cannot consume answer-generation quota or fall back to unsupported knowledge');
                assert.equal(res.data.answerStatus, 'unavailable');
                assert.equal(res.data.verified, false);
                assert.ok(lookups.length > 0, 'Forced search still retrieves public evidence');
                continue;
            }
            assert.ok(routerCalls.length <= 1, `At most one centralized routing decision per request (${webMode}/${stream})`);
            assert.equal(generations.length, 4, `Three Gemini answer attempts (3.8, 3.6, Lite) plus one Groq failover remain reserved for ${webMode}/${stream}`);
            assert.match(generations[0].path, /gemini-3\.8-flash/);
            assert.match(generations[1].path, /gemini-3\.6-flash/);
            assert.match(generations[2].path, /gemini-3\.5-flash-lite/);
            assert.equal(generations[3].host, 'api.groq.com');
            assert.equal(generations[0].body.tools, undefined, 'Chat retrieval must not spend quota on Google Search grounding');
            if (webMode === 'off') {
                assert.ok(routerCalls.length <= 1, 'Web off uses a semantic complexity decision, including cached routes, without retrieval');
                assert.ok(!lookups.some(host => /news\.|duckduckgo|searx|gdelt/.test(host)), 'Web off must disable live-first as well as search routes');
            }
            if (webMode === 'force') assert.ok(lookups.length > 0, 'Forced search still retrieves public evidence');
            const payload = stream ? res.chunks.flatMap(chunk => String(chunk).split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))).find(row => row.success === true) : res.data;
            assert.equal(payload.provider, 'groq'); assert.match(payload.response, /ready/i);
            assert.equal(payload.upstreamAttempts[0].status, 503);
            assert.equal(payload.modelRouting.respondingProvider, 'groq');
            assert.equal(payload.modelRouting.completionStatus, 'complete');
        }
    } finally {
        chatApi.resetModelAvailabilityCache();
        globalThis.fetch = original;
        for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    }
});

test('an exhausted application budget is never reported as an upstream network failure', () => {
    assert.deepEqual(upstreamAttemptSummary([{ code: 'attempt_budget_exhausted' }]), [{ status: 0, reasonCode: 'attempt_budget_exhausted' }]);
});
