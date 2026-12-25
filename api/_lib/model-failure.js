export function visionFailurePayload(configured, failures = []) {
    let code = 'vision_unavailable', response = 'Image analysis is temporarily unavailable. Please retry your attached image.';
    if (!configured) { code = 'missing_credentials'; response = 'Image analysis is not configured for this deployment. Contact the app owner or connect an available provider in Settings.'; }
    else if (failures.length && failures.every(row => [401, 403].includes(row.status))) { code = 'vision_authentication_failed'; response = 'The image providers rejected this deployment’s credentials. The app owner needs to check the provider configuration.'; }
    else if (failures.some(row => row.status === 429)) { code = 'vision_rate_limited'; response = 'Image analysis has reached its free-tier provider limit. Please try again later.'; }
    else if (failures.some(row => ['AbortError', 'TimeoutError'].includes(row.name))) { code = 'vision_timeout'; response = 'Image analysis timed out. Please retry your attached image.'; }
    return { code, intent: 'vision_unavailable', response, action: null, provider: 'none' };
}

export function normalizeGeminiGenerationConfig(model, config) {
    if (/^gemini-[34](?:[.-]|$)/i.test(model)) {
        delete config.topK;
        const budget = config.thinkingConfig?.thinkingBudget;
        const includeThoughts = config.thinkingConfig?.includeThoughts === true;
        config.thinkingConfig = {
            thinkingLevel: budget > 0 ? 'HIGH' : 'LOW',
            ...(includeThoughts ? { includeThoughts: true } : {})
        };
    }
    return config;
}

// Public diagnostics contain status/categories and known parameter names only.
// Never return upstream error text, URLs, keys, prompts, or response bodies.
export async function describeUpstreamFailure(response, provider, model) {
    const status = Number(response?.status) || 0;
    const result = { provider, model, status, reasonCode: status === 429 ? 'rate_limited' : [401, 403].includes(status) ? 'access_denied' : [404, 410].includes(status) ? 'model_unavailable' : status === 400 ? 'request_rejected' : status >= 500 ? 'provider_error' : 'upstream_error' };
    const category = response?.headers?.get?.('x-jarvis-error-category');
    if (category && /^[a-z_]{1,60}$/.test(category)) result.reasonCode = category;
    if (response?.headers?.get?.('x-jarvis-local-rejection') === 'true') result.localRejection = true;
    const reader = response?.body?.getReader?.();
    if (!reader) return result;
    if (status !== 400) { await reader.cancel().catch(() => {}); reader.releaseLock(); return result; }
    let timer, text = '', bytes = 0;
    try {
        timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 250);
        const decoder = new TextDecoder();
        while (bytes < 4096) {
            const chunk = await reader.read(); if (chunk.done) break;
            bytes += chunk.value.byteLength; text += decoder.decode(chunk.value.subarray(0, Math.max(0, 4096 - (bytes - chunk.value.byteLength))), { stream: true });
        }
        const parameters = ['thinkingConfig', 'thinkingLevel', 'thinkingBudget', 'includeThoughts', 'maxOutputTokens', 'topK', 'topP', 'temperature', 'mediaResolution', 'responseMimeType', 'system_instruction'].filter(name => text.includes(name));
        if (parameters.length) result.parameters = parameters;
        if (/API_KEY_INVALID|API key not valid|invalid api key/i.test(text)) result.reasonCode = 'invalid_api_key';
    } catch { /* Status remains useful when a provider sends no readable body. */ }
    finally { clearTimeout(timer); await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return result;
}

export function upstreamAttemptSummary(failures) {
    return failures.slice(0, 2).map(failure => failure.upstream || { status: Number(failure.status) || 0, reasonCode: failure.code === 'attempt_budget_exhausted' ? 'attempt_budget_exhausted' : ['AbortError', 'TimeoutError'].includes(failure.name) ? 'timeout' : 'network_error' });
}

export function chatFailurePayload(configured, failures) {
    const upstreamAttempts = upstreamAttemptSummary(failures);
    const causes = failures.map(failure => failure.upstream || failure)
        .filter(failure => !['model_unavailable', 'attempt_budget_exhausted'].includes(failure.reasonCode || failure.code));
    let code = 'service_unavailable', httpStatus = 503;
    let response = 'The AI service is temporarily unavailable. Please try again shortly.';
    if (!configured) {
        code = 'missing_credentials';
        response = 'AI chat is not configured for this deployment. The app owner can set GROQ_API_KEY or GEMINI_API_KEY in Vercel or in a local .env file.';
    } else if (causes.length && causes.every(failure => failure.status === 429)) {
        code = causes.every(failure => failure.reasonCode === 'quota_exhausted') ? 'quota_exhausted' : 'rate_limited';
        httpStatus = 429;
        response = code === 'quota_exhausted' ? 'The available free-tier provider quota is exhausted. Please try again after it resets.'
            : 'The available free-tier providers are at their request or token limit. Please try again shortly.';
    } else if (causes.length && causes.every(failure => failure.status === 504 || failure.name === 'TimeoutError')) {
        code = 'timeout';
        httpStatus = 504;
        response = 'The AI service timed out before an answer was available. Please retry your message.';
    } else if (causes.length && causes.every(failure => failure.reasonCode === 'context_exceeded')) {
        code = 'context_exceeded';
        httpStatus = 422;
        response = 'This conversation exceeds the available models’ context windows. Start a new chat or shorten the input.';
    }
    return { httpStatus, payload: { code, intent: code, response, action: null, provider: 'none', upstreamAttempts } };
}

// Visible disclosure when a quota/rate-limit forced a fallback model/provider.
// Never silent degradation; free-tier limit named plainly.
export function quotaFallbackDisclosure(failures = [], recoveredProvider = '') {
    const quota = (failures || []).map(f => f?.upstream || f).filter(f =>
        Number(f?.status) === 429 || ['rate_limited', 'quota_exhausted'].includes(f?.reasonCode));
    if (!quota.length) return null;
    const from = [...new Set(quota.map(f => String(f.model || f.provider || 'primary model')))].join(', ');
    return {
        code: quota.some(f => f.reasonCode === 'quota_exhausted') ? 'quota_exhausted_fallback' : 'rate_limited_fallback',
        message: `Free-tier limit reached on ${from}; answered with a fallback${recoveredProvider ? ` (${recoveredProvider})` : ''} model instead.`,
        upstreamAttempts: upstreamAttemptSummary(failures)
    };
}
