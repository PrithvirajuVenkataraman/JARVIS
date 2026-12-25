import { createHash, randomUUID } from 'node:crypto';
import { canonicalModel, getModelCapabilities, estimateTextTokens } from '../../app/model-capabilities.js';
import { configuredQuotaStore, clearMemoryQuotas } from './quota-store.js';

const PROFILES = Object.freeze({
    instant: { targetOutputTokens: 384, minOutputTokens: 64, reasoningEffort: 'none', reasoningFraction: 0 },
    standard: { targetOutputTokens: 16384, minOutputTokens: 256, reasoningEffort: 'low', reasoningFraction: 0.12 },
    deep: { targetOutputTokens: 32768, minOutputTokens: 1024, reasoningEffort: 'high', reasoningFraction: 0.12 }
});
const LIMITS = ['tpm', 'tpd', 'rpm', 'rpd'];
const reservationCharge = (dimension, item) => dimension === 'tpm' ? item.minuteTokens : dimension === 'tpd' ? item.dayTokens : 1;
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
const quotaLimit = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const hash = value => createHash('sha256').update(value).digest('hex');
let cachedConfig;

export class TokenBudgetError extends Error {
    constructor(code, details = {}) { super(code); this.name = 'TokenBudgetError'; this.code = code; Object.assign(this, details); }
}

export function answerInferenceMode() {
    const mode = process.env.JARVIS_ANSWER_INFERENCE_MODE;
    return mode === 'native' || mode === 'managed' ? mode : 'maximum';
}

