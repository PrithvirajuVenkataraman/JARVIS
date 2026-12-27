import { fetchWithLifecycle as fetch } from './request-lifecycle.js';
import { normalizeGeminiGenerationConfig } from './model-failure.js';
import { isGoogleChatModel } from '../../app/model-capabilities.js';
import { createHash } from 'node:crypto';
import { researchTimeoutSignal, RESEARCH_LIMITS } from '../../app/search/research-contract.mjs';
import { createSseDecoder } from '../../app/sse-decoder.js';
import { readStreamChunk, releaseStreamReader } from '../../app/stream-reader.js';
import { groqApiKeys } from './groq-keys.js';

const cooldowns = new Map();
const TRANSIENT_COOLDOWN_MS = 180_000;
const DEPRECATED_COOLDOWN_MS = 10 * 60_000;
const providerHealthKey = provider => createHash('sha256').update(`provider:${provider.name}:${provider.key}`).digest('hex');
const modelHealthKey = provider => createHash('sha256').update(`model:${provider.name}:${provider.model}:${provider.key}`).digest('hex');

function isCoolingDown(key) {
    const until = cooldowns.get(key) || 0;
    if (until <= Date.now()) {
        cooldowns.delete(key);
        return false;
    }
    return true;
}

function recordCooldown(key, durationMs) {
    if (!key || !Number.isFinite(durationMs) || durationMs <= 0) return;
    if (cooldowns.size >= 200) cooldowns.delete(cooldowns.keys().next().value);
    cooldowns.set(key, Date.now() + durationMs);
}

export function clearResearchModelHealth() { cooldowns.clear(); }

export function researchModelProviders(options = {}) {
    const groqKeys = groqApiKeys(options.customGroqKey);
    const groq = groqKeys[0] || '';
    const gemini = String(options.customGeminiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
    const selected = String(options.selectedModel || '').trim();
    const configuredGemini = String(process.env.GEMINI_MODEL || '').trim();
    const allowedGroq = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
    const allowedGemini = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-2.5-flash-lite', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-2.5-pro'];

    const isAnswerStage = ['initial_answer', 'final_answer', 'fluent_answer', 'hybrid_supplement'].includes(options?.stage);
    const isFastResearch = options?.stage === 'plan'
        || options?.preferSpeed === true
        || (options?.complexity === 'instant' && (!isAnswerStage || options?.narrowExtraction === true));
    const defaultGeminiOrder = isFastResearch
        ? ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash']
        : ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
    const geminiModels = gemini
        ? [...new Set([
            allowedGemini.includes(selected) ? selected : '',
            ...defaultGeminiOrder,
            configuredGemini.startsWith('gemini-') && allowedGemini.includes(configuredGemini) ? configuredGemini : '',
            'gemini-4-hydrogen'
        ].filter(Boolean))]
        : [];
    const defaultGroqOrder = isFastResearch
        ? ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b']
        : ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
    const groqModels = groq
        ? [...new Set([
            allowedGroq.includes(selected) ? selected : '',
            ...defaultGroqOrder
        ].filter(Boolean))]
        : [];

    const exclude = options.excludeModels instanceof Set ? options.excludeModels : null;
    const isExcluded = (name, model, key) => Boolean(exclude && (exclude.has(`${name}:${model}:${key}`) || exclude.has(`${name}:${model}`)));
    const providers = [];
    // BYOK Groq first, platform Groq as fallback — same order as chat.
    for (const groqKey of groqKeys) {
        if (!groqModels.length || isCoolingDown(providerHealthKey({ name: 'groq', key: groqKey }))) continue;
        const activeGroq = groqModels.find(model => !isCoolingDown(modelHealthKey({ name: 'groq', key: groqKey, model })) && !isExcluded('groq', model, groqKey));
        if (activeGroq) providers.push({ name: 'groq', key: groqKey, model: activeGroq });
    }
    if (geminiModels.length && !isCoolingDown(providerHealthKey({ name: 'gemini', key: gemini }))) {
        const activeGemini = geminiModels.find(model => !isCoolingDown(modelHealthKey({ name: 'gemini', key: gemini, model })) && !isExcluded('gemini', model, gemini));
        if (activeGemini) providers.push({ name: 'gemini', key: gemini, model: activeGemini });
    }
    // Prefer Groq (openai/gpt-oss-120b -> qwen/qwen3.8-27b) by default for compact calls;
    // prefer Gemini when explicitly selected OR when large multi-source research payloads (>=10k chars)
    // would blow Groq's free-tier 8k TPM cap and starve final_answer / fluent_answer.
    const promptChars = Number(options?.promptChars) || 0;
    const explicitGroqModel = allowedGroq.includes(selected);
    const largeThreshold = options?.stage === 'fluent_answer' ? 4000 : 10000;
    const preferGeminiForLargeContext = promptChars >= largeThreshold && !explicitGroqModel;
    if (isGoogleChatModel(selected) || preferGeminiForLargeContext) {
        // Stable: Gemini first, Groq BYOK before Groq platform.
        providers.sort((a, b) => (a.name === 'gemini' ? 0 : 1) - (b.name === 'gemini' ? 0 : 1));
    }
    return providers;
}

