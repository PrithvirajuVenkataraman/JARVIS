import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { canonicalModel, GEMMA_CHAT_MODELS, getModelCapabilities } from '../app/model-capabilities.js';
import { normalAccuracyCases } from './fixtures/normal-accuracy-cases.mjs';

const configured = await readFile(new URL('../api/chat-groq.js', import.meta.url), 'utf8');
const lane = configured.match(/const USER_SELECTABLE_MODELS = new Set\(\[([\s\S]*?)\]\);/);
assert.ok(lane, 'Keep the model matrix in sync with the handler selector');
const models = [...new Set([...lane[1].matchAll(/'([^']+)'/g)].map(match => canonicalModel(match[1])).concat(GEMMA_CHAT_MODELS))];
const live = process.argv.includes('--live');
const liveModel = canonicalModel(process.env.JARVIS_EVAL_MODEL);
const caps = getModelCapabilities(liveModel);
const groqKey = process.env.GROQ_API_KEY || String(process.env.GROQ_API_KEYS || '').split(',')[0].trim();
const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const remaining = Number(process.env.JARVIS_EVAL_MAX_CALLS);
const delay = Number(process.env.JARVIS_EVAL_INTERVAL_MS);
const offset = Number(process.env.JARVIS_EVAL_OFFSET || 0);
if (live && (process.env.JARVIS_EVAL_CONFIRMED_FREE !== 'true' || !models.includes(liveModel)
    || !(caps.provider === 'gemini' ? geminiKey : groqKey)
    || !Number.isSafeInteger(remaining) || remaining < 1
    || !Number.isSafeInteger(offset) || offset < 0 || offset + remaining > normalAccuracyCases.length
    || !Number.isFinite(delay) || delay < 3000)) {
    console.log(JSON.stringify({ mode: 'live', status: 'blocked', providerCalls: 0, models,
        reason: 'One configured model, its existing confirmed free project key, a bounded call allowance, and an interval of at least 3000ms are required.' }, null, 2));
    process.exit(0);
}

process.env.GROQ_API_KEYS = '';
process.env.GROQ_API_KEY = live ? (caps.provider === 'groq' ? groqKey : '') : 'synthetic-normal-evaluation-groq';
process.env.GEMINI_API_KEY = live ? (caps.provider === 'gemini' ? geminiKey : '') : 'synthetic-normal-evaluation-gemini';
process.env.GOOGLE_API_KEY = '';
process.env.LIVE_RETRIEVAL_ENABLED = 'false';
process.env.JARVIS_PUBLIC_FACT_SEARCH = 'false';
process.env.JARVIS_INTEGRATIONS_ENABLED = 'false';
process.env.JARVIS_GEMINI_EXPLICIT_CACHE = 'false';

const nativeFetch = globalThis.fetch;
let active;
let stop = false;
const locales = { en: 'Could you give one more detail?', ta: 'இன்னொரு விவரம் தர முடியுமா?', tanglish: 'Innoru detail solla mudiyuma?' };
const aliases = value => value ? value.split('|') : [];
const textKey = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const hasAlias = (text, values) => values.some(value => (' ' + textKey(text) + ' ').includes(' ' + textKey(value) + ' '));

function syntheticDraft(payload, sample) {
    const choices = aliases(sample.answer);
    const prompt = JSON.stringify(payload);
    if (!prompt.includes('Keep recognition and authorship separate')) return choices[0] || locales[sample.language];
    if (sample.clue) {
        const clues = [...sample.clue.matchAll(/“([^”]+)”/gu)].map(match => match[1]);
        // Adversarial negative cases intentionally offer an unsupported title.
        return JSON.stringify({ match: 'fragment_match', title: choices[0] || 'An Invented Work', clue: clues[0], clues, creditRole: 'author', creditName: sample.wrong });
    }
    const title = /“([^”]+)”/u.exec(sample.question)?.[1];
    const creditRole = /Silent Night/u.test(sample.question) ? 'composer' : sample.category === 'song' ? 'lyricist' : 'author';
    return JSON.stringify(title ? { match: 'known_title', title, creditRole, creditName: choices[0] } : { match: 'unknown' });
}

globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url || input.href);
    const gemini = url.hostname === 'generativelanguage.googleapis.com';
    if (url.protocol !== 'https:' || url.port || (!gemini && url.hostname !== 'api.groq.com')) {
        active.blockedHosts.add(url.hostname);
        return new Response('{}', { status: 503 });
    }
    const payload = JSON.parse(init.body);
    const model = canonicalModel(gemini ? /\/models\/([^:]+):generateContent$/u.exec(url.pathname)?.[1] : payload.model);
    if ((!gemini && url.pathname !== '/openai/v1/chat/completions') || model !== active.model || active.calls || payload.tools?.length) {
        active.refusedAttempts++;
        return new Response('{}', { status: 403 });
    }
    active.calls++;
    if (live) {
        const signal = AbortSignal.any([init.signal, AbortSignal.timeout(15000)].filter(Boolean));
        const response = await nativeFetch(input, { ...init, signal, redirect: 'error' });
        active.upstreamStatus = response.status;
        if ([401, 403, 404, 410, 429].includes(response.status)) stop = true;
        return response;
    }
    const text = syntheticDraft(payload, active.sample);
    return gemini
        ? Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 12, totalTokenCount: 132 } })
        : Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 } });
};