function generationPlan(spec, settings, { estimatedInput, remaining, profile, deadlineAt, time, config, requirements, requestedMaxTokens, providerCapacity }) {
    const maximum = profile.inferenceMode === 'maximum' && (spec.known || Boolean(settings.capabilities?.maxCompletionTokens));
    const contextRoom = spec.contextWindow - estimatedInput;
    if (contextRoom < 0 || (contextRoom === 0 && !(maximum && spec.separateInputLimit))) return { error: 'context_exceeded' };
    if (deadlineAt <= time) return { error: 'deadline_exceeded' };
    if (profile.inferenceMode === 'native') {
        if (remaining.tpm <= 0) return { error: 'token_quota_exhausted' };
        const nativeCap = Math.min(positive(profile.observedCompletionLimit) || Infinity, providerCapacity - estimatedInput);
        const cap = Math.floor(Math.min(contextRoom, spec.maxCompletionTokens, nativeCap));
        // Groq's omitted cap can fall back to a short default. Use the model's
        // declared ceiling, reduced only by context or an observed provider rejection.
        let completionTokens = spec.known || Number.isFinite(nativeCap) ? cap : undefined;
        // Hosted Gemma generates far slower than Gemini Flash; the full
        // 32768 ceiling made synthesis run for minutes / hit first-token
        // timeouts. Cap by complexity so answers finish and stream early.
        if (spec.reasoning === 'gemma_level' && completionTokens) {
            const gemmaCap = requirements.complexity === 'deep' ? 8192 : requirements.complexity === 'instant' ? 768 : 4096;
            completionTokens = Math.min(completionTokens, gemmaCap);
        }
        if (cap < 1) return { error: 'token_quota_exhausted' };
        return { native: true, completionTokens, reasoningEffort: profile.manualThink ? 'high' : undefined };
    }
    if ((settings.tpmAccounting === 'input' && estimatedInput > remaining.tpm) || (settings.tpdAccounting === 'input' && estimatedInput > remaining.tpd)) return { error: 'token_quota_exhausted' };
    const reserveMs = positive(config.finalizationReserveMs) || 1500;
    const finalizationMs = Math.min(reserveMs, Math.max(25, (deadlineAt - time) * 0.1));
    const seconds = (deadlineAt - time - finalizationMs) / 1000;
    if (seconds <= 0) return { error: 'deadline_exceeded' };
    const applicationCap = positive(requestedMaxTokens) || spec.maxCompletionTokens;
    const minimumReasoning = spec.reasoning === 'none' ? 0 : (spec.minimumReasoningTokens || (requirements.reasoningEffort === 'none' ? 0 : 128));
    const desiredReasoning = spec.reasoning === 'none' ? 0 : Math.max(minimumReasoning, Math.ceil(requirements.targetOutputTokens * requirements.reasoningFraction));
    const quotaCap = Math.min(
        settings.tpmAccounting === 'total' ? remaining.tpm - estimatedInput : Infinity,
        settings.tpdAccounting === 'total' ? remaining.tpd - estimatedInput : Infinity
    );
    const total = Math.floor(Math.min(requirements.targetOutputTokens + desiredReasoning, applicationCap, spec.maxCompletionTokens,
        contextRoom - Math.max(64, Math.ceil(estimatedInput * 0.02)), seconds * spec.tokensPerSecond, quotaCap));
    const minimumVisible = Math.min(requirements.minOutputTokens, Math.max(1, applicationCap - minimumReasoning));
    let completionTokens = maximum ? Math.floor(Math.min(spec.maxCompletionTokens, spec.separateInputLimit ? Infinity : contextRoom,
        quotaCap, positive(profile.observedCompletionLimit) || Infinity)) : total;
    if (spec.reasoning === 'gemma_level') {
        const gemmaCap = requirements.complexity === 'deep' ? 8192 : requirements.complexity === 'instant' ? 768 : 4096;
        completionTokens = Math.min(completionTokens, gemmaCap);
    }
    if (maximum && completionTokens < 1) return { error: 'token_quota_exhausted' };
    if (!maximum && total < minimumVisible + minimumReasoning) return { error: seconds * spec.tokensPerSecond < minimumVisible + minimumReasoning ? 'deadline_exceeded' : 'insufficient_completion_capacity' };
    // Keep the reasoning calculation tied to the existing target even when the wire ceiling is larger.
    const reasoningRoom = maximum ? Math.min(completionTokens, Math.max(total, minimumVisible + minimumReasoning)) : total;
    const reasoningTokens = Math.min(desiredReasoning, Math.max(minimumReasoning, Math.floor(reasoningRoom * requirements.reasoningFraction)), Math.max(0, reasoningRoom - minimumVisible));
    let reasoningEffort = requirements.reasoningEffort === 'high' && reasoningTokens < desiredReasoning * 0.5 ? (reasoningTokens < 256 ? 'low' : 'medium') : requirements.reasoningEffort;
    // Gemma high thinking is the main synthesis stall; only manual Think opts in.
    if (spec.reasoning === 'gemma_level' && !profile.manualThink && reasoningEffort === 'high') reasoningEffort = 'low';
    return { ...(maximum ? { maximum } : {}), completionTokens, visibleTokens: completionTokens - reasoningTokens, reasoningTokens, reasoningEffort };
}