export async function consumeResearchSse(body, onEvent, signal) {
    const reader = body.getReader();
    let terminal = false, finishedAt = 0;
    const abort = () => { reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    const parser = createSseDecoder(({ data }) => {
        if (terminal) return;
        if (data === '[DONE]') { terminal = true; return; }
        if (finishedAt) return;
        let payload;
        try { payload = JSON.parse(data); } catch { throw new Error('Invalid model stream data'); }
        onEvent(payload);
        if (!finishedAt && (payload.choices?.[0]?.finish_reason || payload.candidates?.[0]?.finishReason || payload.promptFeedback?.blockReason)) finishedAt = Date.now();
    });
    try {
        while (!signal?.aborted && !terminal) {
            const chunk = await readStreamChunk(reader, finishedAt);
            if (!chunk) break;
            const { value, done } = chunk;
            if (done) break;
            parser.push(value);
        }
        parser.finish();
        if (signal?.aborted) throw signal.reason || new Error('Research cancelled');
    } finally { signal?.removeEventListener('abort', abort); releaseStreamReader(reader); }
}

function retryDelay(response) {
    const raw = response.headers?.get('retry-after') || '';
    const seconds = Number(raw);
    return Math.min(3600000, Math.max(1000, Number.isFinite(seconds) && raw ? seconds * 1000 : (Date.parse(raw) - Date.now()) || 15000));
}

// Text generation only; no billed search tools or quota-evasion key rotation.
export async function callResearchModel({ system, prompt, json = false, onToken, timeoutMs = RESEARCH_LIMITS.SYNTHESIS_MS, signal, budget, stage = 'answer', reserveAttempts = 0, maxAttempts = RESEARCH_LIMITS.MAX_ATTEMPTS_PER_GENERATION, maxOutputTokens, ...options }) {
    const ledger = budget || { calls: 0, maxCalls: RESEARCH_LIMITS.MAX_MODEL_CALLS };
    ledger.attempts ||= [];
    const allowance = Math.min(maxAttempts, Math.max(0, ledger.maxCalls - ledger.calls - reserveAttempts));
    if (!allowance || signal?.aborted) return null;
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const promptChars = String(system || '').length + String(prompt || '').length;
    const initialProviders = researchModelProviders({ ...options, stage, promptChars });
    if (!initialProviders.length) {
        ledger.attempts.push({ stage, outcome: 'no_available_credentials', durationMs: 0 });
        return null;
    }
    const tried = new Set();
    let skipGroqForCall = false;
    let lastProviderName = '';
    let networkAttempts = 0;
    const maxLoopIterations = Math.max(allowance, 6);
    for (let index = 0; index < maxLoopIterations && networkAttempts < allowance; index++) {
        if (signal?.aborted || ledger.calls >= ledger.maxCalls - reserveAttempts) break;
        const available = deadline - Date.now();
        if (available <= 0) break;
        const avoidSet = new Set(Array.isArray(options.avoidModels) ? options.avoidModels : []);
        const rawCandidates = researchModelProviders({ ...options, stage, promptChars, excludeModels: tried })
            .filter(p => !tried.has(`${p.name}:${p.model}:${p.key}`))
            .filter(p => !(skipGroqForCall && p.name === 'groq'));
        const preferredPool = avoidSet.size ? rawCandidates.filter(p => !avoidSet.has(`${p.name}:${p.model}`)) : rawCandidates;
        const candidates = preferredPool.length ? preferredPool : rawCandidates;
        if (!candidates.length) break;
        const alternate = lastProviderName ? candidates.find(p => p.name !== lastProviderName) : null;
        const provider = alternate || candidates[0];
        tried.add(`${provider.name}:${provider.model}:${provider.key}`);
        lastProviderName = provider.name;
        if (options.onProviderSelected) options.onProviderSelected(`${provider.name}:${provider.model}`);

        const hasRemainingAlternative = candidates.length > 1 || (networkAttempts === 0 && allowance > 1 && available > 6000);
        const fallbackReserve = hasRemainingAlternative ? Math.min(5000, Math.max(1, Math.floor(available * 0.38))) : 0;
        const isHeavyPrimaryGemini = provider.name === 'gemini' && provider.model === 'gemini-3.8-flash';
        const primaryCap = isHeavyPrimaryGemini && hasRemainingAlternative
            ? 9500
            : ((stage === 'initial_answer' || stage === 'final_answer') && available > 12000 ? 13500 : 9500);
        const attemptMs = Math.max(1, Math.min(hasRemainingAlternative ? primaryCap : 16500, available - fallbackReserve));
        const scope = researchTimeoutSignal(attemptMs, signal);
        const attempt = { stage, provider: provider.name, model: provider.model, outcome: 'network_error', durationMs: 0 };
        const started = Date.now();
        ledger.calls++;
        let emitted = false;
        let abort;
        try {
            const task = async () => {
                const streaming = typeof onToken === 'function' && !json;
                const endpoint = provider.name === 'groq'
                    ? 'https://api.groq.com/openai/v1/chat/completions'
                    : `https://generativelanguage.googleapis.com/v1beta/models/${provider.model}:${streaming ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
                const tokens = maxOutputTokens || 24576;
                const groqReasoningEffort = stage === 'final_answer' && !options.narrowExtraction ? 'medium' : 'low';
                const body = provider.name === 'groq'
                    ? { model: provider.model, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], temperature: 0.1, max_tokens: tokens, stream: streaming, ...(provider.model.startsWith('openai/gpt-oss') ? { reasoning_effort: groqReasoningEffort } : {}), ...(json ? { response_format: { type: 'json_object' } } : {}) }
                    : { system_instruction: { parts: [{ text: system }] }, contents: [{ parts: [{ text: prompt }] }], generationConfig: normalizeGeminiGenerationConfig(provider.model, { temperature: 0.1, maxOutputTokens: tokens, thinkingConfig: { thinkingBudget: 0 }, ...(json ? { responseMimeType: 'application/json' } : {}) }) };
                const purpose = options.narrowExtraction ? 'extraction' : stage.includes('answer') ? 'answer' : 'planner';
                const requestedTarget = Number(options.responseRequirements?.targetOutputTokens) || 0;
                const floorTarget = Math.min(12288, tokens);
                const mergedResponseRequirements = {
                    ...options.responseRequirements,
                    ...(json ? {
                        targetOutputTokens: options.narrowExtraction ? floorTarget : Math.max(floorTarget, requestedTarget),
                        minOutputTokens: Math.max(64, Number(options.responseRequirements?.minOutputTokens) || 0),
                        reasoningEffort: 'none',
                        reasoningFraction: 0
                    } : requestedTarget ? { targetOutputTokens: Math.max(floorTarget, requestedTarget) } : {})
                };
                const response = await fetch(endpoint, { jarvisBudget: { purpose, complexity: options.complexity || 'standard', responseRequirements: mergedResponseRequirements, deadlineAt: deadline }, method: 'POST', signal: scope.signal, headers: { 'Content-Type': 'application/json', ...(provider.name === 'groq' ? { Authorization: `Bearer ${provider.key}` } : { 'x-goog-api-key': provider.key }) }, body: JSON.stringify(body) });
                attempt.httpStatus = response.status;
                if (!response.ok) {
                    attempt.outcome = response.headers?.get('x-jarvis-error-category') || (response.status === 429 ? 'rate_limited' : `http_${response.status}`);
                    const isLocalRejection = response.headers?.get('x-jarvis-local-rejection') === 'true';
                    const isSizeOrTokenQuota = attempt.outcome === 'request_too_large' || attempt.outcome === 'token_quota_exhausted';
                    const isFastUpstream503 = response.status >= 500 && (Date.now() - started) < 4000;
                    if (isLocalRejection) ledger.calls--;
                    else if (!isSizeOrTokenQuota && !isFastUpstream503) networkAttempts++;
                    if (attempt.outcome === 'request_too_large' && provider.name === 'groq') {
                        skipGroqForCall = true;
                    }
                    if (attempt.outcome === 'authentication_failed') {
                        recordCooldown(providerHealthKey(provider), 900000);
                    } else if (attempt.outcome === 'quota_exhausted') {
                        recordCooldown(modelHealthKey(provider), 60000);
                    } else if (attempt.outcome === 'token_quota_exhausted' || attempt.outcome === 'request_too_large') {
                        recordCooldown(modelHealthKey(provider), 20000);
                    } else if (response.status === 429 && response.headers?.get('x-jarvis-local-rejection') !== 'true') {
                        recordCooldown(modelHealthKey(provider), retryDelay(response));
                    } else if (response.status === 404 || response.status === 410) {
                        recordCooldown(modelHealthKey(provider), DEPRECATED_COOLDOWN_MS);
                    } else if (response.status >= 500) {
                        recordCooldown(modelHealthKey(provider), TRANSIENT_COOLDOWN_MS);
                    }
                    void response.body?.cancel().catch(() => {});
                    return null;
                }
                networkAttempts++;
                if (streaming) {
                    let text = '';
                    let finished = false;
                    await consumeResearchSse(response.body, data => {
                        if (data.error) throw new Error('Provider stream failed');
                        const token = provider.name === 'groq' ? data.choices?.[0]?.delta?.content : (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
                        if (token && !scope.signal.aborted) { text += token; emitted = true; onToken(token); }
                        const reason = provider.name === 'groq' ? data.choices?.[0]?.finish_reason : data.candidates?.[0]?.finishReason;
                        if (reason && ['stop', 'STOP'].includes(reason)) finished = true;
                    }, scope.signal);
                    if (!finished) { attempt.outcome = 'incomplete_stream'; return null; }
                    if (!text) { attempt.outcome = 'empty_response'; return null; }
                    attempt.outcome = 'success';
                    return text;
                }
                const data = await response.json();
                if (scope.signal.aborted) return null;
                const reason = provider.name === 'groq' ? data.choices?.[0]?.finish_reason : data.candidates?.[0]?.finishReason;
                if (reason && !['stop', 'STOP'].includes(reason)) { attempt.outcome = 'incomplete_response'; recordCooldown(modelHealthKey(provider), 15000); return null; }
                const text = provider.name === 'groq' ? data.choices?.[0]?.message?.content : (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
                if (!text) { attempt.outcome = 'empty_response'; recordCooldown(modelHealthKey(provider), 15000); return null; }
                if (!json) { attempt.outcome = 'success'; return text; }
                try {
                    const parsed = JSON.parse(String(text).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, ''));
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected an object');
                    attempt.outcome = 'success'; return parsed;
                } catch { attempt.outcome = 'invalid_json'; recordCooldown(modelHealthKey(provider), 15000); return null; }
            };
            const cancelled = new Promise((_, reject) => {
                abort = () => reject(new Error('Model attempt cancelled'));
                if (scope.signal.aborted) abort(); else scope.signal.addEventListener('abort', abort, { once: true });
            });
            const result = await Promise.race([task(), cancelled]);
            if (result !== null) return result;
            if (emitted) return null;
        } catch {
            networkAttempts++;
            attempt.outcome = signal?.aborted ? 'cancelled' : scope.signal.aborted ? 'timeout' : 'network_error';
            if (!signal?.aborted) recordCooldown(modelHealthKey(provider), TRANSIENT_COOLDOWN_MS);
            if (emitted) return null;
        } finally {
            attempt.durationMs = Date.now() - started;
            ledger.attempts.push(attempt);
            scope.signal.removeEventListener('abort', abort);
            scope.dispose();
        }
    }
    return null;
}