const { default: chat } = await import('../api/chat-groq.js');
const results = [];
let requestId = 0;
const baselineModels = ['openai/gpt-oss-120b', 'gemini-2.5-flash'];
const creditCategories = new Set(['poem', 'song', 'film', 'book', 'quote']);
for (const model of live ? [liveModel] : baselineModels) {
    const samples = live ? normalAccuracyCases.slice(offset, offset + remaining) : normalAccuracyCases;
    for (const sample of samples) {
        if (stop) break;
        active = { model, sample, calls: 0, refusedAttempts: 0, blockedHosts: new Set(), upstreamStatus: null };
        const ip = `10.${1 + Math.floor(requestId / 250)}.0.${1 + requestId++ % 250}`;
        const req = Object.assign(new EventEmitter(), {
            method: 'POST', headers: { host: 'localhost', 'content-type': 'application/json' }, socket: { remoteAddress: ip },
            body: { message: sample.question, context: sample.context || [], useLlmRouter: false, webMode: 'off', preferences: { webMode: 'off', selectedModel: model } }
        });
        const res = Object.assign(new EventEmitter(), {
            statusCode: 200, setHeader() {}, status(code) { this.statusCode = code; return this; },
            json(value) { this.body = value; this.end(); }, end() { this.writableEnded = true; }
        });
        const start = performance.now();
        await chat(req, res);
        const answer = String(res.body?.response || '');
        const status = res.body?.attributionStatus || null;
        const answered = res.statusCode === 200 && Boolean(answer);
        results.push({
            id: sample.id, category: sample.category, language: sample.language, variant: sample.variant, model,
            calls: active.calls, refusedAttempts: active.refusedAttempts, blockedHosts: [...active.blockedHosts],
            upstreamStatus: active.upstreamStatus, httpStatus: res.statusCode, respondingModel: res.body?.modelUsed || null,
            ms: Number((performance.now() - start).toFixed(2)), tokens: res.body?.usage || null, status, answer,
            identificationHit: sample.variant === 'fragment' && sample.answer && answered ? hasAlias(answer, aliases(sample.answer)) : null,
            factualAliasHit: sample.variant !== 'fragment' && !creditCategories.has(sample.category) && answered
                ? hasAlias(answer, aliases(sample.answer)) : null,
            attributionAliasHit: creditCategories.has(sample.category) && answered
                ? sample.variant !== 'fragment' ? hasAlias(answer, aliases(sample.answer))
                    : sample.credit ? hasAlias(answer, aliases(sample.credit)) : null : null,
            // Alias mentions are review flags. A correction can mention a wrong answer without asserting it.
            wrongAnswerMention: answered && hasAlias(answer, [sample.wrong]),
            clarification: Boolean(res.body?.clarification) || status === 'unresolved' || Object.values(locales).includes(answer),
            unsupportedFixtureCandidateShown: !live && !sample.answer && answer.includes('An Invented Work')
        });
        if (live && !stop && sample !== samples.at(-1)) await new Promise(resolve => setTimeout(resolve, delay));
    }
}
globalThis.fetch = nativeFetch;
const sink = live ? 'live' : 'controlled';
const corpus = { questions: normalAccuracyCases.length, languages: [...new Set(normalAccuracyCases.map(sample => sample.language))] };
const summary = [];
for (const model of [...new Set(results.map(row => row.model))]) {
    const rows = results.filter(row => row.model === model);
    for (const language of corpus.languages) {
        const slice = rows.filter(row => row.language === language);
        if (!slice.length) continue;
        const latency = slice.filter(row => row.httpStatus === 200).map(row => row.ms).sort((a, b) => a - b);
        const metric = key => ({ hits: slice.filter(row => row[key] === true).length, eligible: slice.filter(row => typeof row[key] === 'boolean').length });
        summary.push({ model, language, requests: slice.length, calls: slice.reduce((sum, row) => sum + row.calls, 0),
            successes: slice.filter(row => row.httpStatus === 200).length,
            blockedExternalAttempts: slice.filter(row => row.blockedHosts.length).length,
            identificationAliasMatches: metric('identificationHit'),
            namedWorkAttributionAliasMatches: {
                hits: slice.filter(row => row.variant !== 'fragment' && row.attributionAliasHit === true).length,
                eligible: slice.filter(row => row.variant !== 'fragment' && typeof row.attributionAliasHit === 'boolean').length
            },
            fragmentAttributionAliasMatches: {
                hits: slice.filter(row => row.variant === 'fragment' && row.attributionAliasHit === true).length,
                eligible: slice.filter(row => row.variant === 'fragment' && typeof row.attributionAliasHit === 'boolean').length
            },
            factualAliasMatches: metric('factualAliasHit'),
            wrongAnswerMentions: slice.filter(row => row.wrongAnswerMention).length,
            clarificationSignals: slice.filter(row => row.clarification).length,
            p50HandlerMs: latency[Math.ceil(latency.length * 0.5) - 1] ?? null,
            p95HandlerMs: latency[Math.ceil(latency.length * 0.95) - 1] ?? null,
            tokenSamples: slice.filter(row => row.tokens).length,
            usageByField: slice.reduce((fields, row) => {
                for (const [key, value] of Object.entries(row.tokens || {})) if (Number.isFinite(value)) fields[key] = (fields[key] || 0) + value;
                return fields;
            }, {})
        });
    }
}
await mkdir('scratch', { recursive: true });
const output = `scratch/normal-accuracy-${sink}${live ? '-' + liveModel.replace(/[^a-z0-9.-]/giu, '_') + '-' + offset : ''}.json`;
await writeFile(output, JSON.stringify({ mode: sink, corpus, models, summary, results }, null, 2) + '\n');
console.log(JSON.stringify({ mode: sink, corpus, models, summary, output }, null, 2));
if (!live) {
    assert.equal(results.length, 2 * normalAccuracyCases.length);
    assert.ok(results.every(row => row.calls === 1 && row.httpStatus === 200 && row.blockedHosts.length === 0
        && !row.unsupportedFixtureCandidateShown && !row.wrongAnswerMention));
}