export function getTokenBudgetConfig() {
    const raw = process.env.JARVIS_TOKEN_BUDGET_CONFIG || '{}';
    if (cachedConfig?.raw === raw) return cachedConfig.value;
    let value;
    try { value = JSON.parse(raw); } catch { throw new TokenBudgetError('invalid_budget_configuration'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TokenBudgetError('invalid_budget_configuration');
    for (const name of ['imageTokens', 'documentTokens']) if (value.mediaEstimates?.[name] !== undefined && !positive(value.mediaEstimates[name])) throw new TokenBudgetError('invalid_budget_configuration');
    for (const settings of [...Object.values(value.providers || {}), ...Object.values(value.models || {})]) {
        if (!settings || typeof settings !== 'object') throw new TokenBudgetError('invalid_budget_configuration');
        for (const limit of LIMITS) if (settings.limits?.[limit] !== undefined && quotaLimit(settings.limits[limit]) === null) throw new TokenBudgetError('invalid_budget_configuration');
        for (const field of ['contextWindow', 'maxCompletionTokens', 'tokensPerSecond']) if (settings.capabilities?.[field] !== undefined && !positive(settings.capabilities[field])) throw new TokenBudgetError('invalid_budget_configuration');
        if (settings.dayResetTimezone) { try { new Intl.DateTimeFormat('en', { timeZone: settings.dayResetTimezone }); } catch { throw new TokenBudgetError('invalid_budget_configuration'); } }
        for (const field of ['tpmAccounting', 'tpdAccounting']) if (settings[field] && !['input', 'total'].includes(settings[field])) throw new TokenBudgetError('invalid_budget_configuration');
    }
    cachedConfig = { raw, value };
    return value;
}

export function responseRequirements(profile = {}, config = getTokenBudgetConfig()) {
    const complexity = ['instant', 'standard', 'deep'].includes(profile.complexity) ? profile.complexity : 'standard';
    const base = { ...PROFILES[complexity], ...config.profiles?.[complexity] };
    const requirements = profile.responseRequirements || {};
    if (profile.responseLength === 'short') base.targetOutputTokens = Math.min(base.targetOutputTokens, 768);
    if (complexity !== 'instant' && (profile.responseLength === 'long' || profile.responseLength === 'detailed')) base.targetOutputTokens = Math.max(base.targetOutputTokens, 4096);
    const target = Math.min(32768, positive(requirements.targetOutputTokens) || positive(base.targetOutputTokens) || 2048);
    const efforts = ['none', 'low', 'medium', 'high'];
    const reasoningEffort = efforts.includes(requirements.reasoningEffort) ? requirements.reasoningEffort : efforts.includes(base.reasoningEffort) ? base.reasoningEffort : 'low';
    return {
        complexity,
        targetOutputTokens: target,
        minOutputTokens: Math.min(target, 8192, positive(requirements.minOutputTokens) || positive(base.minOutputTokens) || 256),
        reasoningFraction: reasoningEffort === 'none' ? 0 : Math.min(0.6, Math.max(0, Number(requirements.reasoningFraction ?? base.reasoningFraction) || 0)),
        reasoningEffort
    };
}

export function estimateGenerationInput(provider, body, { imageTokens = 1024, documentTokens = 8192 } = {}) {
    let mediaTokens = 0;
    function text(value) {
        if (value == null) return '';
        if (typeof value === 'string') return value;
        if (Array.isArray(value)) return value.map(text).join('\n');
        if (typeof value !== 'object') return String(value);
        if (value.inlineData || value.inline_data || value.fileData || value.file_data) {
            const media = value.inlineData || value.inline_data || value.fileData || value.file_data;
            mediaTokens += /pdf/.test(media.mimeType || media.mime_type || '') ? documentTokens : imageTokens;
            return '';
        }
        if (value.type === 'image_url' || value.type === 'input_image') { mediaTokens += imageTokens; return ''; }
        return Object.entries(value).filter(([key]) => !['data', 'base64'].includes(key)).map(([key, entry]) => `${key}:${text(entry)}`).join('\n');
    }
    const content = provider === 'groq'
        ? [body.messages || body.input, body.tools, body.response_format]
        : [body.system_instruction || body.systemInstruction, body.contents || body.input, body.tools];
    return { tokens: 32 + estimateTextTokens(text(content)) + mediaTokens, mediaTokens, estimated: true };
}

function nextDay(now, timeZone) {
    const date = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const part = name => Number(date.find(item => item.type === name).value);
    const civil = Date.UTC(part('year'), part('month') - 1, part('day') + 1);
    let reset = civil;
    for (let i = 0; i < 3; i++) {
        const offset = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' }).formatToParts(reset).find(item => item.type === 'timeZoneName').value;
        const match = /GMT([+-])(\d{2}):(\d{2})/.exec(offset);
        const minutes = match ? (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '+' ? 1 : -1) : 0;
        reset = civil - minutes * 60000;
    }
    return { id: `${part('year')}-${part('month')}-${part('day')}`, resetAt: reset };
}

export function parseResetAt(raw, now = Date.now(), fallbackMs = 60000) {
    const value = String(raw || '').trim();
    if (!value) return now + fallbackMs;
    if (/^\d+(?:\.\d+)?$/.test(value)) {
        const number = Number(value);
        return number > 1e12 ? number : number > 1e9 ? number * 1000 : now + number * 1000;
    }
    let milliseconds = 0;
    for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) milliseconds += Number(match[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]]);
    return milliseconds ? now + milliseconds : Number.isFinite(Date.parse(value)) ? Date.parse(value) : now + fallbackMs;
}

