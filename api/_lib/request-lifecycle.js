import { AsyncLocalStorage } from 'node:async_hooks';
import { fetchWithTokenBudget } from './provider-transport.js';

export const REQUEST_DEADLINE_MS = 52000;
const requestScope = new AsyncLocalStorage();

export function currentRequestSignal() { return requestScope.getStore()?.signal; }

export function setRequestTokenProfile(profile = {}) {
    const scope = requestScope.getStore();
    if (scope) scope.profile = { ...profile };
}

export function currentRequestCompletion() {
    return requestScope.getStore()?.completion || null;
}

export function completionMetadata(payload) {
    const outcome = currentRequestCompletion();
    if (!outcome || !payload || typeof payload.response !== 'string') return payload;
    const truncated = Boolean(outcome.truncated || payload.truncated);
    const notice = ['length', 'MAX_TOKENS', 'max_output_tokens'].includes(outcome.finishReason)
        ? 'This answer reached the available output limit. Ask me to continue for the remaining details.'
        : 'The response ended before the provider confirmed completion. Ask me to continue or retry.';
    return { ...payload, truncated, finishReason: outcome.finishReason || payload.finishReason,
        ...(outcome.usage ? { usage: outcome.usage } : {}),
        ...(truncated && !payload.response.includes(notice) ? { response: `${payload.response}\n\n${notice}` } : {}) };
}

export function withRequestLifecycle(handler) {
    return async (req, res) => {
        const lifecycle = createRequestLifecycle(req, res);
        return requestScope.run(lifecycle, async () => {
            try { return await handler(req, res); }
            finally { lifecycle.dispose(); }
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
            const limit = router ? 2 : scope.budget.maxGenerationAttempts || 2;
            if ((scope.budget[counter] || 0) >= limit) throw Object.assign(new Error('The request exhausted its model-attempt budget.'), { code: router ? 'router_budget_exhausted' : 'attempt_budget_exhausted' });
            scope.budget[counter] = (scope.budget[counter] || 0) + 1;
            if ((init.jarvisBudget?.purpose || (router ? 'router' : scope.profile?.purpose) || 'answer') === 'answer') scope.completion = null;
        },
        isAttemptLimit: error => ['router_budget_exhausted', 'attempt_budget_exhausted'].includes(error?.code),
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
