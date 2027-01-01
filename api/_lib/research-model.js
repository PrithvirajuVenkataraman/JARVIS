import { fetchWithLifecycle as fetch } from './request-lifecycle.js';
import { normalizeGeminiGenerationConfig } from './model-failure.js';
import { isGoogleChatModel, getModelCapabilities, GEMMA_CHAT_MODELS } from '../../app/model-capabilities.js';
import { createHash } from 'node:crypto';
import { researchTimeoutSignal, RESEARCH_LIMITS } from '../../app/search/research-contract.mjs';
import { createSseDecoder } from '../../app/sse-decoder.js';
import { readStreamChunk, releaseStreamReader } from '../../app/stream-reader.js';
import { groqApiKeys } from './groq-keys.js';
import { getKvConfig } from './distributed-cache.js';

const cooldowns = new Map();
const TRANSIENT_COOLDOWN_MS = 60_000;
const QUOTA_COOLDOWN_MS = 5 * 60_000;
const DEPRECATED_COOLDOWN_MS = 10 * 60_000;
const KV_COOLDOWN_PREFIX = 'jarvis:rmcd:v1:';
const KV_HYDRATE_TTL_MS = 30_000;
let lastKvHydrateAt = 0;
let kvHydrateInFlight = null;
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

function setLocalCooldown(key, durationMs) {
    if (!key || !Number.isFinite(durationMs) || durationMs <= 0) return;
    if (cooldowns.size >= 200) cooldowns.delete(cooldowns.keys().next().value);
    cooldowns.set(key, Date.now() + durationMs);
}

function persistCooldownToKv(key, durationMs) {
    const kv = getKvConfig();
    if (!kv.enabled || !key || durationMs < 15_000) return;
    const ttlMs = Math.min(24 * 60 * 60_000, Math.round(durationMs));
    const until = Date.now() + ttlMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 500);
    fetch(`${kv.url}/set/${encodeURIComponent(KV_COOLDOWN_PREFIX + key)}/${until}/PX/${ttlMs}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${kv.token}` },
        signal: controller.signal
    }).catch(() => {}).finally(() => clearTimeout(timer));
}

function recordCooldown(key, durationMs, { persist = false } = {}) {
    setLocalCooldown(key, durationMs);
    if (persist) persistCooldownToKv(key, durationMs);
}