function roll(state, now, settings) {
    state.active ||= {}; state.events ||= []; state.observed ||= {}; state.learnedLimits ||= {};
    // A killed server instance cannot leave a permanent in-flight reservation. Its estimated
    // charge remains in the rolling/day totals until normal expiry because usage is unknown.
    for (const [id, reservation] of Object.entries(state.active)) if (reservation.leaseUntil <= now) delete state.active[id];
    state.events = state.events.filter(event => state.active[event.id] || event.tokenExpiresAt > now || event.requestExpiresAt > now);
    const day = nextDay(now, settings.dayResetTimezone || (settings.provider === 'gemini' ? 'America/Los_Angeles' : 'UTC'));
    if (state.day?.id !== day.id) {
        state.day = { ...day, tokens: 0, requests: 0 };
        for (const reservation of Object.values(state.active)) { state.day.tokens += reservation.dayTokens; reservation.dayId = day.id; }
    }
    for (const [name, header] of Object.entries(state.observed)) if (header.resetAt <= now) delete state.observed[name];
    state.updatedAt = now;
    return state;
}

function allowance(state, settings, now) {
    const limits = {};
    for (const key of LIMITS) {
        const configured = quotaLimit(settings.limits?.[key]);
        const observed = quotaLimit(state.learnedLimits[key]?.validUntil > now ? state.learnedLimits[key].limit : null);
        limits[key] = configured !== null && observed !== null ? Math.min(configured, observed) : configured ?? observed;
    }
    const used = {
        tpm: state.events.reduce((sum, event) => sum + (state.active[event.id] || event.tokenExpiresAt > now ? event.tokens : 0), 0),
        rpm: state.events.reduce((sum, event) => sum + (event.requestExpiresAt > now ? event.requests : 0), 0),
        tpd: state.day.tokens, rpd: state.day.requests
    };
    const remaining = Object.fromEntries(LIMITS.map(key => [key, limits[key] !== null ? Math.max(0, limits[key] - used[key]) : Infinity]));
    for (const [key, header] of Object.entries(state.observed)) {
        const debits = Object.values(header.debits || {}).reduce((sum, count) => sum + count, 0);
        remaining[key] = Math.min(remaining[key], Math.max(0, header.remaining - debits));
    }
    return { limits, remaining };
}

function settingsFor(provider, model, config) {
    const base = config.providers?.[provider] || {}, specific = config.models?.[canonicalModel(model)] || {};
    return { ...base, ...specific, provider, limits: { ...base.limits, ...specific.limits }, capabilities: { ...base.capabilities, ...specific.capabilities }, tpmAccounting: specific.tpmAccounting || base.tpmAccounting || (provider === 'gemini' ? 'input' : 'total'), tpdAccounting: specific.tpdAccounting || base.tpdAccounting || 'total' };
}

function scopeFor(provider, model, credential, settings) {
    const configured = provider === 'groq'
        ? [process.env.GROQ_API_KEYS, process.env.GROQ_API_KEY, process.env.GROQ_KEY, process.env.GROQ_API_KEY_SECONDARY, process.env.GROQ_API_KEY_FALLBACK]
        : [process.env.GEMINI_API_KEY, process.env.GOOGLE_API_KEY];
    const platformKey = configured.flatMap(value => String(value || '').split(/[\s,;]+/)).includes(credential);
    const account = platformKey ? settings.projectGroup || 'platform' : hash(credential);
    return hash(`${provider}:${account}:${settings.quotaGroup || canonicalModel(model)}`);
}

