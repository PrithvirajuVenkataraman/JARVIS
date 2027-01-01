import { AsyncLocalStorage } from 'node:async_hooks';
import { fetchWithTokenBudget } from './provider-transport.js';
import { classifyCompletion } from '../../app/response-completion.js';
import { getModelCapabilities } from '../../app/model-capabilities.js';

export const REQUEST_DEADLINE_MS = 52000;
const requestScope = new AsyncLocalStorage();

export function currentRequestSignal() { return requestScope.getStore()?.signal; }
export function currentRequestDeadline() { return requestScope.getStore()?.deadlineAt; }

export function setRequestTokenProfile(profile = {}) {
    const scope = requestScope.getStore();
    if (scope) scope.profile = { ...profile };
}

export function currentRequestCompletion() {
    return requestScope.getStore()?.completion || null;
}

const safeModel = model => model ? (getModelCapabilities(model).known ? getModelCapabilities(model).model : 'custom_model') : '';
export function noteAnswerRouting(order, complexity, taskContext) {
    const scope = requestScope.getStore();
    if (scope && !scope.answerTrace) scope.answerTrace = {
        ...order,
        complexity: ['instant', 'standard', 'deep'].includes(complexity) ? complexity : 'standard',
        task: /^(?:text|vision)\.[a-z_]{1,32}\.(?:instant|standard|deep)$/.test(taskContext || '') ? taskContext : 'unclassified',
        candidates: [], attempts: []
    };
}
export function noteAnswerCandidates(provider, eligible, excluded = []) {
    const trace = requestScope.getStore()?.answerTrace;
    if (!trace || trace.candidates.length >= 32) return;
    const records = [...eligible.map(model => ({ provider, model: safeModel(model), status: 'candidate' })),
        ...excluded.map(model => ({ provider, model: safeModel(model), status: 'excluded', reason: 'provider_model_unavailable' }))];
    for (const record of records) {
        if (!trace.candidates.some(item => item.provider === provider && item.model === record.model && item.status === record.status)) trace.candidates.push(record);
    }
}

export function noteCacheMetadata(meta = {}) {
    const scope = requestScope.getStore();
    if (!scope || !meta || typeof meta !== 'object') return;
    scope.cacheMetadata = { ...(scope.cacheMetadata || {}), ...meta };
}

export function answerRoutingDiagnostics(payload = {}) {
    const scope = requestScope.getStore();
    const trace = scope?.answerTrace;
    if (!trace) return undefined;
    const first = trace.attempts.find(item => item.status === 'dispatched');
    const finishReason = typeof payload.finishReason === 'string' && /^(?:stop|length|max_tokens|max_output_tokens|max_completion_tokens|safety|content_filter|recitation|blocklist|prohibited_content|spii|image_safety|image_prohibited_content|image_recitation|model_armor|tool_calls|function_call|other|malformed_function_call|unexpected_tool_call|no_image)$/i.test(payload.finishReason)
        ? payload.finishReason : payload.finishReason ? 'other' : undefined;
    const usedProvider = ['groq', 'gemini'].includes(payload.provider) ? payload.provider : undefined;
    const notAttempted = trace.order.filter(provider => !trace.attempts.some(attempt => attempt.provider === provider))
        .map(provider => ({ provider, reason: usedProvider ? 'prior_provider_returned_answer' : 'no_generation_dispatched' }));
    const cacheHitRate = payload.usage?.inputTokens > 0 && Number.isFinite(payload.usage?.cachedInputTokens) ? Number((Math.min(payload.usage.inputTokens, payload.usage.cachedInputTokens) / payload.usage.inputTokens).toFixed(3)) : undefined; return { ...trace, notAttempted, initialModel: first?.model, respondingProvider: usedProvider,
        respondingModel: safeModel(payload.modelUsed), completionStatus: payload.completionStatus, finishReason, truncated: payload.truncated,
        usage: payload.usage, ...(cacheHitRate !== undefined ? { cacheHitRate } : {}), ...(scope.cacheMetadata ? { promptCache: scope.cacheMetadata } : {}), ttftMs: payload.timing?.ttftMs, totalMs: payload.timing?.totalMs ?? Date.now() - scope.startedAt };
}

export function completionMetadata(payload) {
    const scope = requestScope.getStore();
    const last = currentRequestCompletion();
    const outcome = last && (!payload?.provider || payload.provider === last.provider) &&
        (!payload?.modelUsed || payload.modelUsed === last.model) ? last : null;
    if (!payload || typeof payload.response !== 'string' || (!outcome && !payload.completionStatus)) return payload;
    const finishReason = payload.finishReason || outcome?.finishReason;
    const completionStatus = payload.completionStatus || outcome?.completionStatus ||
        classifyCompletion({ finishReason, requireTerminal: Boolean(payload.truncated || outcome?.truncated) });
    const truncated = Boolean(payload.truncated || ['output_limit', 'interrupted', 'timeout'].includes(completionStatus));
    const usage = payload.usage || outcome?.usage;
    const modelRouting = answerRoutingDiagnostics({ ...payload, completionStatus, finishReason, usage, truncated });
    if (scope && modelRouting) scope.finalAnswerTrace = modelRouting;
    return { ...payload, completionStatus, truncated, finishReason, ...(usage ? { usage } : {}),
        initialModel: modelRouting?.initialModel || payload.initialModel, modelRouting };
}

