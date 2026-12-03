import { parseResetAt } from './token-budget.js';

// Provider error text is inspected only to classify the protocol error, never logged or returned.
export function classifyProviderFailure({ status = 0, body = {}, headers, error, now = Date.now() }) {
    const details = typeof body === 'string' ? body.slice(0, 8192) : JSON.stringify(body).slice(0, 8192);
    const code = body && typeof body === 'object' ? String(body.error?.code || body.error?.status || body.error?.type || body.code || '') : '';
    const retry = typeof headers?.get === 'function' ? headers.get('retry-after') : headers?.['retry-after'];
    const retryAt = retry ? parseResetAt(retry, now, 30000) : undefined;
    if (status === 401 || status === 403 || /API_KEY_INVALID|invalid_api_key/i.test(code + details)) return { category: 'authentication_failed', retryable: false, status };
    if ((status === 400 || status === 404) && /cached\s*content|cachedContents/i.test(code + ' ' + details)) return { category: 'invalid_request', status, retryable: false, cachedContentExpired: true };
    if (status === 404 || status === 410) return { category: 'model_unavailable', retryable: false, status };
    const errorDetails = body?.error?.details;
    const violations = Array.isArray(errorDetails) ? errorDetails.flatMap(detail => Array.isArray(detail?.violations) ? detail.violations : []).filter(item => item?.quotaId || item?.quotaMetric) : [];
    const violation = violations.find(item => /PerDay/i.test(item.quotaId)) || violations[0];
    const quotaText = violation ? `${violation.quotaId || ''} ${violation.quotaMetric || ''}` : details;
    const dimension = /(?:PerDay|per.day|\bTPD\b|\bRPD\b)/i.test(quotaText) ? (/token|\bTPD\b/i.test(quotaText) ? 'tpd' : 'rpd')
        : /(?:TokensPerMinute|tokens per minute|\bTPM\b)/i.test(quotaText) ? 'tpm'
            : /(?:RequestsPerMinute|requests per minute|\bRPM\b)/i.test(quotaText) ? 'rpm' : null;
    const limitMatch = /(?:Limit[:\s]+|"(?:quotaValue|limit)"\s*:\s*"?)(\d+)/i.exec(details);
    const requestedMatch = /Requested[:\s]+(\d+)/i.exec(details);
    const usedMatch = /Used[:\s]+(\d+)/i.exec(details);
    const rawLimit = violation?.quotaValue ?? limitMatch?.[1];
    const limit = rawLimit !== undefined && Number.isFinite(Number(rawLimit)) && Number(rawLimit) >= 0 ? Number(rawLimit) : undefined;
    const remaining = limit !== undefined && usedMatch ? Math.max(0, limit - Number(usedMatch[1])) : undefined;
    if (status === 413 || ((status === 429 || status === 400) && ['tpm', 'tpd'].includes(dimension) && requestedMatch && limit !== undefined && (Number(requestedMatch[1]) > limit || (remaining > 0 && Number(requestedMatch[1]) > remaining)))) {
        return { category: 'request_too_large', status, retryable: false, dimension: dimension || 'tpm', limit, remaining };
    }
    if (status === 429) {
        const exhausted = ['tpd', 'rpd'].includes(dimension) || /insufficient_quota|billing_hard_limit|quota_exhausted/i.test(code);
        return { category: exhausted ? 'quota_exhausted' : 'rate_limited', status, retryable: !exhausted, retryAt, dimension, limit };
    }
    if (status === 400 || status === 422) return { category: 'invalid_request', status, retryable: false };
    if (error?.name === 'TimeoutError' || error?.code === 'deadline_exceeded') return { category: 'timeout', status: 504, retryable: true };
    if (error?.name === 'AbortError') return { category: 'cancelled', status: 499, retryable: false };
    return { category: status >= 500 ? 'model_failure' : 'network_error', status: status || 502, retryable: true };
}

export function failureMessage(category) {
    return ({
        authentication_failed: 'The provider rejected the configured credentials.',
        quota_exhausted: 'The provider quota is exhausted. Please try again after it resets.',
        rate_limited: 'The provider is currently rate limited. Please try again shortly.',
        model_unavailable: 'This model is currently unavailable.',
        timeout: 'The model did not complete before the request deadline.',
        request_too_large: 'This request exceeds the available token budget.',
        context_exceeded: 'The conversation exceeds this model’s context window.',
        insufficient_completion_capacity: 'There is not enough capacity to produce a complete answer.',
        token_quota_exhausted: 'There is not enough token quota available for this request.',
        deadline_exceeded: 'There is not enough execution time remaining to complete the answer.',
        quota_coordination_unavailable: 'Shared quota coordination is temporarily unavailable.',
        incomplete_response: 'The provider response ended before it was complete.',
        invalid_budget_configuration: 'The deployment token-budget configuration is invalid.'
    })[category] || 'The model provider is temporarily unavailable.';
}