export function createTokenBudgetManager({ now = () => Date.now(), store, log = () => {} } = {}) {
    const metrics = { reservations: 0, completed: 0, rejected: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownUsage: 0, truncatedResponses: 0 };
    const storage = () => store || configuredQuotaStore();
    const emit = (event, data) => log({ tag: 'LLM_BUDGET', event, ...data });
    async function reserve({ provider, model, credential = '', inputTokens, inputClass = 'text', requestedMaxTokens, profile = {}, deadlineAt = now() + 52000 }) {
        const config = getTokenBudgetConfig(), settings = settingsFor(provider, model, config);
        const spec = { ...getModelCapabilities(model, provider), ...settings.capabilities };
        const requirements = responseRequirements(profile, config);
        const authKey = hash(`auth:${provider}:${credential}`);
        const auth = await storage().read(authKey);
        if (auth.until > now()) throw new TokenBudgetError('authentication_failed', { status: 401, retryAt: auth.until });
        const key = scopeFor(provider, model, credential, settings);
        const id = randomUUID();
        const result = await storage().transact(key, raw => {
            const time = now(), state = roll(raw, time, settings);
            const capacity = allowance(state, settings, time), remaining = capacity.remaining;
            const availableQuota = Object.fromEntries(LIMITS.map(name => [name, Number.isFinite(remaining[name]) ? remaining[name] : null]));
            const denied = (code, details = {}) => ({ state, value: { error: { code, availableQuota, ...details } } });
            if (state.cooldownUntil > time) return denied(state.cooldownCategory || 'rate_limited', { retryAt: state.cooldownUntil });
            if (remaining.rpd < 1 || remaining.tpd <= 0) return denied('quota_exhausted', { retryAt: state.day.resetAt });
            if (remaining.rpm < 1) {
                const retryAt = Math.min(...state.events.filter(event => event.requests && event.requestExpiresAt > time).map(event => event.requestExpiresAt));
                return denied('rate_limited', Number.isFinite(retryAt) ? { retryAt } : {});
            }
            const estimatedInput = Math.ceil(inputTokens * Math.max(1, state.inputCorrections?.[inputClass] || 1));
            // Only actual provider data can lower the native wire ceiling.
            const providerCapacity = profile.inferenceMode === 'native' ? Math.min(...['tpm', 'tpd'].map(dimension => {
                if (settings[`${dimension}Accounting`] !== 'total') return Infinity;
                const learned = state.learnedLimits[dimension];
                return Math.min(learned?.validUntil > time ? learned.limit : Infinity, state.observed[dimension]?.remaining ?? Infinity);
            })) : Infinity;
            const allocation = generationPlan(spec, settings, { estimatedInput, remaining, profile, deadlineAt, time, config, requirements, requestedMaxTokens, providerCapacity });
            if (allocation.error) return denied(allocation.error);
            const plan = { id, provider, model: canonicalModel(model), inputTokens: estimatedInput, inputEstimated: true, ...allocation,
                reasoningMode: spec.reasoning, reasoningIncludedInCompletion: spec.reasoningIncludedInCompletion, canDisableReasoning: Boolean(spec.canDisableReasoning), limits: capacity.limits, coordination: storage().mode };
            // A maximum is an allowance, so reserve the input and reconcile completed usage.
            const minuteTokens = plan.native ? 0 : estimatedInput + (plan.maximum || settings.tpmAccounting === 'input' ? 0 : plan.completionTokens);
            const dayTokens = plan.native ? 0 : estimatedInput + (plan.maximum || settings.tpdAccounting === 'input' ? 0 : plan.completionTokens);
            plan.availableQuota = availableQuota;
            const reservation = { minuteTokens, dayTokens, dayId: state.day.id, inputEstimate: inputTokens, inputClass, plan, leaseUntil: deadlineAt + 5000 };
            state.active[id] = reservation;
            state.events.push({ id, tokens: minuteTokens, requests: 1, tokenExpiresAt: time + 60000, requestExpiresAt: time + 60000 });
            state.day.tokens += dayTokens; state.day.requests++;
            for (const [dimension, header] of Object.entries(state.observed)) header.debits[id] = reservationCharge(dimension, reservation);
            return { state, value: { key, authKey, settings, plan } };
        });
        if (result.error) { metrics.rejected++; emit('rejected', { provider, model: spec.known ? spec.model : 'custom_model', reason: result.error.code }); throw new TokenBudgetError(result.error.code, result.error); }
        metrics.reservations++;
        emit('reserved', { callId: result.plan.id, provider, model: spec.known ? spec.model : 'custom_model', purpose: ['answer', 'router', 'planner', 'critic', 'extraction'].includes(profile.purpose) ? profile.purpose : 'answer', complexity: requirements.complexity, inputTokens: result.plan.inputTokens, completionTokens: result.plan.completionTokens, reasoningTokens: result.plan.reasoningTokens, coordination: result.plan.coordination });
        return result;
    }
    async function observe(receipt, headers) {
        if (!receipt || receipt.plan.provider !== 'groq' || !['limit-tokens', 'remaining-tokens', 'limit-requests', 'remaining-requests'].some(name => headers?.has(`x-ratelimit-${name}`))) return;
        await storage().transact(receipt.key, raw => {
            const time = now(), state = roll(raw, time, receipt.settings);
            const definitions = [
                ['tpm', 'tokens', 60000],
                // Groq's generic requests headers describe requests/day, not requests/minute.
                ['rpd', 'requests', state.day.resetAt - time]
            ];
            for (const [dimension, suffix, fallback] of definitions) {
                const limit = quotaLimit(headers?.get(`x-ratelimit-limit-${suffix}`));
                const value = headers?.get(`x-ratelimit-remaining-${suffix}`);
                if (limit !== null) state.learnedLimits[dimension] = { limit, validUntil: time + 3600000 };
                if (receipt.plan.provider !== 'groq' || value === null || value === undefined || !Number.isFinite(Number(value))) continue;
                const remaining = Math.max(0, Number(value)), old = state.observed[dimension];
                if (old && old.resetAt > time && old.remaining < remaining) continue;
                const debits = Object.fromEntries(Object.entries(state.active).filter(([id]) => id !== receipt.plan.id).map(([id, item]) => [id, dimension === 'tpm' ? item.minuteTokens : 1]));
                state.observed[dimension] = { remaining, resetAt: parseResetAt(headers.get(`x-ratelimit-reset-${suffix}`), time, fallback), debits };
            }
            return { state, value: true };
        });
    }
    async function settle(receipt, { usage, failure, sent = true, finishReason, truncated = false } = {}) {
        if (!receipt) return;
        const settled = await storage().transact(receipt.key, raw => {
            const time = now(), state = roll(raw, time, receipt.settings), reservation = state.active[receipt.plan.id];
            if (!reservation) return { state, value: false };
            const known = Boolean(usage) || !sent || Boolean(failure && ['authentication_failed', 'model_unavailable', 'rate_limited', 'quota_exhausted', 'request_too_large', 'invalid_request'].includes(failure.category));
            const input = usage?.quotaInputTokens ?? usage?.inputTokens ?? 0, output = usage?.outputTokens || 0;
            const minuteTokens = known ? input + (receipt.settings.tpmAccounting === 'total' ? output : 0) : reservation.minuteTokens;
            const dayTokens = known ? input + (receipt.settings.tpdAccounting === 'total' ? output : 0) : reservation.dayTokens;
            const event = state.events.find(item => item.id === receipt.plan.id);
            if (event) { event.tokens = minuteTokens; event.requests = sent ? 1 : 0; event.tokenExpiresAt = time + 60000; }
            state.day.tokens = Math.max(0, state.day.tokens + dayTokens - reservation.dayTokens);
            if (!sent) state.day.requests = Math.max(0, state.day.requests - 1);
            for (const [dimension, header] of Object.entries(state.observed)) if (header.debits[receipt.plan.id] !== undefined) header.debits[receipt.plan.id] = dimension === 'tpm' ? minuteTokens : dimension === 'tpd' ? dayTokens : sent ? 1 : 0;
            delete state.active[receipt.plan.id];
            if (usage?.inputTokens && reservation.inputEstimate) {
                state.inputCorrections ||= {};
                state.inputCorrections[reservation.inputClass] = Math.min(16, Math.max(1, (state.inputCorrections[reservation.inputClass] || 1) * 0.8 + (usage.inputTokens / reservation.inputEstimate) * 0.2));
            }
            if (failure?.limit !== undefined && failure.dimension) state.learnedLimits[failure.dimension] = { limit: failure.limit, validUntil: time + 3600000 };
            if (failure?.remaining !== undefined && ['tpm', 'tpd'].includes(failure.dimension)) {
                const old = state.observed[failure.dimension];
                if (!old || old.remaining >= failure.remaining) state.observed[failure.dimension] = {
                    remaining: failure.remaining,
                    resetAt: failure.dimension === 'tpd' ? state.day.resetAt : time + 60000,
                    debits: Object.fromEntries(Object.entries(state.active).map(([id, item]) => [id, reservationCharge(failure.dimension, item)]))
                };
            }
            if (failure && !['authentication_failed', 'request_too_large', 'invalid_request', 'cancelled'].includes(failure.category)) {
                const delay = failure.category === 'quota_exhausted' ? Math.max(state.day.resetAt, failure.retryAt || 0) - time : failure.retryAt ? failure.retryAt - time : failure.category === 'model_unavailable' ? 600000 : failure.category === 'rate_limited' ? 30000 : 1000;
                state.cooldownUntil = time + Math.max(0, delay);
                state.cooldownCategory = failure.category;
            }
            return { state, value: true };
        });
        if (!settled) return;
        if (failure?.category === 'authentication_failed') await storage().transact(receipt.authKey, () => ({ state: { until: now() + 900000, updatedAt: now() }, value: true }));
        metrics.completed++;
        if (truncated) metrics.truncatedResponses++;
        if (usage) { metrics.inputTokens += usage.inputTokens; metrics.cachedInputTokens += usage.cachedInputTokens || 0; metrics.outputTokens += usage.outputTokens; metrics.reasoningTokens += usage.reasoningTokens; }
        else metrics.unknownUsage++;
        emit('completed', { callId: receipt.plan.id, provider: receipt.plan.provider, model: getModelCapabilities(receipt.plan.model).known ? receipt.plan.model : 'custom_model', usageKnown: Boolean(usage), inputTokens: usage?.inputTokens, ...(usage?.cachedInputTokens ? { cachedInputTokens: usage.cachedInputTokens } : {}), outputTokens: usage?.outputTokens, reasoningTokens: usage?.reasoningTokens, finishReason: ['stop', 'STOP', 'length', 'MAX_TOKENS'].includes(finishReason) ? finishReason : undefined, truncated, outcome: failure?.category || (truncated ? 'truncated' : 'success') });
    }
    return { reserve, observe, settle, status: () => {
        try { getTokenBudgetConfig(); return { configurationValid: true, coordination: storage().mode, quotaLimitsSource: 'configuration_and_provider_headers', ...metrics }; }
        catch (error) { return { configurationValid: false, reason: error.code || 'invalid_budget_configuration', ...metrics }; }
    } };
}

export const tokenBudgetManager = createTokenBudgetManager({ log: record => { if (process.env.JARVIS_BUDGET_LOGS !== 'false') console.info(JSON.stringify(record)); } });
export function resetTokenBudgetState() { clearMemoryQuotas(); cachedConfig = null; }