async function hydrateCooldownsFromKv(keys) {
    const kv = getKvConfig();
    if (!kv.enabled || !Array.isArray(keys) || !keys.length) return;
    if (Date.now() - lastKvHydrateAt < KV_HYDRATE_TTL_MS) return;
    if (kvHydrateInFlight) { await kvHydrateInFlight; return; }
    const uniqueKeys = [...new Set(keys.filter(Boolean))];
    if (!uniqueKeys.length) return;
    kvHydrateInFlight = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 500);
        try {
            const redisKeys = uniqueKeys.map(k => KV_COOLDOWN_PREFIX + k);
            const res = await fetch(`${kv.url}/mget/${redisKeys.map(encodeURIComponent).join('/')}`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${kv.token}` },
                signal: controller.signal
            });
            if (!res.ok) return;
            const data = await res.json();
            const values = Array.isArray(data?.result) ? data.result : [];
            const now = Date.now();
            for (let i = 0; i < uniqueKeys.length; i++) {
                const until = Number(values[i]);
                if (Number.isFinite(until) && until > now) {
                    const existing = cooldowns.get(uniqueKeys[i]) || 0;
                    if (until > existing) setLocalCooldown(uniqueKeys[i], until - now);
                }
            }
            lastKvHydrateAt = now;
        } catch {
            // Best-effort cross-instance health hydration; never block inference.
        } finally {
            clearTimeout(timer);
            kvHydrateInFlight = null;
        }
    })();
    await kvHydrateInFlight;
}

export function clearResearchModelHealth() {
    cooldowns.clear();
    lastKvHydrateAt = 0;
    kvHydrateInFlight = null;
}

export function researchModelProviders(options = {}) {
    const groqKeys = groqApiKeys(options.customGroqKey);
    const groq = groqKeys[0] || '';
    const gemini = String(options.customGeminiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
    const selected = String(options.selectedModel || '').trim();
    const configuredGemini = String(process.env.GEMINI_MODEL || '').trim();
    const allowedGroq = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
    const allowedGemini = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-3.5-flash', 'gemini-2.5-flash-lite', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-2.5-pro', ...GEMMA_CHAT_MODELS];

    const isAnswerStage = ['initial_answer', 'final_answer', 'fluent_answer', 'hybrid_supplement'].includes(options?.stage);
    const qualitySynthesis = options.qualitySynthesis === true && isAnswerStage;
    const isFastResearch = !qualitySynthesis && (options?.stage === 'plan'
        || options?.preferSpeed === true
        || (options?.complexity === 'instant' && (!isAnswerStage || options?.narrowExtraction === true)));
    // Answer/summarizer stages never lead with a weak or legacy model
    // just because it is the stored selection: Gemini 3.5 Flash (full)
    // and Qwen are tried well before any Gemini 2.5 model, which is
    // the last fallback. A strong explicit selection still leads.
    const weakForAnswer = ['gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro', 'openai/gpt-oss-20b'];
    const useSelected = !options.preferGeminiRecovery
        && !(isAnswerStage && !options.narrowExtraction && weakForAnswer.includes(selected))
        && (!qualitySynthesis || !weakForAnswer.includes(selected));
    const defaultGeminiOrder = isFastResearch
        ? ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash']
        : ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
    const geminiModels = gemini
        ? [...new Set([
            useSelected && allowedGemini.includes(selected) ? selected : '',
            ...defaultGeminiOrder,
            // A configured legacy 2.5 model is a fallback, never a pin
            // ahead of the 3.x summarizers.
            configuredGemini.startsWith('gemini-') && !configuredGemini.startsWith('gemini-2.5') && allowedGemini.includes(configuredGemini) ? configuredGemini : '',
            'gemini-4-hydrogen',
            ...GEMMA_CHAT_MODELS,
            'gemini-2.5-flash',
            'gemini-2.5-flash-lite',
            'gemini-2.5-pro'
        ].filter(Boolean))]
        : [];
    // The fluent summarizer prefers Qwen on Groq (fluent prose);
    // extraction keeps the stronger reasoning model first.
    const defaultGroqOrder = isFastResearch
        ? ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b']
        : options?.stage === 'fluent_answer'
            ? ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b']
            : ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
    const groqModels = groq
        ? [...new Set([
            useSelected && allowedGroq.includes(selected) ? selected : '',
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
    // prefer Gemini when explicitly selected OR when large multi-source research payloads
    // (>=10k chars, >=4k for fluent_answer) would blow Groq's free-tier 8k TPM cap.
    const promptChars = Number(options?.promptChars) || 0;
    const explicitGroqModel = useSelected && allowedGroq.includes(selected);
    // Managed synthesis can use more of Groq's available quota for compact
    // multi-source prompts; genuinely large evidence still goes to Gemini.
    const largeThreshold = options?.stage === 'fluent_answer' && !qualitySynthesis ? 4000 : 10000;
    const preferGeminiForLargeContext = promptChars >= largeThreshold && !explicitGroqModel;
    if (options.preferGeminiRecovery || (useSelected && isGoogleChatModel(selected)) || preferGeminiForLargeContext) {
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

function trimPromptForGroq(prompt, maxChars = 14_000) {
    const raw = String(prompt || '');
    if (raw.length <= maxChars) return raw;
    const marker = '\n\n...[middle evidence trimmed to fit Groq token limit]...\n\n';
    const budget = Math.max(2000, maxChars - marker.length);
    const headTarget = Math.floor(budget * 0.72);
    const tailTarget = budget - headTarget;
    let head = raw.slice(0, headTarget);
    const lastHeadBreak = head.lastIndexOf('\n');
    if (lastHeadBreak > Math.floor(headTarget * 0.75)) head = head.slice(0, lastHeadBreak);
    let tail = raw.slice(raw.length - tailTarget);
    const firstTailBreak = tail.indexOf('\n');
    if (firstTailBreak > 0 && firstTailBreak < Math.floor(tailTarget * 0.25)) tail = tail.slice(firstTailBreak + 1);
    return `${head}${marker}${tail}`;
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
    if (getKvConfig().enabled) {
        const kvKeys = [];
        const groqKeysForHealth = groqApiKeys(options.customGroqKey);
        const geminiKeyForHealth = String(options.customGeminiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
        for (const k of groqKeysForHealth) {
            kvKeys.push(providerHealthKey({ name: 'groq', key: k }));
            for (const model of ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']) {
                kvKeys.push(modelHealthKey({ name: 'groq', key: k, model }));
            }
        }
        if (geminiKeyForHealth) {
            kvKeys.push(providerHealthKey({ name: 'gemini', key: geminiKeyForHealth }));
            for (const model of ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen', ...GEMMA_CHAT_MODELS, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro']) {
                kvKeys.push(modelHealthKey({ name: 'gemini', key: geminiKeyForHealth, model }));
            }
        }
        await hydrateCooldownsFromKv(kvKeys);
    }
    const initialProviders = researchModelProviders({ ...options, stage, promptChars });
    if (!initialProviders.length) {
        ledger.attempts.push({ stage, outcome: 'no_available_credentials', durationMs: 0 });
        return null;
    }
    const tried = new Set();
    let skipGroqForCall = false;
    let lastProviderName = '';
    let networkAttempts = 0;
    let fastRejections = 0;
    let fastServerErrors = 0;
    // Fast quota/local rejections do not consume networkAttempts, so the
    // loop must be able to skip past every busy model to a viable one.
    const maxLoopIterations = Math.max(allowance, 16);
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

        const hasRemainingAlternative = networkAttempts + 1 < allowance && (candidates.length > 1 || available > 6000);
        const fallbackReserve = hasRemainingAlternative ? Math.min(options.deadlineAware ? 4000 : 5000, Math.max(1, Math.floor(available * (options.deadlineAware ? 0.25 : 0.38)))) : 0;
        const isHeavyPrimaryGemini = provider.name === 'gemini' && provider.model === 'gemini-3.8-flash';
        const primaryCap = isHeavyPrimaryGemini && hasRemainingAlternative
            ? 5500
            : (stage === 'initial_answer' && hasRemainingAlternative
                ? 7500
                : ((stage === 'initial_answer' || stage === 'final_answer') && available > 12000 ? 12000 : 9000));
        const attemptMs = Math.max(1, Math.min(options.deadlineAware ? available : (hasRemainingAlternative ? primaryCap : Math.min(14000, available)), available - fallbackReserve));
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
                const groqPrompt = provider.name === 'groq' ? trimPromptForGroq(prompt, 14_000) : prompt;
                const groqTokens = json
                    ? Math.min(tokens, options.narrowExtraction ? 3072 : (promptChars > 10_000 ? 4096 : 6144))
                    : tokens;
                const groqReasoningEffort = stage === 'final_answer' && !options.narrowExtraction ? 'medium' : 'low';
                const body = provider.name === 'groq'
                    ? { model: provider.model, messages: [{ role: 'system', content: system }, { role: 'user', content: groqPrompt }], temperature: 0.1, max_tokens: groqTokens, stream: streaming, ...(provider.model.startsWith('openai/gpt-oss') ? { reasoning_effort: groqReasoningEffort } : {}), ...(json ? { response_format: { type: 'json_object' } } : {}) }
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
                // Reserve enough time for the provider to finish its JSON/prose instead of
                // requesting the model's maximum output regardless of the remaining time.
                const attemptDeadline = Math.min(deadline, started + attemptMs);
                if (options.deadlineAware) {
                    const rate = getModelCapabilities(provider.model, provider.name).tokensPerSecond;
                    const timeTokens = Math.max(32, Math.floor(Math.max(0, attemptDeadline - Date.now() - 400) / 1000 * rate * 0.7));
                    const target = Math.min(provider.name === 'groq' ? groqTokens : tokens, timeTokens);
                    Object.assign(mergedResponseRequirements, {
                        targetOutputTokens: target, minOutputTokens: Math.min(64, target),
                        reasoningEffort: json ? 'none' : 'low', reasoningFraction: json ? 0 : 0.08
                    });
                }
                const response = await fetch(endpoint, { jarvisBudget: { purpose, complexity: options.complexity || 'standard', responseRequirements: mergedResponseRequirements, deadlineAt: options.deadlineAware ? attemptDeadline : deadline, ...(options.deadlineAware ? { inferenceMode: 'managed' } : {}) }, method: 'POST', signal: scope.signal, headers: { 'Content-Type': 'application/json', ...(provider.name === 'groq' ? { Authorization: `Bearer ${provider.key}` } : { 'x-goog-api-key': provider.key }) }, body: JSON.stringify(body) });
                attempt.httpStatus = response.status;
                if (!response.ok) {
                    attempt.outcome = response.headers?.get('x-jarvis-error-category') || (response.status === 429 ? 'rate_limited' : `http_${response.status}`);
                    const isLocalRejection = response.headers?.get('x-jarvis-local-rejection') === 'true';
                    // A quota/rate-limit rejection says this model is
                    // busy, not that recovery is exhausted: it must not
                    // burn the attempt allowance while untried
                    // candidates (next Gemini, Qwen, Gemma, legacy
                    // last) remain. The loop bound and deadline still
                    // cap total work.
                    const isQuotaRejection = ['quota_exhausted', 'token_quota_exhausted', 'request_too_large', 'rate_limited'].includes(attempt.outcome)
                        || response.status === 429;
                    const isFastQuota = stage === 'fluent_answer' ? isQuotaRejection
                        : (['quota_exhausted', 'token_quota_exhausted', 'request_too_large'].includes(attempt.outcome) && (Date.now() - started) < 2000);
                    const isFastUpstream503 = response.status >= 500 && (Date.now() - started) < 4000;
                    if (isLocalRejection || (isFastQuota && (stage === 'fluent_answer' || fastRejections < 3))) {
                        fastRejections++;
                        ledger.calls--;
                    } else if (isFastUpstream503 && fastServerErrors < 2) {
                        fastServerErrors++;
                        if (stage === 'fluent_answer') ledger.calls--;
                    } else {
                        networkAttempts++;
                    }
                    if (attempt.outcome === 'request_too_large' && provider.name === 'groq') {
                        skipGroqForCall = true;
                    }
                    if (attempt.outcome === 'authentication_failed') {
                        recordCooldown(providerHealthKey(provider), 900000, { persist: true });
                    } else if (attempt.outcome === 'quota_exhausted') {
                        recordCooldown(modelHealthKey(provider), Math.max(QUOTA_COOLDOWN_MS, retryDelay(response)), { persist: true });
                    } else if (attempt.outcome === 'token_quota_exhausted' || attempt.outcome === 'request_too_large') {
                        recordCooldown(modelHealthKey(provider), 20000);
                    } else if (response.status === 429 && response.headers?.get('x-jarvis-local-rejection') !== 'true') {
                        const delay = retryDelay(response);
                        recordCooldown(modelHealthKey(provider), delay, { persist: delay >= 60_000 });
                    } else if (response.status === 404 || response.status === 410) {
                        recordCooldown(modelHealthKey(provider), DEPRECATED_COOLDOWN_MS, { persist: true });
                    } else if (response.status >= 500) {
                        recordCooldown(modelHealthKey(provider), TRANSIENT_COOLDOWN_MS, { persist: true });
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
            if (!signal?.aborted) recordCooldown(modelHealthKey(provider), TRANSIENT_COOLDOWN_MS, { persist: attempt.outcome === 'timeout' });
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