export function withRequestLifecycle(handler) {
    return async (req, res) => {
        const lifecycle = createRequestLifecycle(req, res);
        return requestScope.run(lifecycle, async () => {
            try { return await handler(req, res); }
            finally {
                const diagnostic = requestScope.getStore()?.finalAnswerTrace || answerRoutingDiagnostics();
                if (diagnostic) console.info(JSON.stringify({ tag: 'ANSWER_ROUTING', requestId: req.jarvisRequestId, ...diagnostic,
                    completionStatus: diagnostic.completionStatus || (lifecycle.signal.aborted
                        ? classifyCompletion({ failure: lifecycle.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled' }) : 'interrupted') }));
                lifecycle.dispose();
            }
        });
    };
}

export function runWithSignal(signal, task) {
    const parent = requestScope.getStore();
    return requestScope.run({ ...parent, signal: parent?.signal ? AbortSignal.any([parent.signal, signal]) : signal }, task);
}

export function allowGenerationAttempts(limit = 2) {
    const scope = requestScope.getStore();
    if (!scope?.budget) return;
    const requested = Number(limit);
    if (Number.isFinite(requested) && requested > 0) {
        scope.budget.maxGenerationAttempts = Math.max(scope.budget.maxGenerationAttempts || 2, Math.min(8, Math.floor(requested)));
    }
}

export function allowRouterAttempts(limit = 2) {
    const scope = requestScope.getStore();
    if (!scope?.budget) return;
    const requested = Number(limit);
    if (Number.isFinite(requested) && requested > 0) {
        scope.budget.maxRouterAttempts = Math.max(scope.budget.maxRouterAttempts || 2, Math.min(6, Math.floor(requested)));
    }
}

export function generationAttemptsRemaining() {
    const scope = requestScope.getStore();
    if (!scope?.budget) return Infinity;
    const limit = Math.min(scope.budget.maxGenerationAttempts || 2, scope.budget.answerContinuationLimit || Infinity);
    return Math.max(0, limit - (scope.budget.generationAttempts || 0));
}

export function allowAnswerContinuation() {
    const scope = requestScope.getStore();
    if (!scope?.budget || scope.signal.aborted || scope.remainingMs() < 8000 || (scope.budget.answerContinuations || 0) >= 2 ||
        scope.budget.generationAttempts >= 8) return false;
    scope.budget.answerContinuations = (scope.budget.answerContinuations || 0) + 1;
    scope.budget.answerContinuationLimit = scope.budget.generationAttempts + 1;
    scope.budget.maxGenerationAttempts = Math.max(scope.budget.maxGenerationAttempts, scope.budget.answerContinuationLimit);
    return true;
}

function scopedFetch(input, init, router) {
    const scope = requestScope.getStore();
    const signal = scope?.signal;
    const composed = signal && init.signal ? AbortSignal.any([signal, init.signal]) : signal || init.signal;
    if (composed?.aborted) return Promise.reject(composed.reason);
    return fetchWithTokenBudget(input, { ...init, signal: composed }, {
        deadlineAt: scope?.deadlineAt,
        profile: router ? { complexity: 'instant', purpose: 'router' } : scope?.profile,
        beforeDispatch() {
            if (!scope?.budget) return;
            const counter = router ? 'routerAttempts' : 'generationAttempts';
            const limit = router ? (scope.budget.maxRouterAttempts || 2) : Math.min(scope.budget.maxGenerationAttempts || 2, scope.budget.answerContinuationLimit || Infinity);
            if ((scope.budget[counter] || 0) >= limit) throw Object.assign(new Error('The request exhausted its model-attempt budget.'), { code: router ? 'router_budget_exhausted' : 'attempt_budget_exhausted' });
            scope.budget[counter] = (scope.budget[counter] || 0) + 1;
            if ((init.jarvisBudget?.purpose || (router ? 'router' : scope.profile?.purpose) || 'answer') === 'answer') scope.completion = null;
        },
        isAttemptLimit: error => ['router_budget_exhausted', 'attempt_budget_exhausted'].includes(error?.code),
        onAttempt(attempt) {
            const trace = scope?.answerTrace;
            if (!trace || router || attempt.purpose !== 'answer' || trace.attempts.length >= 32) return;
            trace.attempts.push({ ...attempt, model: safeModel(attempt.model) });
        },
        onOutcome(outcome) { if (scope && outcome.purpose === 'answer') scope.completion = outcome.failure ? null : outcome; },
        onDiagnostic(record) { console.warn(JSON.stringify({ tag: 'LLM_BUDGET', ...record })); }
    });
}

export function fetchWithLifecycle(input, init = {}) { return scopedFetch(input, init, false); }
export function fetchRouterWithLifecycle(input, init = {}) { return scopedFetch(input, init, true); }

export function createRequestLifecycle(req, res, timeoutMs = REQUEST_DEADLINE_MS) {
    const controller = new AbortController();
    const startedAt = Date.now();
    const abort = () => controller.abort(new DOMException('The client disconnected.', 'AbortError'));
    const close = () => { if (!res?.writableEnded) abort(); };
    const timer = setTimeout(() => controller.abort(new DOMException('Request deadline exceeded.', 'TimeoutError')), timeoutMs);
    timer.unref?.();
    req?.on?.('aborted', abort);
    res?.on?.('close', close);
    req?.signal?.addEventListener('abort', abort, { once: true });
    if (req?.aborted || req?.signal?.aborted) abort();
    return {
        signal: controller.signal,
        startedAt,
        budget: { generationAttempts: 0, maxGenerationAttempts: 2 },
        deadlineAt: startedAt + timeoutMs,
        remainingMs: () => Math.max(0, startedAt + timeoutMs - Date.now()),
        dispose() {
            clearTimeout(timer);
            req?.removeListener?.('aborted', abort);
            res?.removeListener?.('close', close);
            req?.signal?.removeEventListener('abort', abort);
            if (!controller.signal.aborted) controller.abort();
        }
    };
}
